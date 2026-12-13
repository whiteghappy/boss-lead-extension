/*
 * 批量抓取公司详情的队列状态机。
 * 不直接依赖 chrome / DOM：面板注入 navigate、collect、onRecord 等实现，
 * 这样可以在 Node / vm 里用桩验证并行调度、失败退避、暂停/继续、停止等状态流转。
 *
 * 人工节奏：每个页面导航完成后先随机停留（由面板注入 dwellDelay），再采集；
 * 每日配额到达上限自动停批；遇到验证码/安全验证/登录拦截立即停批并交面板置冷却；
 * 停止时输出 remainingIds，供下次从未完成公司续跑。
 *
 * 并行约束：最多 2 个后台标签页；每个任务只入队一次；同一时刻同一公司只会被一个槽位执行。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LeadBatch = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 连续失败退避：5s → 8s → 12s。
  var BACKOFF = [5000, 8000, 12000];

  // 风控 / 登录拦截的识别文本。
  var RISK_TEXT = /验证码|安全验证|人机验证|滑块|访问异常|访问过于频繁|操作频繁|环境异常|请先登录|扫码登录|密码登录|验证码登录|账号异常|封禁/;

  function isRiskError(err) {
    if (!err) return false;
    var code = String(err.code || '');
    if (code === 'risk' || code === 'login') return true;
    return RISK_TEXT.test(String(err.message || '') + ' ' + String(err.landedUrl || ''));
  }

  function createBatchController(options) {
    var opts = options || {};
    var timers = [];
    var state = {
      running: false,
      paused: false,
      stopped: true,
      concurrency: 1,
      lanes: [null, null],
      queue: [],
      index: 0,
      total: 0,
      skipped: 0,
      active: 0,
      success: 0,
      failed: 0,
      partial: 0,
      failures: [],
      warnings: [],
      interrupted: [],
      consecutiveFailures: 0,
      processed: 0,
      quota: -1,
      stopReason: '',
      remainingIds: [],
      startedAt: '',
      finishedAt: ''
    };

    function clampConcurrency(value) {
      var n = Number(value);
      if (!isFinite(n) || n < 1) n = 1;
      if (n > 2) n = 2; // 最多两个后台标签页并行
      return Math.floor(n);
    }

    state.concurrency = clampConcurrency(opts.concurrency);

    function itemView(item) {
      return item ? {
        companyId: item.companyId,
        company: item.company,
        url: item.url,
        slot: item.slot
      } : null;
    }

    // 剩余页数：占用中的槽位 + 尚未派发的队列，用于面板动态估算耗时。
    function pagesLeft() {
      var pages = 0;
      state.lanes.forEach(function (item) {
        if (item) pages += Number(item.pages) || 1;
      });
      for (var i = state.index; i < state.queue.length; i++) {
        pages += Number(state.queue[i].pages) || 1;
      }
      return pages;
    }

    function snapshot() {
      var currents = [];
      state.lanes.forEach(function (item) {
        if (item) currents.push(itemView(item));
      });
      return {
        running: state.running,
        paused: state.paused,
        stopped: state.stopped,
        concurrency: state.concurrency,
        index: state.index,
        total: state.total,
        skipped: state.skipped,
        active: state.active,
        current: currents.length ? currents[0] : null,
        currents: currents,
        pagesLeft: pagesLeft(),
        success: state.success,
        failed: state.failed,
        partial: state.partial,
        failures: state.failures.slice(),
        warnings: state.warnings.slice(),
        interrupted: state.interrupted.slice(),
        consecutiveFailures: state.consecutiveFailures,
        processed: state.processed,
        quota: state.quota,
        stopReason: state.stopReason,
        remainingIds: state.remainingIds.slice(),
        startedAt: state.startedAt,
        finishedAt: state.finishedAt
      };
    }

    function emit() {
      if (opts.onProgress) opts.onProgress(snapshot());
    }

    function addTimer(fn, ms) {
      var set = opts.setTimeout || setTimeout;
      var id = set(function () {
        var at = timers.indexOf(id);
        if (at >= 0) timers.splice(at, 1);
        if (state.stopped) return;
        fn();
      }, ms);
      timers.push(id);
      return id;
    }

    function clearTimers() {
      var clear = opts.clearTimeout || clearTimeout;
      timers.forEach(function (id) {
        try { clear(id); } catch (e) {}
      });
      timers = [];
    }

    function successDelay() {
      // 人工节奏下，停留时间已经加在每个页面上，任务之间不再额外加间隔。
      if (typeof opts.dwellDelay === 'function') return 0;
      if (typeof opts.randomDelay === 'function') return opts.randomDelay();
      return 1500 + Math.floor(Math.random() * 1500);
    }

    // 页面打开后的随机停留；停留结束再采集 / 跳转。
    function dwellThen(fn) {
      var ms = typeof opts.dwellDelay === 'function' ? Number(opts.dwellDelay()) : 0;
      if (!ms || ms <= 0) return fn();
      addTimer(fn, ms);
    }

    function backoffDelay() {
      var i = Math.min(Math.max(state.consecutiveFailures - 1, 0), BACKOFF.length - 1);
      return BACKOFF[i];
    }

    function freeSlot() {
      for (var i = 0; i < state.lanes.length; i++) {
        if (!state.lanes[i]) return i;
      }
      return -1;
    }

    function release(item) {
      if (item.slot === undefined || item.slot === null) return;
      if (state.lanes[item.slot] === item) state.lanes[item.slot] = null;
      state.active = Math.max(0, state.active - 1);
    }

    // 停止时保留的续跑清单：先放没跑完的当前公司，再放已派发但被中断的槽位，最后是未派发队列。
    function remainingIds(extraId) {
      var ids = [];
      function push(id) {
        if (id && ids.indexOf(id) < 0) ids.push(id);
      }
      push(extraId);
      state.lanes.forEach(function (item) { if (item) push(item.companyId); });
      for (var i = state.index; i < state.queue.length; i++) {
        push(state.queue[i] && state.queue[i].companyId);
      }
      return ids;
    }

    function halt(reason) {
      if (state.stopped) return;
      state.stopReason = reason || 'user';
      stop();
    }

    function finish() {
      clearTimers();
      state.running = false;
      state.paused = false;
      state.stopped = true;
      state.active = 0;
      state.lanes = [null, null];
      state.stopReason = 'complete';
      state.remainingIds = [];
      state.finishedAt = new Date().toISOString();
      emit();
      if (opts.onFinish) opts.onFinish(snapshot());
    }

    function pump() {
      if (state.stopped || state.paused) return;
      while (state.active < state.concurrency && state.index < state.queue.length) {
        // 每日配额用完：停止派发新任务，交面板提示“明天继续”。
        if (state.quota >= 0 && state.processed >= state.quota) {
          halt('quota');
          return;
        }
        var slot = freeSlot();
        if (slot < 0) break;
        var item = state.queue[state.index++];
        item.slot = slot;
        state.lanes[slot] = item;
        state.active++;
        if (!item.dispatched) {
          item.dispatched = true;
          state.processed++;
          if (opts.onProcessed) {
            try { opts.onProcessed(item); } catch (e) {}
          }
        }
        emit();
        runItem(item);
      }
      if (state.active === 0 && state.index >= state.queue.length) finish();
    }

    function schedule(item, ms) {
      addTimer(function () {
        release(item);
        pump();
      }, ms);
    }

    function requeue(item) {
      // 把任务放回“尚未派发”的队首，供并行降级时重跑；原位置先移除，避免重复执行。
      var at = state.queue.indexOf(item);
      if (at >= 0) {
        state.queue.splice(at, 1);
        if (at < state.index) state.index--;
      }
      item.slot = undefined;
      item.retried = false;
      state.queue.splice(state.index, 0, item);
    }

    function fail(item, err) {
      if (state.stopped) return;
      // 验证码 / 安全验证 / 登录拦截：立即整批停，冷却交给面板处理，不记为失败。
      if (isRiskError(err)) {
        state.interrupted.push({
          name: item.company || item.companyId,
          companyId: item.companyId,
          reason: String(err && err.message || err || '风控拦截'),
          code: String(err && err.code || ''),
          landedUrl: String(err && err.landedUrl || '')
        });
        release(item);
        state.stopReason = 'risk';
        stop();
        return;
      }
      // 第二个标签页创建失败：降级为单标签，任务放回队首重跑，不计失败。
      if (err && err.retrySerial && state.concurrency > 1) {
        state.concurrency = 1;
        release(item);
        requeue(item);
        emit();
        pump();
        return;
      }
      state.consecutiveFailures++;
      if (!item.retried) {
        item.retried = true;
        emit();
        addTimer(function () { runItem(item); }, backoffDelay());
        return;
      }
      state.failed++;
      state.failures.push({
        name: item.company || item.companyId,
        reason: String(err && err.message || err || '失败'),
        code: String(err && err.code || ''),
        landedUrl: String(err && err.landedUrl || '')
      });
      emit();
      schedule(item, backoffDelay());
    }

    function collect(item) {
      if (state.stopped) return;
      try {
        opts.collect(item, function (err, result) {
          if (state.stopped) return;
          if (err) return fail(item, err);
          state.success++;
          state.consecutiveFailures = 0;
          if (result && result.complete === false) {
            state.partial++;
            state.warnings.push({
              name: item.company || item.companyId,
              reason: result.reason || '岗位清单未取全'
            });
          }
          if (opts.onRecord) opts.onRecord(item, result);
          emit();
          schedule(item, successDelay());
        });
      } catch (e) {
        fail(item, e);
      }
    }

    function runItem(item) {
      function onNavigate(err) {
        if (state.stopped) return;
        if (err) return fail(item, err);
        // 页面已打开：先随机停留 3–30 秒，再发采集消息。
        dwellThen(function () {
          if (state.stopped) return;
          collect(item);
        });
      }
      if (!opts.navigate) return collect(item);
      try {
        opts.navigate(item, onNavigate);
      } catch (e) {
        fail(item, e);
      }
    }

    function start(companies, startOptions) {
      clearTimers();
      if (startOptions && startOptions.concurrency !== undefined) {
        state.concurrency = clampConcurrency(startOptions.concurrency);
      }
      // quota：本次允许处理的家数（今日剩余配额）；不传或负数表示不限。
      state.quota = startOptions && typeof startOptions.quota === 'number'
        ? Math.max(0, Math.floor(startOptions.quota))
        : -1;
      var list = Array.isArray(companies) ? companies : [];
      var queue = [];
      var seen = Object.create(null);
      list.forEach(function (item) {
        if (!item || !item.companyId) return;
        // 岗位已完整且已有工商名称才跳过；legalName 为空的旧记录会重新入队补采。
        var hasLegal = !!(item.legalName || item.legalNameStatus === 'ok');
        if (item.jobTitlesComplete === true && hasLegal) return;
        // 同一公司只入队一次，避免并行时重复打开/互相覆盖。
        if (seen[item.companyId]) return;
        seen[item.companyId] = 1;
        // 预计页数由面板注入（主页面/子页规则在 pace.js 里统一定义）。
        var pages = typeof opts.pagesOf === 'function' ? Number(opts.pagesOf(item)) : 1;
        queue.push({
          companyId: item.companyId,
          company: item.company || '',
          url: item.url || '',
          industry: item.industry || '',
          industrySource: item.industrySource || '',
          scale: item.scale || '',
          query: item.query || '',
          legalName: item.legalName || '',
          legalNameStatus: item.legalNameStatus || '',
          // 岗位清单已完整、只缺工商名称：只补主页，不重复抓几千个岗位。
          legalOnly: item.jobTitlesComplete === true,
          pages: pages > 0 ? Math.round(pages) : 1,
          retried: false,
          slot: undefined
        });
      });

      state.running = true;
      state.paused = false;
      state.stopped = false;
      state.lanes = [null, null];
      state.queue = queue;
      state.index = 0;
      state.total = queue.length;
      state.skipped = list.length - queue.length;
      state.active = 0;
      state.success = 0;
      state.failed = 0;
      state.partial = 0;
      state.failures = [];
      state.warnings = [];
      state.interrupted = [];
      state.consecutiveFailures = 0;
      state.processed = 0;
      state.stopReason = '';
      state.remainingIds = [];
      state.startedAt = new Date().toISOString();
      state.finishedAt = '';
      emit();
      if (!queue.length) return finish();
      pump();
    }

    function pause() {
      if (!state.running || state.stopped || state.paused) return;
      state.paused = true;
      emit();
    }

    function resume() {
      if (!state.running || state.stopped || !state.paused) return;
      state.paused = false;
      emit();
      pump();
    }

    function stop() {
      if (!state.running && state.stopped) return;
      clearTimers();
      if (!state.stopReason) state.stopReason = 'user';
      state.remainingIds = remainingIds(
        state.interrupted.length ? state.interrupted[0].companyId : ''
      );
      state.running = false;
      state.paused = false;
      state.stopped = true;
      state.active = 0;
      state.lanes = [null, null];
      state.finishedAt = new Date().toISOString();
      emit();
      if (opts.onStop) opts.onStop(snapshot());
    }

    function setConcurrency(value) {
      var next = clampConcurrency(value);
      if (state.concurrency === next) return;
      state.concurrency = next;
      if (!state.stopped) pump();
    }

    function getState() {
      return snapshot();
    }

    return {
      start: start,
      pause: pause,
      resume: resume,
      stop: stop,
      setConcurrency: setConcurrency,
      getState: getState
    };
  }

  return { createBatchController: createBatchController };
});

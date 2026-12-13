/*
 * 人工节奏：按“页面”计时的停留节奏 + 每日配额 + 风控冷却 + 断点续跑。
 * 纯函数模块，不依赖 chrome / DOM，便于在 Node 里自检。
 *
 * 规则：每次打开一个页面（公司主页、招聘职位子页、任何重试页），
 * 在页面内停留 3–30 秒随机（区间内均匀随机 + 轻微抖动），停留结束后再采集/跳转。
 * 一家公司需要两页时，总停留就是两次随机之和。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LeadPace = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var CONFIG = {
    // 每个页面停留区间（毫秒）：3–30 秒，均匀随机。
    dwell: [3000, 30000],
    // 轻微抖动（毫秒）：在均匀随机结果上再叠加 ±300ms，并夹回区间内。
    jitter: 300,
    // 每日最多处理公司数（默认 60）。
    quota: 60,
    // 触发验证码/安全验证/登录拦截后的冷却区间：30–60 分钟。
    cooldown: [30 * 60 * 1000, 60 * 60 * 1000],
    // chrome.storage.local 的键名。
    settingsKey: 'leadfinder_batch_settings',
    opsKey: 'leadfinder_batch_ops'
  };

  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  function random(rng) {
    var r = typeof rng === 'function' ? rng() : Math.random();
    return r >= 0 && r < 1 ? r : Math.random();
  }

  function uniform(lo, hi, rng) {
    return lo + random(rng) * (hi - lo);
  }

  // 单页停留毫秒：3–30 秒均匀随机，再叠加轻微抖动。
  function randomDwell(rng) {
    var base = uniform(CONFIG.dwell[0], CONFIG.dwell[1], rng);
    var offset = (random(rng) * 2 - 1) * CONFIG.jitter;
    return Math.round(clamp(base + offset, CONFIG.dwell[0], CONFIG.dwell[1]));
  }

  // ETA 用区间中值：3–30 秒 → 16.5 秒/页。
  function pageMid() {
    return (CONFIG.dwell[0] + CONFIG.dwell[1]) / 2;
  }

  /*
   * 预计页数：
   * - 岗位清单已完整、只缺工商名称 → 只开公司主页，1 页；
   * - 岗位清单未完整 → 先开招聘子页，若仍缺工商名称再补主页，2 页；
   *   已有工商名称则只开子页，1 页。
   */
  function expectedPages(item) {
    if (!item) return 1;
    if (item.jobTitlesComplete === true) return 1;
    var hasLegal = !!(item.legalName || item.legalNameStatus === 'ok');
    return hasLegal ? 1 : 2;
  }

  // 预计耗时：页数 × 16.5 秒 ÷ 并行标签数。
  function estimateMs(pages, concurrency) {
    var total = Math.max(0, Number(pages) || 0);
    var lanes = Math.max(1, Math.round(Number(concurrency) || 1));
    return Math.round(total * pageMid() / lanes);
  }

  function formatEta(ms) {
    var total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (total < 60) return total + ' 秒';
    var hours = Math.floor(total / 3600);
    var minutes = Math.round((total % 3600) / 60);
    if (minutes === 60) { hours++; minutes = 0; }
    if (!hours) return minutes + ' 分钟';
    return hours + ' 小时' + (minutes ? ' ' + minutes + ' 分钟' : '');
  }

  function formatCooldown(ms) {
    var total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    var minutes = Math.floor(total / 60);
    var seconds = total % 60;
    return minutes + ' 分 ' + (seconds < 10 ? '0' : '') + seconds + ' 秒';
  }

  function pad(n) { return n < 10 ? '0' + n : String(n); }

  // 本地日期（不是 UTC），用于每日配额跨天自动重置。
  function todayKey(date) {
    var d = date instanceof Date ? date : new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  // 归一化本地运维状态：跨天清空今日计数，过期冷却自动失效。
  function normalizeOps(raw, now) {
    var t = typeof now === 'number' ? now : Date.now();
    var src = raw && typeof raw === 'object' ? raw : {};
    var today = todayKey(new Date(t));
    var ops = {
      dailyDate: src.dailyDate || today,
      dailyIds: Array.isArray(src.dailyIds) ? src.dailyIds.slice() : [],
      cooldownUntil: Number(src.cooldownUntil) || 0,
      resume: Array.isArray(src.resume) ? src.resume.slice() : []
    };
    if (ops.dailyDate !== today) {
      ops.dailyDate = today;
      ops.dailyIds = [];
    }
    ops.dailyIds = ops.dailyIds.filter(function (id) { return !!id; });
    ops.resume = ops.resume.filter(function (id) { return !!id; });
    if (ops.cooldownUntil && ops.cooldownUntil <= t) ops.cooldownUntil = 0;
    return ops;
  }

  // 记一家公司为“今日已处理”，按 companyId 去重。
  function markProcessed(ops, companyId, now) {
    var fresh = normalizeOps(ops, now);
    if (!companyId) return fresh;
    if (fresh.dailyIds.indexOf(companyId) < 0) fresh.dailyIds.push(companyId);
    return fresh;
  }

  function usedToday(ops, now) {
    return normalizeOps(ops, now).dailyIds.length;
  }

  function quotaLeft(ops, quota, now) {
    var limit = Math.round(Number(quota));
    if (!isFinite(limit) || limit <= 0) limit = CONFIG.quota;
    return Math.max(0, limit - usedToday(ops, now));
  }

  /*
   * 本次运行还能处理多少家：
   * 今日剩余配额 + 断点里已经计入过今日配额的重试公司（避免重试被重复占用）。
   */
  function allowance(ops, quota, resumeIds, now) {
    var fresh = normalizeOps(ops, now);
    var limit = Math.round(Number(quota));
    if (!isFinite(limit) || limit <= 0) limit = CONFIG.quota;
    var ids = Array.isArray(resumeIds) ? resumeIds : fresh.resume;
    var retry = 0;
    ids.forEach(function (id) {
      if (fresh.dailyIds.indexOf(id) >= 0) retry++;
    });
    return limit - fresh.dailyIds.length + retry;
  }

  function cooldownRemaining(ops, now) {
    var t = typeof now === 'number' ? now : Date.now();
    var until = Number(ops && ops.cooldownUntil) || 0;
    return until > t ? until - t : 0;
  }

  function randomCooldown(rng) {
    return Math.round(uniform(CONFIG.cooldown[0], CONFIG.cooldown[1], rng));
  }

  // 断点续跑：保存过的公司排在前面，其余保持原顺序。
  function orderByResume(list, resumeIds) {
    var items = Array.isArray(list) ? list.slice() : [];
    var ids = Array.isArray(resumeIds) ? resumeIds : [];
    if (!ids.length) return items;
    var rank = Object.create(null);
    ids.forEach(function (id, i) {
      if (id && !(id in rank)) rank[id] = i;
    });
    return items.map(function (item, i) {
      var r = item && item.companyId && (item.companyId in rank) ? rank[item.companyId] : ids.length + i;
      return { item: item, rank: r };
    }).sort(function (a, b) {
      return a.rank - b.rank;
    }).map(function (entry) {
      return entry.item;
    });
  }

  return {
    CONFIG: CONFIG,
    randomDwell: randomDwell,
    pageMid: pageMid,
    expectedPages: expectedPages,
    estimateMs: estimateMs,
    formatEta: formatEta,
    formatCooldown: formatCooldown,
    todayKey: todayKey,
    normalizeOps: normalizeOps,
    markProcessed: markProcessed,
    usedToday: usedToday,
    quotaLeft: quotaLeft,
    allowance: allowance,
    cooldownRemaining: cooldownRemaining,
    randomCooldown: randomCooldown,
    orderByResume: orderByResume
  };
});

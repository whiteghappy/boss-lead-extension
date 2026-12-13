/*
 * 内容脚本（隔离世界）：把主世界采集到的接口数据转交给扩展后台，
 * 同时补充读取页面 DOM（岗位卡片、公司页「在招职位 N」、公司名/公司ID）。
 *
 * 公司名口径：只认公司详情页顶部的公司标题、职位页公司卡片、列表卡片里的公司名，
 * 以及接口里的公司名字段。网页标题、产品介绍、JD 正文、图片 alt / logo 文件名
 * 一律不作为公司名来源；取不到就留空，由后台标记「待核实」。
 */
(function () {
  'use strict';

  if (window.__lfBridge) return;
  window.__lfBridge = true;

  var seen = Object.create(null);
  var seenCount = 0;
  var lastApiDiag = { apiNames: [], apiIds: [] };
  var lastDiagSig = '';
  // 点击保护：记录最后一次点击与是否因点击发生了跳转，供失败分类使用。
  var lastClick = null;
  var clickJumped = null;
  var clickBlocked = false;

  var BAD_NAME = /招聘信息|BOSS直聘|产品介绍|职位描述|岗位职责|公司简介|工商信息|在招职位|位BOSS/i;
  // 公司名里混入的页面按钮/操作文案（收藏、关注、举报等）。
  // 只在“独立词”位置清除（前后是空白/分隔符）或整段等于操作词时清除；
  // 不再做全局子串删除，避免误伤“分享通信”“关注科技”这类真实公司名。
  var NAME_NOISE = /(^|[\s|｜·•・,，;；、:：/\\-])(?:取消收藏|已收藏|收藏|已关注|关注|举报|分享|查看更多|展开)(?=[\s|｜·•・,，;；、:：/\\-]|$)/g;
  var NAME_NOISE_WHOLE = /^(?:取消收藏|已收藏|收藏|已关注|关注|举报|分享|查看更多|展开)[\s|｜·•・,，;；、:：/\\-]*$/;
  var ACTION_CLASS = /(^|[\s_-])(btn|button|collect|favorite|follow|share|report|operate|operation|action|toolbar|opt|more)([\s_-]|$)/i;
  // 公司页「招聘职位」左侧卡片与搜索页复用同一套岗位卡组件；多写几个兜底选择器，避免改版后静默取空。
  var JOB_CARD_SELECTOR = '.job-list-box .job-card-wrapper, .job-list-box .job-card-box, .job-list-container .job-card-wrapper, .job-card-wrapper, .job-card-box';
  // 岗位列表等待：节点数连续 800ms 不变即视为稳定；单页采集总超时 12–15 秒。
  var STABLE_MS = 800;
  var TITLES_TIMEOUT = 13000;
  var LIST_READY_TIMEOUT = 6000;

  function markSeen(key) {
    if (seen[key]) return false;
    if (seenCount >= 12000) {
      seen = Object.create(null);
      seenCount = 0;
    }
    seen[key] = 1;
    seenCount++;
    return true;
  }

  function toStr(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'object') return '';
    return String(v).trim();
  }

  function textOf(el) {
    return el ? String(el.innerText || el.textContent || '').trim() : '';
  }

  // 页面用 CSS/JS 把长公司名截成“北京软通动力云计...”时，优先读 title/aria-label 里的完整值。
  function nameTextOf(el) {
    var raw = textOf(el);
    if (!raw) return raw;
    if (!/(?:…|\.{3})/.test(raw)) return raw;
    var candidates = [];
    try {
      if (el.getAttribute) {
        candidates.push(el.getAttribute('title'));
        candidates.push(el.getAttribute('aria-label'));
      }
      var titled = el.closest ? el.closest('[title]') : null;
      if (titled && titled !== el) candidates.push(titled.getAttribute('title'));
      var anchor = el.closest ? el.closest('a') : null;
      if (anchor) {
        candidates.push(anchor.getAttribute('title'));
        candidates.push(anchor.getAttribute('aria-label'));
      }
    } catch (e) {}
    for (var i = 0; i < candidates.length; i++) {
      var full = toStr(candidates[i]).replace(/\s+/g, ' ').trim();
      if (full && full.length > raw.replace(/…|\.{3}/g, '').length) return full;
    }
    return raw;
  }

  // 公司名白名单式校验：明显是标题/产品/正文/文件名的，一律拒绝。
  // 同时清洗混入的“收藏/关注/举报/分享/查看更多/展开”等页面文案。
  function cleanName(raw) {
    var s = toStr(raw).replace(/\s+/g, ' ');
    if (!s || s.length > 120) return '';
    s = s.trim();
    // 整段就是“收藏/关注/举报”等按钮文案：直接拒绝。
    if (NAME_NOISE_WHOLE.test(s)) return '';
    // 仅删除独立的 UI 词，保留公司名内部同字词（如“分享通信”）。
    s = s.replace(NAME_NOISE, function (match, prefix) { return prefix; });
    s = s.replace(/\s+/g, ' ').trim();
    // 去掉清洗后残留在首尾的分隔符。
    s = s.replace(/^[\s|｜·•・,，;；、:：/\\-]+/, '').replace(/[\s|｜·•・,，;；、:：/\\-]+$/, '');
    if (!s || s.length < 2 || s.length > 40) return '';
    if (BAD_NAME.test(s)) return '';
    // 公司页头部有时会渲染成“简圣科技招聘”，去掉尾部“招聘/人才招聘”，保留真实公司名。
    s = s.replace(/\s*(?:人才招聘|招聘信息|招聘)\s*$/, '').trim();
    if (!s || s.length < 2) return '';
    if (/[。；;！!？?]/.test(s)) return '';
    if (/\.(png|jpe?g|gif|svg|webp|ico)$/i.test(s)) return '';
    return s;
  }

  // 判断元素是不是按钮/操作条，避免把“收藏/关注”等按钮文字当成公司名。
  // 只拦截按钮本身和明显的操作容器，不误伤包着公司名的 <a>。
  function isActionElement(el) {
    if (!el) return true;
    var tag = String(el.tagName || '').toLowerCase();
    if (tag === 'button') return true;
    // 只有整段文本就是操作词时才当作按钮；公司名里含“分享/关注”不拒绝。
    if (tag === 'a' && NAME_NOISE_WHOLE.test(textOf(el).trim())) return true;
    var cls = String(el.className || '');
    return ACTION_CLASS.test(cls);
  }

  function companyIdFromUrl(href) {
    // BOSS 的公司 ID 可能带 ~（甚至 ~~），也可能出现 /gongsi/job/<id>.html。
    var s = String(href || '').replace(/%7E/gi, '~');
    var m = s.match(/\/gongsi\/(?:job\/)?([A-Za-z0-9_~-]+?)(?:\.html)?(?:[?#]|$)/);
    return m ? m[1] : '';
  }

  function identityOf(record) {
    if (record.companyId) return 'id:' + record.companyId;
    if (record.company) return 'name:' + record.company;
    return 'url:' + (record.url || '');
  }

  function keyOf(record) {
    var tail = record.title
      ? ''
      : (record.jobCount === null || record.jobCount === undefined ? '' : record.jobCount) + '|' +
        (record.bossCount === null || record.bossCount === undefined ? '' : record.bossCount);
    return [identityOf(record), record.title, record.city, record.legalName || '',
      record.legalNameStatus || '', tail].join('|').toLowerCase();
  }

  function send(records, queries, diagnostics) {
    records = Array.isArray(records) ? records : [];
    diagnostics = Array.isArray(diagnostics) ? diagnostics : [];
    if (!records.length && !diagnostics.length) return;
    try {
      chrome.runtime.sendMessage({
        type: 'addRecords',
        records: records,
        queries: queries || [],
        diagnostics: diagnostics
      }, function () {
        // 读取 lastError，避免更新扩展后控制台报未处理错误
        void chrome.runtime.lastError;
      });
    } catch (e) {}
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || data.__lfExt !== 1 || data.type !== 'records') return;
    if (data.diagnostics && typeof data.diagnostics === 'object') {
      lastApiDiag = {
        apiNames: Array.isArray(data.diagnostics.apiNames) ? data.diagnostics.apiNames : [],
        apiIds: Array.isArray(data.diagnostics.apiIds) ? data.diagnostics.apiIds : []
      };
    }
    send(
      Array.isArray(data.records) ? data.records : [],
      Array.isArray(data.queries) ? data.queries : [],
      []
    );
  });

  function currentQuery() {
    try {
      var m = String(location.href).match(/[?&](?:query|keywords|search)=([^&#]+)/);
      if (m) return decodeURIComponent(m[1].replace(/\+/g, ' '));
      var input = document.querySelector('.search-input input, .search-input-box input, input[placeholder*="搜索"]');
      return input && input.value ? input.value.trim() : '';
    } catch (e) {
      return '';
    }
  }

  function pageType() {
    var p = String(location.pathname || '');
    if (p.indexOf('/gongsi/') >= 0) return 'company';
    if (p.indexOf('/job_detail/') >= 0) return 'job';
    return 'list';
  }

  function firstRoot(selectors) {
    for (var i = 0; i < selectors.length; i++) {
      var el = null;
      try { el = document.querySelector(selectors[i]); } catch (e) {}
      if (el) return [el];
    }
    return [];
  }

  // 只在公司标题区域内找名字，并记录每次尝试，供诊断使用。
  function pickName(roots, selectors, sourceLabel, attempts) {
    for (var s = 0; s < selectors.length; s++) {
      var sel = selectors[s];
      for (var r = 0; r < roots.length; r++) {
        var el = null;
        try { el = roots[r].querySelector(sel); } catch (e) {}
        if (!el) continue;
        var raw = nameTextOf(el);
        if (!raw) continue;
        if (isActionElement(el)) {
          attempts.push({
            source: sourceLabel,
            selector: sel,
            value: raw.slice(0, 80),
            accepted: false,
            reason: '按钮/操作条文案，不作为公司名'
          });
          continue;
        }
        var name = cleanName(raw);
        attempts.push({
          source: sourceLabel,
          selector: sel,
          value: raw.slice(0, 80),
          accepted: !!name,
          reason: name ? '' : '未通过公司名校验（疑似标题/产品名/正文/按钮文案）'
        });
        if (name) return { name: name, source: sourceLabel, selector: sel };
      }
    }
    return null;
  }

  function parseJobCount(body) {
    var match = body.match(/招聘职位\s*[（(]\s*(\d+)\s*[)）]/);
    if (!match) match = body.match(/(\d+)\s*在招职位/);
    if (!match) match = body.match(/查看全部\s*(\d+)\s*个职位/);
    if (!match) match = body.match(/在招职位\s*[：:]\s*(\d+)/);
    return match ? parseInt(match[1], 10) : null;
  }

  function parseBossCount(body) {
    var match = body.match(/(\d+)\s*位\s*BOSS/i);
    return match ? parseInt(match[1], 10) : null;
  }

  // 公司详情页名称：头部标题 -> 页面级 h1 -> 《工商信息》企业名称；不碰产品介绍、不用网页标题。
  function pickCompanyNameFromPage(body, attempts) {
    var headerRoots = firstRoot(['.company-header']);
    var picked = pickName(headerRoots, ['h1', 'h1.name', '.info .name', '.company-name', '.name'], '公司详情页标题', attempts);
    if (!picked) {
      var pageH1 = null;
      try { pageH1 = document.querySelector('h1'); } catch (e) {}
      if (pageH1) {
        var h1Raw = nameTextOf(pageH1);
        var h1Name = cleanName(h1Raw);
        attempts.push({
          source: '公司详情页标题',
          selector: 'h1（页面级）',
          value: h1Raw.slice(0, 80),
          accepted: !!h1Name,
          reason: h1Name ? '' : '未通过公司名校验（疑似标题/产品名/正文）'
        });
        if (h1Name) picked = { name: h1Name, source: '公司详情页标题', selector: 'h1（页面级）' };
      }
    }
    if (!picked) {
      var bizMatch = body.match(/(?:企业名称|公司名称)\s*[：:]\s*([^\n\r]+)/);
      if (!bizMatch) bizMatch = body.match(/(?:企业名称|公司名称)\s*\n\s*([^\n\r]+)/);
      if (bizMatch) {
        var bizRaw = bizMatch[1].trim();
        var bizName = cleanName(bizRaw);
        attempts.push({
          source: '工商信息',
          selector: '企业名称',
          value: bizRaw.slice(0, 80),
          accepted: !!bizName,
          reason: bizName ? '' : '未通过公司名校验（疑似标题/产品名/正文）'
        });
        if (bizName) picked = { name: bizName, source: '工商信息', selector: '企业名称' };
      }
    }
    return { picked: picked, roots: headerRoots };
  }

  function readCompanyTags(body) {
    var industry = '';
    var scale = '';
    var tags = document.querySelectorAll('.company-tag-list li, .job-sec .company-info li');
    for (var i = 0; i < tags.length; i++) {
      var value = textOf(tags[i]);
      if (!value) continue;
      if (/\d/.test(value) && /人/.test(value)) scale = value;
      else if (!industry) industry = value;
    }
    if (!scale && body) {
      var scaleMatch = body.match(/\d+-\d+人|\d+人以上/);
      if (scaleMatch) scale = scaleMatch[0];
    }
    return { industry: industry, industrySource: industry ? '公司标签' : '', scale: scale };
  }

  // 详情页《工商信息》里的行业字段，优先级高于公司标签。
  function readBizIndustry(body) {
    var text = String(body || '');
    if (!text) return '';
    var idx = text.indexOf('工商信息');
    var seg = idx >= 0 ? text.slice(idx, idx + 800) : text;
    var m = seg.match(/(?:所属行业|行业类别|行业)\s*[：:]\s*([^\n\r]{2,40})/);
    if (!m) return '';
    return toStr(m[1]).replace(/\s+/g, ' ').trim();
  }

  // 《工商信息》是内嵌表格/栅格，标签和值可能分处不同节点。
  // 按 tr/td、dl/dt/dd、标签-值栅格、纯文本四种结构依次解析，任一成功即返回。
  var LEGAL_LABELS = ['企业名称', '公司名称', '公司全称', '企业全称'];
  var BIZ_LABELS = '企业名称|公司名称|公司全称|企业全称|法定代表人|成立时间|成立日期|企业类型|经营状态|注册资本|注册地址|营业期限|所属地区|统一社会信用代码|核准日期|曾用名';
  var BIZ_LABEL_ONLY = new RegExp('^(?:' + BIZ_LABELS + ')\\s*[:：]?$');

  function matchLegalLabel(text) {
    var t = toStr(text).replace(/\s+/g, ' ').trim();
    if (!t || t.length > 120) return null;
    for (var i = 0; i < LEGAL_LABELS.length; i++) {
      var label = LEGAL_LABELS[i];
      if (t.indexOf(label) !== 0) continue;
      return {
        label: label,
        rest: t.slice(label.length).replace(/^[\s:：]+/, '').trim()
      };
    }
    return null;
  }

  function cleanLegalValue(raw) {
    var s = toStr(raw).replace(/\s+/g, ' ').trim();
    if (!s) return '';
    // 值节点可能粘上后续工商字段，截断到下一个字段名之前。
    s = s.replace(new RegExp('\\s*(?:' + BIZ_LABELS + ')\\s*[:：].*$'), '').trim();
    // 值格后面常见的复制/展开按钮文案。
    s = s.replace(/\s*(?:复制|展开|收起|查看详情|查看|更多)$/, '').trim();
    s = s.replace(/^[\s|｜·•・,，;；、:：/\\-]+/, '').replace(/[\s|｜·•・,，;；、:：/\\-]+$/, '');
    if (s.length < 2 || s.length > 80) return '';
    if (BIZ_LABEL_ONLY.test(s)) return '';
    if (BAD_NAME.test(s)) return '';
    if (/[。；;！!？?]/.test(s)) return '';
    if (/\.(png|jpe?g|gif|svg|webp|ico)$/i.test(s)) return '';
    return s;
  }

  function findBizHeading() {
    var nodes = [];
    try {
      nodes = document.querySelectorAll('h1,h2,h3,h4,h5,h6,strong,b,[class*="title"],[class*="Title"]');
    } catch (e) { nodes = []; }
    for (var i = 0; i < nodes.length; i++) {
      if (textOf(nodes[i]).replace(/\s+/g, '') === '工商信息') return nodes[i];
    }
    return null;
  }

  function findBizRoot() {
    var heading = findBizHeading();
    if (heading) {
      var node = heading.parentElement;
      for (var i = 0; node && node !== document.body && i < 7; i++) {
        if (/企业名称|公司名称|统一社会信用代码/.test(textOf(node))) {
          return { root: node, heading: heading };
        }
        node = node.parentElement;
      }
      return { root: heading.parentElement || document.body, heading: heading };
    }
    var bodyText = document.body ? (document.body.innerText || '') : '';
    if (/工商信息/.test(bodyText) || /企业名称|公司名称|统一社会信用代码/.test(bodyText)) {
      return { root: document.body, heading: null };
    }
    return { root: null, heading: null };
  }

  function readLegalByRows(root) {
    if (!root || !root.querySelectorAll) return null;
    var rows = root.querySelectorAll('tr');
    for (var r = 0; r < rows.length; r++) {
      var row = rows[r];
      var cells = row.querySelectorAll('th,td');
      for (var c = 0; c < cells.length; c++) {
        var m = matchLegalLabel(textOf(cells[c]));
        if (!m) continue;
        if (m.rest) {
          var same = cleanLegalValue(m.rest);
          if (same) return { value: same, source: '工商信息-表格同行' };
        }
        for (var n = c + 1; n < cells.length; n++) {
          var next = cleanLegalValue(textOf(cells[n]));
          if (next) return { value: next, source: '工商信息-表格相邻单元格' };
        }
        // 标签在上、值在下一行同一列的两行栅格。
        var nextRow = row.nextElementSibling;
        if (nextRow && nextRow.querySelectorAll) {
          var nextCells = nextRow.querySelectorAll('th,td');
          if (nextCells[c]) {
            var below = cleanLegalValue(textOf(nextCells[c]));
            if (below) return { value: below, source: '工商信息-表格下方单元格' };
          }
        }
      }
    }
    return null;
  }

  function readLegalByDl(root) {
    if (!root || !root.querySelectorAll) return null;
    var dts = root.querySelectorAll('dt');
    for (var i = 0; i < dts.length; i++) {
      var m = matchLegalLabel(textOf(dts[i]));
      if (!m) continue;
      if (m.rest) {
        var same = cleanLegalValue(m.rest);
        if (same) return { value: same, source: '工商信息-dl同行' };
      }
      var dd = dts[i].nextElementSibling;
      while (dd) {
        var value = cleanLegalValue(textOf(dd));
        if (value) return { value: value, source: '工商信息-dl相邻节点' };
        if (textOf(dd)) break;
        dd = dd.nextElementSibling;
      }
    }
    return null;
  }

  function readLegalByCells(root) {
    if (!root || !root.querySelectorAll) return null;
    var nodes = root.querySelectorAll('div,li,p,span,strong,em,label,section,article,td,dd');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var text = textOf(el);
      if (!text || text.length > 160) continue;
      var m = matchLegalLabel(text);
      if (!m) continue;
      // 标签和值在同一节点，或被 <span> 拆开后仍拼在同一节点文本里。
      if (m.rest) {
        var same = cleanLegalValue(m.rest);
        if (same) return { value: same, source: '工商信息-标签值同节点' };
      }
      // 标签节点后面紧跟值节点（截图里的“标签一行、值一行”栅格）。
      var next = el.nextElementSibling;
      while (next) {
        var value = cleanLegalValue(textOf(next));
        if (value) return { value: value, source: '工商信息-标签相邻节点' };
        if (textOf(next)) break;
        next = next.nextElementSibling;
      }
      // 标签后的直接文本节点。
      var sib = el.nextSibling;
      while (sib) {
        if (sib.nodeType === 3) {
          var tv = cleanLegalValue(sib.nodeValue);
          if (tv) return { value: tv, source: '工商信息-标签后文本节点' };
          if (String(sib.nodeValue || '').trim()) break;
        } else {
          break;
        }
        sib = sib.nextSibling;
      }
      // 值在父级单元格的下一个兄弟，或父级文本去掉标签前缀后的剩余部分。
      var parent = el.parentElement;
      if (parent && parent !== root) {
        var pn = parent.nextElementSibling;
        while (pn) {
          var pv = cleanLegalValue(textOf(pn));
          if (pv) return { value: pv, source: '工商信息-父级相邻节点' };
          if (textOf(pn)) break;
          pn = pn.nextElementSibling;
        }
        var parentText = textOf(parent);
        var idx = parentText.indexOf(m.label);
        if (idx >= 0 && parentText.length <= 200) {
          var after = parentText.slice(idx + m.label.length).replace(/^[\s:：]+/, '');
          var av = cleanLegalValue(after);
          if (av) return { value: av, source: '工商信息-父级文本' };
        }
      }
    }
    return null;
  }

  function readLegalByText() {
    var body = document.body ? (document.body.innerText || '') : '';
    if (!body) return null;
    var idx = body.indexOf('工商信息');
    var seg = idx >= 0 ? body.slice(idx, idx + 1800) : body;
    var m = seg.match(new RegExp('(?:' + LEGAL_LABELS.join('|') + ')\\s*[:：]\\s*([^\\n\\r]{2,80})'));
    if (m) {
      var same = cleanLegalValue(m[1]);
      if (same) return { value: same, source: '工商信息-文本同行' };
    }
    var lines = seg.split(/\r?\n/).map(function (line) { return line.trim(); }).filter(Boolean);
    for (var i = 0; i < lines.length; i++) {
      var lm = matchLegalLabel(lines[i]);
      if (!lm) continue;
      if (lm.rest) {
        var rest = cleanLegalValue(lm.rest);
        if (rest) return { value: rest, source: '工商信息-文本同行' };
      }
      for (var j = i + 1; j < lines.length && j <= i + 3; j++) {
        var nextValue = cleanLegalValue(lines[j]);
        if (nextValue) return { value: nextValue, source: '工商信息-文本下一行' };
      }
    }
    return null;
  }

  // 返回 { value, source, status, reason }；失败时 status/reason 会随记录入库，不再静默为空。
  function readLegalInfo() {
    var found = findBizRoot();
    if (!found.root) {
      var textHit = readLegalByText();
      if (textHit) return { value: textHit.value, source: textHit.source, status: 'ok', reason: '' };
      return {
        value: '', source: '', status: 'section-missing',
        reason: '页面未出现《工商信息》板块（可能需要滚动或异步加载）'
      };
    }
    var strategies = [readLegalByRows, readLegalByDl, readLegalByCells];
    for (var i = 0; i < strategies.length; i++) {
      var hit = null;
      try { hit = strategies[i](found.root); } catch (e) {}
      if (hit && hit.value) {
        return { value: hit.value, source: hit.source, status: 'ok', reason: '' };
      }
    }
    var textHit = readLegalByText();
    if (textHit) return { value: textHit.value, source: textHit.source, status: 'ok', reason: '' };

    var rootText = textOf(found.root);
    if (/企业名称|公司名称|公司全称|企业全称/.test(rootText)) {
      return {
        value: '', source: '', status: 'value-empty',
        reason: '找到企业名称标签，但未能解析出完整值'
      };
    }
    return {
      value: '', source: '', status: 'label-missing',
      reason: '工商信息中未找到“企业名称/公司名称”标签'
    };
  }

  function nudgeForBusinessInfo() {
    var heading = findBizHeading();
    if (heading && heading.scrollIntoView) {
      try { heading.scrollIntoView({ block: 'center' }); } catch (e) {}
      return true;
    }
    return false;
  }

  // 工商信息可能异步渲染：事件驱动等待 + 分步滚动触发懒加载，最多 3 秒。
  function waitForBusinessInfo(timeoutMs) {
    return new Promise(function (resolve) {
      var done = false;
      var observer = null;
      var timer = null;
      var nudgeTimer = null;
      var checkTimer = null;
      var scrolled = 0;
      function cleanup() {
        if (observer) {
          try { observer.disconnect(); } catch (e) {}
          observer = null;
        }
        if (timer) { clearTimeout(timer); timer = null; }
        if (nudgeTimer) { clearTimeout(nudgeTimer); nudgeTimer = null; }
        if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
      }
      function finish(ok) {
        if (done) return;
        done = true;
        cleanup();
        resolve(ok);
      }
      function check() {
        if (done) return;
        var found = findBizRoot();
        if (found.root) return finish(true);
        var body = document.body ? (document.body.innerText || '') : '';
        if (/工商信息/.test(body) && /企业名称|公司名称|统一社会信用代码/.test(body)) finish(true);
      }
      function scheduleCheck() {
        if (done || checkTimer) return;
        checkTimer = setTimeout(function () {
          checkTimer = null;
          check();
        }, 200);
      }
      function nudgeLoop() {
        if (done) return;
        if (nudgeForBusinessInfo()) return;
        // 没定位到标题时逐步向下滚动，给懒加载留出时间。
        scrolled += 900;
        try { window.scrollTo(0, scrolled); } catch (e) {}
        if (scrolled < 5400) nudgeTimer = setTimeout(nudgeLoop, 600);
      }
      try {
        observer = new MutationObserver(scheduleCheck);
        observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
      } catch (e) {}
      timer = setTimeout(function () {
        check();
        if (!done) finish(false);
      }, timeoutMs || 3000);
      if ((timeoutMs || 3000) > 1200) nudgeLoop();
      check();
    });
  }

  function buildDiagnostic(page, attempts, chosen) {
    var candidates = attempts.slice(0, 20);
    (lastApiDiag.apiNames || []).slice(0, 10).forEach(function (item) {
      candidates.push({
        source: '招聘接口',
        selector: item.field || '',
        value: String(item.value || ''),
        accepted: true,
        reason: ''
      });
    });
    return {
      at: new Date().toISOString(),
      url: String(location.href),
      pageType: page,
      documentTitle: String(document.title || ''),
      candidates: candidates,
      apiIds: (lastApiDiag.apiIds || []).slice(0, 20),
      chosen: chosen
    };
  }

  function diagnosticSignature(diag) {
    return [
      diag.url,
      diag.chosen && diag.chosen.name,
      diag.chosen && diag.chosen.companyId,
      diag.chosen && diag.chosen.jobCount,
      diag.chosen && diag.chosen.bossCount
    ].concat(diag.candidates.map(function (c) {
      return c.source + '|' + c.selector + '|' + c.value + '|' + c.accepted;
    })).join('~');
  }

  function scanDom() {
    var query = currentQuery();
    var page = pageType();
    var fresh = [];
    var diagnostics = [];
    var attempts = [];
    var chosen = null;

    // ---------- 列表页岗位卡片 ----------
    if (page === 'list') {
      var cards = document.querySelectorAll('.job-card-wrapper, .job-card-box');
      for (var i = 0; i < cards.length; i++) {
        var card = cards[i];
        var cardNameEl = card.querySelector('.company-name');
        var rawName = textOf(cardNameEl);
        var companyName = cleanName(rawName);
        var companyLink = card.querySelector('a[href*="/gongsi/"]');
        var jobLink = card.querySelector('a[href*="/job_detail/"]');
        var companyId = companyIdFromUrl((companyLink && companyLink.href) || '');
        if (rawName) {
          attempts.push({
            source: '列表页公司卡片',
            selector: '.company-name',
            value: rawName.slice(0, 80),
            accepted: !!companyName,
            reason: companyName ? '' : '未通过公司名校验'
          });
        }
        if (!companyName && !companyId) continue;

        var industry = '';
        var scale = '';
        var stage = '';
        var tags = card.querySelectorAll('.company-tag-list li');
        for (var t = 0; t < tags.length; t++) {
          var tag = textOf(tags[t]);
          if (!tag) continue;
          if (/\d/.test(tag) && /人/.test(tag)) scale = tag;
          else if (/轮|融资|上市|天使|战略投资/.test(tag)) stage = tag;
          else if (!industry) industry = tag;
        }

        var listRecord = {
          company: companyName,
          companyNameSource: companyName ? '列表页公司卡片' : '',
          companyId: companyId,
          companyIdSource: companyId ? '列表页链接' : '',
          title: textOf(card.querySelector('.job-name')),
          industry: industry,
          industrySource: industry ? '列表标签' : '',
          scale: scale,
          stage: stage,
          city: textOf(card.querySelector('.job-area')),
          salary: textOf(card.querySelector('.salary')),
          url: (companyLink && companyLink.href) || (jobLink && jobLink.href) || '',
          jobCount: null,
          jobCountSource: '',
          bossCount: null,
          bossCountSource: '',
          query: query,
          via: 'dom',
          capturedAt: new Date().toISOString()
        };
        if (nameOrId(listRecord) && markSeen(keyOf(listRecord))) fresh.push(listRecord);
      }

      // 列表页也产出一条诊断：记录本次扫到的卡片公司名/ID，方便核对。
      if (attempts.length) {
        var firstRec = fresh[0] || null;
        chosen = {
          name: firstRec ? firstRec.company : '',
          nameSource: firstRec ? firstRec.companyNameSource : '',
          companyId: firstRec ? firstRec.companyId : '',
          companyIdSource: firstRec ? firstRec.companyIdSource : '',
          jobCount: null,
          bossCount: null,
          cardCount: cards.length
        };
      }
    }

    // ---------- 公司详情页 / 职位详情页 ----------
    if (page === 'company' || page === 'job') {
      var body = document.body ? (document.body.innerText || '') : '';

      var jobCount = parseJobCount(body);
      var bossCount = parseBossCount(body);

      var picked = null;
      var nameRoots = [];
      if (page === 'company') {
        // 公司名只认公司页头部：优先 .company-header，其次页面 h1，再退《工商信息》企业名称。
        var nameResult = pickCompanyNameFromPage(body, attempts);
        picked = nameResult.picked;
        nameRoots = nameResult.roots;
      } else {
        var roots = firstRoot(['.sider-company', '.company-info', '.job-sec .company-info']);
        nameRoots = roots;
        picked = pickName(roots, ['.company-name', '.name', 'a[href*="/gongsi/"]', 'h3'], '职位页公司卡片', attempts);
      }

      var companyName = picked ? picked.name : '';
      var nameSource = picked ? picked.source : '';

      // 诊断：网页标题和其他区域的同名样式，明确记录为“已拒绝”，避免被误用。
      if (document.title) {
        attempts.push({
          source: '网页标题',
          selector: 'document.title',
          value: String(document.title).slice(0, 80),
          accepted: false,
          reason: '网页标题不作为公司名'
        });
      }
      var generic = null;
      try { generic = document.querySelector('.company-name'); } catch (e) {}
      if (generic && (!nameRoots.length || !nameRoots[0].contains(generic))) {
        attempts.push({
          source: '页面其他 .company-name',
          selector: '.company-name',
          value: textOf(generic).slice(0, 80),
          accepted: false,
          reason: '不在公司标题区域内，不作为公司名'
        });
      }

      var companyId = '';
      var companyIdSource = '';
      if (page === 'company') {
        companyId = companyIdFromUrl(location.href);
        if (companyId) companyIdSource = '公司详情页URL';
      }
      if (!companyId) {
        var link = null;
        try { link = document.querySelector('a[href*="/gongsi/"]'); } catch (e) {}
        var linkId = companyIdFromUrl(link && link.href);
        if (linkId) {
          companyId = linkId;
          companyIdSource = '页面公司链接';
        }
      }

      var pageTags = readCompanyTags(body);
      var pageIndustry = pageTags.industry;
      var pageIndustrySource = pageTags.industrySource;
      var pageScale = pageTags.scale;
      var bizIndustry = page === 'company' ? readBizIndustry(body) : '';
      if (bizIndustry) {
        pageIndustry = bizIndustry;
        pageIndustrySource = '工商信息';
      }
      // 被动浏览公司主页时也顺手记录工商企业名称，后续批量/导出优先显示它。
      var pageLegal = page === 'company'
        ? readLegalInfo()
        : { value: '', source: '', status: '', reason: '' };

      if (jobCount !== null || bossCount !== null || companyName || companyId) {
        var pageRecord = {
          company: companyName,
          companyNameSource: nameSource,
          companyId: companyId,
          companyIdSource: companyIdSource,
          legalName: pageLegal.value,
          legalNameSource: pageLegal.value ? pageLegal.source : '',
          legalNameStatus: pageLegal.status,
          legalNameReason: pageLegal.reason,
          legalNameUpdatedAt: pageLegal.value ? new Date().toISOString() : '',
          title: '',
          industry: pageIndustry,
          industrySource: pageIndustrySource,
          scale: pageScale,
          stage: '',
          city: '',
          salary: '',
          url: page === 'company'
            ? String(location.href).split('?')[0]
            : (companyId ? 'https://www.zhipin.com/gongsi/' + companyId + '.html' : String(location.href).split('?')[0]),
          jobCount: jobCount,
          jobCountSource: jobCount === null ? '' : '公司详情页',
          bossCount: bossCount,
          bossCountSource: bossCount === null ? '' : '公司详情页',
          query: query,
          via: 'dom-company',
          capturedAt: new Date().toISOString()
        };
        if (nameOrId(pageRecord) && markSeen(keyOf(pageRecord))) fresh.push(pageRecord);
        chosen = {
          name: companyName,
          nameSource: nameSource,
          selector: picked ? picked.selector : '',
          companyId: companyId,
          companyIdSource: companyIdSource,
          jobCount: jobCount,
          bossCount: bossCount
        };
      }
    }

    // 公司页 / 职位页 / 列表页，只要本轮识别到候选字段，就产出一条诊断。
    if (chosen) {
      var diag = buildDiagnostic(page, attempts, chosen);
      var sig = diagnosticSignature(diag);
      if (sig !== lastDiagSig) {
        lastDiagSig = sig;
        diagnostics.push(diag);
      }
    }

    if (fresh.length || diagnostics.length) send(fresh, query ? [query] : [], diagnostics);
  }

  function nameOrId(record) {
    if (!record) return false;
    // 有公司 ID 就先入库，公司名允许后续由详情页/工商信息补齐。
    if (record.companyId) return true;
    return !!record.company;
  }

  function waitFor(check, timeout) {
    var started = Date.now();
    return new Promise(function (resolve) {
      (function tick() {
        var ok = false;
        try { ok = !!check(); } catch (e) {}
        if (ok) return resolve(true);
        if (Date.now() - started >= timeout) return resolve(false);
        setTimeout(tick, 400);
      })();
    });
  }

  function jobCards() {
    // 优先只取主列表容器里的岗位卡，避免把右侧“相似职位/推荐”卡片算进来。
    var list = [];
    try {
      var primary = document.querySelectorAll(
        '.job-list-box .job-card-wrapper, .job-list-box .job-card-box, .job-list-container .job-card-wrapper');
      list = primary && primary.length ? primary : document.querySelectorAll(JOB_CARD_SELECTOR);
    } catch (e) { list = []; }
    var out = [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && out.indexOf(list[i]) < 0) out.push(list[i]);
    }
    return out;
  }

  function jobTitleOf(card) {
    var el = null;
    try { el = card.querySelector('.job-name, .job-title, .job-card-left .job-name'); } catch (e) {}
    var title = textOf(el);
    if (!title) {
      var link = null;
      try { link = card.querySelector('a[href*="/job_detail/"]'); } catch (e) {}
      title = textOf(link) || (link && link.getAttribute('title')) || '';
    }
    return toStr(title).replace(/\s+/g, ' ');
  }

  function jobListContainer() {
    var card = jobCards()[0];
    if (!card) return null;
    var el = card.parentElement;
    while (el && el !== document.body) {
      var style = null;
      try { style = window.getComputedStyle(el); } catch (e) {}
      if (style && /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 20) return el;
      el = el.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  function scrollJobList() {
    var container = jobListContainer();
    if (!container) return;
    if (container === document.scrollingElement || container === document.documentElement || container === document.body) {
      window.scrollTo(0, Math.max(document.body.scrollHeight, document.documentElement.scrollHeight));
    } else {
      container.scrollTop = container.scrollHeight;
    }
  }

  function describeElement(el) {
    if (!el) return '';
    var tag = String(el.tagName || '').toLowerCase();
    var cls = String(el.className || '').split(/\s+/).filter(Boolean).slice(0, 2).join('.');
    var text = textOf(el).replace(/\s+/g, ' ').slice(0, 30);
    return tag + (cls ? '.' + cls : '') + (text ? '「' + text + '」' : '');
  }

  // 带跳转意图的元素：祖先里有非 #/javascript 的 <a>，或 href 指向搜索/相似职位等。
  function isNavigationIntent(el) {
    var node = el;
    for (var i = 0; node && i < 4; i++) {
      var href = node.getAttribute ? String(node.getAttribute('href') || '') : '';
      if (href && !/^(#|javascript:)/i.test(href)) return true;
      node = node.parentElement;
    }
    return false;
  }

  // 只点「列表容器内、无跳转意图」的加载更多按钮；点完校验 URL，一旦变化立即回退并停止点击。
  function clickLoadMore() {
    if (clickBlocked) return false;
    var container = jobListContainer();
    if (!container || container === document.scrollingElement ||
        container === document.documentElement || container === document.body) {
      return false;
    }
    var nodes = [];
    try { nodes = container.querySelectorAll('button, [role="button"]'); } catch (e) { nodes = []; }
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var text = textOf(el).replace(/\s+/g, ' ').trim();
      if (!/^(查看更多|加载更多|展开更多|展开)$/.test(text)) continue;
      if (/相似|推荐|查看全部|全部职位|更多职位/.test(text)) continue;
      if (isNavigationIntent(el)) continue;
      var beforeHref = location.href;
      var clickedText = text;
      try { el.click(); } catch (e) { continue; }
      lastClick = { text: clickedText, element: describeElement(el), beforeHref: beforeHref, at: Date.now() };
      (function (before, element, text2) {
        setTimeout(function () {
          if (location.href !== before) {
            clickJumped = { text: text2, element: element, from: before, to: location.href };
            clickBlocked = true;
            try { history.back(); } catch (e) {}
          }
        }, 350);
      })(beforeHref, describeElement(el), clickedText);
      return true;
    }
    return false;
  }

  function emptyJobHint(body) {
    return /暂无(?:在招)?职位|暂无招聘/.test(String(body || ''));
  }

  // 事件驱动等待岗位列表首次出现，最多等 6 秒，避免固定轮询拖慢单页采集。
  function waitForJobListReady(timeoutMs) {
    return new Promise(function (resolve) {
      var done = false;
      var observer = null;
      var timer = null;
      function cleanup() {
        if (observer) {
          try { observer.disconnect(); } catch (e) {}
          observer = null;
        }
        if (timer) { clearTimeout(timer); timer = null; }
      }
      function finish(ok) {
        if (done) return;
        done = true;
        cleanup();
        resolve(ok);
      }
      function check() {
        if (done) return;
        var body = document.body ? (document.body.innerText || '') : '';
        if (jobCards().length > 0 || emptyJobHint(body)) finish(true);
      }
      try {
        observer = new MutationObserver(check);
        observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
      } catch (e) {}
      timer = setTimeout(function () {
        check();
        if (!done) finish(false);
      }, timeoutMs || LIST_READY_TIMEOUT);
      check();
    });
  }

  // 用 MutationObserver 观察岗位列表：节点数连续 800ms 不增长即视为加载完成。
  // 仍然保留“取到 X/Y”的完整性判断，超时 13 秒后返回已采到的岗位名。
  function collectJobTitles(jobCount, timeoutMs) {
    var titles = [];
    var seenTitle = Object.create(null);
    var observer = null;
    var stableTimer = null;
    var hardTimer = null;
    var lastCardCount = -1;
    var idleRounds = 0;
    var done = false;

    function absorb() {
      var cards = jobCards();
      for (var i = 0; i < cards.length; i++) {
        var title = jobTitleOf(cards[i]);
        if (title && !seenTitle[title]) {
          seenTitle[title] = 1;
          titles.push(title);
        }
      }
      return titles.length;
    }

    return new Promise(function (resolve) {
      function cleanup() {
        if (observer) {
          try { observer.disconnect(); } catch (e) {}
          observer = null;
        }
        if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
        if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
      }
      function finish() {
        if (done) return;
        done = true;
        cleanup();
        resolve(titles);
      }
      function scheduleStable() {
        if (done) return;
        if (stableTimer) clearTimeout(stableTimer);
        stableTimer = setTimeout(stable, STABLE_MS);
      }
      function stable() {
        if (done) return;
        absorb();
        if (clickJumped) return finish();
        if (jobCount !== null && titles.length >= jobCount) return finish();
        if (titles.length >= 300) return finish();
        var cards = jobCards().length;
        if (cards > lastCardCount) {
          lastCardCount = cards;
          idleRounds = 0;
          clickLoadMore();
          scrollJobList();
          return scheduleStable();
        }
        // 节点数连续 800ms 没有增长：再尝试一次“加载更多/滚动”，仍无增长就结束。
        var clicked = clickLoadMore();
        scrollJobList();
        idleRounds++;
        if (!clicked || idleRounds >= 2) return finish();
        scheduleStable();
      }

      try {
        observer = new MutationObserver(function () {
          if (done) return;
          absorb();
          scheduleStable();
        });
        var root = jobListContainer() || document.body || document.documentElement;
        observer.observe(root, { childList: true, subtree: true });
      } catch (e) {}

      hardTimer = setTimeout(function () {
        absorb();
        finish();
      }, timeoutMs || TITLES_TIMEOUT);

      absorb();
      lastCardCount = jobCards().length;
      if (jobCount !== null && titles.length >= jobCount) return finish();
      clickLoadMore();
      scrollJobList();
      scheduleStable();
    });
  }

  function shortUrl(href) {
    var s = String(href || '');
    try {
      var u = new URL(s);
      return u.host + u.pathname + (u.search ? u.search.slice(0, 60) : '');
    } catch (e) {
      return s.slice(0, 100);
    }
  }

  function isRiskPage(body) {
    var path = String(location.pathname || '');
    if (/security-check|\/safe\/verify|captcha/i.test(path)) return true;
    var title = String(document.title || '');
    if (/安全验证|人机验证|访问异常|访问过于频繁|环境异常/.test(title)) return true;
    return /请完成验证|拖动滑块|滑块验证|完成验证后继续|访问过于频繁/.test(String(body || ''));
  }

  function isLoginPage(body) {
    var path = String(location.pathname || '');
    if (/\/web\/user\/|\/login|passport/i.test(path)) return true;
    return /扫码登录|密码登录|验证码登录|请先登录|登录\/注册/.test(String(body || ''));
  }

  // 失败分类：redirect=跳转重定向；risk=风控/验证页；login=未登录；other=其它。
  function failDetail(code, reason) {
    return {
      ok: false,
      code: code,
      reason: reason,
      landedUrl: String(location.href),
      shortLanding: shortUrl(location.href),
      pageType: pageType()
    };
  }

  // 等待/采集过程中页面可能才发生跳转或风控，落地后再检查一次。
  function landingFailure() {
    var body = document.body ? (document.body.innerText || '') : '';
    if (isRiskPage(body)) {
      return failDetail('risk', '采集过程中出现安全验证/风控页（' + shortUrl(location.href) + '）');
    }
    if (isLoginPage(body)) {
      return failDetail('login', '采集过程中被要求登录（' + shortUrl(location.href) + '）');
    }
    if (pageType() !== 'company') {
      return failDetail('redirect',
        '采集过程中被跳转到' + (pageType() === 'list' ? '搜索结果/列表页' : '非公司页') + '（' + shortUrl(location.href) + '）');
    }
    return null;
  }

  // 统一读取公司页/招聘职位页的头部字段，main 与 full 两种模式共用。
  function readPageFields(body) {
    var attempts = [];
    var nameResult = pickCompanyNameFromPage(body, attempts);
    var tags = readCompanyTags(body);
    var bizIndustry = readBizIndustry(body);
    var legal = readLegalInfo();
    var jobCount = parseJobCount(body);
    var bossCount = parseBossCount(body);
    if (jobCount === null && emptyJobHint(body)) jobCount = 0;
    return {
      company: nameResult.picked ? nameResult.picked.name : '',
      nameSource: nameResult.picked ? nameResult.picked.source : '',
      legalName: legal.value,
      legalNameSource: legal.value ? legal.source : '',
      legalNameStatus: legal.status,
      legalNameReason: legal.reason,
      industry: bizIndustry || tags.industry,
      industrySource: bizIndustry ? '工商信息' : tags.industrySource,
      scale: tags.scale,
      jobCount: jobCount,
      bossCount: bossCount
    };
  }

  function jobTitlesCompleteness(jobCount, titles) {
    var complete = false;
    var reason = '';
    if (jobCount === 0 && titles.length === 0) {
      complete = true;
    } else if (!titles.length) {
      reason = '未找到招聘岗位列表';
    } else if (jobCount === null) {
      reason = '未识别岗位总数，无法确认是否取全';
    } else if (jobCount === 0) {
      reason = '页面显示0个岗位但列表中存在岗位，未能确认';
    } else if (titles.length < jobCount) {
      reason = '列表滚动到底，仅取到 ' + titles.length + '/' + jobCount + ' 个岗位';
    } else {
      complete = true;
    }
    return { complete: complete, reason: reason };
  }

  function collectCompanyDetail(message) {
    // 每次新采集都重置点击保护：同一标签页会连续打开多家公司。
    lastClick = null;
    clickJumped = null;
    clickBlocked = false;
    var initialBody = document.body ? (document.body.innerText || '') : '';
    if (isRiskPage(initialBody)) {
      return Promise.resolve(failDetail('risk', '打开后出现安全验证/风控页（' + shortUrl(location.href) + '）'));
    }
    if (isLoginPage(initialBody)) {
      return Promise.resolve(failDetail('login', '打开后要求登录（' + shortUrl(location.href) + '）'));
    }
    if (pageType() !== 'company') {
      return Promise.resolve(failDetail('redirect',
        '打开后被跳转到' + (pageType() === 'list' ? '搜索结果/列表页' : '非公司页') + '（' + shortUrl(location.href) + '）'));
    }
    var expectedId = toStr(message && message.companyId);
    var pageId = companyIdFromUrl(location.href);
    if (expectedId && pageId && expectedId !== pageId) {
      return Promise.resolve(failDetail('redirect',
        '落地公司ID与队列不一致（期望 ' + expectedId + '，实际 ' + pageId + '）'));
    }

    var mode = toStr(message && message.mode);

    // 主页模式：只读公司名/规模/岗位数/行业，不点击、不抓岗位清单。
    if (mode === 'main') {
      return waitFor(function () {
        var body = document.body ? (document.body.innerText || '') : '';
        return body.length > 30 || !!document.querySelector('.company-header, .company-name, h1');
      }, 10000).then(function () {
        var landing = landingFailure();
        if (landing) return landing;
        // 工商信息可能异步渲染，先等板块/表格出现再读。
        return waitForBusinessInfo(3000).then(function () {
          var body = document.body ? (document.body.innerText || '') : '';
          var fields = readPageFields(body);
          return {
            ok: true,
            mode: 'main',
            companyId: pageId || expectedId,
            company: fields.company,
            nameSource: fields.nameSource,
            legalName: fields.legalName,
            legalNameSource: fields.legalNameSource,
            legalNameStatus: fields.legalNameStatus,
            legalNameReason: fields.legalNameReason,
            industry: fields.industry,
            industrySource: fields.industrySource,
            scale: fields.scale,
            jobCount: fields.jobCount,
            bossCount: fields.bossCount,
            jobTitles: [],
            complete: false,
            reason: '',
            legalNameUpdatedAt: fields.legalName ? new Date().toISOString() : '',
            updatedAt: new Date().toISOString()
          };
        });
      });
    }

    // 单页模式（默认）：/gongsi/job/<id>.html 同时包含头部字段与岗位列表，
    // 只做一次导航；子页缺头部字段时由 panel 决定是否补一次主页。
    return waitForJobListReady(LIST_READY_TIMEOUT).then(function (ready) {
      var landing = landingFailure();
      if (landing) return landing;
      if (!ready) return failDetail('other', '未找到《招聘岗位》列表（' + shortUrl(location.href) + '）');
      var currentId = companyIdFromUrl(location.href);
      if (expectedId && currentId && currentId !== expectedId) {
        return failDetail('redirect', '落地公司ID与队列不一致（期望 ' + expectedId + '，实际 ' + currentId + '）');
      }

      var body = document.body ? (document.body.innerText || '') : '';
      var fields = readPageFields(body);

      return collectJobTitles(fields.jobCount, TITLES_TIMEOUT).then(function (titles) {
        var lateLanding = landingFailure();
        if (lateLanding) return lateLanding;
        if (clickJumped) {
          return failDetail('clickjump',
            '被页面内按钮跳转（点击了 ' + (clickJumped.element || clickJumped.text || '未知元素') + '），已尝试返回');
        }
        // 岗位列表滚动后工商信息可能才渲染；招聘子页通常没有该板块，只短暂等待，
        // 真正的工商信息兜底交给 panel 打开公司主页（main 模式等 3 秒）。
        var bizWait = String(location.pathname || '').indexOf('/gongsi/job/') >= 0 ? 800 : 3000;
        return waitForBusinessInfo(bizWait).then(function () {
          var legal = readLegalInfo();
          var stateOfTitles = jobTitlesCompleteness(fields.jobCount, titles);
          return {
            ok: true,
            mode: 'full',
            companyId: pageId || expectedId,
            company: fields.company,
            nameSource: fields.nameSource,
            legalName: legal.value,
            legalNameSource: legal.value ? legal.source : '',
            legalNameStatus: legal.status,
            legalNameReason: legal.reason,
            industry: fields.industry,
            industrySource: fields.industrySource,
            scale: fields.scale,
            jobCount: fields.jobCount,
            bossCount: fields.bossCount,
            jobTitles: titles,
            complete: stateOfTitles.complete,
            reason: stateOfTitles.reason,
            legalNameUpdatedAt: legal.value ? new Date().toISOString() : '',
            updatedAt: new Date().toISOString()
          };
        });
      });
    });
  }

  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== 'collectCompanyDetail') return undefined;
    collectCompanyDetail(message).then(function (result) {
      sendResponse(result);
    }).catch(function (err) {
      sendResponse({ ok: false, code: 'other', reason: String(err && err.message || err || '详情页采集失败'), landedUrl: String(location.href), pageType: pageType() });
    });
    return true;
  });

  scanDom();
  setInterval(function () {
    if (document.hidden) return;
    scanDom();
  }, 5000);

  setTimeout(scanDom, 1500);

  // 仅用于本地 Node 自检；浏览器正常运行时不会设置该标记。
  if (window.__LF_BRIDGE_TEST__) {
    window.__lfBridgeTest = {
      readLegalInfo: readLegalInfo,
      cleanName: cleanName,
      nameTextOf: nameTextOf
    };
  }
})();

/*
 * 运行在页面主世界（MAIN world）的接口采集脚本。
 * 由 manifest 以 document_start 注入，先于 Boss 页面自己的脚本执行，
 * 只旁路读取页面本来就会发出的 fetch / XHR 响应，不额外发起请求，
 * 不读取账号密码，也不依赖开发者工具。
 */
(function () {
  'use strict';

  if (window.__lfInject) return;
  window.__lfInject = true;

  var MAX_DEPTH = 9;
  var MAX_TEXT = 3 * 1024 * 1024;
  var MAX_SEEN = 12000;

  var queue = [];
  var queries = [];
  var timer = null;
  var seen = Object.create(null);
  var seenCount = 0;
  // 采集诊断：记录本页接口里出现过的公司名 / 公司ID，供面板导出排查
  var diagNames = Object.create(null);
  var diagNameList = [];
  var diagIds = Object.create(null);
  var diagIdList = [];
  var diagDirty = false;

  function toStr(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'object') return '';
    return String(v).trim();
  }

  function toCount(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number') return isFinite(v) ? Math.round(v) : null;
    var m = String(v).replace(/,/g, '').match(/\d+/);
    return m ? parseInt(m[0], 10) : null;
  }

  function currentQuery() {
    try {
      var href = String(location.href);
      var m = href.match(/[?&](?:query|keywords|search)=([^&#]+)/);
      if (m) {
        var q = decodeURIComponent(m[1].replace(/\+/g, ' '));
        if (q && queries.indexOf(q) < 0) queries.push(q);
        return q;
      }
      var input = document.querySelector('.search-input input, .search-input-box input, input[placeholder*="搜索"]');
      return input && input.value ? input.value.trim() : '';
    } catch (e) {
      return '';
    }
  }

  function identityOf(r) {
    // 有公司ID 就只按 ID 认公司，名字变化不会裂成两条记录。
    if (r.companyId) return 'id:' + r.companyId;
    if (r.company) return 'name:' + r.company;
    return 'url:' + (r.url || '');
  }

  function recordKey(r) {
    var tail = r.title ? '' : [
      r.jobCount === null || r.jobCount === undefined ? '' : r.jobCount,
      r.bossCount === null || r.bossCount === undefined ? '' : r.bossCount
    ].join('|');
    return [identityOf(r), r.title, r.city, tail].join('|').toLowerCase();
  }

  function noteDiag(map, list, value, field) {
    value = toStr(value);
    if (!value || map[value] || list.length >= 40) return;
    map[value] = 1;
    list.push({ value: value, field: field });
    diagDirty = true;
  }

  function pickField(obj, keys) {
    for (var i = 0; i < keys.length; i++) {
      var v = obj[keys[i]];
      if (v !== null && v !== undefined && typeof v !== 'object' && String(v).trim() !== '') {
        return { value: String(v).trim(), field: keys[i] };
      }
    }
    return { value: '', field: '' };
  }

  function enqueue(record) {
    var key = recordKey(record);
    if (seen[key]) return;
    if (seenCount >= MAX_SEEN) {
      seen = Object.create(null);
      seenCount = 0;
    }
    seen[key] = 1;
    seenCount++;
    queue.push(record);
    if (queue.length >= 25) flush();
    else if (!timer) timer = setTimeout(flush, 600);
  }

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!queue.length && !diagDirty) return;
    var batch = queue;
    queue = [];
    diagDirty = false;
    try {
      window.postMessage({
        __lfExt: 1,
        type: 'records',
        records: batch,
        queries: queries.slice(0, 50),
        diagnostics: {
          at: new Date().toISOString(),
          url: String(location.href),
          apiNames: diagNameList.slice(0, 40),
          apiIds: diagIdList.slice(0, 40)
        }
      }, '*');
    } catch (e) {}
  }

  function extractBossCount(o) {
    // 只识别招聘者人数相关字段；岗位总数一律以公司详情页 DOM 为准，
    // 避免把接口里含义不明的 jobCount 误当成在招岗位数。
    var keys = ['bossCount', 'bossNum', 'recruiterCount', 'recruiterNum', 'onlineBossCount', 'bossOnLineCount'];
    for (var i = 0; i < keys.length; i++) {
      var n = toCount(o[keys[i]]);
      if (n !== null) return n;
    }
    return null;
  }

  function companyContext(obj, inheritedCompany, inheritedId) {
    var brand = (obj.brand && typeof obj.brand === 'object') ? obj.brand
      : (obj.companyInfo && typeof obj.companyInfo === 'object') ? obj.companyInfo : null;
    var directName = pickField(obj, ['brandName', 'companyName', 'companyFullName', 'brandShortName']);
    var brandName = brand ? pickField(brand, ['brandName', 'companyName', 'brandShortName', 'name']) : { value: '' };
    var directId = pickField(obj, ['encryptBrandId', 'brandId', 'companyId', 'encryptCompanyId']);
    var brandId = brand ? pickField(brand, ['encryptBrandId', 'brandId', 'companyId']) : { value: '' };
    return {
      name: directName.value || brandName.value || toStr(inheritedCompany),
      id: directId.value || brandId.value || toStr(inheritedId)
    };
  }

  function captureObject(o, query, inheritedCompany, inheritedId) {
    var brand = (o.brand && typeof o.brand === 'object') ? o.brand
      : (o.companyInfo && typeof o.companyInfo === 'object') ? o.companyInfo : null;

    // 公司名只取接口里的公司名字段；没有就留空，不用对象名/岗位名兜底。
    var directName = pickField(o, ['brandName', 'companyName', 'companyFullName', 'brandShortName']);
    var brandName = brand ? pickField(brand, ['brandName', 'companyName', 'brandShortName', 'name']) : { value: '', field: '' };
    var namePick = directName.value ? directName
      : (brandName.value ? { value: brandName.value, field: 'brand.' + brandName.field }
        : { value: toStr(inheritedCompany), field: inheritedCompany ? 'inherited' : '' });
    var company = toStr(namePick.value);

    var directId = pickField(o, ['encryptBrandId', 'brandId', 'companyId', 'encryptCompanyId']);
    var brandId = brand ? pickField(brand, ['encryptBrandId', 'brandId', 'companyId']) : { value: '', field: '' };
    var idPick = directId.value ? directId
      : (brandId.value ? { value: brandId.value, field: 'brand.' + brandId.field }
        : { value: toStr(inheritedId), field: inheritedId ? 'inherited' : '' });
    var companyId = toStr(idPick.value);

    if (company) noteDiag(diagNames, diagNameList, company, namePick.field);
    if (companyId) noteDiag(diagIds, diagIdList, companyId, idPick.field);

    // 没有名字也没有ID 的对象不是公司数据，直接丢弃。
    if (!company && !companyId) return;

    var industry = o.brandIndustry || o.industryName || o.industry ||
      (brand && (brand.brandIndustry || brand.industryName || brand.industry)) || '';
    var scale = o.brandScaleName || o.scaleName || o.scale ||
      (brand && (brand.brandScaleName || brand.scaleName || brand.scale)) || '';
    var stage = o.brandStageName || o.stageName || o.stage ||
      (brand && (brand.brandStageName || brand.stageName)) || '';
    var city = o.cityName || o.locationName || o.city || '';
    var title = o.jobName || o.positionName || o.jobTitle || '';
    var salary = o.salaryDesc || o.salary || '';
    var bossCount = extractBossCount(o);
    var url = o.brandUrl || o.companyUrl || (brand && (brand.brandUrl || brand.companyUrl)) || '';
    if (!url && companyId) url = 'https://www.zhipin.com/gongsi/' + companyId + '.html';

    if (!title && bossCount === null && !industry && !scale) return;

    enqueue({
      company: company,
      companyNameSource: company ? '招聘接口' : '',
      companyId: companyId,
      companyIdSource: companyId ? '接口' : '',
      title: toStr(title),
      industry: toStr(industry),
      scale: toStr(scale),
      stage: toStr(stage),
      city: toStr(city),
      salary: toStr(salary),
      url: toStr(url),
      jobCount: null,
      jobCountSource: '',
      bossCount: bossCount,
      bossCountSource: bossCount === null ? '' : '接口',
      query: toStr(query),
      via: 'api',
      capturedAt: new Date().toISOString()
    });
  }

  function scanJSON(obj, depth, query, inheritedCompany, inheritedId) {
    if (depth > MAX_DEPTH || obj === null || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (var i = 0; i < obj.length; i++) scanJSON(obj[i], depth + 1, query, inheritedCompany, inheritedId);
      return;
    }
    var context = companyContext(obj, inheritedCompany, inheritedId);
    if (context.name || context.id) captureObject(obj, query, context.name, context.id);
    for (var key in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
      var v = obj[key];
      if (v && typeof v === 'object') scanJSON(v, depth + 1, query, context.name, context.id);
    }
  }

  function scanText(text, query) {
    if (!text) return;
    var first = text.charAt(0);
    if (first !== '{' && first !== '[') return;
    if (text.length > MAX_TEXT) return;
    var json;
    try { json = JSON.parse(text); } catch (e) { return; }
    if (!json) return;
    scanJSON(json, 0, query, '');
  }

  /* 尽量让被替换的函数看起来仍像原生实现，降低被页面探测的概率 */
  function mask(wrapped, original) {
    try {
      Object.defineProperty(wrapped, 'name', { value: original.name, configurable: true });
      Object.defineProperty(wrapped, 'length', { value: original.length, configurable: true });
      var text = 'function ' + (original.name || '') + '() { [native code] }';
      Object.defineProperty(wrapped, 'toString', {
        value: function () { return text; },
        configurable: true
      });
    } catch (e) {}
  }

  function hookFetch() {
    var original = window.fetch;
    if (typeof original !== 'function' || original.__lfHooked) return;
    var wrapped = function () {
      var promise = original.apply(this, arguments);
      try {
        promise.then(function (res) {
          try {
            if (!res || !res.headers) return;
            var ct = res.headers.get('content-type') || '';
            if (ct.indexOf('json') < 0) return;
            var url = res.url || '';
            if (url && url.indexOf('zhipin.com') < 0) return;
            res.clone().text().then(function (text) {
              scanText(text, currentQuery());
            }, function () {});
          } catch (e) {}
        }, function () {});
      } catch (e) {}
      return promise;
    };
    wrapped.__lfHooked = true;
    mask(wrapped, original);
    window.fetch = wrapped;
  }

  function hookXHR() {
    if (!window.XMLHttpRequest) return;
    var proto = XMLHttpRequest.prototype;
    if (proto.__lfHooked) return;

    var originalOpen = proto.open;
    var originalSend = proto.send;
    if (typeof originalOpen !== 'function' || typeof originalSend !== 'function') return;

    var openWrapped = function (method, url) {
      try { this.__lfUrl = String(url || ''); } catch (e) {}
      return originalOpen.apply(this, arguments);
    };
    mask(openWrapped, originalOpen);
    proto.open = openWrapped;

    var sendWrapped = function () {
      var xhr = this;
      try {
        xhr.addEventListener('load', function () {
          try {
            var url = String(xhr.__lfUrl || '');
            if (url.indexOf('/wapi/') < 0 && url.indexOf('zhipin.com') < 0) return;
            var ct = (xhr.getResponseHeader && xhr.getResponseHeader('content-type')) || '';
            if (ct.indexOf('json') < 0) return;
            scanText(xhr.responseText, currentQuery());
          } catch (e) {}
        });
      } catch (e) {}
      return originalSend.apply(this, arguments);
    };
    mask(sendWrapped, originalSend);
    proto.send = sendWrapped;

    proto.__lfHooked = true;
  }

  hookFetch();
  hookXHR();

  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) flush();
  });
})();

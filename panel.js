(function () {
  'use strict';

  var state = { records: [], queries: [], updatedAt: null, legacyRecordCount: 0, diagnosticCount: 0 };
  var companies = [];
  var keyword = '';
  var batchController = null;
  // 每个并行槽位一个后台标签页，避免两个任务抢同一个 tab。
  var batchTabs = [null, null];
  // 批量偏好（每日上限 / 是否双标签并行）与运维状态（今日已处理、冷却、断点）。
  var batchPrefs = { quota: 60, parallel: false };
  var batchOps = { dailyDate: '', dailyIds: [], cooldownUntil: 0, resume: [] };
  var batchMetaTimer = null;
  // 已知公司库（跨天查重）：只存公司ID + 归一化名称，不存整行数据。
  var KNOWN_KEY = 'leadfinder_known_companies';
  var KNOWN_WARN_MEMBERS = 150000;
  var KNOWN_WARN_BYTES = 8 * 1024 * 1024;
  var knownLib = { version: 1, ids: [], names: [], updatedAt: '' };
  var knownMatcher = null;
  var knownImportStats = { files: 0, addedIds: 0, addedNames: 0, addedRows: 0, totalRows: 0, at: '' };
  var batchKnownSkipped = 0;
  var lastExportExcluded = 0;
  var scorer = null;
  var industryScorer = null;
  var dictionaryInfo = { version: '', count: 0 };
  var industryInfo = { version: '', count: 0 };
  var sortKey = '';
  var sortDir = -1;

  var NAME_PRIORITY = {
    '公司详情页标题': 5,
    '招聘接口': 4,
    '职位页公司卡片': 3,
    '列表页公司卡片': 2,
    '导入数据': 1,
    '旧版采集': 1,
    '未标注': 1
  };

  var INDUSTRY_PRIORITY = { '工商信息': 3, '公司标签': 2, '列表标签': 1 };

  function $(id) { return document.getElementById(id); }

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(message) {
    var el = $('toast');
    el.textContent = message;
    el.className = 'toast show';
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () { el.className = 'toast'; }, 2800);
  }

  function send(message) {
    return new Promise(function (resolve, reject) {
      try {
        chrome.runtime.sendMessage(message, function (response) {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(response);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  function pad(n) { return n < 10 ? '0' + n : String(n); }

  function formatTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function stampNow() {
    var d = new Date();
    return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes());
  }

  function namePriority(source) {
    return NAME_PRIORITY[source] || 0;
  }

  function identityOf(record, i) {
    if (record.companyId) return 'id:' + record.companyId;
    if (record.company) return 'name:' + record.company;
    if (record.url) return 'url:' + record.url;
    return 'row:' + i;
  }

  function groupRecords(records) {
    var map = Object.create(null);
    var order = [];
    records.forEach(function (r, i) {
      if (!r) return;
      var key = identityOf(r, i);
      var c = map[key];
      if (!c) {
        c = map[key] = {
          key: key,
          name: '', nameSource: '', namePriority: 0,
          legalName: '', legalNameSource: '', legalNameStatus: '', legalNameReason: '', legalNameUpdatedAt: '',
          companyId: '',
          industry: '', industrySource: '', industryPriority: 0, industryScore: null, industryTier: '', industryKeyword: '',
          scale: '', stage: '', city: '', url: '',
          jobCount: null, jobCountSource: '', jobPriority: 0, jobCapturedAt: '',
          bossCount: null, jobs: [], jobSet: Object.create(null),
          jobTitlesUpdatedAt: '', jobTitlesComplete: false, jobTitlesIncompleteReason: '', jobTitlesCount: 0,
          demandScore: null, demandLevel: '未评分', structureScore: 0, strengthScore: 0, ratioScore: 0,
          rawEmploymentRatio: null, expansionScore: 0, industryMultiplier: 1, reasonText: '', capped: false, capReason: '',
          coverage: 0, matchedTitles: [], unknownTitles: [], coverageNote: '', headcount: 0,
          queries: [], recordCount: 0, lastAt: ''
        };
        order.push(key);
      }
      c.recordCount++;

      if (!c.companyId && r.companyId) c.companyId = r.companyId;
      if (r.company) {
        var p = namePriority(r.companyNameSource);
        if (!c.name || p > c.namePriority) {
          c.name = r.company;
          c.nameSource = r.companyNameSource || '';
          c.namePriority = p;
        }
      }

      // 工商企业名称：非空覆盖空，时间更新的覆盖旧的；品牌名不参与这段合并。
      if (r.legalName) {
        var legalStamp = String(r.legalNameUpdatedAt || r.capturedAt || '');
        if (!c.legalName || !c.legalNameUpdatedAt ||
            legalStamp >= String(c.legalNameUpdatedAt)) {
          c.legalName = r.legalName;
          c.legalNameSource = r.legalNameSource || '';
          c.legalNameUpdatedAt = legalStamp;
        }
        c.legalNameStatus = 'ok';
        c.legalNameReason = '';
      } else if (!c.legalName && r.legalNameStatus) {
        // 保留最近一次失败原因，便于在明细里看到“为什么没采到”。
        c.legalNameStatus = r.legalNameStatus;
        c.legalNameReason = r.legalNameReason || '';
      }

      ['scale', 'stage', 'city', 'url'].forEach(function (field) {
        if (!c[field] && r[field]) c[field] = r[field];
      });
      if (r.industry) {
        var industryPriority = INDUSTRY_PRIORITY[r.industrySource] || 0;
        if (!c.industry || industryPriority > c.industryPriority) {
          c.industry = r.industry;
          c.industrySource = r.industrySource || '';
          c.industryPriority = industryPriority;
        }
      }
      if (r.title && !c.jobSet[r.title]) {
        c.jobSet[r.title] = 1;
        c.jobs.push(r.title);
      }
      if (Array.isArray(r.jobTitles)) {
        r.jobTitles.forEach(function (title) {
          title = String(title || '').trim();
          if (title && !c.jobSet[title]) {
            c.jobSet[title] = 1;
            c.jobs.push(title);
          }
        });
      }
      if (r.jobTitlesUpdatedAt &&
          (!c.jobTitlesUpdatedAt || String(r.jobTitlesUpdatedAt) > String(c.jobTitlesUpdatedAt))) {
        c.jobTitlesUpdatedAt = r.jobTitlesUpdatedAt;
        c.jobTitlesComplete = r.jobTitlesComplete === true;
        c.jobTitlesIncompleteReason = r.jobTitlesIncompleteReason || '';
        c.jobTitlesCount = Array.isArray(r.jobTitles) ? r.jobTitles.length : 0;
      }
      if (r.bossCount !== null && r.bossCount !== undefined && !isNaN(r.bossCount)) {
        var bc = Math.round(r.bossCount);
        if (c.bossCount === null || bc > c.bossCount) c.bossCount = bc;
      }
      var source = r.jobCountSource === '公司详情页' || r.jobCountSource === '导入数据' ? r.jobCountSource : '';
      if (r.jobCount !== null && r.jobCount !== undefined && !isNaN(r.jobCount) && source) {
        var pri = source === '公司详情页' ? 4 : 3;
        var n = Math.round(r.jobCount);
        var take = pri > c.jobPriority;
        if (!take && pri === c.jobPriority) {
          take = !r.capturedAt || !c.jobCapturedAt || String(r.capturedAt) > String(c.jobCapturedAt);
        }
        if (take) {
          c.jobCount = n;
          c.jobCountSource = source;
          c.jobPriority = pri;
          c.jobCapturedAt = r.capturedAt || '';
        }
      }
      if (r.query && c.queries.indexOf(r.query) < 0) c.queries.push(r.query);
      if (r.capturedAt && r.capturedAt > c.lastAt) c.lastAt = r.capturedAt;
    });

    return order.map(function (key) {
      var c = map[key];
      if (c.jobCount === null) c.jobCountSource = '';
      c.nameUnknown = !c.name && !c.legalName;
      return c;
    }).sort(function (a, b) {
      var an = a.nameUnknown ? 1 : 0;
      var bn = b.nameUnknown ? 1 : 0;
      if (an !== bn) return an - bn;
      var ak = a.jobCount === null ? 1 : 0;
      var bk = b.jobCount === null ? 1 : 0;
      if (ak !== bk) return ak - bk;
      return (b.jobCount - a.jobCount) || String(a.name).localeCompare(String(b.name), 'zh');
    });
  }

  function applyScores() {
    companies.forEach(function (c) {
      if (!scorer) {
        c.demandScore = null;
        c.demandLevel = '未评分';
        c.structureScore = 0;
        c.strengthScore = 0;
        c.ratioScore = 0;
        c.expansionScore = 0;
        c.coverage = 0;
        c.matchedTitles = [];
        c.unknownTitles = [];
        c.coverageNote = '评分词典未加载';
        c.reasonText = '';
        c.capped = false;
        c.capReason = '';
        c.headcount = 0;
        c.industryScore = null;
        c.industryTier = '';
        c.industryKeyword = '';
        return;
      }
      var result = scorer.scoreCompany(c);
      c.demandScore = result.demandScore;
      c.demandLevel = result.demandLevel;
      c.structureScore = result.structureScore;
      c.strengthScore = result.strengthScore;
      c.ratioScore = result.ratioScore;
      c.rawEmploymentRatio = result.rawEmploymentRatio;
      c.expansionScore = result.expansionScore;
      c.industryMultiplier = result.industryMultiplier;
      c.reasonText = result.reasonText;
      c.capped = result.capped === true;
      c.capReason = result.capReason || '';
      c.industryScore = result.industryScore;
      c.industryTier = result.industryTier;
      c.industryKeyword = result.industryKeyword;
      c.industrySource = result.industrySource || c.industrySource;
      c.coverage = result.coverage;
      c.matchedTitles = result.matchedTitles;
      c.unknownTitles = result.unknownTitles;
      c.coverageNote = result.coverageNote;
      c.headcount = result.headcount;
    });
  }

  function fetchDictionary(name) {
    return fetch(chrome.runtime.getURL(name)).then(function (res) {
      if (!res.ok) throw new Error(name + ' HTTP ' + res.status);
      return res.json();
    });
  }

  function loadDictionary() {
    var jobUrl;
    try {
      jobUrl = chrome.runtime.getURL('job-dictionary.json');
    } catch (e) {
      scorer = null;
      industryScorer = null;
      return Promise.resolve();
    }
    var jobRequest = fetch(jobUrl).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
    var industryRequest;
    try {
      industryRequest = fetchDictionary('industry-dictionary.json').catch(function (err) {
        console.error('行业词典加载失败：' + err.message);
        return null;
      });
    } catch (e) {
      industryRequest = Promise.resolve(null);
    }
    return Promise.all([jobRequest, industryRequest]).then(function (results) {
      var jobDict = results[0];
      var industryDict = results[1];
      industryScorer = industryDict ? LeadScoring.createIndustryScorer(industryDict) : null;
      industryInfo = {
        version: industryScorer ? industryScorer.dictionaryVersion : '',
        count: industryScorer ? industryScorer.entryCount : 0
      };
      scorer = LeadScoring.createScorer(jobDict, { industryScorer: industryScorer });
      dictionaryInfo = { version: scorer.dictionaryVersion || '', count: scorer.entryCount || 0 };
    }).catch(function (err) {
      scorer = null;
      industryScorer = null;
      dictionaryInfo = { version: '', count: 0 };
      industryInfo = { version: '', count: 0 };
      console.error('评分词典加载失败：' + err.message);
    });
  }

  function pendingCount() {
    return companies.filter(function (c) { return c.jobCount === null || c.nameUnknown; }).length;
  }

  function renderStats() {
    var totalJobs = companies.reduce(function (sum, c) { return sum + (c.jobCount || 0); }, 0);
    var unknownJob = companies.filter(function (c) { return c.jobCount === null; }).length;
    var unknownName = companies.filter(function (c) { return c.nameUnknown; }).length;
    var knownCount = companies.filter(function (c) { return knownMatchOf(c); }).length;
    var high = companies.filter(function (c) { return c.demandLevel === '高'; }).length;
    var mid = companies.filter(function (c) { return c.demandLevel === '中'; }).length;
    var low = companies.filter(function (c) { return c.demandLevel === '低'; }).length;
    $('stats').innerHTML =
      '<div class="stat"><div class="label">已采集公司</div><div class="value">' + companies.length +
      '</div><div class="sub">' + (state.queries.length ? state.queries.length + ' 个搜索词' : '尚未记录搜索词') + '</div></div>' +
      '<div class="stat"><div class="label">岗位记录</div><div class="value">' + state.records.length +
      '</div><div class="sub">接口 + 页面双通道采集</div></div>' +
      '<div class="stat"><div class="label">在招岗位合计</div><div class="value">' + totalJobs +
      '</div><div class="sub">仅公司详情页口径</div></div>' +
      '<div class="stat"><div class="label">待核实公司</div><div class="value" style="color:#b54708">' + pendingCount() +
      '</div><div class="sub">岗位未获取 ' + unknownJob + ' · 名称未识别 ' + unknownName + '</div></div>' +
      '<div class="stat"><div class="label">已存在（历史库）</div><div class="value" style="color:#9a3412">' + knownCount +
      '</div><div class="sub">已知库 ' + knownMembers() + ' 条 · 导出默认排除</div></div>' +
      '<div class="stat"><div class="label">需求分布</div><div class="value" style="font-size:18px;margin-top:8px">' +
      '高 ' + high + ' · 中 ' + mid + ' · 低 ' + low +
      '</div><div class="sub">岗位词典 ' + esc(dictionaryInfo.version || '未加载') + ' · ' + dictionaryInfo.count +
      ' 条 · 行业词典 ' + industryInfo.count + ' 条</div></div>' +
      '<div class="stat"><div class="label">最近更新</div><div class="value" style="font-size:18px;margin-top:8px">' +
      esc(formatTime(state.updatedAt)) + '</div><div class="sub">数据只在本机</div></div>';

    var notice = $('notice');
    var parts = [];
    if (unknownName > 0) {
      parts.push('<b>' + unknownName + ' 家公司的名称未识别。</b>公司名只取公司页顶部标题或接口公司字段，' +
        '不会用网页标题、产品介绍兜底；请打开对应公司页停留几秒后重新采集。');
    }
    if (unknownJob > 0) {
      parts.push('<b>' + unknownJob + ' 家公司的岗位总数还未获取。</b>打开公司详情页后会自动读取顶部「在招职位」总数（不是旁边的「位BOSS」）。');
    }
    if (state.legacyRecordCount > 0) {
      parts.push('<b>' + state.legacyRecordCount + ' 条旧版记录没有公司ID</b>，可能重复或名称有误，也可能被拆成多家公司。' +
        '建议先导出诊断留档，再点右侧按钮清理后重采。' +
        '<button class="btn danger notice-btn" id="clear-legacy" type="button">清理旧版记录</button>');
    }
    if (parts.length) {
      notice.hidden = false;
      notice.innerHTML = parts.join('<br>');
      var legacyBtn = $('clear-legacy');
      if (legacyBtn) legacyBtn.addEventListener('click', clearLegacy);
    } else {
      notice.hidden = true;
      notice.innerHTML = '';
    }
  }

  function nameCell(c) {
    var primary = c.legalName || c.name;
    var knownBadge = c.knownKind
      ? '<span class="tag known" title="命中历史库：' + esc(knownLabel(c.knownKind)) + '">已存在</span> '
      : '';
    if (!primary) {
      return knownBadge + '<span style="color:#b54708">待核实（未识别公司名）</span>' +
        '<div class="sub">' + (c.companyId ? '公司ID ' + esc(c.companyId) : '无公司ID') + '</div>';
    }
    var sub = [];
    if (c.knownKind) sub.push('历史库命中：' + knownLabel(c.knownKind));
    if (c.legalName) {
      sub.push('工商名称');
      if (c.name && c.name !== c.legalName) sub.push('品牌名 ' + esc(c.name));
    }
    sub.push(c.recordCount + ' 条记录');
    if (c.companyId) sub.push('ID ' + esc(c.companyId));
    // title 属性保证被表格宽度截断时也能悬停查看完整名称。
    return knownBadge + '<span title="' + esc(primary) + '">' + esc(primary) + '</span>' +
      '<div class="sub">' + sub.join(' · ') + '</div>';
  }

  function scoreCell(c) {
    if (c.demandScore === null || c.demandScore === undefined) {
      return '<span class="muted">—</span><div class="sub">未评分</div>';
    }
    var color = c.demandLevel === '高' ? '#067647' : c.demandLevel === '中' ? '#b54708' : '#667085';
    return '<b style="color:' + color + '">' + c.demandScore + '</b>' +
      '<div class="sub">' + esc(c.demandLevel) + ' · 覆盖 ' + Math.round((c.coverage || 0) * 100) + '%</div>';
  }

  function scoreDetailHTML(c) {
    if (c.demandScore === null || c.demandScore === undefined) {
      return '<div style="grid-column:1/-1"><div class="detail-label">需求分</div>' +
        '<div class="muted">未评分：' + esc(c.coverageNote || '暂无岗位清单') + '</div></div>';
    }
    var matched = (c.matchedTitles || []).map(function (item) {
      return '<span class="chip">' + esc(item.title) + ' · ' + item.score + '</span>';
    }).join('') || '<span class="muted">无命中岗位</span>';
    var unknown = (c.unknownTitles || []).map(function (title) {
      return '<span class="chip">' + esc(title) + '</span>';
    }).join('') || '<span class="muted">无未命中岗位</span>';
    var note = c.coverageNote
      ? '<span style="color:#b54708"> · ' + esc(c.coverageNote) + '</span>'
      : '';
    var capTag = c.capped
      ? '<span style="color:#b42318;font-weight:600"> · ' + esc(c.capReason || '招聘规模过小，已封顶') + '</span>'
      : '';
    var industryLabel = (c.industryScore === null || c.industryScore === undefined ? '—' : Number(c.industryScore).toFixed(2));
    var multiplier = (c.industryMultiplier === null || c.industryMultiplier === undefined)
      ? '—' : '×' + Number(c.industryMultiplier).toFixed(2);
    return '<div style="grid-column:1/-1"><div class="detail-label">需求分</div><div class="muted">' +
      '<b style="font-size:18px;color:' + (c.demandLevel === '高' ? '#067647' : c.demandLevel === '中' ? '#b54708' : '#667085') + '">' +
      c.demandScore + '</b> · ' + esc(c.demandLevel) +
      ' · 结构分S ' + Number(c.structureScore || 0).toFixed(2) +
      ' · 招聘强度A ' + Number(c.strengthScore || 0).toFixed(2) +
      ' · 扩张比R ' + Number(c.ratioScore || 0).toFixed(2) +
      ' · 扩张分E ' + Number(c.expansionScore || 0).toFixed(2) +
      ' · 行业分I ' + industryLabel + '（' + multiplier + '）' +
      ' · 覆盖率 ' + Math.round((c.coverage || 0) * 100) + '%' + note + capTag + '</div>' +
      '<div class="sub">需求分 = round(100 × (0.55×S + 0.45×E) × (0.9 + 0.2×I))；E = 0.5×A + 0.5×R</div>' +
      '<div class="sub" style="color:#b54708">原因：' + esc(c.reasonText || '—') + '</div></div>' +
      '<div style="grid-column:1/-1"><div class="detail-label">命中岗位（' + (c.matchedTitles || []).length + '）</div>' +
      '<div class="chips">' + matched + '</div></div>' +
      '<div style="grid-column:1/-1"><div class="detail-label">未命中岗位（' + (c.unknownTitles || []).length + '）</div>' +
      '<div class="chips">' + unknown + '</div></div>';
  }

  function detailHTML(c) {
    var chips = c.jobs.length
      ? c.jobs.map(function (title) { return '<span class="chip">' + esc(title) + '</span>'; }).join('')
      : '<span class="muted">未采集到具体岗位名（仅记录岗位总数）</span>';
    var sourceText = c.jobCount === null
      ? '未获取，打开公司详情页后自动补采'
      : c.jobCountSource + (c.jobCountSource === '公司详情页' ? '「在招职位」总数，可信' : '');
    return '<div class="detail-grid">' +
      '<div><div class="detail-label">采集到的岗位（' + c.jobs.length + '）</div><div class="chips">' + chips + '</div></div>' +
      '<div><div class="detail-label">岗位清单完整性</div><div class="muted">' +
      (!c.jobTitlesUpdatedAt ? '未做全量抓取' :
        (c.jobTitlesComplete ? '完整（' + c.jobTitlesCount + ' 个）' :
          '未取全：' + esc(c.jobTitlesIncompleteReason || '未知原因'))) +
      '</div></div>' +
      '<div><div class="detail-label">岗位数 / 来源</div><div class="muted">' +
      (c.jobCount === null ? '待核实' : c.jobCount + ' 个') + ' · ' + esc(sourceText) + '</div></div>' +
      '<div><div class="detail-label">在招 BOSS（招聘者人数）</div><div class="muted">' +
      (c.bossCount === null ? '未采集' : c.bossCount + ' 人') + '，不作为岗位数</div></div>' +
      '<div><div class="detail-label">行业 / 行业分 / 来源</div><div class="muted">' +
      esc(c.industry || c.industryKeyword || '未知') + ' · ' +
      (c.industryScore === null || c.industryScore === undefined ? '—'
        : Number(c.industryScore).toFixed(2) + '（' + esc(c.industryTier || '') + '）') +
      ' · ' + esc(c.industrySource || '未推断') + '</div></div>' +
      '<div><div class="detail-label">工商名称（企业名称）</div><div class="muted">' +
      (c.legalName
        ? esc(c.legalName) + ' · ' + esc(c.legalNameSource || '工商信息')
        : '未采集（' + esc(c.legalNameReason || '未找到企业名称标签') + '），暂用品牌名显示') + '</div></div>' +
      '<div><div class="detail-label">品牌名 / 来源</div><div class="muted">' +
      (c.nameUnknown ? '未识别（留空待核实）' : esc(c.name) + ' · ' + esc(c.nameSource || '未标注')) + '</div></div>' +
      '<div><div class="detail-label">公司ID（去重依据）</div><div class="muted">' +
      (c.companyId ? esc(c.companyId) : '未获取，暂按公司名去重') + '</div></div>' +
      '<div><div class="detail-label">来源搜索词</div><div class="muted">' + esc(c.queries.join('、') || '—') + '</div></div>' +
      '<div><div class="detail-label">最近采集时间</div><div class="muted">' + esc(formatTime(c.lastAt)) +
      '<br>共 ' + c.recordCount + ' 条记录</div></div>' +
      scoreDetailHTML(c) +
      '</div>';
  }

  function renderTable() {
    var wrap = $('table-wrap');
    var kw = keyword.trim().toLowerCase();

    var list = companies.filter(function (c) {
      if (!kw) return true;
      return (c.legalName + ' ' + c.name + ' ' + c.industry + ' ' + c.city + ' ' + c.companyId + ' ' + c.jobs.join(' ')).toLowerCase().indexOf(kw) >= 0;
    });
    if (sortKey) {
      list = list.slice().sort(function (a, b) {
        var av = a[sortKey];
        var bv = b[sortKey];
        if (sortKey === 'demandScore') {
          if (av === null || av === undefined) av = -1;
          if (bv === null || bv === undefined) bv = -1;
        }
        if (av === bv) return 0;
        return (av < bv ? -1 : 1) * sortDir;
      });
    }

    $('table-meta').textContent = companies.length
      ? '共 ' + companies.length + ' 家公司' + (kw ? '，匹配 ' + list.length + ' 家' : '') + '，点击任意一行查看岗位明细'
      : '等待采集';

    if (!companies.length) {
      wrap.innerHTML = '<div class="empty"><b>还没有采集到数据</b>' +
        '<p>1. 打开并登录 Boss 直聘，搜索你关心的岗位关键词；</p>' +
        '<p>2. 正常翻页，点开公司详情页看一眼；</p>' +
        '<p>3. 扩展徽标数字开始增长后，回到这里刷新即可查看。</p>' +
        '<button class="btn primary" id="empty-open" type="button">打开 Boss 直聘</button></div>';
      var emptyBtn = $('empty-open');
      if (emptyBtn) emptyBtn.addEventListener('click', openBoss);
      return;
    }

    if (!list.length) {
      wrap.innerHTML = '<div class="empty"><b>没有匹配的公司</b><p>换个关键词试试。</p></div>';
      return;
    }

    var rows = list.map(function (c, i) {
      var jobCell = c.jobCount === null
        ? '<span style="color:#b54708">待核实</span><div class="sub">未抓取公司页</div>'
        : c.jobCount + '<div class="sub">' + esc(c.jobCountSource || '') + '</div>';
      var preview = c.jobs.slice(0, 3).join('、') || '—';
      if (c.jobs.length > 3) preview += ' 等' + c.jobs.length + '个';
      return '<tr class="row" data-idx="' + i + '">' +
        '<td class="name">' + nameCell(c) + '</td>' +
        '<td class="num">' + scoreCell(c) + '</td>' +
        '<td><span class="tag">' + esc(c.industry || c.industryKeyword || '未知') + '</span></td>' +
        '<td>' + esc(c.scale || '未知') + '</td>' +
        '<td class="num">' + jobCell + '</td>' +
        '<td class="num">' + (c.bossCount === null ? '—' : c.bossCount + '<div class="sub">人</div>') + '</td>' +
        '<td class="num">' + c.jobs.length + '</td>' +
        '<td>' + esc(c.city || '—') + '</td>' +
        '<td class="jobs">' + esc(preview) + '</td>' +
        '<td>' + (c.url ? '<a class="link" href="' + esc(c.url) + '" target="_blank" rel="noreferrer">打开</a>' : '<span class="muted">—</span>') + '</td>' +
        '</tr>' +
        '<tr class="detail" hidden><td colspan="10">' + detailHTML(c) + '</td></tr>';
    }).join('');

    var scoreTitle = '需求分' + (sortKey === 'demandScore' ? (sortDir > 0 ? ' ↑' : ' ↓') : ' ⇅');
    wrap.innerHTML = '<table><thead><tr>' +
      '<th>公司名称</th><th class="sortable" data-sort="demandScore">' + scoreTitle + '</th>' +
      '<th>行业</th><th>公司规模</th><th>在招岗位</th><th>在招BOSS</th>' +
      '<th>已采岗位</th><th>城市</th><th>岗位示例</th><th>链接</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function renderAll() {
    companies = groupRecords(state.records);
    markKnown(companies);
    applyScores();
    renderStats();
    renderTable();
    renderBatchMeta();
    renderKnownMeta();
  }

  function loadState(showToast) {
    send({ type: 'getState' }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '读取失败');
      state = res.state || { records: [], queries: [], updatedAt: null };
      renderAll();
      if (showToast) toast('已刷新，共 ' + companies.length + ' 家公司');
    }).catch(function (err) {
      toast('读取数据失败：' + err.message);
      renderAll();
    });
  }

  function openBoss() {
    var url = 'https://www.zhipin.com/';
    try {
      chrome.tabs.create({ url: url });
    } catch (e) {
      window.open(url, '_blank');
    }
  }

  function downloadJson(payload, filename) {
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1500);
  }

  function downloadText(text, filename, mime) {
    var blob = new Blob(['\ufeff' + text], { type: mime || 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1500);
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1500);
  }

  function csvCell(value) {
    var s = String(value === null || value === undefined ? '' : value);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function unknownTitleSummary() {
    var map = Object.create(null);
    companies.forEach(function (c) {
      (c.unknownTitles || []).forEach(function (title) {
        var key = String(title || '').trim();
        if (!key) return;
        if (!map[key]) map[key] = { title: key, count: 0, companies: Object.create(null) };
        map[key].count++;
        if (c.name) map[key].companies[c.name] = 1;
      });
    });
    return Object.keys(map).map(function (key) {
      var item = map[key];
      return { title: item.title, count: item.count, companies: Object.keys(item.companies) };
    }).sort(function (a, b) {
      return (b.count - a.count) || String(a.title).localeCompare(String(b.title), 'zh');
    });
  }

  function exportUnknownTitles() {
    send({ type: 'getState' }).then(function (res) {
      if (res && res.ok) state = res.state;
      companies = groupRecords(state.records);
      applyScores();
      var rows = unknownTitleSummary();
      if (!rows.length) {
        toast('没有未命中词典的岗位');
        return;
      }
      var lines = ['岗位名称,出现次数,所属公司'];
      rows.forEach(function (item) {
        lines.push([csvCell(item.title), item.count, csvCell(item.companies.join('；'))].join(','));
      });
      downloadText(lines.join('\r\n'), 'unknown-job-titles-' + stampNow() + '.csv');
      toast('已导出 ' + rows.length + ' 个未命中岗位，可回填 job-dictionary.json');
    }).catch(function (err) {
      toast('导出未命中岗位失败：' + err.message);
    });
  }

  function exportJSON() {
    send({ type: 'getState' }).then(function (res) {
      if (res && res.ok) state = res.state;
      if (!state.records.length) {
        toast('还没有数据可导出');
        return;
      }
      companies = groupRecords(state.records);
      markKnown(companies);
      applyScores();
      var picked = splitKnown(companies);
      renderKnownMeta();
      if (!picked.list.length) {
        toast('没有新公司可导出（已排除 ' + picked.excluded + ' 家已存在公司，可勾选「包含已存在」）');
        return;
      }
      var keep = Object.create(null);
      picked.list.forEach(function (c) { keep[c.key] = 1; });
      var scoreMap = Object.create(null);
      companies.forEach(function (c) { scoreMap[c.key] = c; });
      var scoredRecords = state.records.map(function (r, i) {
        var copy = {};
        Object.keys(r || {}).forEach(function (k) { copy[k] = r[k]; });
        var c = r ? scoreMap[identityOf(r, i)] : null;
        if (c) {
          copy.demandScore = c.demandScore;
          copy.demandLevel = c.demandLevel;
          copy.structureScore = c.structureScore;
          copy.strengthScore = c.strengthScore;
          copy.ratioScore = c.ratioScore;
          copy.rawEmploymentRatio = c.rawEmploymentRatio;
          copy.expansionScore = c.expansionScore;
          copy.industryScore = c.industryScore;
          copy.industryMultiplier = c.industryMultiplier;
          copy.industryTier = c.industryTier;
          copy.industrySource = c.industrySource;
          copy.industryKeyword = c.industryKeyword;
          copy.capped = c.capped === true;
          copy.capReason = c.capReason || '';
          copy.reasonText = c.reasonText || '';
          copy.coverage = c.coverage;
          copy.matchedTitles = c.matchedTitles;
          copy.unknownTitles = c.unknownTitles;
          copy.coverageNote = c.coverageNote;
        }
        return copy;
      }).filter(function (copy, i) {
        var rec = state.records[i];
        return !!rec && keep[identityOf(rec, i)] === 1;
      });
      var payload = {
        schemaVersion: 3,
        source: 'boss-sniffer',
        version: '1.2',
        exportedAt: new Date().toISOString(),
        scoring: {
          dictionaryVersion: dictionaryInfo.version,
          dictionaryEntries: dictionaryInfo.count,
          industryDictionaryVersion: industryInfo.version,
          industryDictionaryEntries: industryInfo.count,
          weights: scorer ? scorer.config : null,
          rule: 'S=命中岗位分均值；A=min(1,log2(1+jobCount)/6)；R=min(1,jobCount/估算人数/0.1)；E=0.5A+0.5R；I=行业分(0~1)；需求分=round(100×(0.55S+0.45E)×(0.9+0.2I))；jobCount≤2 或 jobCount<10 且在招/人数<1% 时封顶35'
        },
        queries: state.queries,
        records: scoredRecords
      };
      downloadJson(payload, 'boss-leads-' + stampNow() + '.json');
      toast('已导出 ' + picked.list.length + ' 家新公司' +
        (picked.excluded ? '，已排除 ' + picked.excluded + ' 家已存在公司' : '') +
        '；已保存，可用 Excel / CSV 打开');
    }).catch(function (err) {
      toast('导出失败：' + err.message);
    });
  }

  var EXPORT_HEADERS = [
    '公司名称', '工商名称', '城市', '公司规模', '在招岗位数',
    '需求分', '需求等级', '行业', '岗位清单', '已采岗位数', '在招BOSS',
    '公司ID', '链接', '来源搜索词', '最近采集时间'
  ];

  // 导出前重新读一次存储，避免面板内存数据落后于后台。
  function refreshCompanies() {
    return send({ type: 'getState' }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '读取数据失败');
      state = res.state || state;
      companies = groupRecords(state.records);
      markKnown(companies);
      applyScores();
    });
  }

  function exportRowValues(c) {
    return [
      c.legalName || c.name || '待核实',
      c.legalName || '',
      c.city || '',
      c.scale || '',
      c.jobCount === null || c.jobCount === undefined ? '' : c.jobCount,
      c.demandScore === null || c.demandScore === undefined ? '' : c.demandScore,
      c.demandLevel || '',
      c.industry || c.industryKeyword || '',
      c.jobs.join('、'),
      c.jobs.length,
      c.bossCount === null || c.bossCount === undefined ? '' : c.bossCount,
      c.companyId || '',
      c.url || '',
      c.queries.join('、'),
      c.lastAt ? formatTime(c.lastAt) : ''
    ];
  }

  function exportXlsx() {
    refreshCompanies().then(function () {
      if (!companies.length) {
        toast('还没有数据可导出');
        return;
      }
      if (!window.LeadXlsx) throw new Error('Excel 导出模块未加载');
      var picked = splitKnown(companies);
      renderKnownMeta();
      if (!picked.list.length) {
        toast('没有新公司可导出（已排除 ' + picked.excluded + ' 家已存在公司，可勾选「包含已存在」）');
        return;
      }
      var rows = [EXPORT_HEADERS].concat(picked.list.map(exportRowValues));
      var bytes = window.LeadXlsx.write(rows, '公司线索');
      downloadBlob(new Blob([bytes], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      }), 'boss-leads-' + stampNow() + '.xlsx');
      toast('已导出 Excel（' + picked.list.length + ' 家新公司）' +
        (picked.excluded ? '，已排除 ' + picked.excluded + ' 家已存在' : ''));
    }).catch(function (err) {
      toast('导出 Excel 失败：' + err.message);
    });
  }

  // CSV 作为备份格式保留：UTF-8 BOM，Excel 双击可直接打开。
  function exportCsv() {
    refreshCompanies().then(function () {
      if (!companies.length) {
        toast('还没有数据可导出');
        return;
      }
      var picked = splitKnown(companies);
      renderKnownMeta();
      if (!picked.list.length) {
        toast('没有新公司可导出（已排除 ' + picked.excluded + ' 家已存在公司，可勾选「包含已存在」）');
        return;
      }
      var rows = [EXPORT_HEADERS].concat(picked.list.map(exportRowValues));
      var lines = rows.map(function (row) {
        return row.map(csvCell).join(',');
      });
      downloadText(lines.join('\r\n'), 'boss-leads-' + stampNow() + '.csv');
      toast('已导出 CSV（' + picked.list.length + ' 家新公司）' +
        (picked.excluded ? '，已排除 ' + picked.excluded + ' 家已存在' : ''));
    }).catch(function (err) {
      toast('导出 CSV 失败：' + err.message);
    });
  }

  function projectRecord(r) {
    return {
      company: r.company || '',
      companyNameSource: r.companyNameSource || '',
      companyNameRejected: !!r.companyNameRejected,
      companyId: r.companyId || '',
      companyIdSource: r.companyIdSource || '',
      title: r.title || '',
      industry: r.industry || '',
      industrySource: r.industrySource || '',
      scale: r.scale || '',
      city: r.city || '',
      url: r.url || '',
      jobCount: r.jobCount === undefined ? null : r.jobCount,
      jobCountSource: r.jobCountSource || '',
      bossCount: r.bossCount === undefined ? null : r.bossCount,
      jobTitles: Array.isArray(r.jobTitles) ? r.jobTitles : [],
      jobTitlesUpdatedAt: r.jobTitlesUpdatedAt || '',
      jobTitlesComplete: r.jobTitlesComplete === true,
      jobTitlesIncompleteReason: r.jobTitlesIncompleteReason || '',
      via: r.via || '',
      capturedAt: r.capturedAt || ''
    };
  }

  // 采集诊断：把每个页面识别到的原始候选名字/ID/URL 原样导出，便于定位下一次的问题。
  function exportDiagnostics() {
    send({ type: 'getDiagnostics' }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '读取诊断失败');
      var payload = {
        schemaVersion: 3,
        source: 'boss-sniffer-diagnostics',
        extensionVersion: '1.2',
        exportedAt: new Date().toISOString(),
        hint: 'diagnostics 里是每次页面扫描识别到的候选字段（来源、选择器、原值、是否采纳、拒绝原因）；records 是最近 200 条原始采集记录。',
        counts: {
          records: state.records.length,
          diagnostics: (res.diagnostics || []).length,
          legacyRecords: state.legacyRecordCount || 0
        },
        queries: res.queries || [],
        diagnostics: res.diagnostics || [],
        records: (res.records || []).map(projectRecord)
      };
      downloadJson(payload, 'boss-sniffer-diagnostics-' + stampNow() + '.json');
      toast('已导出采集诊断（' + payload.counts.diagnostics + ' 条页面诊断）');
    }).catch(function (err) {
      toast('导出诊断失败：' + err.message);
    });
  }

  function clearLegacy() {
    if (!window.confirm('将删除所有没有公司ID 的旧版记录（通常来自旧版扩展，公司名/去重可能已出错）。\n建议先导出诊断或 JSON 留档。继续？')) return;
    send({ type: 'clearLegacy' }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '清理失败');
      toast('已清理旧版记录，剩余 ' + res.records + ' 条');
      loadState(false);
    }).catch(function (err) {
      toast('清理失败：' + err.message);
    });
  }

  function clearAll() {
    if (!state.records.length) {
      toast('当前没有数据');
      return;
    }
    if (!window.confirm('确定清空本机已采集的 ' + state.records.length + ' 条记录？\n建议先导出 JSON。')) return;
    send({ type: 'clear' }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '清空失败');
      state = { records: [], queries: [], updatedAt: null };
      renderAll();
      toast('已清空采集数据');
    }).catch(function (err) {
      toast('清空失败：' + err.message);
    });
  }

  function withFromTopCard(url) {
    if (!url) return url;
    if (/[?&]from=/.test(url)) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'from=top-card';
  }

  function urlCompanyId(href) {
    var s = String(href || '').replace(/%7E/gi, '~');
    var m = s.match(/\/gongsi\/(?:job\/)?([A-Za-z0-9_~-]+?)(?:\.html)?(?:[?#]|$)/);
    return m ? m[1] : '';
  }

  // 招聘职位子页已经包含公司名/规模/在招人数/行业和岗位清单，默认只导航这一页。
  function batchJobUrl(item) {
    return 'https://www.zhipin.com/gongsi/job/' + item.companyId + '.html?from=top-card';
  }

  // 仅在子页缺头部字段时补开一次公司主页。
  function batchMainUrl(item) {
    var original = item.url && /\/gongsi\/[A-Za-z0-9_~-]+\.html/.test(item.url) ? item.url : '';
    return withFromTopCard(original || ('https://www.zhipin.com/gongsi/' + item.companyId + '.html'));
  }

  function createBatchTab(slot, url, callback) {
    try {
      chrome.tabs.create({ url: url, active: false }, function (tab) {
        if (chrome.runtime.lastError || !tab) {
          var err = new Error('无法创建后台标签页');
          if (slot > 0) err.retrySerial = true;
          return callback(err);
        }
        batchTabs[slot] = tab.id;
        callback();
      });
    } catch (e) {
      if (slot > 0) e.retrySerial = true;
      callback(e);
    }
  }

  function navigateBatch(item, callback) {
    var slot = item.slot || 0;
    // 只补工商名称的任务直接开公司主页，避免重复抓岗位清单。
    var isMain = item.legalOnly === true;
    var url = isMain ? batchMainUrl(item) : batchJobUrl(item);
    function ready() {
      // 等标签页真正落到目标页面，避免旧页面脚本先应答。
      waitForTabUrl(slot, function (u) {
        if (urlCompanyId(u) !== item.companyId) return false;
        return isMain ? u.indexOf('/gongsi/job/') < 0 : u.indexOf('/gongsi/job/') >= 0;
      }, callback);
    }
    if (!batchTabs[slot]) {
      return createBatchTab(slot, url, function (err) {
        if (err) return callback(err);
        ready();
      });
    }
    try {
      chrome.tabs.update(batchTabs[slot], { url: url, active: false }, function (tab) {
        if (chrome.runtime.lastError || !tab) {
          batchTabs[slot] = null;
          createBatchTab(slot, url, function (err) {
            if (err) return callback(err);
            ready();
          });
        } else {
          ready();
        }
      });
    } catch (e) {
      batchTabs[slot] = null;
      createBatchTab(slot, url, function (err) {
        if (err) return callback(err);
        ready();
      });
    }
  }

  function closeBatchTabs() {
    for (var i = 0; i < batchTabs.length; i++) {
      if (batchTabs[i] !== null && batchTabs[i] !== undefined) {
        try { chrome.tabs.remove(batchTabs[i]); } catch (e) {}
        batchTabs[i] = null;
      }
    }
  }

  function paceLib() {
    return typeof LeadPace !== 'undefined' ? LeadPace : null;
  }

  function storageRead(keys) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.get(keys, function (values) { resolve(values || {}); });
      } catch (e) {
        resolve({});
      }
    });
  }

  function storageWrite(values) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.set(values, function () { resolve(); });
      } catch (e) {
        resolve();
      }
    });
  }

  function persistOps() {
    var P = paceLib();
    if (!P) return Promise.resolve();
    batchOps = P.normalizeOps(batchOps);
    var payload = {};
    payload[P.CONFIG.opsKey] = batchOps;
    return storageWrite(payload);
  }

  /* ---------------- 已知公司库（跨天查重） ---------------- */

  function knownModule() {
    return typeof LeadKnown !== 'undefined' ? LeadKnown : null;
  }

  function rebuildKnownMatcher() {
    var K = knownModule();
    knownMatcher = K ? K.createMatcher(knownLib) : null;
  }

  function knownMatchOf(company) {
    if (!knownMatcher || !company) return '';
    return knownMatcher.match(company);
  }

  function knownMembers() {
    var K = knownModule();
    return K ? K.memberCount(knownLib) : 0;
  }

  function knownLabel(kind) {
    if (kind === 'id') return '公司ID';
    if (kind === 'legalName') return '工商名称';
    if (kind === 'name') return '品牌名';
    return '';
  }

  function markKnown(list) {
    (list || []).forEach(function (c) {
      c.knownKind = knownMatchOf(c);
    });
  }

  function loadKnown() {
    return storageRead([KNOWN_KEY]).then(function (values) {
      var K = knownModule();
      knownLib = K ? K.fromStorage(values[KNOWN_KEY])
        : { version: 1, ids: [], names: [], updatedAt: '' };
      rebuildKnownMatcher();
      renderKnownMeta();
    });
  }

  function persistKnown() {
    var payload = {};
    payload[KNOWN_KEY] = knownLib;
    return storageWrite(payload);
  }

  function renderKnownMeta() {
    var el = $('known-meta');
    if (!el) return;
    var K = knownModule();
    var members = knownMembers();
    var parts = [];
    parts.push('已知库 <b>' + (K ? K.formatCount(members) : members) + '</b> 条（公司ID ' +
      (knownLib.ids ? knownLib.ids.length : 0) + ' · 名称 ' + (knownLib.names ? knownLib.names.length : 0) + '）');
    if (knownImportStats.at) {
      parts.push('本次导入 ' + knownImportStats.files + ' 个文件，新增 ID ' + knownImportStats.addedIds +
        ' / 名称 ' + knownImportStats.addedNames);
    }
    if (batchKnownSkipped) parts.push('待抓队列已跳过 <b>' + batchKnownSkipped + '</b> 家');
    if (lastExportExcluded) parts.push('上次导出排除 <b>' + lastExportExcluded + '</b> 家已存在公司');
    if (knownLib.updatedAt) parts.push('更新于 ' + esc(formatTime(knownLib.updatedAt)));
    if (members > KNOWN_WARN_MEMBERS || (K && K.storageBytes(knownLib) > KNOWN_WARN_BYTES)) {
      parts.push('<b style="color:#b42318">已知库偏大，查重会变慢，建议分批导入或清理旧数据</b>');
    }
    if (!members) parts.push('尚未导入历史公司，点右上「导入历史公司」选择之前导出的 xlsx / csv');
    el.innerHTML = parts.join(' · ');
  }

  function openKnownPicker() {
    var input = $('known-file');
    if (input) input.click();
  }

  function readKnownFile(file) {
    var name = String(file && file.name || '').toLowerCase();
    if (/\.csv$/.test(name)) {
      return file.text().then(function (text) {
        return LeadXlsxReader.readRowsFromCsv(text);
      }).then(function (rows) {
        return [rows];
      });
    }
    if (/\.xlsx$/.test(name)) {
      return file.arrayBuffer().then(function (buffer) {
        return LeadXlsxReader.readSheets(buffer).then(function (sheets) {
          return sheets.map(function (sheet) { return sheet.rows; });
        });
      });
    }
    return Promise.reject(new Error('仅支持 .xlsx / .csv'));
  }

  function importKnownFiles(files) {
    var K = knownModule();
    if (!K) {
      toast('查重模块未加载，请刷新面板');
      return;
    }
    if (typeof LeadXlsxReader === 'undefined') {
      toast('Excel 读取模块未加载，请刷新面板');
      return;
    }
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    toast('正在导入 ' + list.length + ' 个文件…');
    var entries = [];
    var errors = [];
    var chain = Promise.resolve();
    list.forEach(function (file) {
      chain = chain.then(function () {
        return readKnownFile(file).then(function (rowSets) {
          var got = 0;
          var lastError = null;
          rowSets.forEach(function (rows) {
            try {
              var parsed = K.entriesFromRows(rows);
              entries = entries.concat(parsed.entries);
              got += parsed.entries.length;
            } catch (e) {
              lastError = e;
            }
          });
          if (!got && lastError) throw lastError;
        }).catch(function (err) {
          errors.push((file.name || '文件') + '：' + (err && err.message || err));
        });
      });
    });
    chain.then(function () {
      if (!entries.length) {
        throw new Error(errors.length ? errors[0] : '文件里没有可用的公司数据');
      }
      var result = K.addEntries(knownLib, entries);
      knownLib = result.lib;
      rebuildKnownMatcher();
      knownImportStats = {
        files: list.length - errors.length,
        addedIds: result.addedIds,
        addedNames: result.addedNames,
        addedRows: result.addedRows,
        totalRows: result.totalRows,
        at: new Date().toISOString()
      };
      batchKnownSkipped = 0;
      lastExportExcluded = 0;
      return persistKnown().then(function () {
        renderAll();
        var message = '导入完成：新增 ID ' + result.addedIds + ' / 名称 ' + result.addedNames +
          '（涉及 ' + result.addedRows + ' 行），已知库共 ' + knownMembers() + ' 条';
        if (errors.length) message += '；' + errors.length + ' 个文件失败';
        toast(message);
      });
    }).catch(function (err) {
      var text = err && err.message || String(err);
      if (errors.length > 1) text += '（另 ' + (errors.length - 1) + ' 个文件失败）';
      toast('导入失败：' + text);
    });
  }

  function clearKnown() {
    var members = knownMembers();
    if (!members) {
      toast('已知库本来就是空的');
      return;
    }
    if (!window.confirm('确定清空已知公司库（' + members + ' 条）？\n清空后历史公司会被重新当成新公司抓取。')) return;
    var K = knownModule();
    knownLib = K ? K.emptyLibrary() : { version: 1, ids: [], names: [], updatedAt: '' };
    knownImportStats = { files: 0, addedIds: 0, addedNames: 0, addedRows: 0, totalRows: 0, at: '' };
    batchKnownSkipped = 0;
    lastExportExcluded = 0;
    rebuildKnownMatcher();
    persistKnown().then(function () {
      renderAll();
      toast('已清空已知公司库');
    });
  }

  function includeKnownInExport() {
    var el = $('export-include-known');
    return !!(el && el.checked);
  }

  // 导出过滤：默认只留新公司。
  function splitKnown(list) {
    if (includeKnownInExport()) {
      lastExportExcluded = 0;
      return { list: list.slice(), excluded: 0 };
    }
    var out = [];
    var excluded = 0;
    list.forEach(function (c) {
      if (knownMatchOf(c)) excluded++;
      else out.push(c);
    });
    lastExportExcluded = excluded;
    return { list: out, excluded: excluded };
  }

  function readQuota() {
    var el = $('batch-quota');
    var n = el ? Math.round(Number(el.value)) : batchPrefs.quota;
    if (!isFinite(n) || n < 1) n = 1;
    if (n > 300) n = 300;
    return n;
  }

  function loadBatchPrefs() {
    var P = paceLib();
    return storageRead([P.CONFIG.settingsKey, P.CONFIG.opsKey]).then(function (values) {
      var saved = values[P.CONFIG.settingsKey] || {};
      var quota = Math.round(Number(saved.quota));
      batchPrefs.quota = isFinite(quota) && quota > 0 ? Math.min(300, quota) : P.CONFIG.quota;
      batchPrefs.parallel = saved.parallel === true;
      batchOps = P.normalizeOps(values[P.CONFIG.opsKey]);
      var quotaEl = $('batch-quota');
      if (quotaEl) quotaEl.value = String(batchPrefs.quota);
      var parallelEl = $('batch-parallel');
      if (parallelEl) parallelEl.checked = batchPrefs.parallel;
      // 跨天重置后立刻落盘，避免旧日期残留。
      return persistOps();
    });
  }

  function saveBatchPrefs() {
    var P = paceLib();
    batchPrefs.quota = readQuota();
    var quotaEl = $('batch-quota');
    if (quotaEl) quotaEl.value = String(batchPrefs.quota);
    var parallelEl = $('batch-parallel');
    batchPrefs.parallel = !!(parallelEl && parallelEl.checked);
    var payload = {};
    payload[P.CONFIG.settingsKey] = { quota: batchPrefs.quota, parallel: batchPrefs.parallel };
    renderBatchMeta();
    return storageWrite(payload);
  }

  // 与 batch.js 的入队规则一致：岗位完整且已有工商名称的公司会被跳过；
  // 命中已知公司库的也跳过，并单独计数（“已存在”）。
  function eligibleCompanies() {
    var list = [];
    var known = 0;
    companies.forEach(function (c) {
      if (!c || !c.companyId) return;
      var hasLegal = !!(c.legalName || c.legalNameStatus === 'ok');
      if (c.jobTitlesComplete === true && hasLegal) return;
      if (knownMatchOf(c)) {
        known++;
        return;
      }
      list.push(c);
    });
    return { list: list, known: known };
  }

  function pendingPlan() {
    var P = paceLib();
    var plan = { count: 0, pages: 0, twoPage: 0, known: 0 };
    var eligible = eligibleCompanies();
    plan.known = eligible.known;
    eligible.list.forEach(function (c) {
      var pages = P ? P.expectedPages(c) : 1;
      plan.count++;
      plan.pages += pages;
      if (pages > 1) plan.twoPage++;
    });
    return plan;
  }

  function renderBatchMeta(batch) {
    var el = $('batch-meta');
    var P = paceLib();
    if (!el || !P) return;
    batchOps = P.normalizeOps(batchOps);
    var live = batch || (batchController ? batchController.getState() : null);
    var running = !!(live && live.running);
    var remaining = P.cooldownRemaining(batchOps);
    var plan = pendingPlan();
    var parts = [];
    parts.push('节奏：每页停留 ' + (P.CONFIG.dwell[0] / 1000) + '–' + (P.CONFIG.dwell[1] / 1000) +
      ' 秒随机（区间内均匀随机，不是固定秒数）');
    parts.push('今日 <b>' + P.usedToday(batchOps) + '/' + batchPrefs.quota + '</b> 家');
    if (running) {
      var leftCompanies = Math.max(0, (live.total || 0) - (live.success || 0) - (live.failed || 0));
      parts.push('剩余 <b>' + leftCompanies + '</b> 家（约 ' + (live.pagesLeft || 0) + ' 页），预计 <b>' +
        P.formatEta(P.estimateMs(live.pagesLeft, live.concurrency)) + '</b>');
    } else if (plan.count) {
      parts.push('待抓 <b>' + plan.count + '</b> 家（约 ' + plan.pages + ' 页，其中两页 ' + plan.twoPage +
        ' 家），预计 <b>' + P.formatEta(P.estimateMs(plan.pages, batchPrefs.parallel ? 2 : 1)) + '</b>');
    } else {
      parts.push('没有待抓公司');
    }
    if (plan.known) {
      parts.push('已存在跳过 <b>' + plan.known + '</b> 家');
    }
    if (remaining > 0) {
      parts.push('<b style="color:#b42318">风控冷却中，剩余 ' + P.formatCooldown(remaining) + '</b>');
    }
    if (batchOps.resume.length && !running) {
      parts.push('断点：下次从 ' + batchOps.resume.length + ' 家未完成公司继续');
    }
    el.innerHTML = parts.join(' · ');
  }

  // 登录页 / 验证码页的 URL 识别，命中后按风控处理，立即停批。
  function riskUrlCode(url) {
    var u = String(url || '');
    if (/passport|zhipin\.com\/web\/user\/|\/login/i.test(u)) return 'login';
    if (/captcha|verify|security|safe-check/i.test(u)) return 'risk';
    return '';
  }

  // 兜底主页的随机停留：与主流程一致，页面打开后停留 3–30 秒再采集。
  function dwellWait(callback) {
    var P = paceLib();
    var ms = P ? P.randomDwell() : 0;
    if (!ms) return callback();
    setTimeout(callback, ms);
  }

  function batchError(obj) {
    var message = obj && obj.reason ? obj.reason : '详情页解析失败';
    var err = new Error(message);
    if (obj) {
      err.code = obj.code || '';
      err.landedUrl = obj.landedUrl || '';
    }
    return err;
  }

  // 在指定槽位的后台标签页发采集消息，content script 未就绪时自动重试。
  function sendCollect(item, mode, callback) {
    var slot = item.slot || 0;
    var settled = false;
    var started = Date.now();
    var tries = 0;
    var limit = mode === 'full' ? 32000 : 30000;
    var timer = setTimeout(function () {
      finish(new Error(mode === 'full' ? '公司招聘页采集超时（32秒）' : '公司主页采集超时（30秒）'));
    }, limit);
    function finish(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(err, result);
    }
    function retry() {
      if (settled) return;
      if (batchController && batchController.getState().stopped) return finish(new Error('批量已停止'));
      if (tries++ >= 50 || Date.now() - started > limit - 4000) {
        return finish(new Error('页面脚本未响应（可能未登录、被风控或页面未加载）'));
      }
      setTimeout(attempt, 400);
    }
    function attempt() {
      if (settled) return;
      if (batchController && batchController.getState().stopped) return finish(new Error('批量已停止'));
      var tabId = batchTabs[slot];
      if (!tabId) return finish(new Error('后台标签页已关闭'));
      try {
        chrome.tabs.sendMessage(tabId, {
          type: 'collectCompanyDetail',
          companyId: item.companyId,
          mode: mode
        }, function (response) {
          if (settled) return;
          if (chrome.runtime.lastError) return retry();
          if (!response) return retry();
          if (!response.ok) return finish(batchError(response));
          finish(null, response);
        });
      } catch (e) {
        retry();
      }
    }
    attempt();
  }

  // 等指定槽位的后台标签页真正落到目标 URL，避免还停在上一页就发采集消息。
  function waitForTabUrl(slot, test, callback) {
    var started = Date.now();
    (function poll() {
      var tabId = batchTabs[slot];
      if (!tabId) return callback(new Error('后台标签页已关闭'));
      try {
        chrome.tabs.get(tabId, function (tab) {
          if (chrome.runtime.lastError || !tab) return callback(new Error('后台标签页已关闭'));
          var landed = String(tab.url || '');
          // 落到登录页/验证码页：立即按风控中断整批，不再等目标页。
          var riskCode = riskUrlCode(landed);
          if (riskCode) {
            var riskErr = new Error(riskCode === 'login' ? '跳转到登录页，请先登录' : '跳转到安全验证页，已停批');
            riskErr.code = riskCode;
            riskErr.landedUrl = landed;
            return callback(riskErr);
          }
          if (test(landed)) return callback();
          if (Date.now() - started > 15000) return callback(new Error('页面加载超时'));
          setTimeout(poll, 300);
        });
      } catch (e) {
        callback(e);
      }
    })();
  }

  // 子页缺少头部字段时的兜底：只补开一次公司主页。
  function openMainPage(item, callback) {
    var slot = item.slot || 0;
    if (!batchTabs[slot]) return callback(new Error('后台标签页已关闭'));
    if (batchController && batchController.getState().stopped) return callback(new Error('批量已停止'));
    var url = batchMainUrl(item);
    try {
      chrome.tabs.update(batchTabs[slot], { url: url, active: false }, function (tab) {
        if (chrome.runtime.lastError || !tab) return callback(new Error('无法打开公司主页'));
        waitForTabUrl(slot, function (u) {
          return urlCompanyId(u) === item.companyId && u.indexOf('/gongsi/job/') < 0;
        }, callback);
      });
    } catch (e) {
      callback(e);
    }
  }

  // full 为主结果（含岗位清单），fallback 为可选的公司主页补充字段。
  function mergeBatchResult(full, fallback, item) {
    full = full || {};
    fallback = fallback || {};
    var jobCount = full.jobCount !== null && full.jobCount !== undefined
      ? full.jobCount
      : (fallback.jobCount !== undefined ? fallback.jobCount : null);
    var legalName = full.legalName || fallback.legalName || '';
    return {
      ok: true,
      companyId: full.companyId || fallback.companyId || item.companyId,
      company: full.company || fallback.company || item.company || '',
      nameSource: full.nameSource || fallback.nameSource || '',
      legalName: legalName,
      legalNameSource: full.legalNameSource || fallback.legalNameSource || '',
      legalNameStatus: legalName ? 'ok' : (fallback.legalNameStatus || full.legalNameStatus || ''),
      legalNameReason: legalName ? '' : (fallback.legalNameReason || full.legalNameReason || ''),
      legalNameUpdatedAt: full.legalNameUpdatedAt || fallback.legalNameUpdatedAt || '',
      industry: full.industry || fallback.industry || item.industry || '',
      industrySource: full.industrySource || fallback.industrySource || item.industrySource || '',
      scale: full.scale || fallback.scale || item.scale || '',
      jobCount: jobCount,
      bossCount: full.bossCount !== null && full.bossCount !== undefined
        ? full.bossCount
        : fallback.bossCount,
      jobTitles: Array.isArray(full.jobTitles) ? full.jobTitles
        : (Array.isArray(fallback.jobTitles) ? fallback.jobTitles : []),
      complete: full.complete === true || fallback.complete === true,
      reason: full.reason || fallback.reason || '',
      updatedAt: full.updatedAt || fallback.updatedAt || new Date().toISOString()
    };
  }

  function collectBatchItem(item, callback) {
    // 岗位清单已完整、只缺工商名称：只读公司主页，不重复采集岗位。
    if (item.legalOnly) {
      return sendCollect(item, 'main', function (err, main) {
        if (err) return callback(err);
        var legalResult = mergeBatchResult({}, main, item);
        legalResult.legalOnly = true;
        legalResult.complete = true;
        legalResult.reason = '';
        callback(null, legalResult);
      });
    }

    sendCollect(item, 'full', function (fullErr, full) {
      if (fullErr) {
        // 招聘子页打不开/被重定向时才回退主页；风控、登录失败不重复打开。
        if (fullErr.code === 'redirect' || fullErr.code === 'other') {
          return collectMainFallback(item, null, callback);
        }
        return callback(fullErr);
      }
      item.company = full.company || item.company;
      item.industry = full.industry || item.industry;
      item.industrySource = full.industrySource || item.industrySource;
      item.scale = full.scale || item.scale;

      // 单页已包含公司名、在招人数和工商企业名称：直接完成；
      // 缺任一头部字段或 legalName 时才补开一次公司主页（工商信息通常只在主页完整渲染）。
      if (full.company && full.jobCount !== null && full.jobCount !== undefined && full.legalName) {
        return callback(null, mergeBatchResult(full, null, item));
      }

      collectMainFallback(item, full, callback);
    });
  }

  function collectMainFallback(item, full, callback) {
    openMainPage(item, function (navErr) {
      if (navErr) {
        if (full) {
          full.complete = false;
          full.reason = '岗位页缺少头部字段且主页打开失败：' + navErr.message;
          return callback(null, mergeBatchResult(full, null, item));
        }
        return callback(navErr);
      }
      // 兜底主页同样是“打开一个页面”，同样要随机停留后再采集。
      dwellWait(function () {
        sendCollect(item, 'main', function (mainErr, main) {
          if (mainErr) {
            if (full) {
              full.complete = false;
              full.reason = '岗位页缺少头部字段且主页采集失败：' + mainErr.message;
              return callback(null, mergeBatchResult(full, null, item));
            }
            return callback(mainErr);
          }
          var merged = mergeBatchResult(full || {}, main, item);
          if (!full) {
            merged.complete = false;
            merged.reason = '招聘子页不可用，已回退公司主页（岗位清单未采集）';
          }
          callback(null, merged);
        });
      });
    });
  }

  function saveBatchRecord(item, result) {
    var companyId = result.companyId || item.companyId;
    if (!companyId) return;
    var record = {
      company: result.company || item.company || '',
      companyNameSource: result.nameSource || '',
      companyId: companyId,
      companyIdSource: '批量详情页',
      legalName: result.legalName || '',
      legalNameSource: result.legalName ? (result.legalNameSource || '工商信息') : '',
      legalNameStatus: result.legalName ? 'ok' : (result.legalNameStatus || ''),
      legalNameReason: result.legalName ? '' : (result.legalNameReason || ''),
      legalNameUpdatedAt: result.legalName ? (result.legalNameUpdatedAt || new Date().toISOString()) : '',
      title: '',
      industry: result.industry || '',
      industrySource: result.industrySource || item.industrySource || '',
      scale: result.scale || '',
      stage: '',
      city: '',
      salary: '',
      url: 'https://www.zhipin.com/gongsi/' + companyId + '.html',
      jobCount: result.jobCount === undefined ? null : result.jobCount,
      jobCountSource: result.jobCount === null || result.jobCount === undefined ? '' : '公司详情页',
      bossCount: result.bossCount === undefined ? null : result.bossCount,
      bossCountSource: result.bossCount === null || result.bossCount === undefined ? '' : '公司详情页',
      query: item.query || '',
      via: 'batch-detail',
      capturedAt: new Date().toISOString()
    };
    // 只补工商名称时不要回写岗位字段，避免把已完整的岗位清单标记为未完成。
    if (!result.legalOnly) {
      record.jobTitles = Array.isArray(result.jobTitles) ? result.jobTitles : [];
      record.jobTitlesUpdatedAt = result.updatedAt || new Date().toISOString();
      record.jobTitlesComplete = result.complete === true;
      record.jobTitlesIncompleteReason = result.reason || '';
    }
    send({ type: 'addRecords', records: [record] }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '保存失败');
    }).catch(function (err) {
      toast('保存失败：' + err.message);
    });
  }

  function renderBatch(batch) {
    var status = '未开始';
    if (batch.running && batch.paused) status = '已暂停';
    else if (batch.running) status = '正在抓取';
    else if (batch.stopReason === 'quota') status = '今日配额已用完';
    else if (batch.stopReason === 'risk') status = '风控停批（冷却中）';
    else if (batch.startedAt && batch.index < batch.total) status = '已停止';
    else if (batch.startedAt) status = '已完成';

    $('batch-status').textContent = status;
    var currents = batch.currents || (batch.current ? [batch.current] : []);
    $('batch-current').textContent = currents.length
      ? '当前：' + currents.map(function (item) {
        return item.company || item.companyId;
      }).join(' ｜ ')
      : '';
    var pct = batch.total ? Math.min(100, Math.round(batch.index / batch.total * 100)) : 0;
    $('batch-bar-fill').style.width = pct + '%';
    $('batch-counts').innerHTML =
      '<span>进度 <b>' + batch.index + '/' + batch.total + '</b></span>' +
      '<span>并行 <b>' + (batch.concurrency || 1) + '</b></span>' +
      '<span>成功 <b style="color:var(--good)">' + batch.success + '</b></span>' +
      '<span>失败 <b style="color:#b42318">' + batch.failed + '</b></span>' +
      '<span>部分 <b style="color:var(--warn)">' + batch.partial + '</b></span>' +
      '<span>跳过 <b>' + batch.skipped + '</b></span>' +
      '<span>风控中断 <b style="color:#b42318">' + (batch.interrupted ? batch.interrupted.length : 0) + '</b></span>';

    var codeLabel = { redirect: '跳转重定向', risk: '风控/验证', login: '未登录', clickjump: '页面按钮跳转', other: '其它' };
    var interrupted = (batch.interrupted || []).map(function (item) {
      return { name: item.name, reason: '[风控中断] ' + item.reason, warn: true };
    });
    var lines = interrupted.concat(batch.failures.map(function (item) {
      var prefix = item.code ? '[' + (codeLabel[item.code] || item.code) + '] ' : '';
      return { name: item.name, reason: prefix + item.reason, warn: false };
    })).concat(batch.warnings.map(function (item) {
      return { name: item.name, reason: item.reason, warn: true };
    }));
    $('batch-failures').innerHTML = lines.slice(-10).map(function (item) {
      return '<div class="' + (item.warn ? 'warn' : '') + '">' +
        esc(item.name) + '：' + esc(item.reason) + '</div>';
    }).join('');

    $('batch-start').hidden = batch.running;
    $('batch-start').disabled = batch.running;
    $('batch-pause').hidden = !batch.running || batch.paused;
    $('batch-resume').hidden = !batch.running || !batch.paused;
    $('batch-stop').hidden = !batch.running;
    var toggle = $('batch-parallel');
    if (toggle) toggle.disabled = batch.running;
    var quotaInput = $('batch-quota');
    if (quotaInput) quotaInput.disabled = batch.running;
    renderBatchMeta(batch);
  }

  function parallelEnabled() {
    var el = $('batch-parallel');
    return !!(el && el.checked);
  }

  function startBatch() {
    if (!batchController || batchController.getState().running) return;
    var P = paceLib();
    if (!P) {
      toast('节奏模块未加载，请刷新面板');
      return;
    }
    var now = Date.now();
    batchOps = P.normalizeOps(batchOps, now);
    var cooling = P.cooldownRemaining(batchOps, now);
    if (cooling > 0) {
      toast('风控冷却中，还需等待 ' + P.formatCooldown(cooling) + ' 再开始');
      return;
    }
    batchPrefs.quota = readQuota();
    // 断点里已被计入今日配额的公司属于重试，不重复占用配额。
    var allowance = P.allowance(batchOps, batchPrefs.quota, batchOps.resume, now);
    if (allowance <= 0) {
      toast('今日配额已用完，明天继续');
      return;
    }
    var lanes = parallelEnabled() ? 2 : 1;
    send({ type: 'getState' }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '读取数据失败');
      state = res.state || state;
      companies = groupRecords(state.records);
      markKnown(companies);
      applyScores();
      var eligible = eligibleCompanies();
      batchKnownSkipped = eligible.known;
      var pending = eligible.list;
      if (!pending.length) {
        toast(eligible.known
          ? '待抓公司都已存在于历史库（跳过 ' + eligible.known + ' 家）'
          : '没有需要抓取的公司');
        renderBatchMeta();
        return;
      }
      var ordered = P.orderByResume(pending, batchOps.resume);
      batchController.start(ordered, { concurrency: lanes, quota: allowance });
      toast('已开始（每页停留 ' + (P.CONFIG.dwell[0] / 1000) + '–' + (P.CONFIG.dwell[1] / 1000) +
        ' 秒随机' + (lanes === 2 ? '，双标签并行' : '，单标签') + '）' +
        (eligible.known ? '，跳过 ' + eligible.known + ' 家已存在公司' : ''));
      renderBatchMeta();
    }).catch(function (err) {
      toast('启动失败：' + err.message);
    });
  }

  function initBatch() {
    batchController = LeadBatch.createBatchController({
      concurrency: batchPrefs.parallel ? 2 : 1,
      navigate: navigateBatch,
      collect: collectBatchItem,
      // 期待页数：岗位完整只缺工商 → 1 页（只补主页）；否则缺工商 → 2 页。
      pagesOf: function (item) {
        var P = paceLib();
        return P ? P.expectedPages(item) : 1;
      },
      onRecord: saveBatchRecord,
      onProgress: renderBatch,
      // 每派发一家就记入今日配额，重复的 companyId 只算一次。
      onProcessed: function (item) {
        var P = paceLib();
        batchOps = P.markProcessed(batchOps, item.companyId);
        persistOps();
        renderBatchMeta();
      },
      onFinish: function (batch) {
        closeBatchTabs();
        batchOps.resume = [];
        persistOps();
        loadState(false);
        renderBatchMeta();
        toast('批量完成：成功 ' + batch.success + '，失败 ' + batch.failed +
          '，部分 ' + batch.partial + '，跳过 ' + batch.skipped);
      },
      onStop: function (batch) {
        closeBatchTabs();
        var P = paceLib();
        // 保留断点：没跑完的公司按原顺序留下，下次从这里继续。
        batchOps.resume = (batch.remainingIds || []).slice();
        if (batch.stopReason === 'risk') {
          var cooldownMs = P.randomCooldown();
          batchOps.cooldownUntil = Date.now() + cooldownMs;
          persistOps();
          toast('检测到验证码/登录拦截，已停批，冷却 ' + P.formatCooldown(cooldownMs) + ' 后再继续');
        } else if (batch.stopReason === 'quota') {
          persistOps();
          toast('今日配额已用完，明天继续');
        } else {
          persistOps();
          toast('已停止，下次从 ' + batchOps.resume.length + ' 家未完成公司继续');
        }
        renderBatchMeta();
      },
      // 每个页面打开后先停留 3–30 秒随机，再采集 / 跳转。
      dwellDelay: function () {
        var P = paceLib();
        return P ? P.randomDwell() : 0;
      },
      setTimeout: setTimeout,
      clearTimeout: clearTimeout
    });
    renderBatch(batchController.getState());
    renderBatchMeta();
  }

  function bind() {
    $('refresh').addEventListener('click', function () { loadState(true); });
    $('export').addEventListener('click', exportJSON);
    $('export-xlsx').addEventListener('click', exportXlsx);
    $('export-csv').addEventListener('click', exportCsv);
    $('export-unknown').addEventListener('click', exportUnknownTitles);
    $('export-diagnostics').addEventListener('click', exportDiagnostics);
    $('clear').addEventListener('click', clearAll);
    $('open-boss').addEventListener('click', openBoss);
    $('batch-start').addEventListener('click', startBatch);
    $('batch-pause').addEventListener('click', function () {
      if (batchController) batchController.pause();
    });
    $('batch-resume').addEventListener('click', function () {
      if (batchController) batchController.resume();
    });
    $('batch-stop').addEventListener('click', function () {
      if (batchController) batchController.stop();
    });
    var quotaInput = $('batch-quota');
    if (quotaInput) quotaInput.addEventListener('change', saveBatchPrefs);
    var parallelInput = $('batch-parallel');
    if (parallelInput) parallelInput.addEventListener('change', saveBatchPrefs);
    $('known-import').addEventListener('click', openKnownPicker);
    $('known-file').addEventListener('change', function () {
      var files = Array.prototype.slice.call(this.files || []);
      this.value = '';
      importKnownFiles(files);
    });
    $('known-clear').addEventListener('click', clearKnown);
    $('export-include-known').addEventListener('change', function () {
      toast(this.checked
        ? '导出将包含已存在公司'
        : '导出只包含新公司（已存在默认排除）');
    });
    $('search').addEventListener('input', function () {
      keyword = this.value;
      renderTable();
    });
    $('table-wrap').addEventListener('click', function (event) {
      var th = event.target.closest ? event.target.closest('th[data-sort]') : null;
      if (th) {
        var key = th.getAttribute('data-sort');
        if (sortKey === key) sortDir = -sortDir;
        else { sortKey = key; sortDir = -1; }
        renderTable();
        return;
      }
      if (event.target.closest && event.target.closest('a')) return;
      var row = event.target.closest ? event.target.closest('tr.row') : null;
      if (!row) return;
      var detail = row.nextElementSibling;
      if (detail && detail.classList && detail.classList.contains('detail')) {
        detail.hidden = !detail.hidden;
      }
    });
  }

  bind();
  loadBatchPrefs().then(function () {
    return loadKnown();
  }).then(function () {
    initBatch();
    // 冷却倒计时、今日用量跨天重置等，靠这个心跳保持界面最新。
    batchMetaTimer = setInterval(function () { renderBatchMeta(); }, 5000);
    return loadDictionary();
  }).then(function () {
    loadState(false);
  });

  window.addEventListener('beforeunload', function () {
    if (batchController && batchController.getState().running) {
      batchController.stop();
      closeBatchTabs();
    }
  });
})();

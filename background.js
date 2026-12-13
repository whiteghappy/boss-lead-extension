/*
 * 扩展后台：汇总来自各标签页的采集记录，按公司ID 去重合并后保存在本机，
 * 并维护工具栏徽标（已采集公司数）。
 *
 * 去重口径：优先用公司ID（encryptBrandId / 公司页 URL 里的 ID），
 * 没有 ID 时才退回「公司名 + 岗位 + 城市」。名字取不到或不合规时留空，
 * 由面板标记为待核实，绝不拿网页标题、产品名兜底。
 */
'use strict';

var STORAGE_KEY = 'leadfinder_state_v1';
var SCHEMA_VERSION = 3;
var MAX_RECORDS = 8000;
var MAX_DIAGNOSTICS = 400;

var state = {
  schemaVersion: SCHEMA_VERSION,
  records: [],
  queries: [],
  diagnostics: [],
  updatedAt: null,
  legacyNotice: false
};
var loaded = false;
var loading = null;
var index = Object.create(null);
var aliasIndex = Object.create(null);
var idIndex = Object.create(null);

var BAD_NAME = /招聘信息|BOSS直聘|产品介绍|职位描述|岗位职责|公司简介|工商信息|在招职位|位BOSS/i;
// 页面按钮/操作文案混进公司名：只在独立词位置或整段等于操作词时清除，
// 保留“分享通信”“关注科技”这类真实公司名中的同字词。
var NAME_NOISE = /(^|[\s|｜·•・,，;；、:：/\\-])(?:取消收藏|已收藏|收藏|已关注|关注|举报|分享|查看更多|展开)(?=[\s|｜·•・,，;；、:：/\\-]|$)/g;
var NAME_NOISE_WHOLE = /^(?:取消收藏|已收藏|收藏|已关注|关注|举报|分享|查看更多|展开)[\s|｜·•・,，;；、:：/\\-]*$/;
// 搜索页“代招”记录常见形态：只有岗位名、没有公司名/公司ID，或公司名是“北京某大型…公司”这类匿名占位。
var ANON_COMPANY = /(?:^北京?某)|(?:^某)|(?:某(?:大型|中型|小型|知名|互联网|上市|国企|央企|外资|民营|头部|独角兽|领先))/;

var NAME_PRIORITY = {
  '公司详情页标题': 5,
  '招聘接口': 4,
  '职位页公司卡片': 3,
  '列表页公司卡片': 2,
  '导入数据': 1,
  '旧版采集': 1,
  '未标注': 1
};

// 行业来源优先级：工商信息 > 公司标签 > 列表标签。
var INDUSTRY_PRIORITY = { '工商信息': 3, '公司标签': 2, '列表标签': 1 };

function toStr(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return '';
  return String(v).trim();
}

// 与 bridge.js 同口径：只在独立词位置清 UI 文案，保留真实公司名中的“分享/关注”等字。
function cleanCompanyName(raw) {
  var s = toStr(raw).replace(/\s+/g, ' ');
  if (!s) return '';
  s = s.trim();
  if (NAME_NOISE_WHOLE.test(s)) return '';
  s = s.replace(NAME_NOISE, function (match, prefix) { return prefix; });
  s = s.replace(/\s+/g, ' ').trim();
  return s.replace(/^[\s|｜·•・,，;；、:：/\\-]+/, '').replace(/[\s|｜·•・,，;；、:：/\\-]+$/, '');
}

// 与 bridge.js 保持同一口径：兼容 ~ / ~~ 以及 /gongsi/job/<id>.html。
function idFromUrl(href) {
  var s = String(href || '').replace(/%7E/gi, '~');
  var m = s.match(/\/gongsi\/(?:job\/)?([A-Za-z0-9_~-]+?)(?:\.html)?(?:[?#]|$)/);
  return m ? m[1] : '';
}

function isAnonymousCompany(name) {
  var s = toStr(name);
  if (!s) return false;
  if (!/(公司|集团|企业|中心|工作室|研究院)$/.test(s)) return false;
  return ANON_COMPANY.test(s);
}

// 只有这两种无 ID 记录可以直接丢弃；有 companyId 的正常记录即使名字暂缺也保留。
function isDirtyAnonymous(record) {
  if (!record || record.companyId) return false;
  if (!record.company) return true;
  return isAnonymousCompany(record.company);
}

function dropDirtyAnonymous() {
  var before = state.records.length;
  state.records = state.records.filter(function (record) {
    return !isDirtyAnonymous(record);
  });
  return state.records.length !== before;
}

// 历史记录里的公司名可能夹带“收藏/关注”等按钮文案：加载时统一清洗，
// 清洗后为空且没有 companyId 的，交给 dropDirtyAnonymous 丢弃。
function scrubNames() {
  var changed = false;
  state.records.forEach(function (record) {
    if (!record || typeof record !== 'object') return;
    var cleaned = cleanCompanyName(record.company);
    if (cleaned !== toStr(record.company)) {
      record.company = cleaned;
      if (cleaned) record.companyNameRejected = false;
      changed = true;
    }
  });
  return changed;
}

function toCount(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return isFinite(v) ? Math.round(v) : null;
  var m = String(v).replace(/,/g, '').match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}

function namePriority(source) {
  return NAME_PRIORITY[source] || 0;
}

function tailOf(record) {
  return record.title
    ? ''
    : (record.jobCount === null || record.jobCount === undefined ? '' : record.jobCount) + '|' +
      (record.bossCount === null || record.bossCount === undefined ? '' : record.bossCount);
}

function identityOf(record) {
  if (record.companyId) return 'id:' + record.companyId;
  if (record.company) return 'name:' + record.company;
  return 'url:' + (record.url || '');
}

function keyOf(record) {
  return [identityOf(record), record.title, record.city, tailOf(record)].join('|').toLowerCase();
}

function aliasKeyOf(record) {
  if (!record.company) return '';
  return ['name:' + record.company, record.title, record.city, tailOf(record)].join('|').toLowerCase();
}

var SOURCE_PRIORITY = { '公司详情页': 4, '导入数据': 3 };

function sourcePriority(source) {
  return SOURCE_PRIORITY[source] || 0;
}

function rebuildIndex() {
  index = Object.create(null);
  aliasIndex = Object.create(null);
  idIndex = Object.create(null);
  state.records.forEach(function (record, i) {
    index[keyOf(record)] = i;
    var alias = aliasKeyOf(record);
    if (alias) aliasIndex[alias] = i;
    if (record.companyId) idIndex[record.companyId] = i;
  });
}

function reindexRecord(record, position) {
  index[keyOf(record)] = position;
  var alias = aliasKeyOf(record);
  if (alias) aliasIndex[alias] = position;
  if (record.companyId) idIndex[record.companyId] = position;
}

function migrateLegacy(saved) {
  var migrated = false;
  (saved.records || []).forEach(function (record) {
    if (!record || typeof record !== 'object') return;
    // 旧版把「在招 BOSS」当成了岗位数，清空该值并保留原值备查。
    var source = toStr(record.jobCountSource);
    var count = toCount(record.jobCount);
    if (count !== null && source !== '公司详情页' && source !== '导入数据') {
      if (record.legacyJobCount === undefined || record.legacyJobCount === null) {
        record.legacyJobCount = count;
      }
      record.jobCount = null;
      record.jobCountSource = '';
      migrated = true;
    }
    if (record.bossCount === undefined) record.bossCount = null;
    if (record.jobCountSource === undefined) record.jobCountSource = '';
    if (record.companyId === undefined) {
      record.companyId = '';
      record.companyIdSource = '';
      migrated = true;
    }
    if (record.companyIdSource === undefined) record.companyIdSource = '';
    if (record.companyNameSource === undefined) {
      record.companyNameSource = record.company ? '旧版采集' : '';
      migrated = true;
    }
    if (record.companyNameRejected === undefined) record.companyNameRejected = false;
    if (record.industrySource === undefined) record.industrySource = '';
    if (record.legalName === undefined) record.legalName = '';
    if (record.legalNameSource === undefined) record.legalNameSource = '';
    if (record.legalNameStatus === undefined) record.legalNameStatus = '';
    if (record.legalNameReason === undefined) record.legalNameReason = '';
    if (record.legalNameUpdatedAt === undefined) record.legalNameUpdatedAt = '';
  });
  if (!Array.isArray(saved.diagnostics)) {
    saved.diagnostics = [];
    migrated = true;
  }
  return migrated;
}

function ensureLoaded() {
  if (loaded) return Promise.resolve();
  if (!loading) {
    loading = chrome.storage.local.get(STORAGE_KEY).then(function (result) {
      var saved = result && result[STORAGE_KEY];
      if (saved && Array.isArray(saved.records)) {
        state.records = saved.records;
        state.queries = Array.isArray(saved.queries) ? saved.queries : [];
        state.diagnostics = Array.isArray(saved.diagnostics) ? saved.diagnostics : [];
        state.updatedAt = saved.updatedAt || null;
        var migrated = false;
        if (saved.schemaVersion !== SCHEMA_VERSION) {
          migrated = migrateLegacy(saved);
          state.schemaVersion = SCHEMA_VERSION;
          state.legacyNotice = !!saved.legacyNotice || migrated;
        }

        // 旧记录可能没有 companyId，但有公司 URL：先从 URL 反推，再按 ID 合并重复记录。
        var backfilled = false;
        state.records.forEach(function (record) {
          if (!record || typeof record !== 'object' || record.companyId) return;
          var id = idFromUrl(record.url);
          if (id) {
            record.companyId = id;
            record.companyIdSource = record.companyIdSource || '记录URL';
            backfilled = true;
          }
        });
        var scrubbed = scrubNames();
        var dropped = dropDirtyAnonymous();
        var compacted = compactById();
        if (migrated || backfilled || scrubbed || dropped || compacted) {
          chrome.storage.local.set({ [STORAGE_KEY]: state }).catch(function () {});
        }
      }
      loaded = true;
      rebuildIndex();
    }).catch(function () {
      loaded = true;
      rebuildIndex();
    });
  }
  return loading;
}

function sanitize(raw) {
  if (!raw || typeof raw !== 'object') return null;
  var company = cleanCompanyName(raw.company);
  var companyId = toStr(raw.companyId);
  var companyIdSource = toStr(raw.companyIdSource);
  if (!companyId) {
    companyId = idFromUrl(raw.url);
    if (companyId) companyIdSource = '记录URL';
  }
  var rejected = false;
  // 兜底校验：即使上游把标题/产品名传进来，也不保存成公司名。
  if (company && BAD_NAME.test(company)) {
    company = '';
    rejected = true;
  }
  // 代招/匿名占位：没有公司 ID，且没有公司名或公司名是“北京某大型…公司”，直接丢弃。
  if (!companyId && (!company || isAnonymousCompany(company))) return null;

  // 工商信息里的企业全称单独存，缺失时由面板/导出回退到 company（品牌名）。
  var legalName = cleanCompanyName(raw.legalName);
  if (legalName && (legalName.length < 2 || legalName.length > 80 || BAD_NAME.test(legalName))) {
    legalName = '';
  }

  var source = toStr(raw.jobCountSource);
  if (source !== '公司详情页' && source !== '导入数据') source = '';

  var jobTitles = [];
  if (Array.isArray(raw.jobTitles)) {
    var titleSeen = Object.create(null);
    raw.jobTitles.forEach(function (title) {
      title = toStr(title);
      if (title && !titleSeen[title]) {
        titleSeen[title] = 1;
        jobTitles.push(title);
      }
    });
  }

  return {
    company: company,
    companyNameSource: company ? toStr(raw.companyNameSource) || '未标注' : '',
    companyNameRejected: rejected || raw.companyNameRejected === true,
    companyId: companyId,
    companyIdSource: companyId ? companyIdSource : '',
    legalName: legalName,
    legalNameSource: legalName ? (toStr(raw.legalNameSource) || '工商信息') : '',
    legalNameStatus: legalName ? 'ok' : toStr(raw.legalNameStatus),
    legalNameReason: legalName ? '' : toStr(raw.legalNameReason),
    legalNameUpdatedAt: legalName ? (toStr(raw.legalNameUpdatedAt) || toStr(raw.capturedAt)) : '',
    title: toStr(raw.title),
    industry: toStr(raw.industry),
    industrySource: toStr(raw.industrySource),
    scale: toStr(raw.scale),
    stage: toStr(raw.stage),
    city: toStr(raw.city),
    salary: toStr(raw.salary),
    url: toStr(raw.url),
    jobCount: source ? toCount(raw.jobCount) : null,
    jobCountSource: source,
    bossCount: toCount(raw.bossCount),
    bossCountSource: toStr(raw.bossCountSource),
    legacyJobCount: toCount(raw.legacyJobCount),
    jobTitles: jobTitles,
    jobTitlesUpdatedAt: toStr(raw.jobTitlesUpdatedAt),
    jobTitlesComplete: raw.jobTitlesComplete === true,
    jobTitlesIncompleteReason: toStr(raw.jobTitlesIncompleteReason),
    query: toStr(raw.query),
    via: toStr(raw.via) || 'api',
    capturedAt: raw.capturedAt ? String(raw.capturedAt) : new Date().toISOString()
  };
}

function mergeJobTitles(old, record) {
  var touched = false;
  if (record.jobTitlesUpdatedAt &&
      (!old.jobTitlesUpdatedAt || String(record.jobTitlesUpdatedAt) >= String(old.jobTitlesUpdatedAt))) {
    if (Array.isArray(record.jobTitles) &&
        (record.jobTitles.length || !old.jobTitles || !old.jobTitles.length || record.jobTitlesComplete === true)) {
      old.jobTitles = record.jobTitles.slice();
      touched = true;
    }
    old.jobTitlesUpdatedAt = record.jobTitlesUpdatedAt;
    old.jobTitlesComplete = record.jobTitlesComplete === true;
    old.jobTitlesIncompleteReason = record.jobTitlesIncompleteReason || '';
    touched = true;
  }
  return touched;
}

function mergeInto(old, record) {
  var touched = false;
  if (mergeJobTitles(old, record)) touched = true;
  ['industry', 'scale', 'stage', 'city', 'salary', 'url', 'query'].forEach(function (field) {
    if (!old[field] && record[field]) {
      old[field] = record[field];
      touched = true;
    }
  });
  if (!old.industrySource && record.industrySource) {
    old.industrySource = record.industrySource;
    touched = true;
  }
  if (record.industry) {
    var newIndustryPriority = INDUSTRY_PRIORITY[record.industrySource] || 0;
    var oldIndustryPriority = INDUSTRY_PRIORITY[old.industrySource] || 0;
    if (newIndustryPriority > oldIndustryPriority) {
      old.industry = record.industry;
      old.industrySource = record.industrySource;
      touched = true;
    }
  }

  // 公司ID 一旦拿到就保留，后续名字变化不影响身份。
  if (!old.companyId && record.companyId) {
    old.companyId = record.companyId;
    old.companyIdSource = record.companyIdSource;
    touched = true;
  }

  // 公司名按来源优先级升级；低优先级不能覆盖高优先级。
  if (record.company) {
    if (!old.company) {
      old.company = record.company;
      old.companyNameSource = record.companyNameSource;
      touched = true;
    } else {
      var newPriority = namePriority(record.companyNameSource);
      var oldPriority = namePriority(old.companyNameSource);
      if (newPriority > oldPriority) {
        old.company = record.company;
        old.companyNameSource = record.companyNameSource;
        old.companyNameRejected = false;
        touched = true;
      }
    }
  }

  // 工商企业名称：非空覆盖空，新值覆盖旧值；空值绝不覆盖已有 legalName，
  // 品牌名（company）也不会写进 legalName。
  if (record.legalName) {
    if (old.legalName !== record.legalName) {
      old.legalName = record.legalName;
      touched = true;
    }
    var legalSource = record.legalNameSource || '工商信息';
    if (old.legalNameSource !== legalSource) {
      old.legalNameSource = legalSource;
      touched = true;
    }
    if (record.legalNameUpdatedAt && old.legalNameUpdatedAt !== record.legalNameUpdatedAt) {
      old.legalNameUpdatedAt = record.legalNameUpdatedAt;
      touched = true;
    }
    if (old.legalNameStatus !== 'ok' || old.legalNameReason) {
      old.legalNameStatus = 'ok';
      old.legalNameReason = '';
      touched = true;
    }
  } else if (!old.legalName && record.legalNameStatus) {
    // 没有合法名称时保留最近一次失败原因，便于排查，而不是静默写空。
    if (old.legalNameStatus !== record.legalNameStatus ||
        old.legalNameReason !== (record.legalNameReason || '')) {
      old.legalNameStatus = record.legalNameStatus;
      old.legalNameReason = record.legalNameReason || '';
      touched = true;
    }
  }

  if (record.jobCount !== null) {
    var newPriorityJob = sourcePriority(record.jobCountSource);
    var oldPriorityJob = sourcePriority(old.jobCountSource);
    var takeCount = false;
    if (newPriorityJob > oldPriorityJob) {
      takeCount = true;
    } else if (newPriorityJob === oldPriorityJob && newPriorityJob > 0) {
      takeCount = !record.capturedAt || !old.capturedAt || String(record.capturedAt) > String(old.capturedAt);
    }
    if (takeCount) {
      old.jobCount = record.jobCount;
      old.jobCountSource = record.jobCountSource;
      old.capturedAt = record.capturedAt;
      touched = true;
    }
  }
  if (record.bossCount !== null &&
    (old.bossCount === null || old.bossCount === undefined || record.bossCount > old.bossCount)) {
    old.bossCount = record.bossCount;
    touched = true;
  }
  if ((old.legacyJobCount === null || old.legacyJobCount === undefined) && record.legacyJobCount !== null) {
    old.legacyJobCount = record.legacyJobCount;
    touched = true;
  }
  return touched;
}

// 同一公司 ID 的 upsert 合并：非空覆盖空，新值覆盖旧值。
function mergeForUpsert(old, record) {
  var touched = false;
  if (mergeJobTitles(old, record)) touched = true;
  ['company', 'companyNameSource', 'title', 'scale', 'stage', 'city', 'salary', 'url', 'query', 'via']
    .forEach(function (field) {
      var value = record[field];
      if (value !== '' && value !== null && value !== undefined && old[field] !== value) {
        old[field] = value;
        touched = true;
      }
    });

  // 行业按来源优先级合并，避免列表页标签覆盖详情页工商行业。
  if (record.industry) {
    var newIndustryPriority = INDUSTRY_PRIORITY[record.industrySource] || 0;
    var oldIndustryPriority = INDUSTRY_PRIORITY[old.industrySource] || 0;
    if ((newIndustryPriority >= oldIndustryPriority) &&
        (old.industry !== record.industry || old.industrySource !== record.industrySource)) {
      old.industry = record.industry;
      old.industrySource = record.industrySource || '';
      touched = true;
    }
  }

  if (record.company) {
    if (old.companyNameRejected) {
      old.companyNameRejected = false;
      touched = true;
    }
  } else if (record.companyNameRejected && !old.company && !old.companyNameRejected) {
    old.companyNameRejected = true;
    touched = true;
  }

  // 公司 ID 是身份键：只允许从空到有，或同 ID 更新来源，不允许被换成另一个 ID。
  if (record.companyId && !old.companyId) {
    old.companyId = record.companyId;
    old.companyIdSource = record.companyIdSource;
    touched = true;
  } else if (record.companyId && record.companyId === old.companyId &&
      record.companyIdSource && record.companyIdSource !== old.companyIdSource) {
    old.companyIdSource = record.companyIdSource;
    touched = true;
  }

  // 工商企业名称按“非空覆盖空、新值覆盖旧值”合并；旧品牌名不能覆盖已存在的 legalName。
  if (record.legalName) {
    var legalSource = record.legalNameSource || '工商信息';
    if (old.legalName !== record.legalName) {
      old.legalName = record.legalName;
      touched = true;
    }
    if (old.legalNameSource !== legalSource) {
      old.legalNameSource = legalSource;
      touched = true;
    }
    if (record.legalNameUpdatedAt && old.legalNameUpdatedAt !== record.legalNameUpdatedAt) {
      old.legalNameUpdatedAt = record.legalNameUpdatedAt;
      touched = true;
    }
    if (old.legalNameStatus !== 'ok' || old.legalNameReason) {
      old.legalNameStatus = 'ok';
      old.legalNameReason = '';
      touched = true;
    }
  } else if (!old.legalName && record.legalNameStatus) {
    if (old.legalNameStatus !== record.legalNameStatus ||
        old.legalNameReason !== (record.legalNameReason || '')) {
      old.legalNameStatus = record.legalNameStatus;
      old.legalNameReason = record.legalNameReason || '';
      touched = true;
    }
  }

  if (record.jobCount !== null && record.jobCount !== undefined &&
      (old.jobCount !== record.jobCount || old.jobCountSource !== record.jobCountSource)) {
    old.jobCount = record.jobCount;
    old.jobCountSource = record.jobCountSource;
    touched = true;
  }
  if (record.bossCount !== null && record.bossCount !== undefined &&
      (old.bossCount !== record.bossCount || old.bossCountSource !== record.bossCountSource)) {
    old.bossCount = record.bossCount;
    old.bossCountSource = record.bossCountSource;
    touched = true;
  }
  if ((old.legacyJobCount === null || old.legacyJobCount === undefined) &&
      record.legacyJobCount !== null && record.legacyJobCount !== undefined) {
    old.legacyJobCount = record.legacyJobCount;
    touched = true;
  }
  if (record.capturedAt && (!old.capturedAt || String(record.capturedAt) >= String(old.capturedAt))) {
    old.capturedAt = record.capturedAt;
    touched = true;
  }
  return touched;
}

// 兼容已经存在的重复记录：同一 companyId 只保留第一条并合并字段。
function compactById() {
  var byId = Object.create(null);
  var out = [];
  var changed = false;
  state.records.forEach(function (record) {
    if (!record || typeof record !== 'object') return;
    var id = toStr(record.companyId);
    if (!id) {
      out.push(record);
      return;
    }
    if (byId[id] === undefined) {
      byId[id] = out.length;
      out.push(record);
      return;
    }
    mergeForUpsert(out[byId[id]], record);
    changed = true;
  });
  if (changed) state.records = out;
  return changed;
}

function addRecord(record) {
  var at;

  // 有公司 ID 时，按 ID 做 upsert，避免 jobCount 从 null 变 3 时新增一条。
  if (record.companyId && idIndex[record.companyId] !== undefined) {
    return upsertAt(idIndex[record.companyId], record, false);
  }

  var key = keyOf(record);
  at = index[key];
  var viaAlias = false;

  if (at === undefined) {
    // 一条有ID、一条没ID时，用「公司名+岗位+城市」把两条接起来，避免裂成两家。
    // 两边都有 ID 且 ID 不同时不允许别名合并，避免同名不同公司被并到一起。
    var alias = aliasKeyOf(record);
    if (alias && aliasIndex[alias] !== undefined) {
      var aliasAt = aliasIndex[alias];
      var aliasOld = state.records[aliasAt];
      if (!record.companyId || !aliasOld.companyId) {
        at = aliasAt;
        viaAlias = true;
      }
    }
  }

  if (at === undefined) {
    if (state.records.length >= MAX_RECORDS) return false;
    state.records.push(record);
    reindexRecord(record, state.records.length - 1);
    return true;
  }

  return upsertAt(at, record, viaAlias);
}

function upsertAt(at, record, viaAlias) {
  var old = state.records[at];
  var oldKey = keyOf(old);
  var oldAlias = aliasKeyOf(old);
  var oldId = old.companyId;
  var changed = record.companyId ? mergeForUpsert(old, record) : mergeInto(old, record);
  if (changed || viaAlias) {
    if (oldKey !== keyOf(old)) delete index[oldKey];
    if (oldAlias && oldAlias !== aliasKeyOf(old)) delete aliasIndex[oldAlias];
    if (oldId && oldId !== old.companyId) delete idIndex[oldId];
    reindexRecord(old, at);
    return true;
  }
  return false;
}

function mergeDiagnostics(list) {
  if (!Array.isArray(list) || !list.length) return false;
  var changed = false;
  list.forEach(function (item) {
    if (!item || typeof item !== 'object' || !item.url) return;
    state.diagnostics.push(item);
    changed = true;
  });
  if (state.diagnostics.length > MAX_DIAGNOSTICS) {
    state.diagnostics = state.diagnostics.slice(-MAX_DIAGNOSTICS);
  }
  return changed;
}

function merge(records, queries, diagnostics) {
  var changed = false;
  (records || []).forEach(function (raw) {
    var record = sanitize(raw);
    if (!record) return;
    if (addRecord(record)) changed = true;
  });

  (queries || []).forEach(function (q) {
    q = toStr(q);
    if (q && state.queries.indexOf(q) < 0) {
      state.queries.push(q);
      changed = true;
    }
  });

  if (mergeDiagnostics(diagnostics)) changed = true;
  return changed;
}

function companyCount() {
  var map = Object.create(null);
  var n = 0;
  state.records.forEach(function (record, i) {
    var key = identityOf(record);
    if (key === 'url:') key = 'row:' + i;
    if (!map[key]) {
      map[key] = 1;
      n++;
    }
  });
  return n;
}

function legacyRecordCount() {
  return state.records.filter(function (record) {
    return !record.companyId;
  }).length;
}

function refreshBadge() {
  var count = companyCount();
  var text = count > 999 ? '999+' : (count ? String(count) : '');
  try {
    chrome.action.setBadgeText({ text: text });
    chrome.action.setBadgeBackgroundColor({ color: '#0e7490' });
    chrome.action.setTitle({
      title: count
        ? '潜客线索采集（已采集 ' + count + ' 家公司 / ' + state.records.length + ' 条记录）'
        : '潜客线索采集（打开 Boss 直聘开始采集）'
    });
  } catch (e) {}
}

var persistQueue = Promise.resolve();

// 串行写入 storage：并行采集时多个 addRecords 会先后合并到同一个 state，
// 排队落盘可避免较早的快照后写、把新记录覆盖掉。
function persist() {
  state.schemaVersion = SCHEMA_VERSION;
  state.updatedAt = new Date().toISOString();
  persistQueue = persistQueue.then(function () {
    return chrome.storage.local.set({ [STORAGE_KEY]: state });
  }).catch(function () {});
  return persistQueue.then(function () {
    refreshBadge();
  });
}

function openPanel() {
  try {
    chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') });
  } catch (e) {}
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || !message.type) return undefined;

  if (message.type === 'getState') {
    ensureLoaded().then(function () {
      sendResponse({
        ok: true,
        state: {
          records: state.records,
          queries: state.queries,
          updatedAt: state.updatedAt,
          schemaVersion: state.schemaVersion,
          legacyNotice: !!state.legacyNotice,
          legacyRecordCount: legacyRecordCount(),
          diagnosticCount: state.diagnostics.length
        }
      });
    }).catch(function (err) {
      sendResponse({ ok: false, error: String(err && err.message || err) });
    });
    return true;
  }

  if (message.type === 'getDiagnostics') {
    ensureLoaded().then(function () {
      sendResponse({
        ok: true,
        schemaVersion: state.schemaVersion,
        exportedAt: new Date().toISOString(),
        queries: state.queries,
        diagnostics: state.diagnostics,
        records: state.records.slice(-200)
      });
    }).catch(function (err) {
      sendResponse({ ok: false, error: String(err && err.message || err) });
    });
    return true;
  }

  if (message.type === 'addRecords') {
    ensureLoaded().then(function () {
      var changed = merge(message.records, message.queries, message.diagnostics);
      if (!changed) {
        refreshBadge();
        return null;
      }
      return persist();
    }).then(function () {
      sendResponse({ ok: true, companies: companyCount(), records: state.records.length });
    }).catch(function (err) {
      sendResponse({ ok: false, error: String(err && err.message || err) });
    });
    return true;
  }

  if (message.type === 'clearLegacy') {
    ensureLoaded().then(function () {
      state.records = state.records.filter(function (record) { return !!record.companyId; });
      rebuildIndex();
      return persist();
    }).then(function () {
      sendResponse({ ok: true, records: state.records.length });
    }).catch(function (err) {
      sendResponse({ ok: false, error: String(err && err.message || err) });
    });
    return true;
  }

  if (message.type === 'clear') {
    ensureLoaded().then(function () {
      state.records = [];
      state.queries = [];
      state.diagnostics = [];
      state.legacyNotice = false;
      index = Object.create(null);
      aliasIndex = Object.create(null);
      idIndex = Object.create(null);
      return persist();
    }).then(function () {
      sendResponse({ ok: true });
    }).catch(function (err) {
      sendResponse({ ok: false, error: String(err && err.message || err) });
    });
    return true;
  }

  return undefined;
});

chrome.action.onClicked.addListener(openPanel);

chrome.runtime.onInstalled.addListener(function () {
  ensureLoaded().then(refreshBadge);
});

chrome.runtime.onStartup.addListener(function () {
  ensureLoaded().then(refreshBadge);
});

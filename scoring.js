(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LeadScoring = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULT_CONFIG = {
    // 结构分 S
    structureWeight: 0.55,
    // 扩张分 E = 0.5×A + 0.5×R
    expansionWeight: 0.45,
    // 招聘强度 A = min(1, log2(1+jobCount) / strengthLogBase)
    strengthLogBase: 6,
    // 扩张比 R = min(1, jobCount / 估算人数 / ratioFull)，ratioFull=0.1 即 10% 视为满格
    ratioFull: 0.1,
    // 行业分只做微调：乘数 = industryBase + industryRange × I
    industryBase: 0.9,
    industryRange: 0.2,
    industryDefault: 0.6,
    // 硬性排除：jobCount≤smallJobCount，或 jobCount<smallJobCountThreshold 且在招/人数<smallRatio
    smallJobCount: 2,
    smallJobCountThreshold: 10,
    smallRatio: 0.01,
    smallCap: 35
  };

  // 招聘标题里的常见修饰词。归一化后只用于匹配，展示仍用原始岗位名。
  var MODIFIERS = /急聘|急招|高薪|双休|周末双休|包吃住|包住|提供住宿|可实习|应届|长期|兼职|全职|直招|热招|五险一金|五险|朝九晚五|不加班|远程办公|居家办公|可转正/g;
  var SENIORITY = /高级|资深|中级|初级|助理|见习/g;

  function toStr(value) {
    return String(value === null || value === undefined ? '' : value);
  }

  function round(value, digits) {
    var p = Math.pow(10, digits || 0);
    return Math.round(value * p) / p;
  }

  function normalizeTitle(raw) {
    var s = toStr(raw);
    if (!s) return '';
    // 全角转半角
    s = s.replace(/[\uFF01-\uFF5E]/g, function (ch) {
      return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
    }).replace(/\u3000/g, ' ');
    s = s.replace(MODIFIERS, '');
    // 括号里的补充说明（如“（B端）”“（急招）”）不参与匹配
    s = s.replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '');
    // 标题里常混入薪资/计薪方式（如“18-25K”“240-300元/天”“·14薪”），先去掉再匹配。
    s = s.replace(/\d+(?:\.\d+)?-\d+(?:\.\d+)?k(?:·?\d+薪)?/gi, ' ');
    s = s.replace(/\d+(?:\.\d+)?k(?:·?\d+薪)?/gi, ' ');
    s = s.replace(/\d+(?:\.\d+)?-\d+(?:\.\d+)?元\/[天时月周]/g, ' ');
    s = s.replace(/·?\d+薪/g, ' ');
    s = s.replace(SENIORITY, '');
    s = s.toLowerCase();
    // 保留 C++ / C# 等岗位名里的符号
    s = s.replace(/[^\u4e00-\u9fa5a-z0-9+#]/g, '');
    return s;
  }

  function estimateHeadcount(scale) {
    var s = toStr(scale).replace(/[\uFF01-\uFF5E]/g, function (ch) {
      return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
    }).replace(/[～~—－]/g, '-').replace(/\s+/g, '');
    if (!s) return 0;
    if (/10000|一万/.test(s)) return 20000;
    if (/1000-9999/.test(s)) return 5000;
    if (/500-999/.test(s)) return 750;
    if (/100-499/.test(s)) return 250;
    if (/20-99/.test(s)) return 60;
    if (/少于20|20人以下|20以下|小于20/.test(s)) return 10;
    return 0;
  }

  function normalizeIndustry(raw) {
    var s = toStr(raw).toLowerCase();
    if (!s) return '';
    s = s.replace(/\s+/g, '');
    return s.replace(/[-_/\\|,，、;；:：·.。()（）\[\]【】]/g, '');
  }

  // 行业分：强刚需 1.0 / 中等 0.6 / 弱 0.3 / 极弱 0.1，推断不出取中性 0.6。
  function createIndustryScorer(dictionary, config) {
    var cfg = {};
    Object.keys(DEFAULT_CONFIG).forEach(function (k) { cfg[k] = DEFAULT_CONFIG[k]; });
    if (config) Object.keys(config).forEach(function (k) { cfg[k] = config[k]; });
    var defaultScore = Number(cfg.industryDefault);
    if (isNaN(defaultScore)) defaultScore = 0.6;

    var terms = [];
    var rawEntries = dictionary && Array.isArray(dictionary.entries) ? dictionary.entries : [];
    rawEntries.forEach(function (entry, order) {
      if (!entry) return;
      var score = Number(entry.score);
      if (isNaN(score)) score = defaultScore;
      var normalized = {
        key: toStr(entry.key),
        aliases: Array.isArray(entry.aliases) ? entry.aliases.map(toStr) : [],
        score: score,
        tier: toStr(entry.tier)
      };
      [normalized.key].concat(normalized.aliases).forEach(function (term) {
        var norm = normalizeIndustry(term);
        if (!norm) return;
        terms.push({ norm: norm, entry: normalized, order: order });
      });
    });

    // 长词优先：“在线教育”要先于“教育”，“建筑设计”要先于“设计”。
    terms.sort(function (a, b) {
      if (b.norm.length !== a.norm.length) return b.norm.length - a.norm.length;
      return a.order - b.order;
    });

    function matchText(text) {
      var norm = normalizeIndustry(text);
      if (!norm) return null;
      for (var i = 0; i < terms.length; i++) {
        if (norm.indexOf(terms[i].norm) >= 0) {
          return { entry: terms[i].entry, term: terms[i].norm };
        }
      }
      return null;
    }

    // 优先详情页工商信息/行业字段，其次公司标签/简介关键词，最后公司名关键词。
    function infer(company) {
      var c = company || {};
      var hints = [
        { text: c.industry, source: c.industrySource || '行业字段' },
        { text: Array.isArray(c.tags) ? c.tags.join(' ') : c.tags, source: '公司标签' },
        { text: c.description, source: '公司简介' },
        { text: c.name, source: '公司名称' }
      ];
      for (var i = 0; i < hints.length; i++) {
        var hit = matchText(hints[i].text);
        if (hit) {
          return {
            industryScore: hit.entry.score,
            industryTier: hit.entry.tier,
            industrySource: hints[i].source,
            industryKeyword: hit.entry.key,
            industryMatchedTerm: hit.term
          };
        }
      }
      return {
        industryScore: defaultScore,
        industryTier: '中性',
        industrySource: '未推断（取中性0.6）',
        industryKeyword: '',
        industryMatchedTerm: ''
      };
    }

    return {
      infer: infer,
      matchText: matchText,
      entryCount: rawEntries.length,
      dictionaryVersion: toStr(dictionary && dictionary.version),
      defaultScore: defaultScore
    };
  }

  function createScorer(dictionary, config) {
    var cfg = {};
    Object.keys(DEFAULT_CONFIG).forEach(function (k) { cfg[k] = DEFAULT_CONFIG[k]; });
    if (config) Object.keys(config).forEach(function (k) { cfg[k] = config[k]; });

    var entries = [];
    var terms = [];
    var rawEntries = dictionary && Array.isArray(dictionary.entries) ? dictionary.entries : [];
    rawEntries.forEach(function (entry, order) {
      if (!entry) return;
      var score = Number(entry.score);
      if (isNaN(score)) score = 0;
      var normalizedEntry = {
        key: toStr(entry.key),
        aliases: Array.isArray(entry.aliases) ? entry.aliases.map(toStr) : [],
        score: score,
        tier: toStr(entry.tier),
        reason: toStr(entry.reason)
      };
      entries.push(normalizedEntry);
      [normalizedEntry.key].concat(normalizedEntry.aliases).forEach(function (term) {
        var norm = normalizeTitle(term);
        if (!norm || norm.length < 2) return;
        terms.push({ norm: norm, entry: normalizedEntry, order: order });
      });
    });

    // 长词优先，避免“销售内勤”被更短的“销售”抢先命中。
    terms.sort(function (a, b) {
      if (b.norm.length !== a.norm.length) return b.norm.length - a.norm.length;
      return a.order - b.order;
    });

    function matchTitle(title) {
      var norm = normalizeTitle(title);
      if (!norm) return null;
      for (var i = 0; i < terms.length; i++) {
        if (norm.indexOf(terms[i].norm) >= 0) {
          return { entry: terms[i].entry, term: terms[i].norm, normalizedTitle: norm };
        }
      }
      return null;
    }

    function scoreCompany(company) {
      var c = company || {};
      var titles = Array.isArray(c.jobs) ? c.jobs.map(toStr).filter(Boolean) : [];
      var matchedTitles = [];
      var unknownTitles = [];
      titles.forEach(function (title) {
        var hit = matchTitle(title);
        if (!hit) {
          unknownTitles.push(title);
          return;
        }
        matchedTitles.push({
          title: title,
          score: hit.entry.score,
          tier: hit.entry.tier,
          key: hit.entry.key,
          reason: hit.entry.reason,
          matchedTerm: hit.term
        });
      });

      var totalTitles = titles.length;
      var matchedCount = matchedTitles.length;
      var structureScore = matchedCount
        ? round(matchedTitles.reduce(function (sum, item) { return sum + Number(item.score || 0); }, 0) / matchedCount, 4)
        : 0;
      var coverage = totalTitles ? round(matchedCount / totalTitles, 4) : 0;
      var headcount = estimateHeadcount(c.scale);
      var jobCount = c.jobCount === null || c.jobCount === undefined || isNaN(Number(c.jobCount))
        ? null
        : Number(c.jobCount);

      // 招聘强度 A：绝对量，log2 压缩，5 个岗和 112 个岗能拉开但不线性爆炸。
      var strengthScore = jobCount !== null
        ? round(Math.min(1, (Math.log(1 + jobCount) / Math.LN2) / Number(cfg.strengthLogBase)), 4)
        : 0;
      // 扩张比 R：在招人数占估算人数的比例，10% 视为满格。
      var rawEmploymentRatio = (headcount && jobCount !== null) ? jobCount / headcount : null;
      var ratioScore = rawEmploymentRatio !== null
        ? round(Math.min(1, rawEmploymentRatio / Number(cfg.ratioFull)), 4)
        : 0;
      var expansionScore = round(0.5 * strengthScore + 0.5 * ratioScore, 4);

      var industry = cfg.industryScorer
        ? cfg.industryScorer.infer(c)
        : { industryScore: Number(cfg.industryDefault), industryTier: '中性', industrySource: '未加载行业词典', industryKeyword: '', industryMatchedTerm: '' };
      var industryScore = Number(industry.industryScore);
      if (isNaN(industryScore)) industryScore = Number(cfg.industryDefault);

      var scored = totalTitles > 0;
      // 行业只做 ±10% 微调，不参与主加权。
      var industryMultiplier = Number(cfg.industryBase) + Number(cfg.industryRange) * industryScore;
      var baseScore = Number(cfg.structureWeight) * structureScore + Number(cfg.expansionWeight) * expansionScore;
      var rawDemandScore = scored ? Math.round(100 * baseScore * industryMultiplier) : null;

      // 硬性排除：岗位太少，或在招人数不足公司人数的 1%，视为稳定/缩编。
      var capped = false;
      var capReason = '';
      if (scored && jobCount !== null) {
        var tooFew = jobCount <= Number(cfg.smallJobCount);
        var smallAndLow = jobCount < Number(cfg.smallJobCountThreshold) &&
          rawEmploymentRatio !== null && rawEmploymentRatio < Number(cfg.smallRatio);
        if (tooFew || smallAndLow) {
          capped = true;
          capReason = '招聘规模过小，可能处于稳定/缩编期（需求分封顶 ' + cfg.smallCap + '）';
        }
      }
      var demandScore = rawDemandScore === null ? null
        : (capped ? Math.min(rawDemandScore, Number(cfg.smallCap)) : rawDemandScore);
      var demandLevel = demandScore === null ? '未评分'
        : demandScore >= 70 ? '高'
          : demandScore >= 40 ? '中' : '低';

      var structureWord = structureScore >= 0.8 ? '岗位结构强'
        : structureScore >= 0.5 ? '岗位结构中等' : '岗位结构偏弱';
      var expansionWord = expansionScore >= 0.6 ? '扩招明显'
        : expansionScore >= 0.3 ? '有一定招聘' : '招聘规模偏小';
      var industryWord = industryScore >= 0.8 ? '行业强刚需'
        : industryScore <= 0.3 ? '行业偏弱' : '行业中性';
      var reasonText = capped
        ? capReason
        : (structureWord + '，' + expansionWord + '，' + industryWord + '只做微调');

      var coverageNote = '';
      if (!scored) coverageNote = '暂无岗位清单，未评分';
      else if (coverage < 0.5) coverageNote = '样本不足，仅供参考';
      else if (jobCount === null) coverageNote = '未获取岗位总数，招聘强度与扩张比按0计算';

      return {
        scored: scored,
        demandScore: demandScore,
        demandLevel: demandLevel,
        structureScore: structureScore,
        strengthScore: strengthScore,
        ratioScore: ratioScore,
        rawEmploymentRatio: rawEmploymentRatio === null ? null : round(rawEmploymentRatio, 4),
        expansionScore: expansionScore,
        industryScore: industryScore,
        industryTier: industry.industryTier,
        industrySource: industry.industrySource,
        industryKeyword: industry.industryKeyword,
        industryMatchedTerm: industry.industryMatchedTerm,
        industryMultiplier: round(industryMultiplier, 4),
        capped: capped,
        capReason: capReason,
        reasonText: reasonText,
        coverage: coverage,
        matchedTitles: matchedTitles,
        unknownTitles: unknownTitles,
        matchedCount: matchedCount,
        totalTitles: totalTitles,
        headcount: headcount,
        coverageNote: coverageNote
      };
    }

    return {
      normalizeTitle: normalizeTitle,
      estimateHeadcount: estimateHeadcount,
      matchTitle: matchTitle,
      scoreCompany: scoreCompany,
      dictionaryVersion: toStr(dictionary && dictionary.version),
      entryCount: entries.length,
      config: cfg
    };
  }

  return {
    createScorer: createScorer,
    createIndustryScorer: createIndustryScorer,
    normalizeTitle: normalizeTitle,
    normalizeIndustry: normalizeIndustry,
    estimateHeadcount: estimateHeadcount,
    DEFAULT_CONFIG: DEFAULT_CONFIG
  };
});

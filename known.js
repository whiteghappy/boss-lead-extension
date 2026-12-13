/*
 * 已知公司库：跨天查重用的紧凑索引。
 * 只存两个字段：knownIds（公司ID）与 knownNames（归一化后的工商全称 / 品牌名）。
 *
 * 归一化规则：
 * - 全角转半角（含全角空格）、删除所有空白与零宽字符；
 * - 英文转小写；
 * - 删除括号及其内容（()（）【】[]〔〕{}），比较时忽略，避免“（集团）”这类后缀造成漏判；
 * - 公司ID 只去空白、去 Excel 文本前缀，保留大小写（Boss 的 ID 大小写敏感）。
 *
 * 匹配优先级：公司ID → 工商全称 → 品牌名（品牌名仅在归一化长度 ≥ 2 时参与，避免单字误命中）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LeadKnown = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var VERSION = 1;

  var COLUMN_ALIASES = {
    id: ['公司id', '公司编号', 'companyid', 'encryptbrandid', 'brandid', 'company_id'],
    legal: ['工商名称', '工商企业名称', '企业名称', '企业全称', '公司全称', 'legalname', '注册名称'],
    name: ['公司名称', '公司名', '品牌名称', '品牌名', 'companyname', 'company', '名称']
  };

  function toHalfWidth(input) {
    var s = String(input === null || input === undefined ? '' : input);
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var code = s.charCodeAt(i);
      if (code >= 0xFF01 && code <= 0xFF5E) out += String.fromCharCode(code - 0xFEE0);
      else if (code === 0x3000) out += ' ';
      else out += s.charAt(i);
    }
    return out;
  }

  function stripBrackets(s) {
    var previous;
    var current = s;
    var re = /[（(【\[〔{][^）)】\]〕}]*[）)】\]〕}]/g;
    do {
      previous = current;
      current = current.replace(re, '');
    } while (current !== previous);
    return current;
  }

  // 名称归一化：只用于比较，不用于展示。
  function normalizeName(input) {
    var s = toHalfWidth(input);
    s = s.replace(/[\u200B-\u200D\uFEFF]/g, '');
    s = s.replace(/\s+/g, '');
    s = stripBrackets(s);
    s = s.replace(/[·•・]/g, '');
    return s.toLowerCase();
  }

  function normalizeId(input) {
    if (input === null || input === undefined) return '';
    var s = String(input).trim();
    s = s.replace(/^'/, '').replace(/\s+/g, '');
    if (/^\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, '');
    var m = s.match(/\/gongsi\/(?:job\/)?([A-Za-z0-9_~-]+?)(?:\.html)?(?:[?#]|$)/);
    if (m) s = m[1];
    return s;
  }

  function emptyLibrary() {
    return { version: VERSION, ids: [], names: [], updatedAt: '' };
  }

  function cleanList(value) {
    var seen = new Set();
    var out = [];
    (Array.isArray(value) ? value : []).forEach(function (item) {
      var s = String(item === null || item === undefined ? '' : item).trim();
      if (!s || seen.has(s)) return;
      seen.add(s);
      out.push(s);
    });
    return out;
  }

  function fromStorage(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    return {
      version: VERSION,
      ids: cleanList(src.ids),
      names: cleanList(src.names),
      updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : ''
    };
  }

  function headerKey(value) {
    return toHalfWidth(value).replace(/\s+/g, '').toLowerCase();
  }

  function matchHeader(text) {
    var key = headerKey(text);
    if (!key) return '';
    var kinds = Object.keys(COLUMN_ALIASES);
    for (var i = 0; i < kinds.length; i++) {
      if (COLUMN_ALIASES[kinds[i]].indexOf(key) >= 0) return kinds[i];
    }
    return '';
  }

  // 在二维数组里定位表头，并抽出“公司ID / 工商名称 / 公司名称”三列。
  function entriesFromRows(rows) {
    var list = Array.isArray(rows) ? rows : [];
    var scan = Math.min(list.length, 20);
    var best = null;
    for (var r = 0; r < scan; r++) {
      var row = list[r] || [];
      var columns = { id: -1, legal: -1, name: -1 };
      var score = 0;
      for (var c = 0; c < row.length; c++) {
        var kind = matchHeader(row[c]);
        if (kind && columns[kind] < 0) {
          columns[kind] = c;
          score++;
        }
      }
      if (score > 0 && (!best || score > best.score)) {
        best = { row: r, columns: columns, score: score };
      }
    }
    if (!best) {
      throw new Error('未找到表头：需要包含「公司ID」「公司名称」「工商名称」中的至少一列');
    }
    var entries = [];
    var skipped = 0;
    for (var i = best.row + 1; i < list.length; i++) {
      var cells = list[i] || [];
      var companyId = best.columns.id >= 0 ? cells[best.columns.id] : '';
      var legalName = best.columns.legal >= 0 ? cells[best.columns.legal] : '';
      var name = best.columns.name >= 0 ? cells[best.columns.name] : '';
      if (best.columns.id < 0) companyId = '';
      if (best.columns.legal < 0) legalName = '';
      if (best.columns.name < 0) name = '';
      companyId = String(companyId === null || companyId === undefined ? '' : companyId).trim();
      legalName = String(legalName === null || legalName === undefined ? '' : legalName).trim();
      name = String(name === null || name === undefined ? '' : name).trim();
      if (!companyId && !legalName && !name) {
        skipped++;
        continue;
      }
      entries.push({ companyId: companyId, legalName: legalName, name: name });
    }
    return {
      entries: entries,
      skipped: skipped,
      headerRow: best.row + 1,
      columns: best.columns
    };
  }

  // 合并条目：只新增未见过的 ID / 名称。
  function addEntries(library, entries) {
    var lib = library && typeof library === 'object' ? library : emptyLibrary();
    var ids = new Set(cleanList(lib.ids));
    var names = new Set(cleanList(lib.names));
    var addedIds = 0;
    var addedNames = 0;
    var addedRows = 0;
    var totalRows = 0;
    (Array.isArray(entries) ? entries : []).forEach(function (entry) {
      if (!entry) return;
      totalRows++;
      var before = addedIds + addedNames;
      var id = normalizeId(entry.companyId !== undefined ? entry.companyId : entry.id);
      if (id && !ids.has(id)) {
        ids.add(id);
        addedIds++;
      }
      [entry.legalName, entry.name, entry.legal, entry.company].forEach(function (raw) {
        var normalized = normalizeName(raw);
        if (!normalized || names.has(normalized)) return;
        names.add(normalized);
        addedNames++;
      });
      if (addedIds + addedNames > before) addedRows++;
    });
    return {
      lib: {
        version: VERSION,
        ids: Array.from(ids),
        names: Array.from(names),
        updatedAt: new Date().toISOString()
      },
      addedIds: addedIds,
      addedNames: addedNames,
      addedRows: addedRows,
      totalRows: totalRows
    };
  }

  function createMatcher(library) {
    var lib = library && typeof library === 'object' ? library : emptyLibrary();
    var ids = new Set(cleanList(lib.ids));
    var names = new Set(cleanList(lib.names));
    return {
      size: { ids: ids.size, names: names.size },
      match: function (company) {
        if (!company) return '';
        var id = normalizeId(company.companyId !== undefined ? company.companyId : company.id);
        if (id && ids.has(id)) return 'id';
        var legal = normalizeName(company.legalName !== undefined ? company.legalName : company.legal);
        if (legal.length >= 2 && names.has(legal)) return 'legalName';
        var brand = normalizeName(
          company.name !== undefined ? company.name
            : (company.company !== undefined ? company.company : company.companyName)
        );
        if (brand.length >= 2 && names.has(brand)) return 'name';
        return '';
      }
    };
  }

  function memberCount(library) {
    var lib = library || emptyLibrary();
    return (Array.isArray(lib.ids) ? lib.ids.length : 0) + (Array.isArray(lib.names) ? lib.names.length : 0);
  }

  function storageBytes(library) {
    var text = JSON.stringify(library || emptyLibrary());
    if (typeof Buffer !== 'undefined' && Buffer.byteLength) return Buffer.byteLength(text);
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
    return text.length;
  }

  function formatCount(n) {
    var num = Number(n) || 0;
    return num >= 10000 ? (Math.round(num / 100) / 100) + ' 万' : String(num);
  }

  return {
    VERSION: VERSION,
    COLUMN_ALIASES: COLUMN_ALIASES,
    normalizeName: normalizeName,
    normalizeId: normalizeId,
    emptyLibrary: emptyLibrary,
    fromStorage: fromStorage,
    entriesFromRows: entriesFromRows,
    addEntries: addEntries,
    createMatcher: createMatcher,
    memberCount: memberCount,
    storageBytes: storageBytes,
    formatCount: formatCount
  };
});

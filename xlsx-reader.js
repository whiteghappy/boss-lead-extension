/*
 * 极简 XLSX 读取器：自己解 ZIP（DecompressionStream('deflate-raw')）+ 解析 sheet1.xml。
 * 不依赖第三方库、不联网，只用于把“插件自己导出的历史 Excel”读成二维数组。
 *
 * 容错范围：
 * - ZIP 存储(0) 与 deflate(8) 两种压缩方式；中央目录定位，忽略本地头里的 0 长度；
 * - 共享字符串(sharedStrings) / inlineStr / str / 数字 / 布尔；
 * - 缺列、空行、稀疏单元格（合并单元格只有左上角有值）按空值处理；
 * - 数字型公司 ID 原样转成字符串。
 *
 * CSV 也一并支持（UTF-8 BOM、引号转义、CRLF）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LeadXlsxReader = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function u16(view, offset) { return view.getUint16(offset, true); }
  function u32(view, offset) { return view.getUint32(offset, true); }

  function decodeUtf8(bytes) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function findEocd(bytes, view) {
    var min = Math.max(0, bytes.length - 66000);
    for (var i = bytes.length - 22; i >= min; i--) {
      if (u32(view, i) === 0x06054b50) return i;
    }
    return -1;
  }

  // 从中央目录读出每个文件在 ZIP 里的位置与压缩方式。
  function readEntries(bytes) {
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var eocd = findEocd(bytes, view);
    if (eocd < 0) throw new Error('不是有效的 xlsx（未找到 ZIP 目录）');
    var count = u16(view, eocd + 10);
    var cdOffset = u32(view, eocd + 16);
    if (!count || cdOffset >= bytes.length) throw new Error('xlsx 目录为空或已损坏');
    var entries = [];
    var pos = cdOffset;
    for (var i = 0; i < count; i++) {
      if (pos + 46 > bytes.length || u32(view, pos) !== 0x02014b50) break;
      var method = u16(view, pos + 10);
      var compSize = u32(view, pos + 20);
      var nameLen = u16(view, pos + 28);
      var extraLen = u16(view, pos + 30);
      var commentLen = u16(view, pos + 32);
      var localOffset = u32(view, pos + 42);
      var name = decodeUtf8(bytes.subarray(pos + 46, pos + 46 + nameLen));
      entries.push({ name: name, method: method, compSize: compSize, localOffset: localOffset });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    if (!entries.length) throw new Error('xlsx 目录解析失败');
    return { bytes: bytes, view: view, entries: entries };
  }

  function localData(zip, entry) {
    var pos = entry.localOffset;
    if (pos + 30 > zip.bytes.length || u32(zip.view, pos) !== 0x04034b50) {
      throw new Error('xlsx 内部文件头损坏：' + entry.name);
    }
    var nameLen = u16(zip.view, pos + 26);
    var extraLen = u16(zip.view, pos + 28);
    var start = pos + 30 + nameLen + extraLen;
    return zip.bytes.subarray(start, start + entry.compSize);
  }

  function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      return Promise.reject(new Error('当前浏览器不支持 DecompressionStream，请升级 Chrome/Edge 后重试'));
    }
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Response(stream).arrayBuffer().then(function (buf) {
      return new Uint8Array(buf);
    });
  }

  function entryBytes(zip, entry) {
    var raw = localData(zip, entry);
    if (entry.method === 0) return Promise.resolve(raw);
    if (entry.method === 8) return inflateRaw(raw);
    return Promise.reject(new Error('xlsx 使用了不支持的压缩方式：' + entry.method));
  }

  function decodeXml(text) {
    return String(text || '')
      .replace(/&#x([0-9a-fA-F]+);/g, function (m, hex) {
        try { return String.fromCodePoint(parseInt(hex, 16)); } catch (e) { return m; }
      })
      .replace(/&#(\d+);/g, function (m, dec) {
        try { return String.fromCodePoint(parseInt(dec, 10)); } catch (e) { return m; }
      })
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  function attr(attrs, name) {
    var m = new RegExp('(?:^|\\s)' + name + '="([^"]*)"').exec(String(attrs || ''));
    return m ? decodeXml(m[1]) : '';
  }

  function textOf(xml, tag) {
    var out = [];
    var re = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + tag + '>', 'g');
    var m;
    while ((m = re.exec(xml))) out.push(decodeXml(m[1]));
    return out.join('');
  }

  function parseSharedStrings(xml) {
    var list = [];
    var re = /<si\b([^>]*?)(?:\/>|>([\s\S]*?)<\/si>)/g;
    var m;
    while ((m = re.exec(xml))) {
      var inner = String(m[2] || '').replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
      list.push(textOf(inner, 't'));
    }
    return list;
  }

  function colFromRef(ref) {
    var letters = String(ref || '').match(/^[A-Za-z]+/);
    if (!letters) return -1;
    var s = letters[0].toUpperCase();
    var n = 0;
    for (var i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64);
    return n - 1;
  }

  function parseSheetXml(xml, sharedStrings) {
    var rows = [];
    var shared = sharedStrings || [];
    var rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
    var rowMatch;
    var nextIndex = 0;
    while ((rowMatch = rowRe.exec(xml))) {
      var rowAttr = rowMatch[1] || '';
      var body = rowMatch[2] || '';
      var rowRef = parseInt(attr(rowAttr, 'r'), 10);
      var rowIndex = isFinite(rowRef) && rowRef > 0 ? rowRef - 1 : nextIndex;
      nextIndex = rowIndex + 1;
      var cells = [];
      var cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      var cellMatch;
      var seq = 0;
      while ((cellMatch = cellRe.exec(body))) {
        var cAttr = cellMatch[1] || '';
        var inner = cellMatch[2] || '';
        var ref = attr(cAttr, 'r');
        var col = ref ? colFromRef(ref) : seq;
        if (!(col >= 0)) col = seq;
        seq = col + 1;
        var type = attr(cAttr, 't');
        var value = '';
        if (type === 's') {
          var idx = parseInt(textOf(inner, 'v'), 10);
          value = shared[idx] === undefined ? '' : shared[idx];
        } else if (type === 'inlineStr') {
          value = textOf(inner, 't');
        } else if (type === 'str' || type === 'b' || type === 'e') {
          value = textOf(inner, 'v');
        } else {
          value = textOf(inner, 'v');
        }
        if (value !== '') cells[col] = value;
      }
      rows[rowIndex] = cells;
    }
    for (var i = 0; i < rows.length; i++) {
      if (!rows[i]) rows[i] = [];
    }
    return rows;
  }

  function sheetNumber(name) {
    var m = String(name || '').match(/sheet(\d+)\.xml$/);
    return m ? parseInt(m[1], 10) : 9999;
  }

  function toBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (input && input.buffer instanceof ArrayBuffer) return new Uint8Array(input.buffer);
    throw new Error('需要 ArrayBuffer 或 Uint8Array');
  }

  // 读所有工作表，返回 [{ name, rows }]（按 sheet1、sheet2 顺序）。
  function readSheets(input) {
    var bytes;
    try { bytes = toBytes(input); } catch (e) { return Promise.reject(e); }
    if (!bytes.length) return Promise.reject(new Error('文件为空'));
    var zip;
    try { zip = readEntries(bytes); } catch (e) { return Promise.reject(e); }
    var byName = Object.create(null);
    zip.entries.forEach(function (e) { byName[e.name] = e; });
    var sheets = zip.entries.filter(function (e) {
      return /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name);
    }).sort(function (a, b) {
      return sheetNumber(a.name) - sheetNumber(b.name);
    });
    if (!sheets.length) return Promise.reject(new Error('xlsx 里没有工作表'));

    var sharedPromise = byName['xl/sharedStrings.xml']
      ? entryBytes(zip, byName['xl/sharedStrings.xml']).then(function (b) {
        return parseSharedStrings(decodeUtf8(b));
      })
      : Promise.resolve([]);
    return sharedPromise.then(function (shared) {
      return Promise.all(sheets.map(function (entry) {
        return entryBytes(zip, entry).then(function (b) {
          return { name: entry.name, rows: parseSheetXml(decodeUtf8(b), shared) };
        });
      }));
    }).then(function (list) {
      var filled = list.filter(function (sheet) { return sheet.rows.length > 0; });
      if (!filled.length) throw new Error('工作表里没有数据');
      return filled;
    });
  }

  // 读第一个工作表，返回二维数组（行内是稀疏数组的实值）。
  function readRows(input) {
    return readSheets(input).then(function (sheets) {
      return sheets[0].rows;
    });
  }

  // CSV：支持 BOM、双引号转义、CRLF/LF。
  function parseCsv(text) {
    var s = String(text || '').replace(/^\uFEFF/, '');
    var rows = [];
    var row = [];
    var field = '';
    var quoted = false;
    var i = 0;
    while (i < s.length) {
      var ch = s.charAt(i);
      if (quoted) {
        if (ch === '"') {
          if (s.charAt(i + 1) === '"') { field += '"'; i += 2; continue; }
          quoted = false; i++; continue;
        }
        field += ch; i++; continue;
      }
      if (ch === '"') { quoted = true; i++; continue; }
      if (ch === ',') { row.push(field); field = ''; i++; continue; }
      if (ch === '\r') { i++; continue; }
      if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
      field += ch; i++;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  function readRowsFromCsv(text) {
    return Promise.resolve(parseCsv(text));
  }

  return {
    readRows: readRows,
    readSheets: readSheets,
    readRowsFromCsv: readRowsFromCsv,
    parseCsv: parseCsv,
    parseSheetXml: parseSheetXml,
    parseSharedStrings: parseSharedStrings,
    colFromRef: colFromRef
  };
});

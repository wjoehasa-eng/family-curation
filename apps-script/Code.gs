/**
 * 우리집 큐레이션 — Apps Script 웹앱 (items / muse_queue)
 *
 * 설치·배포 방법은 같은 폴더의 README.md 를 참고하세요.
 * 이 파일에는 스프레드시트 ID·배포 URL·개인정보를 넣지 않습니다.
 */

var DEFAULT_ITEM_HEADERS = [
  'id', 'category', 'date', 'title', 'subtitle', 'summary',
  'details_json', 'tags', 'link', 'source', 'status', 'note', 'updated_at'
];
var DEFAULT_MUSE_HEADERS = [
  'id', 'created_at', 'category', 'prompt', 'context',
  'status', 'result_count', 'reply_summary', 'target', 'replied_at'
];

var ITEMS_SHEET = 'items';
var MUSE_SHEET = 'muse_queue';
var MAX_BULK = 500;

/* ─────────────────────────────  진입점  ───────────────────────────── */

function doGet(e) {
  var res = route_(e, {});
  // 다른 출처에서 fetch 가 막힐 때를 위한 JSONP 폴백(?callback=이름)
  var cb = e && e.parameter && e.parameter.callback;
  if (cb && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cb)) {
    return ContentService
      .createTextOutput(cb + '(' + res.getContent() + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return res;
}

function doPost(e) {
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return out_({ ok: false, error: 'BAD_JSON', message: '요청 본문(JSON)을 읽지 못했습니다.' });
  }
  return route_(e, body);
}

/* ─────────────────────────────  라우팅  ───────────────────────────── */

function route_(e, body) {
  var params = (e && e.parameter) || {};
  var action = String(body.action || params.action || 'list');

  try {
    var ss = ss_();

    if (action === 'ping') {
      return out_({ ok: true, action: 'ping', app: 'family-curation', server_time: now_() });
    }

    var lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      switch (action) {
        case 'list':
          return out_(list_(ss));

        case 'upsertItem':
          return out_(upsertItem_(ss, body));

        case 'deleteItem':
          return out_(deleteItem_(ss, body));

        case 'bulkUpsert':
          return out_(bulkUpsert_(ss, body));

        case 'enqueueMuse':
          return out_(enqueueMuse_(ss, body));

        case 'updateMuseQueue':
          return out_(updateMuseQueue_(ss, body));

        default:
          return out_({ ok: false, error: 'UNKNOWN_ACTION', message: '알 수 없는 action 입니다: ' + action });
      }
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return out_({
      ok: false,
      error: 'SERVER_ERROR',
      message: String((err && err.message) || err)
    });
  }
}

/* ─────────────────────────────  액션  ───────────────────────────── */

function list_(ss) {
  var items = readAll_(sheet_(ss, ITEMS_SHEET, DEFAULT_ITEM_HEADERS), DEFAULT_ITEM_HEADERS);
  var muse = readAll_(sheet_(ss, MUSE_SHEET, DEFAULT_MUSE_HEADERS), DEFAULT_MUSE_HEADERS);
  return {
    ok: true,
    action: 'list',
    items: items,
    muse: muse,
    counts: { items: items.length, muse: muse.length },
    server_time: now_()
  };
}

function upsertItem_(ss, body) {
  var item = body.item || body;
  if (!item || !item.id) {
    return { ok: false, error: 'EMPTY_PAYLOAD', message: 'id 가 없는 항목은 저장할 수 없습니다.' };
  }
  var sheet = sheet_(ss, ITEMS_SHEET, DEFAULT_ITEM_HEADERS);
  var saved = upsertRow_(sheet, DEFAULT_ITEM_HEADERS, item, 'id');
  return { ok: true, action: 'upsertItem', item: saved, server_time: now_() };
}

function deleteItem_(ss, body) {
  var id = String(body.id || (body.item && body.item.id) || '').trim();
  if (!id) {
    return { ok: false, error: 'EMPTY_PAYLOAD', message: '삭제할 id 가 없습니다.' };
  }
  var sheet = sheet_(ss, ITEMS_SHEET, DEFAULT_ITEM_HEADERS);
  var removed = deleteRow_(sheet, 'id', id);
  if (!removed) {
    return { ok: false, error: 'NOT_FOUND', message: '해당 id 의 항목을 찾지 못했습니다: ' + id };
  }
  return { ok: true, action: 'deleteItem', id: id, server_time: now_() };
}

function bulkUpsert_(ss, body) {
  var rows = body.items;
  if (!rows || !rows.length) {
    return { ok: false, error: 'EMPTY_PAYLOAD', message: '가져올 항목이 비어 있어 시트를 건드리지 않았습니다.' };
  }
  if (rows.length > MAX_BULK) {
    return { ok: false, error: 'TOO_MANY', message: '한 번에 ' + MAX_BULK + '건까지만 저장할 수 있습니다.' };
  }
  var sheet = sheet_(ss, ITEMS_SHEET, DEFAULT_ITEM_HEADERS);
  var saved = 0;
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (!row || !row.id) continue;
    upsertRow_(sheet, DEFAULT_ITEM_HEADERS, row, 'id');
    saved++;
  }
  return { ok: true, action: 'bulkUpsert', saved: saved, server_time: now_() };
}

function enqueueMuse_(ss, body) {
  var req = body.request || body;
  var prompt = String(req.prompt || '').trim();
  if (!prompt) {
    return { ok: false, error: 'EMPTY_PAYLOAD', message: '탐색 요청 내용이 비어 있습니다.' };
  }
  var row = {
    id: 'mq-' + Utilities.formatDate(new Date(), tz_(), 'yyyyMMddHHmmss') + '-' + Math.floor(Math.random() * 900 + 100),
    created_at: now_(),
    category: String(req.category || 'chef'),
    prompt: prompt,
    context: String(req.context || ''),
    status: 'pending',
    result_count: 0,
    reply_summary: '',
    target: String(req.target || 'muse'),
    replied_at: ''
  };
  var sheet = sheet_(ss, MUSE_SHEET, DEFAULT_MUSE_HEADERS);
  appendRow_(sheet, DEFAULT_MUSE_HEADERS, row);
  return { ok: true, action: 'enqueueMuse', request: row, server_time: now_() };
}

function updateMuseQueue_(ss, body) {
  var row = body.request || body;
  if (!row || !row.id) {
    return { ok: false, error: 'EMPTY_PAYLOAD', message: 'id 가 없는 요청은 갱신할 수 없습니다.' };
  }
  var sheet = sheet_(ss, MUSE_SHEET, DEFAULT_MUSE_HEADERS);
  var saved = upsertRow_(sheet, DEFAULT_MUSE_HEADERS, row, 'id');
  return { ok: true, action: 'updateMuseQueue', request: saved, server_time: now_() };
}

/* ─────────────────────────────  시트 유틸  ───────────────────────────── */

function ss_() {
  return SpreadsheetApp.getActiveSpreadsheet();
}

function tz_() {
  var tz = '';
  try { tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(); } catch (e) {}
  return tz || Session.getScriptTimeZone();
}

function now_() {
  return Utilities.formatDate(new Date(), tz_(), "yyyy-MM-dd'T'HH:mm:ss");
}

function sheet_(ss, name, defaults) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  ensureHeaders_(sheet, defaults);
  return sheet;
}

function ensureHeaders_(sheet, defaults) {
  var lastCol = sheet.getLastColumn();
  var lastRow = sheet.getLastRow();
  var first = lastCol > 0 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  var hasHeader = first.some(function (v) { return String(v).trim() !== ''; });

  if (!hasHeader) {
    sheet.getRange(1, 1, 1, defaults.length).setValues([defaults]);
    sheet.setFrozenRows(1);
    return defaults;
  }

  // 기존 헤더를 존중하고, 빠진 필수 열은 끝에 덧붙인다(데이터는 건드리지 않음).
  var head = first.map(function (v) { return String(v).trim(); });
  var missing = defaults.filter(function (h) { return head.indexOf(h) === -1; });
  if (missing.length) {
    sheet.getRange(1, head.length + 1, 1, missing.length).setValues([missing]);
    head = head.concat(missing);
  }
  return head;
}

function headersOf_(sheet, defaults) {
  var lastCol = Math.max(sheet.getLastColumn(), defaults.length);
  var head = sheet.getRange(1, 1, 1, lastCol).getValues()[0]
    .map(function (v) { return String(v).trim(); });
  return head;
}

function readAll_(sheet, defaults) {
  var head = headersOf_(sheet, defaults);
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet.getRange(2, 1, lastRow - 1, head.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var empty = true;
    var obj = {};
    for (var c = 0; c < head.length; c++) {
      if (!head[c]) continue;
      var v = row[c];
      if (v instanceof Date) {
        v = Utilities.formatDate(v, tz_(), 'yyyy-MM-dd');
      }
      obj[head[c]] = v === null || v === undefined ? '' : String(v);
      if (String(obj[head[c]]).trim() !== '') empty = false;
    }
    if (!empty) out.push(obj);
  }
  return out;
}

function appendRow_(sheet, defaults, obj) {
  var head = headersOf_(sheet, defaults);
  var values = head.map(function (h) { return cellValue_(obj[h]); });
  sheet.appendRow(values);
}

function upsertRow_(sheet, defaults, obj, keyField) {
  var head = headersOf_(sheet, defaults);
  var key = String(obj[keyField] || '').trim();
  var lastRow = sheet.getLastRow();

  if (lastRow >= 2) {
    var keyCol = head.indexOf(keyField) + 1;
    if (keyCol > 0) {
      var keys = sheet.getRange(2, keyCol, lastRow - 1, 1).getValues();
      for (var i = 0; i < keys.length; i++) {
        if (String(keys[i][0]).trim() === key) {
          var rowNum = i + 2;
          var current = sheet.getRange(rowNum, 1, 1, head.length).getValues()[0];
          var merged = {};
          for (var c = 0; c < head.length; c++) {
            if (!head[c]) continue;
            merged[head[c]] = current[c] instanceof Date
              ? Utilities.formatDate(current[c], tz_(), 'yyyy-MM-dd')
              : (current[c] === null || current[c] === undefined ? '' : String(current[c]));
          }
          for (var k in obj) {
            if (Object.prototype.hasOwnProperty.call(obj, k) && head.indexOf(k) !== -1 && obj[k] !== undefined) {
              merged[k] = obj[k];
            }
          }
          if (head.indexOf('updated_at') !== -1 && !obj.updated_at) merged.updated_at = now_();
          var values = head.map(function (h) { return cellValue_(merged[h]); });
          sheet.getRange(rowNum, 1, 1, head.length).setValues([values]);
          return merged;
        }
      }
    }
  }

  if (!obj.updated_at && head.indexOf('updated_at') !== -1) obj.updated_at = now_();
  appendRow_(sheet, defaults, obj);
  return obj;
}

function deleteRow_(sheet, keyField, key) {
  var head = headersOf_(sheet, DEFAULT_ITEM_HEADERS);
  var keyCol = head.indexOf(keyField) + 1;
  var lastRow = sheet.getLastRow();
  if (keyCol < 1 || lastRow < 2) return false;
  var keys = sheet.getRange(2, keyCol, lastRow - 1, 1).getValues();
  for (var i = 0; i < keys.length; i++) {
    if (String(keys[i][0]).trim() === key) {
      sheet.deleteRow(i + 2);
      return true;
    }
  }
  return false;
}

function cellValue_(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }
  return v;
}

/* ─────────────────────────────  응답  ───────────────────────────── */

function out_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

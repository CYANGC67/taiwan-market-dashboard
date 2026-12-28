'use strict';
/* 台股看盤終端 v2026.12.28.2
   資料來源：
   - 台股個股：鉅亨 ws.api.cnyes.com（CORS *，每批最多 200 檔）
   - 美股期貨（ES/NQ/YM）：新浪 hq.sinajs.cn script 標籤（gbk，每 8 秒重載）
   - 加權/日經/KOSPI/上證/深證/恒生：東方財富 push2 節點 82/48 輪替
     （fetch，逾時 4 秒，失敗換節點；亞股兩節點皆失敗才用新浪備援，
       加權改用 global.json MIS 快照備援，每 8 秒）
   - 櫃買/費半：站內快照 data/global.json（每 8 秒重抓）
   - 當日分時：東財 trends2（加權/亞股）/新浪 minLine_1d（期貨）每 60 秒；
     櫃買/費半用 global.json intraday 快照分時。與價格同來源同延遲，
     嚴禁用多日日線假裝分時；休市顯示最近交易日並標日期。
   - 主檔/歷史：data/master.json、data/history.json
   原則：失敗保留上一筆真實資料並標示，絕不產生模擬數字。 */

var VERSION = 'v2026.12.28.2';
var WATCHLIST_KEY = 'tw-market-dashboard-watchlist-v1';
var DEFAULT_WATCHLIST = ['1569', '8033', '4991', '2455', '3081', '6442', '4979', '6426', '3324', '3017'];
var CNYES_CHUNK = 200;
var REFRESH_MS = 8000;
var SCAN_MS = 25000;

/* 指數定義（顯示順序） */
var INDEX_DEFS = [
  { key: 'TAIEX', label: '台股加權',      kind: 'eastmoney', eastmoney: '100.TWII', snapshotFallback: true },
  { key: 'OTC',   label: '櫃買指數',      kind: 'snapshot' },
  { key: 'ES',    label: 'S&P 500 期貨',  kind: 'sina', sina: 'hf_ES', sinaMin: 'ES' },
  { key: 'NQ',    label: 'Nasdaq 期貨',   kind: 'sina', sina: 'hf_NQ', sinaMin: 'NQ' },
  { key: 'YM',    label: '道瓊期貨',      kind: 'sina', sina: 'hf_YM', sinaMin: 'YM' },
  { key: 'SOX',   label: '費城半導體',    kind: 'snapshot' },
  { key: 'NKY',   label: '日經 225',      kind: 'eastmoney', eastmoney: '100.N225', sina: 'b_NKY' },
  { key: 'KOSPI', label: 'KOSPI',         kind: 'eastmoney', eastmoney: '100.KS11', sina: 'b_KOSPI' },
  { key: 'SSE',   label: '上證指數',      kind: 'eastmoney', eastmoney: '1.000001', sina: 'sh000001' },
  { key: 'SZSE',  label: '深證成指',      kind: 'eastmoney', eastmoney: '0.399001', sina: 'sz399001' },
  { key: 'HSI',   label: '恒生指數',      kind: 'eastmoney', eastmoney: '100.HSI',  sina: 'b_HSI' }
];
/* 已知延遲來源：快照類 OTC/SOX，落後顯示琥珀色「延遲約 X 分」；
   若落後超過 20 分鐘視為快照真的停更，升級紅色「過期」。
   加權改東財即時主源，不再列已知延遲（快照備援帶 delay_note/stale 時仍算）。 */
var KNOWN_DELAYED = { OTC: 1, SOX: 1 };
var DELAYED_RED_THRESHOLD_MIN = 20;

var state = {
  master: [],               // [[code,name,industry,type],...]
  masterMap: {},            // code -> {code,name,industry,type}
  masterDate: null,
  history: null,            // {date,dates,data}
  historyStats: {},         // code -> 統計快取
  quotes: {},               // code -> 報價物件
  watchlist: [],
  indices: {},              // key -> 指數狀態
  industrySort: 'heat',
  expandedIndustry: null,
  industries: [],           // 最近一次聚合結果
  scanning: false,
  scanCoverage: null,       // 0~1
  scanUpdatedAt: null,
  scanError: null,
  watchUpdatedAt: null,
  watchError: null,
  sinaUpdatedAt: null,
  sinaError: null,
  eastmoneyUpdatedAt: null, // 亞股最近一次東財成功時間
  eastmoneyError: null,     // 最近一輪東財是否全數失敗（部分失敗看各卡來源）
  asiaFallbackCount: 0,     // 最近一輪改用新浪備援的亞股檔數
  asiaError: null,          // 最近一輪東財＋新浪皆失敗的亞股訊息
  globalUpdatedAt: null,    // 最後成功抓 global.json 的時間
  globalGeneratedAt: null,  // 快照產生時間
  globalError: null,
  dataErrors: {},           // master/history/global -> 錯誤訊息
  modalCode: null,
  lastRefetchAt: {},        // 過期自動重抓冷卻：sina/asia/global -> ts
  startedAt: Date.now()
};
INDEX_DEFS.forEach(function (d) {
  state.indices[d.key] = {
    key: d.key, label: d.label, kind: d.kind,
    sina: d.sina || null, eastmoney: d.eastmoney || null,
    sinaMin: d.sinaMin || null, snapshotFallback: !!d.snapshotFallback,
    price: null, prev: null, time: null, source: null,
    delayNote: null, stale: false,
    intraday: null, intradayError: null, /* {date,points:[{t,m,price}],prev,source,updatedAt} */
    liveEverOk: false, lastError: null, lastOkAt: null
  };
});

/* ================= 工具 ================= */
function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function num(v) {
  if (v == null || v === '') return null;
  var n = Number(v);
  return isFinite(n) ? n : null;
}
function fmtInt(v) {
  if (v == null || !isFinite(v)) return '—';
  return Math.round(v).toLocaleString('en-US');
}
function fmtPrice(v, decimals) {
  if (v == null || !isFinite(v)) return '—';
  var d = decimals == null ? 2 : decimals;
  return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtStockPrice(v) {
  if (v == null || !isFinite(v)) return '—';
  return fmtPrice(v, v >= 1000 ? 0 : 2);
}
function fmtPct(v) {
  if (v == null || !isFinite(v)) return '—';
  return (v > 0 ? '+' : '') + v.toFixed(2) + '%';
}
function fmtSigned(v, decimals) {
  if (v == null || !isFinite(v)) return '—';
  return (v > 0 ? '+' : '') + fmtPrice(v, decimals == null ? 2 : decimals);
}
function fmtAmount(v) { /* 元 -> 億/萬 */
  if (v == null || !isFinite(v) || v <= 0) return '—';
  if (v >= 1e8) return (v / 1e8).toFixed(2) + ' 億';
  if (v >= 1e4) return (v / 1e4).toFixed(1) + ' 萬';
  return fmtInt(v);
}
function dirClass(v) {
  if (v == null || !isFinite(v) || v === 0) return 'flat';
  return v > 0 ? 'up' : 'down';
}
function median(arr) {
  if (!arr.length) return null;
  var s = arr.slice().sort(function (a, b) { return a - b; });
  var m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* 台北時間零件（用 Intl，不依賴使用者裝置時區） */
var tpFmt = null, nyFmt = null;
try {
  tpFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei', weekday: 'short', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
  nyFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
} catch (e) { /* 舊瀏覽器退回裝置時間，見 tzParts */ }
var WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
function tzParts(fmt, date) {
  if (fmt) {
    var out = {};
    fmt.formatToParts(date).forEach(function (p) { out[p.type] = p.value; });
    return {
      weekday: WEEKDAY_MAP[out.weekday],
      year: Number(out.year), month: Number(out.month), day: Number(out.day),
      hour: Number(out.hour) % 24, minute: Number(out.minute), second: Number(out.second)
    };
  }
  return {
    weekday: date.getDay(), year: date.getFullYear(), month: date.getMonth() + 1,
    day: date.getDate(), hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds()
  };
}
function taipeiParts(date) { return tzParts(tpFmt, date || new Date()); }
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function fmtTaipeiTime(date) {
  if (!date || isNaN(date.getTime())) return '—';
  var p = taipeiParts(date);
  return pad2(p.hour) + ':' + pad2(p.minute) + ':' + pad2(p.second);
}
function fmtTaipeiDateTime(date) {
  if (!date || isNaN(date.getTime())) return '—';
  var p = taipeiParts(date);
  return p.year + '-' + pad2(p.month) + '-' + pad2(p.day) + ' ' + fmtTaipeiTime(date);
}
function taipeiTodayStr() {
  var p = taipeiParts(new Date());
  return p.year + '-' + pad2(p.month) + '-' + pad2(p.day);
}
/* 把「台北日期字串 + HH:MM:SS」轉成 Date（台北 = UTC+8，無夏令時間） */
function taipeiDateTimeToDate(dateStr, timeStr) {
  var dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
  var tm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(timeStr || '');
  if (!dm || !tm) return null;
  return new Date(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]),
    Number(tm[1]) - 8, Number(tm[2]), Number(tm[3] || 0)));
}
/* 只有時間、沒有日期時：先假設今天台北，若落在未來（>2 分鐘）逐日往回退
   （例：週一盤前看到上週五收盤時間）。 */
function taipeiTimeOnlyToDate(timeStr) {
  var d = taipeiDateTimeToDate(taipeiTodayStr(), timeStr);
  if (!d) return null;
  var guard = 0;
  while (d.getTime() > Date.now() + 120000 && guard < 7) {
    d = new Date(d.getTime() - 86400000);
    guard++;
  }
  return d;
}

/* ================= 市場開收盤判斷 =================
   回傳 { state:'open'|'pre'|'lunch'|'halt'|'closed', label }
   時段皆為台北時間（美股期貨與費半用紐約時間）。 */
function sessionStatus(weekday, minutes, sessions) {
  if (weekday === 0 || weekday === 6) return { state: 'closed', label: '休市' };
  for (var i = 0; i < sessions.length; i++) {
    if (minutes >= sessions[i][0] && minutes < sessions[i][1]) return { state: 'open', label: '交易中' };
  }
  if (minutes < sessions[0][0]) return { state: 'pre', label: '未開盤' };
  if (minutes >= sessions[sessions.length - 1][1]) return { state: 'closed', label: '已收盤' };
  return { state: 'lunch', label: '午間休市' };
}
function marketStatus(key, now) {
  now = now || new Date();
  var tp = taipeiParts(now);
  var mins = tp.hour * 60 + tp.minute;
  switch (key) {
    case 'TAIEX': case 'OTC':
      return sessionStatus(tp.weekday, mins, [[9 * 60, 13 * 60 + 30]]);
    case 'ES': case 'NQ': case 'YM': { /* CME Globex，紐約時間判斷（Intl 處理夏/冬令） */
      var nyF = tzParts(nyFmt, now);
      var nyMins = nyF.hour * 60 + nyF.minute;
      if (nyF.weekday === 6) return { state: 'closed', label: '休市' };            /* 週六全天 */
      if (nyF.weekday === 0 && nyMins < 18 * 60) return { state: 'closed', label: '休市' }; /* 週日 18:00 ET 前 */
      if (nyF.weekday === 5 && nyMins >= 17 * 60) return { state: 'closed', label: '休市' }; /* 週五 17:00 ET 後 */
      if (nyMins >= 17 * 60 && nyMins < 18 * 60) return { state: 'halt', label: '休市中' };  /* 每日 17:00–18:00 ET */
      return { state: 'open', label: '交易中' };
    }
    case 'SOX': { /* 美股現金盤，紐約 09:30–16:00 */
      var ny = tzParts(nyFmt, now);
      return sessionStatus(ny.weekday, ny.hour * 60 + ny.minute, [[9 * 60 + 30, 16 * 60]]);
    }
    case 'NKY':
      return sessionStatus(tp.weekday, mins, [[8 * 60, 10 * 60 + 30], [11 * 60 + 30, 14 * 60 + 30]]);
    case 'KOSPI':
      return sessionStatus(tp.weekday, mins, [[8 * 60, 14 * 60 + 30]]);
    case 'SSE': case 'SZSE':
      return sessionStatus(tp.weekday, mins, [[9 * 60 + 30, 11 * 60 + 30], [13 * 60, 15 * 60]]);
    case 'HSI':
      return sessionStatus(tp.weekday, mins, [[9 * 60 + 30, 12 * 60], [13 * 60, 16 * 60]]);
    default:
      return { state: 'open', label: '交易中' };
  }
}
function taiwanMarketOpen(now) {
  return marketStatus('TAIEX', now).state === 'open';
}

/* ================= 資料載入（站內 data/） ================= */
function fetchJson(url, timeoutMs) {
  var ctrl = ('AbortController' in window) ? new AbortController() : null;
  var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 8000) : null;
  return fetch(url, ctrl ? { signal: ctrl.signal, cache: 'no-store' } : { cache: 'no-store' })
    .then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .catch(function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
}

function loadMaster() {
  return fetchJson('data/master.json?ts=' + Date.now(), 10000).then(function (json) {
    var stocks = (json && json.stocks) || [];
    state.master = stocks;
    state.masterDate = json && json.date;
    state.masterMap = {};
    stocks.forEach(function (row) {
      if (!row || !row[0]) return;
      state.masterMap[String(row[0])] = {
        code: String(row[0]), name: row[1] || '', industry: row[2] || '未分類', type: row[3] || ''
      };
    });
    delete state.dataErrors.master;
  }).catch(function (err) {
    state.dataErrors.master = '股票主檔 data/master.json 載入失敗（' + err.message + '）';
    throw err;
  });
}

function loadHistory() {
  return fetchJson('data/history.json?ts=' + Date.now(), 15000).then(function (json) {
    state.history = json;
    buildHistoryStats();
    delete state.dataErrors.history;
  }).catch(function (err) {
    state.dataErrors.history = '歷史資料 data/history.json 載入失敗（' + err.message + '）';
    throw err;
  });
}

/* 歷史統計：基準一律排除「今日」那一筆（若 history 已含今日），
   避免用今日收盤跟今日比。 */
function buildHistoryStats() {
  state.historyStats = {};
  var h = state.history;
  if (!h || !h.data || !h.dates) return;
  var today = taipeiTodayStr();
  var lastIsToday = h.dates.length && h.dates[h.dates.length - 1] === today;
  Object.keys(h.data).forEach(function (code) {
    var d = h.data[code] || {};
    function sliceExclToday(arr) {
      if (!Array.isArray(arr)) return [];
      return lastIsToday ? arr.slice(0, -1) : arr.slice();
    }
    var closes = sliceExclToday(d.c);
    var vols = sliceExclToday(d.v);
    var highs = sliceExclToday(d.h);
    var lows = sliceExclToday(d.l);
    function lastValid(arr, n) {
      var out = [];
      for (var i = arr.length - 1; i >= 0 && out.length < n; i--) {
        if (arr[i] != null && isFinite(arr[i])) out.unshift(arr[i]);
      }
      return out;
    }
    function nthFromEnd(arr, n) { /* n=1 為最後一筆有效值 */
      var seen = 0;
      for (var i = arr.length - 1; i >= 0; i--) {
        if (arr[i] != null && isFinite(arr[i]) && arr[i] > 0) {
          seen++;
          if (seen === n) return arr[i];
        }
      }
      return null;
    }
    var vol20 = lastValid(vols, 20).filter(function (v) { return v > 0; });
    var high20 = lastValid(highs, 20);
    var low20 = lastValid(lows, 20).filter(function (v) { return v > 0; });
    state.historyStats[code] = {
      closesExclToday: closes,
      avgVol20: vol20.length ? vol20.reduce(function (a, b) { return a + b; }, 0) / vol20.length : null,
      high20: high20.length ? Math.max.apply(null, high20) : null,
      low20: low20.length ? Math.min.apply(null, low20) : null,
      close5Ago: nthFromEnd(closes, 5),
      close20Ago: nthFromEnd(closes, 20)
    };
  });
}

function applyGlobalSeed(json) {
  var indices = (json && json.indices) || {};
  state.globalGeneratedAt = json && json.generated_at ? new Date(json.generated_at) : null;
  INDEX_DEFS.forEach(function (def) {
    var seed = indices[def.key];
    if (!seed) return;
    var idx = state.indices[def.key];
    /* 快照分時：OTC/SOX 為主源直接採用；其餘僅在尚無即時分時（或現有也是快照）時
       當備援，不覆蓋東財/新浪分時。 */
    var seedIntraday = parseSnapshotIntraday(seed.intraday, num(seed.prev));
    if (seedIntraday &&
        (def.kind === 'snapshot' || !idx.intraday || idx.intraday.source === '快照')) {
      idx.intraday = seedIntraday;
      idx.intradayError = null;
    }
    /* 價格：即時來源已接管者不被快照覆蓋；加權（snapshotFallback）例外——
       東財失敗時 MIS 快照當備援，但只在快照時間比現有資料新時才覆蓋，
       避免用較舊快照蓋掉較新的東財價。 */
    if (def.kind !== 'snapshot' && idx.liveEverOk) {
      var seedTime = seed.time ? new Date(seed.time) : null;
      var fresher = seedTime && idx.time && seedTime.getTime() > idx.time.getTime();
      if (!def.snapshotFallback || !fresher) return;
    }
    var price = num(seed.price);
    if (price == null) return;
    idx.price = price;
    idx.prev = num(seed.prev);
    idx.time = seed.time ? new Date(seed.time) : null;
    idx.source = seed.source || '站內快照';
    idx.delayNote = seed.delay_note || null;
    idx.stale = !!seed.stale;
    idx.lastOkAt = Date.now();
    idx.lastError = null;
  });
}

function loadGlobal() {
  return fetchJson('data/global.json?ts=' + Date.now(), 8000).then(function (json) {
    applyGlobalSeed(json);
    state.globalUpdatedAt = new Date();
    state.globalError = null;
    delete state.dataErrors.global;
  }).catch(function (err) {
    state.globalError = err.message;
    /* 只有從未成功過才算資料錯誤（顯示橫幅）；之後失敗保留上一筆並在區塊標示 */
    if (!state.globalUpdatedAt) {
      state.dataErrors.global = '全球指數快照 data/global.json 載入失敗（' + err.message + '）';
    }
    throw err;
  });
}

/* ================= 即時指數：東方財富（加權/亞股主源）＋新浪（期貨主源/亞股備援） ================= */
var SINA_FUTURE_SYMBOLS = ['hf_ES', 'hf_NQ', 'hf_YM'];
var SINA_KEY_BY_SYMBOL = {
  hf_ES: 'ES', hf_NQ: 'NQ', hf_YM: 'YM', b_NKY: 'NKY', b_KOSPI: 'KOSPI',
  sh000001: 'SSE', sz399001: 'SZSE', b_HSI: 'HSI'
};
/* push2.eastmoney.com 本體不可用，82/48 節點可用且回 CORS 允許跨域 fetch */
var EASTMONEY_HOSTS = ['https://82.push2.eastmoney.com', 'https://48.push2.eastmoney.com'];
var EASTMONEY_TIMEOUT_MS = 4000;
var eastmoneyStartIdx = 0; /* 每輪輪替起始節點，失敗再換另一節點 */
var asiaLoading = false;

function applyLiveQuote(idx, parsed, source) {
  idx.price = parsed.price;
  if (parsed.prev != null && parsed.prev > 0) idx.prev = parsed.prev;
  idx.time = parsed.time;
  idx.source = source;
  idx.delayNote = null;
  idx.stale = false;
  idx.liveEverOk = true;
  idx.lastError = null;
  idx.lastOkAt = Date.now();
}

function parseSinaValue(symbol, raw) {
  if (!raw || typeof raw !== 'string') return null;
  var p = raw.split(',');
  var price = null, prev = null, time = null;
  if (symbol.indexOf('hf_') === 0) {
    /* "現價,,買,賣,高,低,時間(HH:MM:SS 台北),昨收,開盤,...,日期,名稱,0" */
    price = num(p[0]); prev = num(p[7]);
    var dateStr = null;
    for (var i = 0; i < p.length; i++) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(p[i].trim())) { dateStr = p[i].trim(); break; }
    }
    time = dateStr ? taipeiDateTimeToDate(dateStr, p[6]) : taipeiTimeOnlyToDate(p[6]);
  } else if (symbol === 'b_NKY' || symbol === 'b_KOSPI') {
    /* 0名稱 1現價 2漲跌 3漲跌% 6日期 7時間 8開 9昨收 10高 11低 */
    price = num(p[1]); prev = num(p[9]);
    time = taipeiDateTimeToDate((p[6] || '').trim(), p[7]) || taipeiTimeOnlyToDate(p[7]);
  } else if (symbol === 'sh000001' || symbol === 'sz399001') {
    /* "名稱,開,昨收,現價,高,低,...,日期(倒數第3),時間(倒數第2)" */
    var q = p.slice();
    while (q.length && q[q.length - 1].trim() === '') q.pop();
    price = num(q[3]); prev = num(q[2]);
    time = taipeiDateTimeToDate((q[q.length - 3] || '').trim(), q[q.length - 2]) ||
           taipeiTimeOnlyToDate(q[q.length - 2]);
  } else if (symbol === 'b_HSI') {
    /* "名稱,現價,漲跌,漲跌%,?,時間(HH:MM:SS 台北)"（無日期） */
    price = num(p[1]);
    var change = num(p[2]);
    if (price != null && change != null) prev = price - change;
    time = taipeiTimeOnlyToDate(p[5]);
  }
  if (price == null || price <= 0) return null;
  return { price: price, prev: prev, time: time };
}

/* 新浪 script 載入序列化：期貨主源與亞股備援共用全域變數，
   後到的請求排隊等前一筆完成，避免互相清掉 hq_str_*。 */
var sinaChain = Promise.resolve();
function loadSina(symbols, isPrimary) {
  var list = (symbols && symbols.length) ? symbols.slice() : SINA_FUTURE_SYMBOLS.slice();
  var run = sinaChain.then(function () { return loadSinaOnce(list, !!isPrimary); });
  sinaChain = run.then(function () {}, function () {});
  return run;
}

function loadSinaOnce(symbols, isPrimary) {
  return new Promise(function (resolve) {
    var done = false;
    var script = document.createElement('script');
    /* 先清掉舊全域變數，避免載入失敗時誤讀上一筆當新資料 */
    symbols.forEach(function (s) { window['hq_str_' + s] = ''; });
    var timer = setTimeout(function () { finish(false, '逾時 5 秒'); }, 5000);
    function finish(ok, errMsg) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (script.parentNode) script.parentNode.removeChild(script);
      var okKeys = [], failedKeys = [];
      if (!ok) {
        if (isPrimary) state.sinaError = errMsg || '載入失敗';
        symbols.forEach(function (s) {
          var idx = state.indices[SINA_KEY_BY_SYMBOL[s]];
          if (idx) idx.lastError = errMsg || '載入失敗';
          failedKeys.push(SINA_KEY_BY_SYMBOL[s]);
        });
        renderIndices();
        resolve({ okKeys: okKeys, failedKeys: failedKeys, error: errMsg || '載入失敗' });
        return;
      }
      symbols.forEach(function (s) {
        var idx = state.indices[SINA_KEY_BY_SYMBOL[s]];
        var parsed = parseSinaValue(s, window['hq_str_' + s]);
        if (parsed && idx) {
          applyLiveQuote(idx, parsed, '新浪財經');
          okKeys.push(idx.key);
        } else if (idx) {
          idx.lastError = '無資料';
          failedKeys.push(idx.key);
        }
      });
      if (okKeys.length) {
        state.sinaUpdatedAt = new Date();
        if (isPrimary) state.sinaError = null;
      } else if (isPrimary) {
        state.sinaError = '回傳無有效資料';
      }
      renderIndices();
      resolve({ okKeys: okKeys, failedKeys: failedKeys, error: okKeys.length ? null : '回傳無有效資料' });
    }
    script.charset = 'gbk';
    script.src = 'https://hq.sinajs.cn/list=' + symbols.join(',') + '&_t=' + Date.now();
    script.onload = function () { finish(true); };
    script.onerror = function () { finish(false, '網路錯誤'); };
    document.head.appendChild(script);
  });
}

/* 東財回應：f43=價格×10^f59、f59=小數位、f60=昨收×10^f59、
   f86=資料時間（unix 秒）、f170=漲跌%×100。無資料時欄位可能為 '-'。 */
function parseEastmoney(json) {
  var d = json && json.data;
  if (!d) return null;
  var decimals = num(d.f59);
  if (decimals == null || decimals < 0 || decimals > 6) decimals = 2;
  var divisor = Math.pow(10, decimals);
  var rawPrice = num(d.f43);
  if (rawPrice == null || rawPrice <= 0) return null;
  var price = rawPrice / divisor;
  var rawPrev = num(d.f60);
  var prev = (rawPrev != null && rawPrev > 0) ? rawPrev / divisor : null;
  var pct = num(d.f170);
  pct = pct == null ? null : pct / 100;
  if (prev == null && pct != null && pct > -100) prev = price / (1 + pct / 100);
  var ts = num(d.f86);
  return {
    price: price, prev: prev, changePct: pct,
    time: (ts != null && ts > 0) ? new Date(ts * 1000) : null
  };
}

/* 東財通用抓取：起始節點失敗（或回傳無效）換另一節點重試 */
function fetchEastmoneyParsed(path, startIdx, parser) {
  function attempt(offset) {
    var host = EASTMONEY_HOSTS[(startIdx + offset) % EASTMONEY_HOSTS.length];
    return fetchJson(host + path, EASTMONEY_TIMEOUT_MS).then(function (json) {
      var parsed = parser(json);
      if (!parsed) throw new Error('回傳無有效資料');
      return parsed;
    }).catch(function (err) {
      if (offset + 1 < EASTMONEY_HOSTS.length) return attempt(offset + 1); /* 換節點重試 */
      throw err;
    });
  }
  return attempt(0);
}

function fetchEastmoneyOne(def, startIdx) {
  return fetchEastmoneyParsed(
    '/api/qt/stock/get?secid=' + encodeURIComponent(def.eastmoney) +
      '&fields=f43,f57,f58,f59,f60,f86,f170',
    startIdx, parseEastmoney);
}

/* 東財一輪（加權＋亞股）：先東財（節點輪替），亞股失敗的檔才用新浪備援，
   加權失敗靠 global.json MIS 快照備援（applyGlobalSeed 只採用較新者）；
   皆失敗保留上一筆並標 lastError，過期判斷走既有 indexStatus。 */
function loadEastIndices() {
  if (asiaLoading) return Promise.resolve(null);
  asiaLoading = true;
  var defs = INDEX_DEFS.filter(function (d) { return d.kind === 'eastmoney'; });
  var startIdx = eastmoneyStartIdx;
  eastmoneyStartIdx = (eastmoneyStartIdx + 1) % EASTMONEY_HOSTS.length;
  var eastPromise = Promise.all(defs.map(function (def) {
    return fetchEastmoneyOne(def, startIdx).then(function (parsed) {
      applyLiveQuote(state.indices[def.key], parsed, '東方財富');
      return { key: def.key, ok: true };
    }).catch(function (err) {
      return { key: def.key, ok: false, error: err.message };
    });
  }));
  var resultPromise = eastPromise.then(function (results) {
    var okKeys = results.filter(function (r) { return r.ok; })
      .map(function (r) { return r.key; });
    var failed = results.filter(function (r) { return !r.ok; });
    if (okKeys.length) state.eastmoneyUpdatedAt = new Date();
    state.eastmoneyError = okKeys.length ? null : '東財兩節點皆失敗';
    state.asiaFallbackCount = 0;
    if (!failed.length) {
      state.asiaError = null;
      renderIndices();
      renderBanners();
      return { okKeys: okKeys, fallbackKeys: [], failedKeys: [] };
    }
    /* 無新浪備援者（加權）：標錯誤，價格由快照備援/上一筆接手 */
    var noSinaFailed = failed.filter(function (r) { return !state.indices[r.key].sina; });
    noSinaFailed.forEach(function (r) {
      state.indices[r.key].lastError = '東財失敗，顯示快照/上一筆';
    });
    var sinaFailed = failed.filter(function (r) { return !!state.indices[r.key].sina; });
    if (!sinaFailed.length) {
      state.asiaError = null;
      renderIndices();
      renderBanners();
      return {
        okKeys: okKeys, fallbackKeys: [],
        failedKeys: noSinaFailed.map(function (r) { return r.key; })
      };
    }
    var fallbackSymbols = sinaFailed.map(function (r) {
      return state.indices[r.key].sina;
    });
    return loadSina(fallbackSymbols, false).then(function (sinaRes) {
      state.asiaFallbackCount = sinaRes.okKeys.length;
      if (sinaRes.failedKeys.length) {
        sinaRes.failedKeys.forEach(function (key) {
          state.indices[key].lastError = '東財與新浪皆失敗';
        });
        state.asiaError = '東財與新浪皆失敗（' + sinaRes.failedKeys.join('、') + '），顯示上一筆';
      } else {
        state.asiaError = null;
      }
      renderIndices();
      renderBanners();
      return {
        okKeys: okKeys, fallbackKeys: sinaRes.okKeys,
        failedKeys: sinaRes.failedKeys.concat(
          noSinaFailed.map(function (r) { return r.key; }))
      };
    });
  });
  return resultPromise.then(function (res) {
    asiaLoading = false;
    return res;
  }, function (err) {
    asiaLoading = false;
    throw err;
  });
}

/* ================= 當日分時走勢 =================
   來源與價格同源：加權/亞股=東財 trends2、期貨=新浪 minLine_1d、
   櫃買/費半=global.json intraday 快照。每 60 秒重抓（快照隨 global.json），
   失敗保留上一份分時並在卡片標示。休市時來源回最近交易日，日期照實標示。 */
var INTRADAY_SESSIONS = { /* 台北時間分鐘 [起,訖]，午休分段 */
  TAIEX: [[540, 810]], OTC: [[540, 810]],
  NKY: [[480, 630], [690, 870]],
  KOSPI: [[480, 870]],
  SSE: [[570, 690], [780, 900]], SZSE: [[570, 690], [780, 900]],
  HSI: [[570, 720], [780, 960]]
};
var eastIntradayLoading = false;
var futuresIntradayLoading = false;
var intradayStartIdx = 0; /* 分時東財節點輪替（與價格輪替分開計） */

function hhmmToMin(t) {
  var m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function minToHhmm(m) {
  var v = ((Math.round(m) % 1440) + 1440) % 1440;
  return pad2(Math.floor(v / 60)) + ':' + pad2(v % 60);
}

/* 東財 trends2：data.trends 每筆 "YYYY-MM-DD HH:MM,開,收,高,低,量,額,均價"（台北時間），
   data.prePrice 為昨收。午休時段無點（實測 HSI 12:00→13:01、SSE 11:30→13:01、
   NKY 10:30→11:31），繪圖時壓縮午休並斷線。 */
function parseEastTrends(json) {
  var d = json && json.data;
  if (!d || !Array.isArray(d.trends) || !d.trends.length) return null;
  var points = [], date = null;
  d.trends.forEach(function (row) {
    var p = String(row).split(',');
    var tm = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/.exec(p[0] || '');
    var price = num(p[2]); /* 收 */
    if (!tm || price == null || price <= 0) return;
    if (!date) date = tm[1];
    points.push({ t: tm[2], m: hhmmToMin(tm[2]), price: price });
  });
  if (!points.length) return null;
  var prev = num(d.prePrice);
  if (prev == null || prev <= 0) prev = num(d.preClose);
  return { date: date, points: points, prev: (prev != null && prev > 0) ? prev : null };
}

/* 新浪期貨 minLine_1d：首列 [日期,昨收,交易所,"",首點時間,首點價,...]，
   其後每列 [HH:MM,價格,...]，台北時間。 */
function parseSinaMinLine(obj) {
  var ml = obj && obj.minLine_1d;
  if (!Array.isArray(ml) || !ml.length || !Array.isArray(ml[0])) return null;
  var head = ml[0];
  var date = /^\d{4}-\d{2}-\d{2}$/.test(String(head[0] || '')) ? String(head[0]) : null;
  var prev = num(head[1]);
  var points = [];
  var firstMin = hhmmToMin(head[4]);
  var firstPrice = num(head[5]);
  if (firstMin != null && firstPrice != null && firstPrice > 0) {
    points.push({ t: minToHhmm(firstMin), m: firstMin, price: firstPrice });
  }
  for (var i = 1; i < ml.length; i++) {
    var row = ml[i];
    if (!Array.isArray(row)) continue;
    var m = hhmmToMin(row[0]);
    var price = num(row[1]);
    if (m == null || price == null || price <= 0) continue;
    if (points.length && points[points.length - 1].m === m) {
      points[points.length - 1].price = price; /* 同分鐘桶取最後一筆 */
    } else {
      points.push({ t: minToHhmm(m), m: m, price: price });
    }
  }
  if (!points.length) return null;
  return { date: date, points: points, prev: (prev != null && prev > 0) ? prev : null };
}

/* global.json 快照分時：{date, points:[[HH:MM,price],...]} */
function parseSnapshotIntraday(intra, prev) {
  if (!intra || !Array.isArray(intra.points) || !intra.points.length) return null;
  var points = [];
  intra.points.forEach(function (row) {
    if (!Array.isArray(row)) return;
    var m = hhmmToMin(row[0]);
    var price = num(row[1]);
    if (m == null || price == null || price <= 0) return;
    points.push({ t: minToHhmm(m), m: m, price: price });
  });
  if (!points.length) return null;
  return {
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(intra.date || '')) ? String(intra.date) : null,
    points: points,
    prev: (prev != null && prev > 0) ? prev : null,
    source: '快照', updatedAt: new Date()
  };
}

/* 美東 UTC offset（夏令 -4 / 冬令 -5），以分時日期判斷 */
var etOffsetFmt = null;
try {
  etOffsetFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', timeZoneName: 'shortOffset'
  });
} catch (e) { /* 退回冬令 -5 */ }
function etOffsetHours(dateStr) {
  if (!etOffsetFmt) return -5;
  var dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '') ||
    /^(\d{4})-(\d{2})-(\d{2})$/.exec(taipeiTodayStr());
  var when = new Date(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), 12));
  var name = '';
  etOffsetFmt.formatToParts(when).forEach(function (p) {
    if (p.type === 'timeZoneName') name = p.value;
  });
  var m = /GMT([+-]\d+(?:\.\d+)?)/.exec(name);
  return m ? Number(m[1]) : -5;
}

/* 分時 x 軸時段：固定時段（台/亞股，午休壓縮）；期貨為 Globex 23 小時
   （18:00 ET 起，台北冬令 07:00 / 夏令 06:00，跨午夜）；費半為美股現金盤
   09:30–16:00 ET（台北冬令 22:30–05:00 / 夏令 21:30–04:00，跨午夜）。
   費半快照點若為美東時間（09:30 起、16:00 訖）亦可辨識並照美東標示。 */
function intradaySessions(idx) {
  var segments, wrap = false, etLabel = false;
  if (INTRADAY_SESSIONS[idx.key]) {
    segments = INTRADAY_SESSIONS[idx.key];
  } else if (idx.key === 'SOX') {
    var pts = idx.intraday && idx.intraday.points;
    if (pts && pts.length > 1 && pts[0].m >= 540 && pts[0].m <= 600 &&
        pts[pts.length - 1].m >= 900 && pts[pts.length - 1].m <= 990) {
      segments = [[570, 960]];
      etLabel = true;
    } else {
      var startSox = (570 + (8 - etOffsetHours(idx.intraday && idx.intraday.date)) * 60) % 1440;
      segments = [[startSox, startSox + 390]];
      wrap = true;
    }
  } else { /* ES/NQ/YM */
    var first = idx.intraday && idx.intraday.points && idx.intraday.points[0];
    var startFut = first ? first.m
      : (1080 + (8 - etOffsetHours(null)) * 60) % 1440;
    segments = [[startFut, startFut + 1380]];
    wrap = true;
  }
  var total = segments.reduce(function (a, s) { return a + (s[1] - s[0]); }, 0);
  var label = segments.map(function (s) {
    return minToHhmm(s[0]) + '–' + minToHhmm(s[1]) + (s[1] >= 1440 ? '（次日）' : '');
  }).join('・') + (etLabel ? '（美東）' : '');
  return { segments: segments, total: total, wrap: wrap, label: label };
}

/* 點位 -> x 軸交易分鐘 offset（午休壓縮：午休後點位緊接午休前） */
function intradayOffset(sessions, m) {
  if (sessions.wrap) {
    var s0 = sessions.segments[0][0];
    var adj = m < s0 ? m + 1440 : m;
    return { offset: Math.max(0, Math.min(adj - s0, sessions.total)), seg: 0, adj: adj };
  }
  var cum = 0;
  for (var i = 0; i < sessions.segments.length; i++) {
    var s = sessions.segments[i][0], e = sessions.segments[i][1];
    if (m <= e) {
      return { offset: cum + Math.max(0, Math.min(m, e) - s), seg: i, adj: m };
    }
    cum += e - s;
  }
  return { offset: sessions.total, seg: sessions.segments.length - 1, adj: m };
}

function intradayMeta(idx) {
  var sessions = intradaySessions(idx);
  var intra = idx.intraday;
  if (!intra) {
    return {
      text: '分時 ' + sessions.label + '・' + (idx.intradayError ? '分時載入失敗' : '分時載入中…'),
      title: '當日分時 ' + sessions.label + (idx.intradayError ? '（' + idx.intradayError + '）' : '')
    };
  }
  var datePart = (intra.date && intra.date !== taipeiTodayStr())
    ? '・' + intra.date.slice(5).replace('-', '/') : '';
  var failPart = idx.intradayError ? '・分時更新失敗，顯示上一份' : '';
  return {
    text: '分時 ' + sessions.label + datePart + '・' + intra.source + failPart,
    title: '當日分時 ' + sessions.label +
      (intra.date ? '・' + intra.date : '') + '・來源 ' + intra.source +
      (idx.intradayError ? '（更新失敗，顯示上一份）' : '')
  };
}

function loadEastIntraday() {
  if (eastIntradayLoading) return Promise.resolve(null);
  eastIntradayLoading = true;
  var defs = INDEX_DEFS.filter(function (d) { return d.kind === 'eastmoney'; });
  var startIdx = intradayStartIdx;
  intradayStartIdx = (intradayStartIdx + 1) % EASTMONEY_HOSTS.length;
  var jobs = defs.map(function (def) {
    var path = '/api/qt/stock/trends2/get?secid=' + encodeURIComponent(def.eastmoney) +
      '&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13' +
      '&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ndays=1&iscr=0&iscca=0';
    return fetchEastmoneyParsed(path, startIdx, parseEastTrends)
      .then(function (parsed) {
        var idx = state.indices[def.key];
        parsed.source = '東財';
        parsed.updatedAt = new Date();
        idx.intraday = parsed;
        idx.intradayError = null;
        return { key: def.key, ok: true };
      }).catch(function (err) {
        state.indices[def.key].intradayError = err.message; /* 保留上一份分時 */
        return { key: def.key, ok: false, error: err.message };
      });
  });
  return Promise.all(jobs).then(function (res) {
    eastIntradayLoading = false;
    renderIndices();
    return res;
  });
}

function loadSinaIntradayOne(def) {
  return new Promise(function (resolve) {
    var idx = state.indices[def.key];
    var done = false;
    var script = document.createElement('script');
    window['_' + def.sinaMin] = null; /* 清舊值，避免失敗誤讀上一份 */
    var timer = setTimeout(function () { finish(null, '逾時 5 秒'); }, 5000);
    function finish(parsed, errMsg) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (script.parentNode) script.parentNode.removeChild(script);
      if (parsed) {
        parsed.source = '新浪';
        parsed.updatedAt = new Date();
        idx.intraday = parsed;
        idx.intradayError = null;
        resolve({ key: def.key, ok: true });
      } else {
        idx.intradayError = errMsg || '無資料'; /* 保留上一份分時 */
        resolve({ key: def.key, ok: false, error: idx.intradayError });
      }
    }
    script.charset = 'gbk';
    script.src = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_' +
      def.sinaMin + '=/GlobalFuturesService.getGlobalFuturesMinLine?symbol=' +
      def.sinaMin + '&_t=' + Date.now();
    script.onload = function () {
      finish(parseSinaMinLine(window['_' + def.sinaMin]), '回傳無有效資料');
    };
    script.onerror = function () { finish(null, '網路錯誤'); };
    document.head.appendChild(script);
  });
}

function loadFuturesIntraday() {
  if (futuresIntradayLoading) return Promise.resolve(null);
  futuresIntradayLoading = true;
  var defs = INDEX_DEFS.filter(function (d) { return d.sinaMin; });
  return Promise.all(defs.map(loadSinaIntradayOne)).then(function (res) {
    futuresIntradayLoading = false;
    renderIndices();
    return res;
  });
}

function loadIntraday() {
  return Promise.all([loadEastIntraday(), loadFuturesIntraday()]);
}

/* canvas 分時線：昨收虛線基準、依漲跌紅綠分段、午休壓縮＋斷線＋標示 */
function drawIntraday(canvas, idx) {
  if (!canvas || !canvas.getContext) return;
  var dpr = window.devicePixelRatio || 1;
  var w = canvas.clientWidth || 160;
  var h = canvas.clientHeight || 44;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  var ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  var padL = 2, padR = 2, padT = 9, padB = 3;
  var plotW = Math.max(10, w - padL - padR);
  var plotH = Math.max(10, h - padT - padB);
  var intra = idx.intraday;
  var points = intra ? intra.points : [];
  if (!points.length) {
    ctx.strokeStyle = '#3a4353';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, padT + plotH / 2);
    ctx.lineTo(padL + plotW, padT + plotH / 2);
    ctx.stroke();
    ctx.fillStyle = '#5d6675';
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(idx.intradayError ? '分時載入失敗' : '分時載入中…', w / 2, padT + plotH / 2 - 4);
    return;
  }
  var sessions = intradaySessions(idx);
  var prev = (intra.prev != null && intra.prev > 0) ? intra.prev
    : (idx.prev != null && idx.prev > 0 ? idx.prev : null);
  var min = Infinity, max = -Infinity;
  points.forEach(function (p) {
    if (p.price < min) min = p.price;
    if (p.price > max) max = p.price;
  });
  if (prev != null) { min = Math.min(min, prev); max = Math.max(max, prev); }
  var pad = (max - min) * 0.08 || max * 0.001 || 1;
  min -= pad; max += pad;
  function X(offset) { return padL + plotW * offset / sessions.total; }
  function Y(v) { return padT + plotH * (1 - (v - min) / (max - min)); }
  /* 午休邊界：壓縮軸上的虛線＋標示 */
  if (sessions.segments.length > 1) {
    var cum = 0;
    ctx.font = '9px sans-serif';
    ctx.textAlign = 'center';
    for (var i = 0; i < sessions.segments.length - 1; i++) {
      cum += sessions.segments[i][1] - sessions.segments[i][0];
      var bx = X(cum);
      ctx.strokeStyle = '#3a4353';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(bx, padT);
      ctx.lineTo(bx, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#5d6675';
      ctx.fillText('午休', Math.max(12, Math.min(w - 12, bx)), padT - 1);
    }
  }
  /* 昨收基準虛線 */
  if (prev != null) {
    ctx.strokeStyle = '#5d6675';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(padL, Y(prev));
    ctx.lineTo(padL + plotW, Y(prev));
    ctx.stroke();
    ctx.setLineDash([]);
  }
  /* 紅綠分段（依線段中點相對昨收；無昨收依整體漲跌） */
  var overallUp = points[points.length - 1].price >= points[0].price;
  var segsUp = [], segsDown = [];
  var prevPt = null, prevPos = null;
  points.forEach(function (p) {
    var pos = intradayOffset(sessions, p.m);
    var xy = { x: X(pos.offset), y: Y(p.price) };
    if (prevPt) {
      var gap = pos.adj - prevPos.adj;
      var broken = pos.seg !== prevPos.seg || gap > 15 || gap < 0;
      if (!broken) {
        var mid = (p.price + prevPt.price) / 2;
        var up = prev != null ? mid >= prev : overallUp;
        (up ? segsUp : segsDown).push([prevPos.xy, xy]);
      }
    }
    prevPt = p;
    prevPos = { seg: pos.seg, adj: pos.adj, xy: xy };
  });
  [[segsUp, '#f6465d'], [segsDown, '#2ebd85']].forEach(function (pair) {
    if (!pair[0].length) return;
    ctx.strokeStyle = pair[1];
    ctx.lineWidth = 1.4;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    pair[0].forEach(function (seg) {
      ctx.moveTo(seg[0].x, seg[0].y);
      ctx.lineTo(seg[1].x, seg[1].y);
    });
    ctx.stroke();
  });
  if (prevPos) {
    ctx.fillStyle = prev != null
      ? (points[points.length - 1].price >= prev ? '#f6465d' : '#2ebd85')
      : (overallUp ? '#f6465d' : '#2ebd85');
    ctx.beginPath();
    ctx.arc(prevPos.xy.x, prevPos.xy.y, 2, 0, Math.PI * 2);
    ctx.fill();
  }
}

/* ================= 鉅亨台股報價 ================= */
function parseCnyesRow(row) {
  if (!row) return null;
  var code = row['200010'] != null ? String(row['200010']) : null;
  if (!code) return null;
  var price = num(row['6']);
  var prev = num(row['21']);
  var changePct = num(row['56']);
  if (changePct == null && price != null && prev) {
    changePct = (price - prev) / prev * 100;
  }
  var ts = num(row['200007']);
  return {
    code: code,
    name: row['200009'] || '',
    price: price != null && price > 0 ? price : null,
    prev: prev,
    open: num(row['19']),
    high: num(row['12']),
    low: num(row['13']),
    change: num(row['11']),
    changePct: changePct,
    volume: num(row['200013']),       /* 張 */
    amount: num(row['200067']),       /* 元 */
    limitUp: num(row['75']),
    limitDown: num(row['76']),
    time: ts ? new Date(ts * 1000) : null,
    fetchedAt: Date.now()
  };
}

/* 抓一批代碼（<=200），成功者寫入 state.quotes；失敗保留舊值。
   回傳 { ok: 成功檔數 }，整批失敗則 throw。 */
function fetchCnyes(codes) {
  if (!codes.length) return Promise.resolve({ ok: 0 });
  var path = codes.map(function (c) { return 'TWS:' + c + ':STOCK'; }).join(',');
  return fetchJson('https://ws.api.cnyes.com/ws/api/v1/quote/quotes/' + path, 8000)
    .then(function (json) {
      var rows = null;
      if (Array.isArray(json)) rows = json;
      else if (json && Array.isArray(json.data)) rows = json.data;
      else if (json && json.data && Array.isArray(json.data.quotes)) rows = json.data.quotes;
      if (!rows) throw new Error('回傳格式異常');
      var ok = 0;
      rows.forEach(function (row) {
        var q = parseCnyesRow(row);
        if (q) { state.quotes[q.code] = q; ok++; }
      });
      return { ok: ok };
    });
}

function stockName(code) {
  var m = state.masterMap[code];
  if (m && m.name) return m.name;
  var q = state.quotes[code];
  return (q && q.name) || '';
}
function stockIndustry(code) {
  var m = state.masterMap[code];
  return m ? m.industry : '—';
}

/* ================= 全球指數渲染 + 延遲狀態 ================= */
/* 落後顯示秒級精度：<90 秒顯示秒，>=90 秒顯示分（過期門檻仍為開盤中 >2 分） */
function formatLag(lagSec) {
  var s = Math.max(0, Math.floor(lagSec));
  return s < 90 ? '落後 ' + s + '秒' : '落後 ' + Math.floor(s / 60) + '分';
}
function indexStatus(idx, now) {
  var ms = marketStatus(idx.key, now);
  var lagSec = idx.time ? (now.getTime() - idx.time.getTime()) / 1000 : null;
  var lagMin = lagSec == null ? null : lagSec / 60;
  var knownDelayed = !!KNOWN_DELAYED[idx.key] || !!idx.delayNote || idx.stale;
  var result = {
    market: ms, lagMin: lagMin, lagSec: lagSec, knownDelayed: knownDelayed,
    pillClass: 'pill-closed', pillText: ms.label, cardClass: '', overdue: false
  };
  if (idx.price == null) {
    result.pillText = idx.lastError ? '載入失敗' : '載入中';
    result.pillClass = idx.lastError ? 'pill-danger' : 'pill-closed';
    if (idx.lastError) result.cardClass = 'is-overdue';
    return result;
  }
  if (ms.state !== 'open') {
    /* 已收盤/未開盤/午休：灰色標籤 + 資料時間，不警告落後 */
    result.pillClass = 'pill-closed';
    result.pillText = ms.label;
    return result;
  }
  if (lagMin == null) {
    result.pillClass = 'pill-amber';
    result.pillText = '時間未知';
    result.cardClass = 'is-delayed';
    return result;
  }
  var lagFloor = Math.floor(lagMin);
  if (lagMin > 2) {
    result.overdue = true;
    if (knownDelayed && lagMin <= DELAYED_RED_THRESHOLD_MIN) {
      result.pillClass = 'pill-amber';
      result.pillText = '延遲約 ' + lagFloor + ' 分';
      result.cardClass = 'is-delayed';
    } else {
      result.pillClass = 'pill-danger';
      result.pillText = '過期 ' + lagFloor + ' 分';
      result.cardClass = 'is-overdue';
    }
  } else {
    result.pillClass = 'pill-ok';
    result.pillText = knownDelayed ? '快照・即時' : '即時';
  }
  return result;
}

function maybeRefetchOverdue(idx, status) {
  if (!status.overdue) return;
  if (Date.now() - state.startedAt < 10000) return; /* 啟動寬限期 */
  var group = idx.kind === 'eastmoney' ? 'asia'
    : (idx.kind === 'sina' ? 'sina' : 'global');
  var last = state.lastRefetchAt[group] || 0;
  if (Date.now() - last < 15000) return; /* 每來源最多 15 秒自動重抓一次 */
  state.lastRefetchAt[group] = Date.now();
  if (group === 'asia') loadEastIndices();
  else if (group === 'sina') loadSina(SINA_FUTURE_SYMBOLS, true);
  else loadGlobal().then(renderIndices).catch(renderIndices);
}

function renderIndices() {
  var now = new Date();
  var html = INDEX_DEFS.map(function (def) {
    var idx = state.indices[def.key];
    var st = indexStatus(idx, now);
    maybeRefetchOverdue(idx, st);
    var change = (idx.price != null && idx.prev) ? idx.price - idx.prev : null;
    var pct = (change != null && idx.prev) ? change / idx.prev * 100 : null;
    var cls = dirClass(pct);
    var lagText = '';
    if (st.market.state === 'open' && st.lagSec != null && idx.price != null) {
      lagText = formatLag(st.lagSec);
    }
    var sourceText = idx.source ||
      (def.kind === 'eastmoney' ? '東方財富' : def.kind === 'sina' ? '新浪財經' : '站內快照');
    if (idx.delayNote) sourceText += '・' + idx.delayNote;
    if (idx.lastError && idx.price != null) sourceText += '・更新失敗，顯示上一筆';
    var meta = intradayMeta(idx);
    return '<div class="index-card ' + st.cardClass + '">' +
      '<div class="index-top"><span class="index-name">' + esc(idx.label) + '</span>' +
      '<span class="pill ' + st.pillClass + '">' + esc(st.pillText) + '</span></div>' +
      '<div class="index-price ' + cls + '">' + fmtPrice(idx.price, 2) + '</div>' +
      '<div class="index-change ' + cls + '">' +
        (pct == null ? '—' : fmtSigned(change, 2) + '　' + fmtPct(pct)) + '</div>' +
      '<div class="index-intraday"><canvas id="intraday-' + def.key + '" ' +
        'aria-label="' + esc(idx.label + '當日分時走勢') + '"></canvas></div>' +
      '<div class="index-intraday-meta" title="' + esc(meta.title) + '">' +
        esc(meta.text) + '</div>' +
      '<div class="index-foot"><span>' + (idx.time ? fmtTaipeiTime(idx.time) : '—') +
        (lagText ? '・' + lagText : '') + '</span>' +
      '<span class="index-source" title="' + esc(sourceText) + '">' + esc(sourceText) + '</span></div>' +
      '</div>';
  }).join('');
  $('indicesGrid').innerHTML = html;
  INDEX_DEFS.forEach(function (def) {
    drawIntraday($('intraday-' + def.key), state.indices[def.key]);
  });

  var notes = [];
  if (state.eastmoneyError) {
    notes.push('東財失敗，亞股改用新浪備援');
  } else if (state.eastmoneyUpdatedAt) {
    notes.push('東財更新 ' + fmtTaipeiTime(state.eastmoneyUpdatedAt) +
      (state.asiaFallbackCount ? '（亞股 ' + state.asiaFallbackCount + ' 檔新浪備援）' : ''));
  }
  if (state.asiaError) notes.push(state.asiaError);
  if (state.sinaUpdatedAt) notes.push('新浪更新 ' + fmtTaipeiTime(state.sinaUpdatedAt));
  else if (state.sinaError) notes.push('新浪失敗（' + state.sinaError + '），顯示種子/上一筆');
  if (state.globalGeneratedAt) notes.push('快照產生 ' + fmtTaipeiDateTime(state.globalGeneratedAt));
  else if (state.globalError) notes.push('快照失敗（' + state.globalError + '）');
  $('indicesNote').textContent = notes.join('｜') || '載入中…';
}

/* ================= 自選清單 ================= */
function loadWatchlist() {
  try {
    var raw = localStorage.getItem(WATCHLIST_KEY);
    if (raw == null) { state.watchlist = DEFAULT_WATCHLIST.slice(); return; }
    var arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      state.watchlist = arr.map(String).filter(function (c, i, a) {
        return c && a.indexOf(c) === i;
      });
      return;
    }
  } catch (e) { /* 損壞則用預設 */ }
  state.watchlist = DEFAULT_WATCHLIST.slice();
}
function saveWatchlist() {
  try { localStorage.setItem(WATCHLIST_KEY, JSON.stringify(state.watchlist)); } catch (e) {}
}
function inWatchlist(code) { return state.watchlist.indexOf(code) !== -1; }
function addToWatchlist(code) {
  if (!code || inWatchlist(code)) return;
  state.watchlist.push(code);
  saveWatchlist();
  renderWatchlist();
  refreshWatchlistQuotes();
}
function removeFromWatchlist(code) {
  state.watchlist = state.watchlist.filter(function (c) { return c !== code; });
  saveWatchlist();
  renderWatchlist();
  if (state.modalCode === code) renderModal();
}

function quoteStaleTag(q) {
  if (!q) return '';
  if (taiwanMarketOpen() && q.time) {
    var lagMin = (Date.now() - q.time.getTime()) / 60000;
    if (lagMin > 2) return '<span class="stale-tag">過期 ' + Math.floor(lagMin) + ' 分</span>';
  }
  return '';
}

function renderWatchlist() {
  var box = $('watchList');
  if (!state.watchlist.length) {
    box.innerHTML = '<div class="empty-state">自選清單是空的，用上方搜尋框輸入代碼或名稱加入。</div>';
  } else {
    box.innerHTML = state.watchlist.map(function (code) {
      var q = state.quotes[code];
      var cls = q ? dirClass(q.changePct) : 'flat';
      var sub = esc(stockIndustry(code)) + (q && q.time ? '・' + fmtTaipeiTime(q.time) : '') + quoteStaleTag(q);
      return '<div class="watch-row" data-code="' + esc(code) + '" role="button" tabindex="0" ' +
        'aria-label="' + esc(code + ' ' + stockName(code)) + ' 詳情">' +
        '<div class="watch-id"><span class="watch-code">' + esc(code) + '</span>' +
        '<span class="watch-name">' + esc(stockName(code) || '—') + '</span>' +
        '<div class="watch-sub">' + sub + '</div></div>' +
        '<div class="num watch-price ' + cls + '">' + (q ? fmtStockPrice(q.price) : '—') + '</div>' +
        '<div class="num watch-pct ' + cls + '">' + (q ? fmtPct(q.changePct) : '—') + '</div>' +
        '<div class="num watch-vol">' + (q ? fmtInt(q.volume) : '—') + '</div>' +
        '<button type="button" class="watch-remove" data-remove="' + esc(code) + '" ' +
        'aria-label="移除 ' + esc(code) + '" title="移除">×</button></div>';
    }).join('');
  }
  var note = state.watchlist.length + ' 檔';
  if (state.watchUpdatedAt) note += '｜更新 ' + fmtTaipeiTime(state.watchUpdatedAt);
  if (state.watchError) note += '｜更新失敗（' + state.watchError + '），顯示上一筆';
  $('watchNote').textContent = note;
}

var watchFetching = false;
function refreshWatchlistQuotes() {
  if (watchFetching || !state.watchlist.length) return Promise.resolve();
  watchFetching = true;
  return fetchCnyes(state.watchlist.slice()).then(function () {
    state.watchUpdatedAt = new Date();
    state.watchError = null;
  }).catch(function (err) {
    state.watchError = err.message;
  }).then(function () {
    watchFetching = false;
    renderWatchlist();
    if (state.modalCode && inWatchlist(state.modalCode)) renderModal();
  });
}

/* ---- 搜尋加入 ---- */
function searchStocks(query) {
  var q = query.trim().toLowerCase();
  if (!q || !state.master.length) return [];
  var prefix = [], contains = [];
  for (var i = 0; i < state.master.length; i++) {
    var row = state.master[i];
    var code = String(row[0]), name = String(row[1] || '');
    if (code.toLowerCase().indexOf(q) === 0 || name.toLowerCase().indexOf(q) === 0) prefix.push(row);
    else if (code.toLowerCase().indexOf(q) !== -1 || name.toLowerCase().indexOf(q) !== -1) contains.push(row);
    if (prefix.length >= 12) break;
  }
  return prefix.concat(contains).slice(0, 12);
}
function renderSearchDropdown() {
  var input = $('stockSearch');
  var dd = $('searchDropdown');
  var q = input.value.trim();
  if (!q) { dd.hidden = true; dd.innerHTML = ''; return; }
  if (!state.master.length) {
    dd.innerHTML = '<div class="search-empty">股票主檔尚未載入，無法搜尋（可等資料載入或按上方重試）。</div>';
    dd.hidden = false;
    return;
  }
  var results = searchStocks(q);
  if (!results.length) {
    dd.innerHTML = '<div class="search-empty">找不到「' + esc(q) + '」，請確認代碼或名稱。</div>';
    dd.hidden = false;
    return;
  }
  dd.innerHTML = results.map(function (row) {
    var code = String(row[0]);
    var added = inWatchlist(code);
    return '<button type="button" class="search-item" data-add="' + esc(code) + '"' +
      (added ? ' disabled' : '') + ' role="option">' +
      '<span class="s-code">' + esc(code) + '</span>' +
      '<span class="s-name">' + esc(row[1] || '') + '</span>' +
      '<span class="s-ind">' + esc(row[2] || '') + '</span>' +
      (added ? '<span class="s-added">已加入</span>' : '<span class="s-ind">加入 +</span>') +
      '</button>';
  }).join('');
  dd.hidden = false;
}
function hideSearchDropdown() {
  var dd = $('searchDropdown');
  dd.hidden = true;
}

/* ================= 全市場掃描 + 產業聚合 ================= */
function quotedMasterStocks() {
  var out = [];
  state.master.forEach(function (row) {
    var code = String(row[0]);
    var q = state.quotes[code];
    if (q && q.price != null) out.push({ code: code, quote: q, industry: row[2] || '未分類' });
  });
  return out;
}

function aggregateIndustries() {
  var groups = {};
  var totalAmount = 0;
  quotedMasterStocks().forEach(function (item) {
    var g = groups[item.industry];
    if (!g) {
      g = groups[item.industry] = {
        industry: item.industry, stocks: [], amount: 0,
        weightedSum: 0, weightedAmount: 0, pcts: [], up: 0, down: 0, flat: 0
      };
    }
    var q = item.quote;
    g.stocks.push(item);
    if (q.amount != null && q.amount > 0) {
      g.amount += q.amount;
      totalAmount += q.amount;
      if (q.changePct != null) {
        g.weightedSum += q.amount * q.changePct;
        g.weightedAmount += q.amount;
      }
    }
    if (q.changePct != null) {
      g.pcts.push(q.changePct);
      if (q.changePct > 0) g.up++;
      else if (q.changePct < 0) g.down++;
      else g.flat++;
    }
  });
  var list = Object.keys(groups).map(function (name) {
    var g = groups[name];
    var changePct, method;
    if (g.weightedAmount > 0) {
      changePct = g.weightedSum / g.weightedAmount;
      method = '金額加權';
    } else {
      changePct = median(g.pcts);
      method = '中位數';
    }
    var share = totalAmount > 0 ? g.amount / totalAmount * 100 : 0;
    return {
      industry: name, stocks: g.stocks, amount: g.amount, share: share,
      changePct: changePct, method: method,
      up: g.up, down: g.down, flat: g.flat,
      heat: share + Math.abs(changePct || 0) * 2
    };
  });
  state.industries = list;
  state.totalMarketAmount = totalAmount;
  return list;
}

function sortedIndustries() {
  var list = state.industries.slice();
  if (state.industrySort === 'change') {
    list.sort(function (a, b) { return (b.changePct || -999) - (a.changePct || -999); });
  } else if (state.industrySort === 'amount') {
    list.sort(function (a, b) { return b.amount - a.amount; });
  } else {
    list.sort(function (a, b) { return b.heat - a.heat; });
  }
  return list;
}

function heatBg(changePct) {
  if (changePct == null || changePct === 0) return 'transparent';
  var intensity = Math.min(Math.abs(changePct) / 5, 1) * 0.22 + 0.04;
  return changePct > 0
    ? 'rgba(246,70,93,' + intensity.toFixed(3) + ')'
    : 'rgba(46,189,133,' + intensity.toFixed(3) + ')';
}

function renderIndustries() {
  var box = $('industryList');
  if (!state.master.length) {
    box.innerHTML = '<div class="empty-state">' +
      (state.dataErrors.master ? '股票主檔載入失敗，無法計算產業。請按上方「重試載入資料」。'
                               : '產業資料載入中…') + '</div>';
    return;
  }
  if (!state.industries.length) {
    box.innerHTML = '<div class="empty-state">全市場掃描中，尚無報價…</div>';
    return;
  }
  box.innerHTML = sortedIndustries().map(function (g) {
    var cls = dirClass(g.changePct);
    var expanded = state.expandedIndustry === g.industry;
    var html = '<button type="button" class="industry-row" data-industry="' + esc(g.industry) + '" ' +
      'style="background:' + heatBg(g.changePct) + '" aria-expanded="' + expanded + '">' +
      '<span class="industry-name">' + esc(g.industry) +
      ' <span class="industry-sub">' + g.stocks.length + ' 檔・占比 ' + g.share.toFixed(1) + '%</span></span>' +
      '<span class="num industry-pct ' + cls + '">' + fmtPct(g.changePct) + '</span>' +
      '<span class="num industry-amount">' + fmtAmount(g.amount) + '</span>' +
      '<span class="num industry-counts"><span class="up">漲 ' + g.up + '</span> ' +
      '<span class="down">跌 ' + g.down + '</span></span></button>';
    if (expanded) {
      var comps = g.stocks.slice().sort(function (a, b) {
        return (b.quote.changePct || -999) - (a.quote.changePct || -999);
      }).slice(0, 20);
      html += '<div class="industry-components">' + comps.map(function (item) {
        var q = item.quote;
        var c = dirClass(q.changePct);
        return '<button type="button" class="component-row" data-code="' + esc(item.code) + '">' +
          '<span class="c-code">' + esc(item.code) + '</span>' +
          '<span class="c-name">' + esc(stockName(item.code)) + '</span>' +
          '<span class="num ' + c + '">' + fmtStockPrice(q.price) + '</span>' +
          '<span class="num ' + c + '">' + fmtPct(q.changePct) + '</span>' +
          '<span class="num c-amt">' + fmtAmount(q.amount) + '</span></button>';
      }).join('') +
      (g.stocks.length > 20
        ? '<div class="source-line" style="padding-left:6px">僅顯示漲跌幅前 20（共 ' + g.stocks.length + ' 檔有報價）</div>'
        : '') + '</div>';
    }
    return html;
  }).join('');
}

function updateScanNote() {
  var parts = [];
  if (state.scanCoverage != null) {
    parts.push('掃描覆蓋 ' + Math.round(state.scanCoverage * 100) + '%');
  }
  if (state.scanning) parts.push('掃描中…');
  else if (state.scanUpdatedAt) parts.push('更新 ' + fmtTaipeiTime(state.scanUpdatedAt));
  if (state.scanError) parts.push('部分失敗（' + state.scanError + '），保留上一筆');
  $('industryNote').textContent = parts.join('｜') || '等待全市場掃描…';
  $('scanProgressBar').style.width =
    (state.scanCoverage != null ? Math.round(state.scanCoverage * 100) : 0) + '%';
}

/* 每 25 秒一輪：分批 200 檔，批與批之間讓出主執行緒不卡 UI；
   只在整輪結束（與第一批完成時）重繪產業/熱門/雷達，避免捲動被打斷。 */
function scanMarket() {
  if (state.scanning || !state.master.length) return Promise.resolve();
  state.scanning = true;
  state.scanError = null;
  updateScanNote();
  var codes = state.master.map(function (r) { return String(r[0]); });
  var chunks = [];
  for (var i = 0; i < codes.length; i += CNYES_CHUNK) chunks.push(codes.slice(i, i + CNYES_CHUNK));
  var doneChunks = 0;
  var firstRenderDone = false;

  function step(idx) {
    if (idx >= chunks.length) {
      state.scanning = false;
      state.scanUpdatedAt = new Date();
      var quoted = 0;
      codes.forEach(function (c) { if (state.quotes[c] && state.quotes[c].price != null) quoted++; });
      state.scanCoverage = codes.length ? quoted / codes.length : 0;
      aggregateIndustries();
      renderIndustries();
      renderHot();
      renderRadar();
      renderWatchlist();
      updateScanNote();
      if (state.modalCode) renderModal();
      return Promise.resolve();
    }
    return fetchCnyes(chunks[idx]).catch(function (err) {
      state.scanError = err.message;
    }).then(function () {
      doneChunks++;
      var quoted = 0;
      codes.forEach(function (c) { if (state.quotes[c] && state.quotes[c].price != null) quoted++; });
      state.scanCoverage = codes.length ? quoted / codes.length : 0;
      updateScanNote();
      if (!firstRenderDone) {
        firstRenderDone = true;
        aggregateIndustries();
        renderIndustries();
        renderHot();
        renderRadar();
      }
      return sleep(30).then(function () { return step(idx + 1); });
    });
  }
  return step(0);
}

/* ================= 熱門產業 / 股票 ================= */
function volumeRatio(code, q) {
  var st = state.historyStats[code];
  if (!st || !st.avgVol20 || !q || q.volume == null) return null;
  return q.volume / st.avgVol20;
}
function pctVs(price, base) {
  if (price == null || !base) return null;
  return (price - base) / base * 100;
}

function hotStockRow(item, rank, mainText, subText) {
  var q = item.quote;
  var cls = dirClass(q.changePct);
  return '<button type="button" class="hot-row" data-code="' + esc(item.code) + '">' +
    '<span class="hot-rank">' + rank + '</span>' +
    '<span class="hot-code">' + esc(item.code) + '</span>' +
    '<span class="hot-name">' + esc(stockName(item.code)) + '</span>' +
    '<span class="num hot-main ' + cls + '">' + mainText + '</span>' +
    '<span class="num hot-sub">' + subText + '</span></button>';
}

function renderHot() {
  var quoted = quotedMasterStocks();
  if (!quoted.length) {
    var msg = state.master.length ? '等待全市場掃描…'
      : state.dataErrors.master ? '股票主檔載入失敗，請按上方「重試載入資料」。'
      : '股票主檔載入中…';
    $('hotIndustries').innerHTML = '<div class="empty-state">' + msg + '</div>';
    $('hotByAmount').innerHTML = '<div class="empty-state">' + msg + '</div>';
    $('hotByVolumePrice').innerHTML = '<div class="empty-state">' + msg + '</div>';
    $('hotNote').textContent = msg;
    return;
  }
  /* 熱門產業：熱度分前 8 */
  var hotInd = state.industries.slice()
    .sort(function (a, b) { return b.heat - a.heat; }).slice(0, 8);
  $('hotIndustries').innerHTML = hotInd.map(function (g, i) {
    var cls = dirClass(g.changePct);
    return '<button type="button" class="hot-row hot-industry-row" data-industry="' + esc(g.industry) + '">' +
      '<span class="hot-rank">' + (i + 1) + '</span>' +
      '<span class="hot-name">' + esc(g.industry) + '</span>' +
      '<span class="num hot-main ' + cls + '">' + fmtPct(g.changePct) + '</span>' +
      '<span class="num hot-sub">占比 ' + g.share.toFixed(1) + '%</span>' +
      '<span class="num hot-sub">' + fmtAmount(g.amount) + '</span></button>';
  }).join('') || '<div class="empty-state">尚無產業資料</div>';

  /* 成交金額前 15 */
  var byAmount = quoted.filter(function (i) { return i.quote.amount > 0; })
    .sort(function (a, b) { return b.quote.amount - a.quote.amount; }).slice(0, 15);
  $('hotByAmount').innerHTML = byAmount.map(function (item, i) {
    return hotStockRow(item, i + 1, fmtPct(item.quote.changePct), fmtAmount(item.quote.amount));
  }).join('') || '<div class="empty-state">尚無成交金額資料</div>';

  /* 量價齊揚：量比>=1.5 且漲幅>=3%，依量比排序前 15 */
  var vp = quoted.map(function (item) {
      return { item: item, ratio: volumeRatio(item.code, item.quote) };
    })
    .filter(function (x) {
      return x.ratio != null && x.ratio >= 1.5 &&
        x.item.quote.changePct != null && x.item.quote.changePct >= 3;
    })
    .sort(function (a, b) { return b.ratio - a.ratio; }).slice(0, 15);
  $('hotByVolumePrice').innerHTML = vp.length ? vp.map(function (x, i) {
    return hotStockRow(x.item, i + 1, fmtPct(x.item.quote.changePct),
      '量比 ' + x.ratio.toFixed(2));
  }).join('') : '<div class="empty-state">目前沒有符合量比 ≥ 1.5 且漲幅 ≥ 3% 的股票' +
    (state.history ? '' : '（歷史資料未載入，無法算量比）') + '</div>';

  $('hotNote').textContent = state.scanUpdatedAt
    ? '掃描更新 ' + fmtTaipeiTime(state.scanUpdatedAt) : '掃描中…';
}

/* ================= 異常雷達 ================= */
function streakDays(code, q) {
  var st = state.historyStats[code];
  if (!st || !q || q.price == null) return 0;
  var closes = st.closesExclToday.filter(function (v) { return v != null && isFinite(v) && v > 0; });
  var seq = closes.concat([q.price]);
  if (seq.length < 2) return 0;
  var dir = 0, count = 0;
  for (var i = seq.length - 1; i >= 1; i--) {
    var d = seq[i] > seq[i - 1] ? 1 : seq[i] < seq[i - 1] ? -1 : 0;
    if (d === 0) break;
    if (dir === 0) dir = d;
    if (d !== dir) break;
    count++;
  }
  return dir * count; /* 正=連漲天數，負=連跌天數（以「今日 vs 昨日」為第 1 天） */
}

function radarForStock(item) {
  var q = item.quote;
  var st = state.historyStats[item.code] || {};
  var tags = [];
  var score = 0;
  /* 漲停/跌停 */
  if (q.limitUp && q.price >= q.limitUp) {
    tags.push({ text: '漲停', cls: 'tag-hot' }); score += 35;
  } else if (q.limitDown && q.price <= q.limitDown) {
    tags.push({ text: '跌停', cls: 'tag-hot' }); score += 35;
  }
  /* 爆量 */
  var ratio = volumeRatio(item.code, q);
  if (ratio != null && ratio >= 2) {
    tags.push({ text: '爆量 量比 ' + ratio.toFixed(2), cls: 'tag-warm' });
    score += 10 + Math.min(20, (ratio - 2) * 5);
  }
  /* 跳空 */
  if (q.open != null && q.prev) {
    var gap = (q.open - q.prev) / q.prev * 100;
    if (Math.abs(gap) >= 3) {
      tags.push({ text: (gap > 0 ? '跳空高開 ' : '跳空低開 ') + fmtPct(gap),
                  cls: gap > 0 ? 'tag-up' : 'tag-down' });
      score += 8 + Math.min(12, (Math.abs(gap) - 3) * 2);
    }
  }
  /* 突破/跌破 20 日 */
  if (st.high20 && q.price > st.high20) {
    tags.push({ text: '突破20日高', cls: 'tag-up' }); score += 15;
  } else if (st.low20 && q.price < st.low20) {
    tags.push({ text: '跌破20日低', cls: 'tag-down' }); score += 15;
  }
  /* 大振幅 */
  if (q.high != null && q.low != null && q.prev) {
    var amp = (q.high - q.low) / q.prev * 100;
    if (amp >= 7) {
      tags.push({ text: '大振幅 ' + amp.toFixed(1) + '%', cls: 'tag-warm' });
      score += 8 + Math.min(12, (amp - 7) * 1.5);
    }
  }
  /* 5 日漲跌 */
  var pct5 = pctVs(q.price, st.close5Ago);
  if (pct5 != null && Math.abs(pct5) >= 15) {
    tags.push({ text: '5日 ' + fmtPct(pct5), cls: pct5 > 0 ? 'tag-up' : 'tag-down' });
    score += 10 + Math.min(15, (Math.abs(pct5) - 15) * 0.5);
  }
  /* 連漲/連跌 */
  var streak = streakDays(item.code, q);
  if (Math.abs(streak) >= 4) {
    tags.push({ text: (streak > 0 ? '連漲 ' : '連跌 ') + Math.abs(streak) + ' 天',
                cls: streak > 0 ? 'tag-up' : 'tag-down' });
    score += Math.min(15, 6 + (Math.abs(streak) - 4) * 3);
  }
  return { item: item, tags: tags, score: score };
}

function renderRadar() {
  var box = $('radarList');
  var quoted = quotedMasterStocks();
  if (!quoted.length) {
    box.innerHTML = '<div class="empty-state">' +
      (state.master.length ? '等待全市場掃描…'
        : state.dataErrors.master ? '股票主檔載入失敗，無法計算雷達。請按上方「重試載入資料」。'
        : '股票主檔載入中…') + '</div>';
    $('radarNote').textContent = '等待掃描…';
    return;
  }
  var results = quoted.map(radarForStock)
    .filter(function (r) { return r.tags.length > 0; })
    .sort(function (a, b) {
      return b.score - a.score ||
        Math.abs(b.item.quote.changePct || 0) - Math.abs(a.item.quote.changePct || 0);
    });
  var top = results.slice(0, 30);
  if (!top.length) {
    box.innerHTML = '<div class="empty-state">目前沒有股票觸發異常門檻。</div>';
  } else {
    box.innerHTML = top.map(function (r, i) {
      var q = r.item.quote;
      var cls = dirClass(q.changePct);
      return '<div class="radar-row" data-code="' + esc(r.item.code) + '" role="button" tabindex="0">' +
        '<div class="radar-top"><span class="radar-rank">' + (i + 1) + '</span>' +
        '<span class="radar-code">' + esc(r.item.code) + '</span>' +
        '<span class="radar-name">' + esc(stockName(r.item.code)) +
        ' <span class="muted" style="font-size:11.5px">' + esc(r.item.industry) + '</span></span>' +
        '<span class="radar-price ' + cls + '">' + fmtStockPrice(q.price) + '</span>' +
        '<span class="radar-pct ' + cls + '">' + fmtPct(q.changePct) + '</span></div>' +
        '<div class="radar-tags">' + r.tags.map(function (t) {
          return '<span class="tag ' + t.cls + '">' + esc(t.text) + '</span>';
        }).join('') + '</div></div>';
    }).join('');
  }
  $('radarNote').textContent =
    '觸發 ' + results.length + ' 檔，顯示前 ' + top.length +
    (state.scanUpdatedAt ? '｜掃描 ' + fmtTaipeiTime(state.scanUpdatedAt) : '') +
    (state.history ? '' : '｜歷史未載入，量比/突破/連漲跌無法計算');
}

/* ================= 個股詳情 Modal ================= */
function historySeries(code) {
  var h = state.history;
  if (!h || !h.data || !h.data[code] || !Array.isArray(h.dates)) return null;
  var closes = h.data[code].c || [];
  var points = [];
  for (var i = 0; i < h.dates.length; i++) {
    if (closes[i] != null && isFinite(closes[i])) {
      points.push({ date: h.dates[i], close: closes[i] });
    }
  }
  return points;
}

function drawDetailChart(code) {
  var canvas = $('detailChart');
  if (!canvas) return;
  var points = historySeries(code);
  var head = $('chartHead');
  var dpr = window.devicePixelRatio || 1;
  var cssW = canvas.clientWidth || 560;
  var cssH = 180;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  var ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  if (!points || points.length < 2) {
    ctx.fillStyle = '#8b94a3';
    ctx.font = '13px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(state.history ? '此股票無足夠歷史資料' : '歷史資料未載入，無法畫走勢', cssW / 2, cssH / 2);
    if (head) head.innerHTML = '<span>近 31 日收盤走勢</span><span>無資料</span>';
    return;
  }
  var closes = points.map(function (p) { return p.close; });
  var min = Math.min.apply(null, closes);
  var max = Math.max.apply(null, closes);
  var pad = (max - min) * 0.08 || max * 0.02 || 1;
  min -= pad; max += pad;
  var left = 8, right = cssW - 8, top = 10, bottom = cssH - 22;
  function X(i) { return left + (right - left) * i / (points.length - 1); }
  function Y(v) { return bottom - (bottom - top) * (v - min) / (max - min); }
  var up = closes[closes.length - 1] >= closes[0];
  var lineColor = up ? '#f6465d' : '#2ebd85';
  /* 格線（3 條） */
  ctx.strokeStyle = '#232a35';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#5d6675';
  ctx.font = '11px sans-serif';
  [0, 0.5, 1].forEach(function (f) {
    var v = min + (max - min) * f;
    var y = Y(v);
    ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
    ctx.textAlign = 'left';
    ctx.fillText(fmtStockPrice(v), left + 2, y - 3);
  });
  /* 面積（實色半透明，非漸層） */
  ctx.beginPath();
  points.forEach(function (p, i) {
    if (i === 0) ctx.moveTo(X(i), Y(p.close));
    else ctx.lineTo(X(i), Y(p.close));
  });
  ctx.lineTo(X(points.length - 1), bottom);
  ctx.lineTo(X(0), bottom);
  ctx.closePath();
  ctx.fillStyle = up ? 'rgba(246,70,93,0.12)' : 'rgba(46,189,133,0.12)';
  ctx.fill();
  /* 線 */
  ctx.beginPath();
  points.forEach(function (p, i) {
    if (i === 0) ctx.moveTo(X(i), Y(p.close));
    else ctx.lineTo(X(i), Y(p.close));
  });
  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 1.8;
  ctx.lineJoin = 'round';
  ctx.stroke();
  /* 最後一點 */
  ctx.beginPath();
  ctx.arc(X(points.length - 1), Y(closes[closes.length - 1]), 3, 0, Math.PI * 2);
  ctx.fillStyle = lineColor;
  ctx.fill();
  /* 日期 */
  ctx.fillStyle = '#5d6675';
  ctx.textAlign = 'left';
  ctx.fillText(points[0].date, left, cssH - 6);
  ctx.textAlign = 'right';
  ctx.fillText(points[points.length - 1].date, right, cssH - 6);
  if (head) {
    var chg = pctVs(closes[closes.length - 1], closes[0]);
    head.innerHTML = '<span>近 ' + points.length + ' 日收盤走勢（' +
      esc(points[0].date) + ' ～ ' + esc(points[points.length - 1].date) + '）</span>' +
      '<span class="' + dirClass(chg) + '">區間 ' + fmtPct(chg) + '</span>';
  }
}

function detailCell(label, value, cls) {
  return '<div class="detail-cell"><div class="detail-label">' + esc(label) + '</div>' +
    '<div class="detail-value ' + (cls || '') + '">' + value + '</div></div>';
}

/* 詳情彈窗渲染失敗也要收尾：顯示錯誤＋重試/關閉，絕不停在「載入中…」 */
function renderModal() {
  try {
    renderModalInner();
  } catch (err) {
    var code = state.modalCode;
    if (!code) return;
    $('modalBody').innerHTML =
      '<h2 class="modal-title" id="modalTitle">詳情載入失敗</h2>' +
      '<div class="empty-state">股票 ' + esc(code) + ' 詳情顯示失敗（' +
      esc(err && err.message ? err.message : '未知錯誤') +
      '）。請重試，或關閉後再點一次。</div>' +
      '<div class="modal-actions">' +
      '<button type="button" class="btn" id="modalRetryBtn">重試</button>' +
      '<button type="button" class="btn btn-ghost" id="modalErrorCloseBtn">關閉</button>' +
      '</div>';
    $('modalRetryBtn').addEventListener('click', renderModal);
    $('modalErrorCloseBtn').addEventListener('click', closeModal);
  }
}

function renderModalInner() {
  var code = state.modalCode;
  if (!code) return;
  var q = state.quotes[code];
  var st = state.historyStats[code] || {};
  var cls = q ? dirClass(q.changePct) : 'flat';
  var ratio = q ? volumeRatio(code, q) : null;
  var pct5 = q ? pctVs(q.price, st.close5Ago) : null;
  var pct20 = q ? pctVs(q.price, st.close20Ago) : null;
  var m = state.masterMap[code];
  var typeLabel = m && m.type === 'tpex' ? '上櫃' : m && m.type === 'twse' ? '上市' : '';
  var inWatch = inWatchlist(code);
  $('modalBody').innerHTML =
    '<h2 class="modal-title" id="modalTitle">' + esc(stockName(code) || code) +
    '<span class="m-code">' + esc(code) + '</span></h2>' +
    '<div class="modal-sub">' + esc(stockIndustry(code)) +
    (typeLabel ? '・' + typeLabel : '') + '</div>' +
    '<div class="modal-price-row"><span class="modal-price ' + cls + '">' +
    (q ? fmtStockPrice(q.price) : '—') + '</span>' +
    '<span class="modal-change ' + cls + '">' +
    (q && q.change != null ? fmtSigned(q.change, 2) + '　' : '') +
    (q ? fmtPct(q.changePct) : '尚無報價') + '</span>' + quoteStaleTag(q) + '</div>' +
    '<div class="detail-grid">' +
    detailCell('開盤', q ? fmtStockPrice(q.open) : '—') +
    detailCell('最高', q ? fmtStockPrice(q.high) : '—', 'up') +
    detailCell('最低', q ? fmtStockPrice(q.low) : '—', 'down') +
    detailCell('昨收', q ? fmtStockPrice(q.prev) : '—') +
    detailCell('成交量（張）', q ? fmtInt(q.volume) : '—') +
    detailCell('成交金額', q ? fmtAmount(q.amount) : '—') +
    detailCell('漲停價', q ? fmtStockPrice(q.limitUp) : '—', 'up') +
    detailCell('跌停價', q ? fmtStockPrice(q.limitDown) : '—', 'down') +
    detailCell('量比（vs 20日均量）', ratio != null ? ratio.toFixed(2) : '—') +
    detailCell('5 日漲跌', fmtPct(pct5), dirClass(pct5)) +
    detailCell('20 日漲跌', fmtPct(pct20), dirClass(pct20)) +
    detailCell('20 日高／低',
      (st.high20 ? fmtStockPrice(st.high20) : '—') + ' / ' +
      (st.low20 ? fmtStockPrice(st.low20) : '—')) +
    '</div>' +
    '<div class="chart-wrap"><div class="chart-head" id="chartHead">' +
    '<span>近 31 日收盤走勢</span></div>' +
    '<canvas id="detailChart" aria-label="近31日走勢圖"></canvas></div>' +
    '<div class="modal-actions">' +
    '<button type="button" class="btn" id="modalWatchBtn">' +
    (inWatch ? '從自選移除' : '加入自選') + '</button>' +
    '<button type="button" class="btn btn-ghost" id="modalRefreshBtn">更新報價</button>' +
    '</div>' +
    '<p class="modal-source">報價來源：鉅亨網即時報價' +
    (q && q.time ? '，資料時間 ' + fmtTaipeiDateTime(q.time) + '（台北）' : '，尚無資料時間') +
    '。量比＝今日量 ÷ 過去 20 日均量，盤中未校正交易時間。5／20 日漲跌以歷史收盤為基準（不含今日）。</p>';
  drawDetailChart(code);
  $('modalWatchBtn').addEventListener('click', function () {
    if (inWatchlist(code)) removeFromWatchlist(code);
    else addToWatchlist(code);
    renderModal();
    renderSearchDropdown();
  });
  $('modalRefreshBtn').addEventListener('click', function () {
    var btn = $('modalRefreshBtn');
    btn.disabled = true;
    btn.textContent = '更新中…';
    fetchCnyes([code]).then(renderModal).catch(function () {
      renderModal();
      var b = $('modalRefreshBtn');
      if (b) b.textContent = '更新失敗，再試一次';
    });
  });
}

function openModal(code) {
  state.modalCode = code;
  $('modalOverlay').hidden = false;
  renderModal();
  $('modalCloseBtn').focus();
  /* 若尚無報價（例如從搜尋外路徑開啟），補抓一次；失敗也重繪顯示「尚無報價」，不卡載入 */
  if (!state.quotes[code]) {
    fetchCnyes([code]).then(function () {
      if (state.modalCode === code) renderModal();
    }).catch(function () {
      if (state.modalCode === code) renderModal();
    });
  }
}
function closeModal() {
  state.modalCode = null;
  $('modalOverlay').hidden = true;
}

/* ================= 橫幅 / 狀態 ================= */
function renderBanners() {
  var errors = Object.keys(state.dataErrors).map(function (k) { return state.dataErrors[k]; });
  var errBox = $('globalError');
  if (errors.length) {
    $('globalErrorText').textContent = errors.join('；') +
      '。已載入的部分仍可使用，失敗區塊會標示，不會顯示假數字。';
    errBox.hidden = false;
  } else {
    errBox.hidden = true;
  }
  var warns = [];
  if (state.asiaError) {
    warns.push('亞股' + state.asiaError + '並標示落後。');
  }
  if (state.sinaError && state.sinaUpdatedAt) {
    warns.push('新浪期貨更新失敗（' + state.sinaError + '），顯示上一筆並標示落後。');
  }
  if (state.globalError && state.globalUpdatedAt) {
    warns.push('站內快照更新失敗（' + state.globalError + '），顯示上一筆並標示落後。');
  }
  if (state.watchError && state.watchUpdatedAt) {
    warns.push('自選報價更新失敗（' + state.watchError + '），顯示上一筆。');
  }
  var warnBox = $('globalWarn');
  if (warns.length) {
    warnBox.textContent = warns.join(' ');
    warnBox.hidden = false;
  } else {
    warnBox.hidden = true;
  }
  var dates = [];
  if (state.masterDate) dates.push('主檔 ' + state.masterDate);
  if (state.history && state.history.date) dates.push('歷史至 ' + state.history.date);
  $('dataDateNote').textContent = dates.length ? dates.join('｜') : '資料載入中…';
  $('footerStatus').textContent =
    '全市場掃描覆蓋 ' + (state.scanCoverage != null ? Math.round(state.scanCoverage * 100) + '%' : '—');
}

function renderAll() {
  renderIndices();
  renderWatchlist();
  renderIndustries();
  renderHot();
  renderRadar();
  renderBanners();
  updateScanNote();
}

/* ================= 啟動 ================= */
function loadDataFiles() {
  return Promise.allSettled([loadMaster(), loadHistory(), loadGlobal()]).then(function () {
    renderAll();
  });
}

/* 價格每 8 秒一輪；分時每 60 秒（includeIntraday 時一併重抓，如啟動/手動/回前景） */
function refreshRealtime(includeIntraday) {
  loadSina(SINA_FUTURE_SYMBOLS, true);
  loadEastIndices();
  if (includeIntraday) loadIntraday();
  loadGlobal().then(function () { renderIndices(); renderBanners(); })
    .catch(function () { renderIndices(); renderBanners(); });
  refreshWatchlistQuotes().then(renderBanners);
}

function init() {
  loadWatchlist();
  /* 首屏骨架：先畫 11 張指數卡（—）與自選列，不等資料 */
  renderIndices();
  renderWatchlist();
  renderBanners();

  /* 事件 */
  $('refreshAllBtn').addEventListener('click', function () {
    refreshRealtime(true);
    scanMarket();
  });
  $('retryDataBtn').addEventListener('click', function () {
    loadDataFiles().then(function () { scanMarket(); refreshRealtime(true); });
  });
  var searchInput = $('stockSearch');
  searchInput.addEventListener('input', renderSearchDropdown);
  searchInput.addEventListener('focus', renderSearchDropdown);
  searchInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      var results = searchStocks(searchInput.value);
      var exact = results.filter(function (r) {
        return String(r[0]) === searchInput.value.trim();
      })[0] || results[0];
      if (exact) {
        addToWatchlist(String(exact[0]));
        searchInput.value = '';
        hideSearchDropdown();
      }
    } else if (e.key === 'Escape') {
      hideSearchDropdown();
    }
  });
  document.addEventListener('click', function (e) {
    if (!e.target.closest('.search-wrap')) hideSearchDropdown();
  });
  $('searchDropdown').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-add]');
    if (!btn || btn.disabled) return;
    addToWatchlist(btn.getAttribute('data-add'));
    searchInput.value = '';
    hideSearchDropdown();
    searchInput.focus();
  });
  document.querySelectorAll('[data-industry-sort]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      state.industrySort = btn.getAttribute('data-industry-sort');
      document.querySelectorAll('[data-industry-sort]').forEach(function (b) {
        b.classList.toggle('is-active', b === btn);
      });
      renderIndustries();
    });
  });
  /* 列點擊（事件委派）：自選/成分股/熱門/雷達開詳情；產業列展開；移除鈕 */
  document.addEventListener('click', function (e) {
    var removeBtn = e.target.closest('[data-remove]');
    if (removeBtn) {
      e.stopPropagation();
      removeFromWatchlist(removeBtn.getAttribute('data-remove'));
      return;
    }
    var industryBtn = e.target.closest('[data-industry]');
    if (industryBtn && industryBtn.classList.contains('industry-row')) {
      var name = industryBtn.getAttribute('data-industry');
      state.expandedIndustry = state.expandedIndustry === name ? null : name;
      renderIndustries();
      return;
    }
    if (industryBtn && industryBtn.classList.contains('hot-industry-row')) {
      state.expandedIndustry = industryBtn.getAttribute('data-industry');
      renderIndustries();
      var list = $('industryList');
      if (list) list.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    var row = e.target.closest('[data-code]');
    if (row && !e.target.closest('.modal')) {
      openModal(row.getAttribute('data-code'));
    }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && state.modalCode) closeModal();
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches &&
        e.target.matches('.watch-row,.radar-row')) {
      e.preventDefault();
      openModal(e.target.getAttribute('data-code'));
    }
  });
  $('modalCloseBtn').addEventListener('click', closeModal);
  $('modalOverlay').addEventListener('click', function (e) {
    if (e.target === $('modalOverlay')) closeModal();
  });
  window.addEventListener('resize', function () {
    if (state.modalCode) drawDetailChart(state.modalCode);
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) { refreshRealtime(true); scanMarket(); }
  });

  /* 資料與即時來源並行啟動，任一失敗不擋其他區塊 */
  loadDataFiles().then(function () { scanMarket(); });
  refreshRealtime(true);

  /* 1 秒時鐘 + 指數落後狀態重算 */
  setInterval(function () {
    $('taipeiClock').textContent = fmtTaipeiTime(new Date());
    renderIndices();
  }, 1000);
  $('taipeiClock').textContent = fmtTaipeiTime(new Date());

  /* 每 8 秒：價格（東財/新浪/快照）+ 自選 */
  setInterval(function () {
    if (document.hidden) return;
    refreshRealtime(false);
  }, REFRESH_MS);

  /* 每 60 秒：當日分時（東財 trends2 + 新浪期貨分時；櫃買/費半隨快照） */
  setInterval(function () {
    if (document.hidden) return;
    loadIntraday();
  }, 60000);

  /* 每 25 秒：全市場掃描；主檔/歷史若先前失敗，順便自動重試載入 */
  var retryingData = false;
  setInterval(function () {
    if (document.hidden) return;
    if ((state.dataErrors.master || state.dataErrors.history) && !retryingData) {
      retryingData = true;
      loadDataFiles().then(function () {
        retryingData = false;
        scanMarket();
      });
      return;
    }
    scanMarket();
  }, SCAN_MS);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

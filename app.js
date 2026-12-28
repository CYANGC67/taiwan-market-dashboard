'use strict';
/* 台股看盤終端 v2026.12.28.5
   資料來源：
   - 台股個股：鉅亨 ws.api.cnyes.com（CORS *，每批最多 200 檔）
   - 美股期貨（ES/NQ/YM）/加權/日經/KOSPI/上證/深證/恒生：瀏覽器直連
     東方財富 ulist 批次 API（9 指數一請求，避免逐檔高頻請求被節點限流；
     多節點輪替、失敗換節點，CORS 實測允許 github.io，每 5 秒）。
     東財全失敗時改 CNBC 備援（CORS *，期貨延遲約 10 分鐘明標），
     再失敗才退站內快照。YM 東財源本身延遲約 10 分鐘，卡片明標。
     新浪 hq.sinajs.cn 因 Referer 防盜鏈 403、Yahoo 無 CORS、騰訊逾時、
     stooq 無此代碼，皆不使用（2026-12-28 帶 Origin 實測）。
   - 台指期（日盤/夜盤）：鉅亨 TWF:TXF:FUTURES 直連即時（CORS *），
     分時由頁面逐分鐘累積＋站內快照累積備援，明標來源。
   - 櫃買/費半：站內快照 data/global.json（每 5 秒重抓）；直連失敗時
     global.json 快照當備援（只採用比現有資料新者，明標來源與時間）。
   - 當日分時：東財 trends2（期貨/加權/亞股）每 60 秒；
     櫃買/費半用 global.json intraday 快照分時。與價格同來源同延遲，
     嚴禁用多日日線假裝分時；休市顯示最近交易日並標日期。
   - 主檔/歷史：data/master.json、data/history.json
   原則：失敗保留上一筆真實資料並標示，絕不產生模擬數字。 */

var VERSION = 'v2026.12.28.5';
var WATCHLIST_KEY = 'tw-market-dashboard-watchlist-v1';
var DEFAULT_WATCHLIST = ['1569', '8033', '4991', '2455', '3081', '6442', '4979', '6426', '3324', '3017'];
var CNYES_CHUNK = 200;
var REFRESH_MS = 5000;
var SCAN_MS = 25000;

/* 指數定義（顯示順序） */
var INDEX_DEFS = [
  { key: 'TAIEX', label: '台股加權',      kind: 'eastmoney', eastmoney: '100.TWII', snapshotFallback: true },
  { key: 'OTC',   label: '櫃買指數',      kind: 'snapshot' },
  { key: 'TXF',   label: '台指期夜盤',    kind: 'cnyes', snapshotFallback: true },
  { key: 'ES',    label: 'S&P 500 期貨',  kind: 'eastmoney', eastmoney: '103.ES00Y', snapshotFallback: true },
  { key: 'NQ',    label: 'Nasdaq 期貨',   kind: 'eastmoney', eastmoney: '103.NQ00Y', snapshotFallback: true },
  { key: 'YM',    label: '道瓊期貨',      kind: 'eastmoney', eastmoney: '103.YM00Y', snapshotFallback: true, knownDelayNote: '延遲約10分' },
  { key: 'SOX',   label: '費城半導體',    kind: 'snapshot' },
  { key: 'NKY',   label: '日經 225',      kind: 'eastmoney', eastmoney: '100.N225', snapshotFallback: true },
  { key: 'KOSPI', label: 'KOSPI',         kind: 'eastmoney', eastmoney: '100.KS11', snapshotFallback: true },
  { key: 'SSE',   label: '上證指數',      kind: 'eastmoney', eastmoney: '1.000001', snapshotFallback: true },
  { key: 'SZSE',  label: '深證成指',      kind: 'eastmoney', eastmoney: '0.399001', snapshotFallback: true },
  { key: 'HSI',   label: '恒生指數',      kind: 'eastmoney', eastmoney: '100.HSI',  snapshotFallback: true }
];
/* 已知延遲來源：快照類 OTC/SOX，落後顯示琥珀色「延遲約 X 分」；
   若落後超過 20 分鐘視為快照真的停更，升級紅色「過期」。
   加權改東財即時主源，不再列已知延遲（快照備援帶 delay_note/stale 時仍算）。 */
var KNOWN_DELAYED = { OTC: 1, SOX: 1, YM: 1 };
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
    knownDelayNote: d.knownDelayNote || null,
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
    case 'TXF': { /* 台指期：日盤 08:45–13:45、夜盤 15:00–次日 05:00（台北） */
      var wd = tp.weekday;
      if (mins < 5 * 60) { /* 凌晨屬前一交易日夜盤；週六凌晨為週五夜盤 */
        return (wd >= 2 && wd <= 6)
          ? { state: 'open', label: '夜盤交易中' }
          : { state: 'closed', label: '休市' };
      }
      if (wd === 0 || wd === 6) return { state: 'closed', label: '休市' };
      if (mins >= 8 * 60 + 45 && mins < 13 * 60 + 45) return { state: 'open', label: '日盤交易中' };
      if (mins >= 15 * 60) return { state: 'open', label: '夜盤交易中' };
      if (mins < 8 * 60 + 45) return { state: 'pre', label: '日盤未開盤' };
      return { state: 'lunch', label: '夜盤未開盤' };
    }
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
var EASTMONEY_HOSTS = [
  'https://82.push2.eastmoney.com', 'https://48.push2.eastmoney.com',
  'https://7.push2.eastmoney.com', 'https://17.push2.eastmoney.com',
  'https://29.push2.eastmoney.com', 'https://40.push2.eastmoney.com',
  'https://62.push2.eastmoney.com', 'https://90.push2.eastmoney.com',
  'https://1.push2.eastmoney.com', 'https://4.push2.eastmoney.com'
]; /* 2026-12-28 帶 Origin 實測皆回 ACAO 允許 github.io；push2 本體/push2delay 502 */
var EASTMONEY_TIMEOUT_MS = 4000;
var eastmoneyStartIdx = 0; /* 每輪輪替起始節點，失敗再換另一節點 */
var asiaLoading = false;

function applyLiveQuote(idx, parsed, source) {
  idx.price = parsed.price;
  if (parsed.prev != null && parsed.prev > 0) idx.prev = parsed.prev;
  idx.time = parsed.time;
  idx.source = source;
  idx.delayNote = parsed.delayNote || idx.knownDelayNote || null;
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
function fetchEastmoneyParsed(path, startIdx, parser, maxAttempts) {
  function attempt(offset) {
    var host = EASTMONEY_HOSTS[(startIdx + offset) % EASTMONEY_HOSTS.length];
    return fetchJson(host + path, EASTMONEY_TIMEOUT_MS).then(function (json) {
      var parsed = parser(json);
      if (!parsed) throw new Error('回傳無有效資料');
      return parsed;
    }).catch(function (err) {
      /* 節點偶回空回應：兩節點輪替最多試 4 次 */
      if (offset + 1 < (maxAttempts || EASTMONEY_HOSTS.length * 2)) return attempt(offset + 1);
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

/* 東財批次 ulist：9 指數一請求（f2=價、f18=昨收、f124=資料時間 unix 秒、
   f12=代碼、f13=市場）。逐檔請求每 5 秒 9 發＋重試易被節點限流，
   2026-12-28 使用者瀏覽器兩節點全失敗即此型態；批次後每輪僅 1 發。 */
var EAST_KEY_BY_SECID = {};
INDEX_DEFS.forEach(function (d) { if (d.eastmoney) EAST_KEY_BY_SECID[d.eastmoney] = d.key; });
function parseEastBatch(json) {
  var diff = json && json.data && json.data.diff;
  if (!Array.isArray(diff) || !diff.length) return null;
  var out = {};
  diff.forEach(function (row) {
    var secid = row.f13 + '.' + row.f12;
    var key = EAST_KEY_BY_SECID[secid];
    var price = num(row.f2);
    if (!key || price == null || price <= 0) return;
    var prev = num(row.f18);
    var ts = num(row.f124);
    out[key] = {
      price: price,
      prev: (prev != null && prev > 0) ? prev : null,
      time: (ts != null && ts > 0) ? new Date(ts * 1000) : null
    };
  });
  return Object.keys(out).length ? out : null;
}
function fetchEastBatch(startIdx) {
  var secids = INDEX_DEFS.filter(function (d) { return d.eastmoney; })
    .map(function (d) { return d.eastmoney; }).join(',');
  var path = '/api/qt/ulist.np/get?fltt=2&invt=2&secids=' + secids +
    '&fields=f2,f3,f12,f13,f14,f18,f124';
  return fetchEastmoneyParsed(path, startIdx, parseEastBatch, 4);
}

/* CNBC 備援（CORS * 實測）：期貨 EScv1/NQcv1/YMcv1、亞股指數代碼。
   期貨 last_time 落後約 10 分鐘（realTime=false），明標延遲；
   只在東財失敗的卡片上使用，且只採用比現有資料新者。 */
var CNBC_SYMBOLS = {
  ES: 'EScv1', NQ: 'NQcv1', YM: 'YMcv1',
  NKY: '.N225', HSI: '.HSI', SSE: '.SSEC', SZSE: '.SZI', KOSPI: '.KS11'
};
function loadCnbcFallback(keys) {
  var want = keys.filter(function (k) { return CNBC_SYMBOLS[k]; });
  if (!want.length) return Promise.resolve([]);
  var symbols = want.map(function (k) { return CNBC_SYMBOLS[k]; }).join('|');
  var url = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol' +
    '?symbols=' + encodeURIComponent(symbols) +
    '&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json';
  return fetchJson(url, 6000).then(function (json) {
    var rows = (json && json.FormattedQuoteResult &&
      json.FormattedQuoteResult.FormattedQuote) || [];
    var bySymbol = {};
    rows.forEach(function (r) { if (r && r.symbol) bySymbol[r.symbol] = r; });
    var ok = [];
    want.forEach(function (key) {
      var r = bySymbol[CNBC_SYMBOLS[key]];
      if (!r || r.code !== 0) return;
      var price = num(String(r.last || '').replace(/,/g, ''));
      if (price == null || price <= 0) return;
      var prev = num(String(r.previous_day_closing || '').replace(/,/g, ''));
      var time = r.last_time ? new Date(r.last_time) : null;
      if (time && isNaN(time.getTime())) time = null;
      var idx = state.indices[key];
      if (idx.time && time && time.getTime() <= idx.time.getTime()) return;
      var lagMin = time ? Math.round((Date.now() - time.getTime()) / 60000) : null;
      applyLiveQuote(idx, {
        price: price, prev: prev, time: time,
        delayNote: (lagMin != null && lagMin > 2) ? '延遲約' + lagMin + '分' : null
      }, 'CNBC備援');
      ok.push(key);
    });
    return ok;
  }).catch(function () { return []; });
}

/* 東財一輪（批次）→ 失敗卡 CNBC 備援 → 再失敗退快照/上一筆並明標 */
function loadEastIndices() {
  if (asiaLoading) return Promise.resolve(null);
  asiaLoading = true;
  var defs = INDEX_DEFS.filter(function (d) { return d.kind === 'eastmoney'; });
  var startIdx = eastmoneyStartIdx;
  eastmoneyStartIdx = (eastmoneyStartIdx + 1) % EASTMONEY_HOSTS.length;
  var batchPromise = fetchEastBatch(startIdx).then(function (map) {
    var okKeys = [];
    defs.forEach(function (def) {
      if (map[def.key]) {
        applyLiveQuote(state.indices[def.key], map[def.key], '東方財富');
        okKeys.push(def.key);
      }
    });
    return okKeys;
  }).catch(function () { return []; });
  var resultPromise = batchPromise.then(function (okKeys) {
    var failedKeys = defs.map(function (d) { return d.key; })
      .filter(function (k) { return okKeys.indexOf(k) === -1; });
    if (okKeys.length) state.eastmoneyUpdatedAt = new Date();
    if (!failedKeys.length) {
      state.eastmoneyError = null;
      state.asiaError = null;
      state.asiaFallbackCount = 0;
      renderIndices(); renderBanners();
      return { okKeys: okKeys, fallbackKeys: [], failedKeys: [] };
    }
    return loadCnbcFallback(failedKeys).then(function (fbKeys) {
      var stillFailed = failedKeys.filter(function (k) {
        return fbKeys.indexOf(k) === -1;
      });
      state.asiaFallbackCount = fbKeys.length;
      state.eastmoneyError = okKeys.length
        ? null
        : (fbKeys.length
          ? '東財直連失敗，期貨/亞股改 CNBC 備援（延遲明標）'
          : '東財與 CNBC 皆失敗，顯示快照/上一筆');
      stillFailed.forEach(function (k) {
        state.indices[k].lastError = '直連失敗，顯示快照/上一筆';
      });
      state.asiaError = stillFailed.length
        ? '直連失敗（' + stillFailed.join('、') + '），顯示快照/上一筆'
        : null;
      renderIndices(); renderBanners();
      return { okKeys: okKeys, fallbackKeys: fbKeys, failedKeys: stillFailed };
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

/* 台指期（鉅亨 TWF:TXF:FUTURES，CORS * 即時）：價格每 5 秒；
   分時逐分鐘累積（頁面開啟後），快照分時當底（applyGlobalSeed 帶入），
   來源明標「鉅亨・頁面累積分時」不假裝完整歷史分時。 */
var txfLoading = false;
function loadTxf() {
  if (txfLoading) return Promise.resolve(null);
  txfLoading = true;
  var url = 'https://ws.api.cnyes.com/ws/api/v1/quote/quotes/TWF:TXF:FUTURES';
  return fetchJson(url, 6000).then(function (json) {
    var rows = (json && Array.isArray(json.data)) ? json.data : [];
    var q = rows.length ? parseCnyesRow(rows[0]) : null;
    if (!q || q.price == null) throw new Error('回傳無有效資料');
    var idx = state.indices.TXF;
    applyLiveQuote(idx, { price: q.price, prev: q.prev, time: q.time }, '鉅亨期貨');
    /* 逐分鐘累積分時點 */
    if (q.time) {
      var tp = taipeiParts(q.time);
      var dateStr = tp.year + '-' + pad2(tp.month) + '-' + pad2(tp.day);
      var sessionDate = tp.hour < 6
        ? taipeiDateStrOffset(q.time, -1) : dateStr;
      var m = tp.hour * 60 + tp.minute;
      if (!idx.intraday || idx.intraday.date !== sessionDate) {
        idx.intraday = { date: sessionDate, points: [], prev: q.prev,
          source: '鉅亨累積', updatedAt: new Date() };
      }
      var pts = idx.intraday.points;
      if (pts.length && pts[pts.length - 1].m === m) {
        pts[pts.length - 1].price = q.price;
      } else {
        pts.push({ t: minToHhmm(m), m: m, price: q.price });
      }
      if (q.prev) idx.intraday.prev = q.prev;
      idx.intraday.source = '鉅亨累積';
      idx.intraday.updatedAt = new Date();
      idx.intradayError = null;
    }
    renderIndices();
    return { ok: true };
  }).catch(function (err) {
    state.indices.TXF.lastError = '鉅亨直連失敗，顯示快照/上一筆';
    renderIndices();
    return { ok: false, error: err.message };
  }).then(function (res) {
    txfLoading = false;
    return res;
  });
}
function taipeiDateStrOffset(date, days) {
  var d = new Date(date.getTime() + days * 86400000);
  var p = taipeiParts(d);
  return p.year + '-' + pad2(p.month) + '-' + pad2(p.day);
}

/* ================= 當日分時走勢 =================
   來源與價格同源：期貨/加權/亞股=東財 trends2、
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
  if (idx.key === 'TXF') {
    var txfFirst = idx.intraday && idx.intraday.points && idx.intraday.points[0];
    var txfNowM = taipeiParts(new Date());
    var txfNowMin = txfNowM.hour * 60 + txfNowM.minute;
    var isDay = txfFirst
      ? (txfFirst.m >= 480 && txfFirst.m < 840)
      : (txfNowMin >= 480 && txfNowMin < 900);
    if (isDay) { segments = [[525, 825]]; }
    else { segments = [[900, 1740]]; wrap = true; }
  } else if (INTRADAY_SESSIONS[idx.key]) {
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
    return fetchEastmoneyParsed(path, startIdx, parseEastTrends, 3)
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
  return loadEastIntraday(); /* 期貨分時同走東財 trends2（103.*） */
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
  var group = idx.kind === 'eastmoney' ? 'asia' : (idx.key === 'TXF' ? 'txf' : 'global');
  var last = state.lastRefetchAt[group] || 0;
  if (Date.now() - last < 15000) return; /* 每來源最多 15 秒自動重抓一次 */
  state.lastRefetchAt[group] = Date.now();
  if (group === 'asia') loadEastIndices();
  else if (group === 'txf') loadTxf();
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
      (def.kind === 'eastmoney' ? '東方財富' : (def.key === 'TXF' ? '鉅亨期貨' : '站內快照'));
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
    notes.push(state.eastmoneyError);
  } else if (state.eastmoneyUpdatedAt) {
    notes.push('東財直連更新 ' + fmtTaipeiTime(state.eastmoneyUpdatedAt));
  }
  if (state.asiaError && !state.eastmoneyError) notes.push(state.asiaError);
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
    '。量比＝今日量 ÷ 過去 20 日均量，盤中未校正交易時間。5／20 日漲跌以歷史收盤為基準（不含今日）。</p>' +
    (window.aiExplainHtml ? window.aiExplainHtml(code) : '');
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

/* 價格每 5 秒一輪；分時每 60 秒（includeIntraday 時一併重抓，如啟動/手動/回前景） */
function refreshRealtime(includeIntraday) {
  loadEastIndices();
  loadTxf();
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

  /* 每 5 秒：價格（東財直連/快照備援）+ 自選 */
  setInterval(function () {
    if (document.hidden) return;
    refreshRealtime(false);
  }, REFRESH_MS);

  /* 每 60 秒：當日分時（東財 trends2；櫃買/費半隨快照） */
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

/* ===== AI 投資功能（原 ai.js，併入以配合現行部署流程） ===== */
'use strict';
/* AI 投資功能前端模組（在 app.js 之後載入；不修改 app.js 任何全域）
 *
 * 資料：
 * - data/ai.json（每 5 分鐘重抓，失敗顯示錯誤、保留上一份，不卡其他功能）：
 *   { generated_at,
 *     briefing: { us: [{name,price,change_pct,date}],
 *                 headlines: [{title,url,time,codes}] },
 *     institutional: { date, source,
 *       rows: { code: {foreign,trust,dealer,total,
 *                      streak_total,streak_foreign,streak_trust} } },  // 單位：張
 *                      // streak_* 約定：正數=連買天數、負數=連賣天數
 *     news:   [{title,url,time,codes}],
 *     events: [{date,title,codes,source}] }
 * - 即時數據用 app.js 全域 state（quotes/watchlist/history/historyStats/
 *   industries/indices/masterMap）與工具函式，每 8 秒重繪「目前分頁」，
 *   內容字串沒變就跳過寫入 DOM。
 *
 * 對外全域：window.aiExplainHtml(code) -> HTML 字串，
 * 整合時可塞進個股詳情彈窗（量價／法人／新聞三段）。
 *
 * 本模組所有摘要與問答皆為規則式產生，非即時 AI 生成；不提供投資建議。
 */
(function () {

  /* ================= 基本工具（優先用 app.js 全域，缺了用內建備援） ================= */
  function S() { return window.state || {}; }
  function el(id) { return document.getElementById(id); }
  function escH(s) {
    if (typeof window.esc === 'function') return window.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function isNum(v) { return v != null && isFinite(Number(v)); }
  function toNum(v) { return isNum(v) ? Number(v) : null; }
  function fmtPctH(v) {
    if (typeof window.fmtPct === 'function') return window.fmtPct(toNum(v));
    v = toNum(v); return v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(2) + '%';
  }
  function fmtPriceH(v) {
    if (typeof window.fmtStockPrice === 'function') return window.fmtStockPrice(toNum(v));
    v = toNum(v); return v == null ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }
  function fmtIntH(v) {
    if (typeof window.fmtInt === 'function') return window.fmtInt(toNum(v));
    v = toNum(v); return v == null ? '—' : Math.round(v).toLocaleString('en-US');
  }
  function fmtSignedInt(v) {
    v = toNum(v); if (v == null) return '—';
    return (v > 0 ? '+' : '') + fmtIntH(v);
  }
  function fmtAmountH(v) {
    if (typeof window.fmtAmount === 'function') return window.fmtAmount(toNum(v));
    v = toNum(v); if (v == null || v <= 0) return '—';
    if (v >= 1e8) return (v / 1e8).toFixed(2) + ' 億';
    if (v >= 1e4) return (v / 1e4).toFixed(1) + ' 萬';
    return fmtIntH(v);
  }
  function dirCls(v) {
    if (typeof window.dirClass === 'function') return window.dirClass(toNum(v));
    v = toNum(v); return v == null || v === 0 ? 'flat' : (v > 0 ? 'up' : 'down');
  }
  function nameOf(code) {
    if (typeof window.stockName === 'function') return window.stockName(code) || '';
    var m = (S().masterMap || {})[code];
    return (m && m.name) || '';
  }
  function industryOf(code) {
    if (typeof window.stockIndustry === 'function') return window.stockIndustry(code) || '—';
    var m = (S().masterMap || {})[code];
    return (m && m.industry) || '—';
  }
  function quoteOf(code) { return (S().quotes || {})[code] || null; }
  function volRatioOf(code, q) {
    q = q || quoteOf(code);
    if (typeof window.volumeRatio === 'function') {
      var r = window.volumeRatio(code, q);
      return isNum(r) ? Number(r) : null;
    }
    var st = (S().historyStats || {})[code];
    if (!st || !st.avgVol20 || !q || q.volume == null) return null;
    return q.volume / st.avgVol20;
  }
  function pctVs(price, base) {
    price = toNum(price); base = toNum(base);
    if (price == null || !base) return null;
    return (price - base) / base * 100;
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  /* 台北時間格式化（不依賴裝置時區） */
  var tpPartsFmt = null;
  try {
    tpPartsFmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    });
  } catch (e) { tpPartsFmt = null; }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function taipeiPartsOf(date) {
    if (tpPartsFmt) {
      var out = {};
      tpPartsFmt.formatToParts(date).forEach(function (p) { out[p.type] = p.value; });
      return { y: Number(out.year), m: Number(out.month), d: Number(out.day),
               hh: Number(out.hour), mm: Number(out.minute), ss: Number(out.second) };
    }
    return { y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate(),
             hh: date.getHours(), mm: date.getMinutes(), ss: date.getSeconds() };
  }
  function fmtTaipeiDT(date) {
    if (!date || isNaN(date.getTime())) return '—';
    var p = taipeiPartsOf(date);
    return p.y + '-' + pad2(p.m) + '-' + pad2(p.d) + ' ' + pad2(p.hh) + ':' + pad2(p.mm) + ':' + pad2(p.ss);
  }
  function fmtTaipeiT(date) {
    if (typeof window.fmtTaipeiTime === 'function' && date && !isNaN(date.getTime())) {
      return window.fmtTaipeiTime(date);
    }
    if (!date || isNaN(date.getTime())) return '—';
    var p = taipeiPartsOf(date);
    return pad2(p.hh) + ':' + pad2(p.mm) + ':' + pad2(p.ss);
  }
  function taipeiTodayStr() {
    var p = taipeiPartsOf(new Date());
    return p.y + '-' + pad2(p.m) + '-' + pad2(p.d);
  }
  /* 資料時間欄位：ISO 字串轉台北時間；純文字（如 "2026-12-28 09:00"）原樣顯示 */
  function fmtDataTime(v) {
    if (v == null || v === '') return '—';
    if (v instanceof Date) return fmtTaipeiDT(v);
    var s = String(v);
    if (/T\d/.test(s) || /Z$|[+-]\d{2}:?\d{2}$/.test(s)) {
      var d = new Date(s);
      if (!isNaN(d.getTime())) return fmtTaipeiDT(d) + '（台北）';
    }
    return s;
  }
  /* 日期字串（YYYY-MM-DD 開頭）距台北今天幾天；無法解析回 null */
  function daysFromToday(dateStr) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
    if (!m) return null;
    var target = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    var t = /^(\d{4})-(\d{2})-(\d{2})$/.exec(taipeiTodayStr());
    var today = Date.UTC(Number(t[1]), Number(t[2]) - 1, Number(t[3]));
    return Math.round((target - today) / 86400000);
  }
  function safeUrl(u) {
    var s = String(u || '').trim();
    return /^https?:\/\//i.test(s) ? s : null;
  }
  function codesOf(item) {
    var arr = (item && Array.isArray(item.codes)) ? item.codes : [];
    return arr.map(function (c) { return String(c); });
  }

  /* ================= ai.json 狀態與載入 ================= */
  var aiData = null;        // 最近一次成功載入的 ai.json
  var aiError = null;       // 最近一次載入失敗訊息（有舊資料時仍顯示舊資料＋錯誤提示）
  var aiLoadedAt = null;    // 最近一次成功載入時間（Date）
  var aiLoading = false;

  function loadAiJson() {
    if (aiLoading) return;
    aiLoading = true;
    var url = 'data/ai.json?ts=' + Date.now();
    var p;
    if (typeof window.fetchJson === 'function') {
      p = window.fetchJson(url, 10000);
    } else if (typeof fetch === 'function') {
      p = fetch(url, { cache: 'no-store' }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      });
    } else {
      p = Promise.reject(new Error('此瀏覽器不支援 fetch'));
    }
    p.then(function (json) {
      if (!json || typeof json !== 'object') throw new Error('ai.json 格式異常（非物件）');
      aiData = json;
      aiError = null;
      aiLoadedAt = new Date();
    }).catch(function (err) {
      aiError = 'data/ai.json 載入失敗（' + (err && err.message ? err.message : err) + '）';
    }).then(function () {
      aiLoading = false;
      renderPanelNote();
      renderActiveTab(true);
    });
  }

  function briefingData() { return (aiData && aiData.briefing) || {}; }
  function instData() { return (aiData && aiData.institutional) || {}; }
  function instRows() { return instData().rows || {}; }
  function newsList() { return (aiData && Array.isArray(aiData.news)) ? aiData.news : []; }
  function eventList() { return (aiData && Array.isArray(aiData.events)) ? aiData.events : []; }
  function aiDataNote() {
    if (!aiData) {
      return aiError
        ? '<p class="ai-error-line">' + escH(aiError) + '；法人／新聞／事件／美股收盤暫無資料，即時報價類功能不受影響。</p>'
        : '<p class="ai-note-line">data/ai.json 載入中…</p>';
    }
    var s = '<p class="ai-note-line">ai.json 產生時間：' + escH(fmtDataTime(aiData.generated_at)) +
      '｜本頁抓取：' + escH(aiLoadedAt ? fmtTaipeiT(aiLoadedAt) : '—') + '（每 5 分鐘重抓）';
    if (aiError) s += '｜<span class="ai-warn-line">最近一次重抓失敗（' + escH(aiError) + '），以下為上一份資料</span>';
    return s + '</p>';
  }

  /* ================= 渲染基礎：內容沒變跳過寫入 ================= */
  var htmlCache = {};
  function setHtml(id, html, force) {
    var node = el(id);
    if (!node) return;
    if (!force && htmlCache[id] === html) return;
    htmlCache[id] = html;
    node.innerHTML = html;
  }
  function renderPanelNote() {
    var node = el('aiNote');
    if (!node) return;
    var text;
    if (aiData) {
      text = 'ai.json ' + fmtDataTime(aiData.generated_at) + (aiError ? '（重抓失敗，顯示上一份）' : '');
    } else if (aiError) {
      text = 'ai.json 載入失敗，即時功能照常';
    } else {
      text = '資料載入中…';
    }
    if (node.textContent !== text) node.textContent = text;
  }

  /* ================= 估值模型（僅限四檔，2026-12-22 我們模型估計） ================= */
  var VALUATION = {
    '4991': { tp: 330, eps: 9.43, note: 'TP 330 元＝2027E EPS 9.43 元 × 35 倍' },
    '1569': { tp: 107, eps: 6.30, note: 'TP 107 元＝2027E EPS 6.30 元 × 17 倍' },
    '8033': { tp: null, eps: null, tpLow: 78, tpHigh: 268,
              note: '機率加權約 78 元／樂觀情境 268 元（標案份額與重複採購假設差異大）' },
    '2455': { tp: null, eps: 8.09, note: '2027E EPS 8.09 元，無 TP（市場給幾倍本益比分歧大）' }
  };
  function valuationHtml(code, q) {
    var v = VALUATION[code];
    if (!v) return '<p>無模型估值（僅 4991 環宇、1569 濱川、8033 雷虎、2455 全新有我們模型）。</p>';
    var price = q ? toNum(q.price) : null;
    var html = '<p>' + escH(v.note) + '。';
    if (v.tp != null) {
      html += '現價距 TP 空間：' + (price ? '<span class="' + dirCls(pctVs(v.tp, price)) + ' ai-strong">' +
        fmtPctH(pctVs(v.tp, price)) + '</span>' : '—（尚無報價）') + '。';
    }
    if (v.tpLow != null && v.tpHigh != null) {
      html += '現價距機率加權值空間：' + (price ? fmtPctH(pctVs(v.tpLow, price)) : '—') +
        '；距樂觀情境空間：' + (price ? fmtPctH(pctVs(v.tpHigh, price)) : '—') + '。';
    }
    if (v.eps != null && price) {
      html += '以現價計約 ' + (price / v.eps).toFixed(1) + ' 倍 2027E EPS。';
    }
    html += '</p><p class="ai-small">我們模型估計 2026-12-22，非即時共識；假設與驗證點見原報告，股價已變動時空間僅供對照。</p>';
    return html;
  }

  /* ================= 法人 / 新聞 / 事件（單股） ================= */
  function streakText(streak) {
    streak = toNum(streak);
    if (streak == null) return '—';
    if (streak > 0) return '連買 ' + streak + ' 天';
    if (streak < 0) return '連賣 ' + Math.abs(streak) + ' 天';
    return '無連續買賣';
  }
  function institutionalHtml(code) {
    if (!aiData) return '<p>' + (aiError ? '法人資料載入失敗，暫無資料。' : '法人資料載入中…') + '</p>';
    var row = instRows()[code];
    if (!row) return '<p>ai.json 無此股法人資料（資料日期 ' + escH(instData().date || '—') + '）。</p>';
    return '<p>外資 <span class="' + dirCls(row.foreign) + '">' + fmtSignedInt(row.foreign) + ' 張</span>' +
      '（' + streakText(row.streak_foreign) + '）｜投信 <span class="' + dirCls(row.trust) + '">' +
      fmtSignedInt(row.trust) + ' 張</span>（' + streakText(row.streak_trust) + '）｜自營商 ' +
      '<span class="' + dirCls(row.dealer) + '">' + fmtSignedInt(row.dealer) + ' 張</span></p>' +
      '<p>三大法人合計 <span class="' + dirCls(row.total) + ' ai-strong">' + fmtSignedInt(row.total) +
      ' 張</span>，' + streakText(row.streak_total) + '。' +
      '<span class="ai-small">資料日期 ' + escH(instData().date || '—') + '，來源 ' +
      escH(instData().source || 'ai.json') + '，單位張；盤後資料，非即時。</span></p>';
  }
  function newsForCode(code, limit) {
    return newsList().filter(function (n) { return codesOf(n).indexOf(code) !== -1; })
      .slice(0, limit || 3);
  }
  function newsHtml(code) {
    if (!aiData) return '<p>' + (aiError ? '新聞資料載入失敗。' : '新聞資料載入中…') + '</p>';
    var items = newsForCode(code, 3);
    if (!items.length) return '<p>查無相關新聞（ai.json 新聞清單中無標記此代碼者）。</p>';
    return '<ul class="ai-list">' + items.map(function (n) {
      var url = safeUrl(n.url);
      var title = escH(n.title || '（無標題）');
      return '<li>' + (url
        ? '<a class="ai-link" href="' + escH(url) + '" target="_blank" rel="noopener noreferrer">' + title + '</a>'
        : title) +
        '<span class="ai-news-meta">' + escH(fmtDataTime(n.time)) + '</span></li>';
    }).join('') + '</ul>';
  }
  function eventsForCode(code) {
    return eventList().filter(function (e) { return codesOf(e).indexOf(code) !== -1; })
      .sort(function (a, b) { return String(a.date || '').localeCompare(String(b.date || '')); });
  }

  /* ================= 2 異常解釋（全域供彈窗整合） ================= */
  function explainHtml(code) {
    code = String(code || '');
    var q = quoteOf(code);
    var st = (S().historyStats || {})[code] || {};
    var html = '<div class="ai-explain">';
    /* 量價 */
    html += '<div class="ai-explain-title">量價</div>';
    if (!q || q.price == null) {
      html += '<p>尚無即時報價（可能未掃描到或非交易時段），無法解釋量價。</p>';
    } else {
      var ratio = volRatioOf(code, q);
      var amp = (q.high != null && q.low != null && q.prev)
        ? (q.high - q.low) / q.prev * 100 : null;
      var pct5 = pctVs(q.price, st.close5Ago);
      var pct20 = pctVs(q.price, st.close20Ago);
      html += '<p>現價 ' + fmtPriceH(q.price) + '，<span class="' + dirCls(q.changePct) + ' ai-strong">' +
        fmtPctH(q.changePct) + '</span>' +
        (q.limitUp != null && q.price >= q.limitUp ? '（漲停）' :
         q.limitDown != null && q.price <= q.limitDown ? '（跌停）' : '') +
        '｜成交量 ' + fmtIntH(q.volume) + ' 張，量比 ' + (ratio == null ? '—（無歷史均量）' : ratio.toFixed(2)) +
        '｜振幅 ' + (amp == null ? '—' : amp.toFixed(2) + '%') + '</p>' +
        '<p>5 日 <span class="' + dirCls(pct5) + '">' + fmtPctH(pct5) + '</span>' +
        '｜20 日 <span class="' + dirCls(pct20) + '">' + fmtPctH(pct20) + '</span>' +
        '｜20 日高 ' + fmtPriceH(st.high20) + '／低 ' + fmtPriceH(st.low20) +
        '<span class="ai-small">（量比＝今日量÷過去 20 日均量，盤中未校正交易時間；報價時間 ' +
        escH(q.time ? fmtTaipeiT(q.time) : '—') + '）</span></p>';
    }
    html += '<div class="ai-explain-title">法人籌碼</div>' + institutionalHtml(code);
    html += '<div class="ai-explain-title">相關新聞</div>' + newsHtml(code);
    html += '</div>';
    return html;
  }
  window.aiExplainHtml = explainHtml;

  /* ================= 1 盤前簡報 ================= */
  function futuresRows() {
    var idx = S().indices || {};
    return ['ES', 'NQ', 'YM'].map(function (key) {
      var d = idx[key] || {};
      return { key: key, label: d.label || key, price: toNum(d.price),
               pct: pctVs(d.price, d.prev), time: d.time || null };
    });
  }
  function briefingNotes(futures) {
    var notes = [];
    var watch = (S().watchlist || []).map(String);
    /* 期貨方向 */
    var valid = futures.filter(function (f) { return f.pct != null; });
    if (valid.length) {
      var avg = valid.reduce(function (a, f) { return a + f.pct; }, 0) / valid.length;
      if (avg <= -0.5) notes.push('美股期貨平均跌 ' + Math.abs(avg).toFixed(2) + '%（逾 0.5%），台股開盤承壓機率較高，先看加權開盤位置與自選股跳空幅度。');
      else if (avg >= 0.5) notes.push('美股期貨平均漲 ' + avg.toFixed(2) + '%（逾 0.5%），開盤氣氛偏多，但仍要看台股是否跟漲、量能是否配合。');
      valid.forEach(function (f) {
        if (f.pct <= -1) notes.push(f.label + ' 跌 ' + fmtPctH(f.pct) + '，跌幅明顯，留意權值與半導體族群開盤賣壓。');
        else if (f.pct >= 1) notes.push(f.label + ' 漲 ' + fmtPctH(f.pct) + '，漲幅明顯，留意追價風險與開高走低。');
      });
    } else {
      notes.push('美股期貨即時資料尚未取得，開盤方向先以加權指數與自選股跳空為準。');
    }
    /* 自選事件（3 日內） */
    eventList().forEach(function (e) {
      var days = daysFromToday(e.date);
      if (days == null || days < 0 || days > 3) return;
      var hit = codesOf(e).filter(function (c) { return watch.indexOf(c) !== -1; });
      if (hit.length) {
        notes.push((days === 0 ? '今天' : days + ' 天後（' + e.date + '）') + '有事件：' +
          (e.title || '（無標題）') + '（' + hit.map(function (c) {
            return c + ' ' + nameOf(c);
          }).join('、') + '），留意法說／公告前後波動。');
      }
    });
    /* 法人連買／連賣自選股 */
    var rows = instRows();
    watch.forEach(function (code) {
      var row = rows[code];
      if (!row) return;
      var streak = toNum(row.streak_total);
      if (streak != null && streak >= 3) {
        notes.push(code + ' ' + nameOf(code) + ' 三大法人連買 ' + streak + ' 天（合計 ' +
          fmtSignedInt(row.total) + ' 張，資料日期 ' + (instData().date || '—') + '），籌碼面偏多。');
      } else if (streak != null && streak <= -3) {
        notes.push(code + ' ' + nameOf(code) + ' 三大法人連賣 ' + Math.abs(streak) + ' 天（合計 ' +
          fmtSignedInt(row.total) + ' 張，資料日期 ' + (instData().date || '—') + '），留意賣壓是否延續。');
      }
    });
    /* 自選量價異常 */
    watch.forEach(function (code) {
      var q = quoteOf(code);
      if (!q || q.price == null) return;
      var ratio = volRatioOf(code, q);
      if (ratio != null && ratio >= 2) {
        notes.push(code + ' ' + nameOf(code) + ' 量比 ' + ratio.toFixed(2) + '（爆量），漲跌 ' +
          fmtPctH(q.changePct) + '，點下方「異常股為什麼動」或個股詳情看解釋。');
      } else if (q.changePct != null && Math.abs(q.changePct) >= 9) {
        notes.push(code + ' ' + nameOf(code) + ' 漲跌幅 ' + fmtPctH(q.changePct) + ' 接近漲跌停，留意鎖單與隔日跳空。');
      }
    });
    /* 自選相關新聞則數 */
    var watchNews = newsList().filter(function (n) {
      return codesOf(n).some(function (c) { return watch.indexOf(c) !== -1; });
    });
    if (watchNews.length) {
      notes.push('自選股相關新聞共 ' + watchNews.length + ' 則（見下方清單），先看標題是否涉及訂單、法說或獲利消息。');
    }
    if (!notes.length) notes.push('目前無觸發規則的注意事項（期貨波動未逾門檻、自選無 3 日內事件、法人無連買連賣 3 天以上）。');
    return notes;
  }

  function renderBriefing() {
    var watch = (S().watchlist || []).map(String);
    var futures = futuresRows();
    var us = Array.isArray(briefingData().us) ? briefingData().us : [];
    var headlines = Array.isArray(briefingData().headlines) ? briefingData().headlines : [];
    var watchNews = newsList().filter(function (n) {
      return codesOf(n).some(function (c) { return watch.indexOf(c) !== -1; });
    }).slice(0, 10);

    var html = '<div class="ai-grid">';
    /* 美股收盤 */
    html += '<div class="ai-card"><h3 class="ai-card-title">美股收盤</h3>';
    if (!aiData) html += '<p class="ai-small">' + (aiError ? 'ai.json 載入失敗，暫無美股收盤資料。' : '載入中…') + '</p>';
    else if (!us.length) html += '<p class="ai-small">ai.json 未提供美股收盤資料。</p>';
    else {
      html += us.map(function (u) {
        return '<div class="ai-kv"><span class="ai-kv-label">' + escH(u.name || '—') +
          (u.date ? ' <span class="ai-small">' + escH(u.date) + '</span>' : '') + '</span>' +
          '<span class="ai-kv-value">' + fmtIntH(u.price) + ' <span class="' + dirCls(u.change_pct) +
          ' ai-strong">' + fmtPctH(u.change_pct) + '</span></span></div>';
      }).join('');
    }
    html += '</div>';
    /* 期貨即時 */
    html += '<div class="ai-card"><h3 class="ai-card-title">美股期貨即時</h3>' +
      futures.map(function (f) {
        return '<div class="ai-kv"><span class="ai-kv-label">' + escH(f.label) + '</span>' +
          '<span class="ai-kv-value">' + (f.price == null ? '—' : fmtIntH(f.price)) +
          ' <span class="' + dirCls(f.pct) + ' ai-strong">' + fmtPctH(f.pct) + '</span>' +
          ' <span class="ai-small">' + escH(f.time ? fmtTaipeiT(f.time) : '') + '</span></span></div>';
      }).join('') +
      '<p class="ai-small">來源：站內即時指數（與上方指數卡同源），漲跌幅以昨收計算；道瓊期貨來源本身可能延遲約 10 分鐘。</p></div>';
    /* 今日注意事項 */
    html += '<div class="ai-card"><h3 class="ai-card-title">今日注意事項（規則式）</h3>' +
      '<ul class="ai-briefing-notes">' + briefingNotes(futures).map(function (n) {
        return '<li>' + escH(n) + '</li>';
      }).join('') + '</ul></div>';
    html += '</div>';

    /* 自選相關新聞 + 市場頭條 */
    html += '<div class="ai-grid" style="margin-top:12px">';
    html += '<div class="ai-card"><h3 class="ai-card-title">自選股相關新聞</h3>';
    if (!aiData) html += '<p class="ai-small">' + (aiError ? '新聞資料載入失敗。' : '載入中…') + '</p>';
    else if (!watchNews.length) html += '<p class="ai-small">ai.json 新聞中無標記自選股代碼的新聞。</p>';
    else {
      html += '<ul class="ai-list">' + watchNews.map(function (n) {
        var url = safeUrl(n.url);
        var hit = codesOf(n).filter(function (c) { return watch.indexOf(c) !== -1; });
        return '<li>' + (url
          ? '<a class="ai-link" href="' + escH(url) + '" target="_blank" rel="noopener noreferrer">' + escH(n.title || '（無標題）') + '</a>'
          : escH(n.title || '（無標題）')) +
          '<span class="ai-news-meta">' + escH(hit.join('、')) + '｜' + escH(fmtDataTime(n.time)) + '</span></li>';
      }).join('') + '</ul>';
    }
    html += '</div>';
    html += '<div class="ai-card"><h3 class="ai-card-title">市場頭條</h3>';
    if (!headlines.length) html += '<p class="ai-small">ai.json 未提供頭條。</p>';
    else {
      html += '<ul class="ai-list">' + headlines.slice(0, 5).map(function (n) {
        var url = safeUrl(n.url);
        return '<li>' + (url
          ? '<a class="ai-link" href="' + escH(url) + '" target="_blank" rel="noopener noreferrer">' + escH(n.title || '（無標題）') + '</a>'
          : escH(n.title || '（無標題）')) +
          '<span class="ai-news-meta">' + escH(fmtDataTime(n.time)) + '</span></li>';
      }).join('') + '</ul>';
    }
    html += '</div></div>';

    html += '<p class="ai-note-line">規則式摘要，非即時 AI 生成｜摘要產生時間：' +
      escH(fmtTaipeiDT(new Date())) + '（台北，每 8 秒依即時數據重算）｜美股收盤／新聞／事件來自 ai.json，期貨與量價為站內即時數據。</p>' +
      aiDataNote();
    setHtml('aiBriefingBody', html);
    renderAbnormal();
  }

  /* ================= 2 異常股為什麼動清單 ================= */
  var expandedAbnormal = {};   // code -> true（跨 8 秒重繪保留展開狀態）
  function renderAbnormal() {
    var quotes = S().quotes || {};
    var scanned = Object.keys(quotes).filter(function (code) {
      var q = quotes[code];
      return q && q.price != null && q.changePct != null;
    }).map(function (code) {
      return { code: code, q: quotes[code], ratio: volRatioOf(code, quotes[code]) };
    });
    if (!scanned.length) {
      setHtml('aiAbnormalBody', '<div class="empty-state">尚無已掃描股票報價，等待全市場掃描…</div>');
      return;
    }
    var byAbs = scanned.slice().sort(function (a, b) {
      return Math.abs(b.q.changePct) - Math.abs(a.q.changePct);
    });
    var picked = {};
    var list = [];
    byAbs.slice(0, 5).forEach(function (x) { picked[x.code] = true; list.push(x); });
    scanned.filter(function (x) { return x.ratio != null && x.ratio >= 2 && !picked[x.code]; })
      .sort(function (a, b) { return b.ratio - a.ratio; })
      .forEach(function (x) { if (list.length < 15) list.push(x); });
    list.sort(function (a, b) { return Math.abs(b.q.changePct) - Math.abs(a.q.changePct); });

    var html = list.map(function (x) {
      var open = !!expandedAbnormal[x.code];
      var row = '<button type="button" class="ai-abnormal-row" data-ai-explain-toggle="' + escH(x.code) +
        '" aria-expanded="' + open + '">' +
        '<span class="ai-abnormal-id"><span class="ai-code">' + escH(x.code) + '</span> ' +
        '<span class="ai-name">' + escH(nameOf(x.code)) + '</span> ' +
        '<span class="ai-small">' + escH(industryOf(x.code)) + '</span></span>' +
        '<span class="num ' + dirCls(x.q.changePct) + '">' + fmtPriceH(x.q.price) + '</span>' +
        '<span class="num ' + dirCls(x.q.changePct) + ' ai-strong">' + fmtPctH(x.q.changePct) + '</span>' +
        '<span class="num ai-abnormal-volratio ai-small">量比 ' +
        (x.ratio == null ? '—' : x.ratio.toFixed(2)) + '</span>' +
        '<span class="ai-abnormal-caret">' + (open ? '▾' : '▸') + '</span></button>';
      if (open) {
        row += explainHtml(x.code) +
          '<p><button type="button" class="btn btn-small" data-ai-code="' + escH(x.code) +
          '">開啟個股詳情</button></p>';
      }
      return row;
    }).join('');
    html += '<p class="ai-note-line">挑選規則：已掃描股票中漲跌幅絕對值前 5 名，另加量比 ≥ 2 者（依量比排序，合計最多 15 檔），依漲跌幅絕對值排序；點列展開量價／法人／新聞解釋。量比盤中未校正交易時間。</p>';
    setHtml('aiAbnormalBody', html);
  }

  /* ================= 3 自選健康檢查 ================= */
  function closesExclToday(code) {
    var st = (S().historyStats || {})[code];
    if (st && Array.isArray(st.closesExclToday) && st.closesExclToday.length) {
      return st.closesExclToday;
    }
    var h = S().history;
    var d = h && h.data && h.data[code];
    if (!d || !Array.isArray(d.c)) return [];
    var closes = d.c.slice();
    if (h.dates && h.dates.length && h.dates[h.dates.length - 1] === taipeiTodayStr()) {
      closes = closes.slice(0, -1);
    }
    return closes;
  }
  function dailyReturns(closes, maxN) {
    var rets = [];
    for (var i = 1; i < closes.length; i++) {
      if (closes[i] != null && closes[i - 1] != null && closes[i] > 0 && closes[i - 1] > 0) {
        rets.push(closes[i] / closes[i - 1] - 1);
      }
    }
    return maxN ? rets.slice(-maxN) : rets;
  }
  function stdev(arr) {
    if (arr.length < 2) return null;
    var mean = arr.reduce(function (a, b) { return a + b; }, 0) / arr.length;
    var varSum = arr.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0);
    return Math.sqrt(varSum / (arr.length - 1));   // 樣本標準差
  }
  function meanOf(arr) {
    var valid = arr.filter(function (v) { return v != null && isFinite(v) && v > 0; });
    if (!valid.length) return null;
    return valid.reduce(function (a, b) { return a + b; }, 0) / valid.length;
  }

  /* 風險分數 0–100（越高越危險）：波動 30＋量能異常 25＋趨勢 25＋法人 20。
     缺資料的分項不計入，再依已知分項滿分換算回 100 並標示資料不全。 */
  function healthOf(code) {
    var q = quoteOf(code);
    var closes = closesExclToday(code);
    var parts = [];

    /* 波動：近 20 日日報酬標準差，0.8% 以下 0 分、4% 以上滿分 30 */
    var sigma = stdev(dailyReturns(closes, 20));
    parts.push({
      label: '波動', max: 30,
      score: sigma == null ? null : clamp((sigma * 100 - 0.8) / (4 - 0.8), 0, 1) * 30,
      detail: sigma == null ? '歷史不足' : '20 日日報酬標準差 ' + (sigma * 100).toFixed(2) + '%'
    });
    /* 量能異常：量比 1 以下 0 分、3 以上滿分 25 */
    var ratio = volRatioOf(code, q);
    parts.push({
      label: '量能異常', max: 25,
      score: ratio == null ? null : clamp((ratio - 1) / 2, 0, 1) * 25,
      detail: ratio == null ? '無量比（缺報價或均量）' : '量比 ' + ratio.toFixed(2)
    });
    /* 趨勢：跌破 20 日均線與 5 日下跌為主，急漲過熱少量計分，滿分 25 */
    var ma20 = meanOf(closes.slice(-20));
    var dev = (q && ma20) ? pctVs(q.price, ma20) : null;
    var st = (S().historyStats || {})[code] || {};
    var pct5 = q ? pctVs(q.price, st.close5Ago) : null;
    var trendScore = null;
    if (dev != null || pct5 != null) {
      trendScore = 0;
      if (dev != null) {
        trendScore += dev < 0 ? Math.min(15, Math.abs(dev) * 1.5)
                              : (dev > 10 ? Math.min(5, (dev - 10) * 0.5) : 0);
      }
      if (pct5 != null) {
        trendScore += pct5 < 0 ? Math.min(10, Math.abs(pct5))
                               : (pct5 > 15 ? Math.min(5, (pct5 - 15) * 0.5) : 0);
      }
      trendScore = clamp(trendScore, 0, 25);
    }
    parts.push({
      label: '趨勢', max: 25, score: trendScore,
      detail: '現價 vs 20 日均線 ' + fmtPctH(dev) + '｜5 日 ' + fmtPctH(pct5)
    });
    /* 法人：連賣天數計分（每連賣 1 天 4 分，滿分 20）；無 ai.json 資料不計 */
    var row = instRows()[code];
    var instScore = null;
    if (aiData && row) {
      var streak = toNum(row.streak_total);
      instScore = 0;
      if (streak != null && streak < 0) instScore = Math.min(20, Math.abs(streak) * 4);
      else if (toNum(row.total) != null && row.total < 0) instScore = 4;
    }
    parts.push({
      label: '法人', max: 20, score: instScore,
      detail: !aiData ? 'ai.json 未載入'
        : !row ? 'ai.json 無此股資料'
        : streakText(row.streak_total) + '（合計 ' + fmtSignedInt(row.total) + ' 張）'
    });

    var knownMax = 0, knownScore = 0;
    parts.forEach(function (p) {
      if (p.score != null) { knownMax += p.max; knownScore += p.score; }
    });
    var total = knownMax > 0 ? knownScore / knownMax * 100 : null;
    var level = total == null ? '資料不足'
      : total < 35 ? '低風險' : total < 65 ? '中風險' : '高風險';
    return { code: code, q: q, parts: parts, total: total, level: level,
             complete: knownMax === 100 };
  }

  function renderHealth() {
    var watch = (S().watchlist || []).map(String);
    if (!watch.length) {
      setHtml('aiHealthBody', '<div class="empty-state">自選清單是空的，先在上方自選清單加入股票。</div>');
      return;
    }
    var html = watch.map(function (code) {
      var h = healthOf(code);
      var badgeCls = h.level === '低風險' ? 'ai-badge-low'
        : h.level === '中風險' ? 'ai-badge-mid'
        : h.level === '高風險' ? 'ai-badge-high' : '';
      var fillCls = h.level === '低風險' ? 'ai-score-fill-low'
        : h.level === '中風險' ? 'ai-score-fill-mid' : 'ai-score-fill-high';
      var partsHtml = h.parts.map(function (p) {
        return '<span>' + escH(p.label) + ' ' +
          (p.score == null ? '—' : p.score.toFixed(1)) + '／' + p.max +
          '<br><span class="ai-small">' + escH(p.detail) + '</span></span>';
      }).join('');
      return '<div class="ai-health-row">' +
        '<div class="ai-health-top">' +
        '<button type="button" class="btn btn-small" data-ai-code="' + escH(code) + '">' +
        escH(code) + ' ' + escH(nameOf(code)) + '</button>' +
        '<span class="ai-small">' + escH(industryOf(code)) + '</span>' +
        (h.q && h.q.price != null
          ? '<span class="' + dirCls(h.q.changePct) + '">' + fmtPriceH(h.q.price) + ' ' + fmtPctH(h.q.changePct) + '</span>'
          : '<span class="ai-small">尚無報價</span>') +
        '<span class="ai-badge ' + badgeCls + '">' + escH(h.level) + '</span>' +
        '<span class="ai-health-score">' + (h.total == null ? '—' : Math.round(h.total)) + '</span></div>' +
        '<div class="ai-score-bar"><div class="ai-score-fill ' + fillCls + '" style="width:' +
        (h.total == null ? 0 : clamp(h.total, 0, 100).toFixed(1)) + '%"></div></div>' +
        '<div class="ai-health-parts">' + partsHtml + '</div>' +
        (h.complete ? '' : '<p class="ai-small">部分分項缺資料，總分依已知分項換算，僅供粗略比較。</p>') +
        '<div class="ai-health-valuation"><span class="ai-small">估值參考：</span>' +
        valuationHtml(code, h.q) + '</div></div>';
    }).join('');
    html += '<p class="ai-note-line">風險分數 0–100（越高越危險）＝波動 30（近 20 日日報酬標準差）＋量能異常 25（量比）＋趨勢 25（現價 vs 20 日均線、5 日漲跌，急漲過熱少量計分）＋法人 20（連賣扣分）。等級：&lt;35 低風險、35–64 中風險、≥65 高風險。規則式評分，不是投資建議；量比盤中未校正交易時間。</p>' +
      aiDataNote();
    setHtml('aiHealthBody', html);
  }

  /* ================= 4 法人籌碼雷達 ================= */
  function instTable(title, entries) {
    var html = '<h3 class="ai-subhead">' + escH(title) + '</h3>';
    if (!entries.length) return html + '<div class="empty-state">無符合條件的股票</div>';
    html += '<div class="ai-table-wrap"><table class="ai-table"><thead><tr>' +
      '<th>代碼／名稱</th><th>外資（張）</th><th>投信（張）</th><th>自營商（張）</th>' +
      '<th>合計（張）</th><th>連買／連賣</th></tr></thead><tbody>' +
      entries.map(function (e) {
        var r = e.row;
        return '<tr class="ai-row-clickable" data-ai-code="' + escH(e.code) + '" title="點看個股詳情">' +
          '<td><span class="ai-code">' + escH(e.code) + '</span> <span class="ai-name">' +
          escH(nameOf(e.code)) + '</span></td>' +
          '<td class="' + dirCls(r.foreign) + '">' + fmtSignedInt(r.foreign) + '</td>' +
          '<td class="' + dirCls(r.trust) + '">' + fmtSignedInt(r.trust) + '</td>' +
          '<td class="' + dirCls(r.dealer) + '">' + fmtSignedInt(r.dealer) + '</td>' +
          '<td class="' + dirCls(r.total) + ' ai-strong">' + fmtSignedInt(r.total) + '</td>' +
          '<td>' + escH(streakText(r.streak_total)) + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    return html;
  }
  function renderInstitutional() {
    if (!aiData) {
      setHtml('aiInstBody', '<div class="empty-state">' +
        (aiError ? '法人資料載入失敗（' + escH(aiError) + '）' : '法人資料載入中…') + '</div>');
      return;
    }
    var entries = Object.keys(instRows()).map(function (code) {
      return { code: code, row: instRows()[code] || {} };
    }).filter(function (e) { return toNum(e.row.total) != null; });
    if (!entries.length) {
      setHtml('aiInstBody', '<div class="empty-state">ai.json 未提供法人買賣超資料。</div>' + aiDataNote());
      return;
    }
    var byTotalDesc = entries.slice().sort(function (a, b) { return b.row.total - a.row.total; });
    var buys = byTotalDesc.filter(function (e) { return e.row.total > 0; }).slice(0, 10);
    var sells = byTotalDesc.filter(function (e) { return e.row.total < 0; })
      .sort(function (a, b) { return a.row.total - b.row.total; }).slice(0, 10);
    var streaks = entries.filter(function (e) {
      var s = toNum(e.row.streak_total);
      return s != null && s >= 3;
    }).sort(function (a, b) { return b.row.total - a.row.total; }).slice(0, 10);

    var html = instTable('三大法人買超前 10（依合計張數）', buys) +
      instTable('三大法人賣超前 10（依合計張數）', sells) +
      instTable('連買 3 天以上前 10（依合計張數）', streaks) +
      '<p class="ai-note-line">資料日期：' + escH(instData().date || '—') + '｜來源：' +
      escH(instData().source || 'ai.json') + '｜單位：張，紅字買超、綠字賣超。' +
      '法人為盤後公布資料，非即時；連買／連賣天數依 ai.json 的 streak_total（正數連買、負數連賣）。點列開啟個股詳情。</p>' +
      aiDataNote();
    setHtml('aiInstBody', html);
  }

  /* ================= 5 事件日曆 ================= */
  function renderEvents() {
    if (!aiData) {
      setHtml('aiEventsBody', '<div class="empty-state">' +
        (aiError ? '事件資料載入失敗（' + escH(aiError) + '）' : '事件資料載入中…') + '</div>');
      return;
    }
    var events = eventList().map(function (e) {
      return { e: e, days: daysFromToday(e.date) };
    }).filter(function (x) { return x.days == null || x.days >= 0; })
      .sort(function (a, b) {
        return String(a.e.date || '').localeCompare(String(b.e.date || ''));
      });
    if (!events.length) {
      setHtml('aiEventsBody', '<div class="empty-state">ai.json 未提供未來事件。</div>' + aiDataNote());
      return;
    }
    var watch = (S().watchlist || []).map(String);
    var html = events.map(function (x) {
      var e = x.e;
      var soon = x.days != null && x.days <= 3;
      var codes = codesOf(e);
      var codeHtml = codes.map(function (c) {
        var inWatch = watch.indexOf(c) !== -1;
        return '<button type="button" class="btn btn-small" data-ai-code="' + escH(c) + '">' +
          escH(c) + ' ' + escH(nameOf(c)) + (inWatch ? ' ★自選' : '') + '</button>';
      }).join(' ');
      return '<div class="ai-event-row' + (soon ? ' ai-event-soon' : '') + '">' +
        '<span class="ai-event-date">' + escH(e.date || '日期未定') + '</span>' +
        (soon ? '<span class="ai-badge ai-badge-soon">' +
          (x.days === 0 ? '今天' : x.days + ' 天內') + '</span>' : '') +
        '<span class="ai-event-title">' + escH(e.title || '（無標題）') + '</span>' +
        (codeHtml ? '<span>' + codeHtml + '</span>' : '') +
        '<span class="ai-small">來源：' + escH(e.source || 'ai.json') + '</span></div>';
    }).join('');
    html += '<p class="ai-note-line">依日期排序，僅顯示今天（含）以後事件；3 日內以底色醒目。事件日期以 ai.json 為準，法說／公告可能異動，請以公司公告為準。</p>' +
      aiDataNote();
    setHtml('aiEventsBody', html);
  }

  /* ================= 6 族群資金輪動 ================= */
  function renderRotation() {
    /* state.industries 欄位（app.js aggregateIndustries）：
       {industry, stocks[], amount（元）, share（%）, changePct, method, up, down, flat, heat} */
    var list = Array.isArray(S().industries) ? S().industries.slice() : [];
    if (!list.length) {
      setHtml('aiRotationBody', '<div class="empty-state">產業聚合資料尚未就緒，等待全市場掃描…</div>');
      return;
    }
    list.sort(function (a, b) { return (b.share || 0) - (a.share || 0); });
    var shown = list.slice(0, 20);
    var maxShare = Math.max.apply(null, shown.map(function (g) { return g.share || 0; }).concat([0.01]));
    var totalAmount = list.reduce(function (a, g) { return a + (g.amount || 0); }, 0);
    var html = shown.map(function (g) {
      var barCls = g.changePct == null || g.changePct === 0 ? 'ai-bar-flat'
        : g.changePct > 0 ? 'ai-bar-up' : 'ai-bar-down';
      var width = clamp((g.share || 0) / maxShare * 100, 0, 100);
      return '<div class="ai-rotation-row">' +
        '<span class="ai-rotation-name" title="' + escH(g.industry) + '">' + escH(g.industry) + '</span>' +
        '<span class="ai-bar-track"><span class="ai-bar-fill ' + barCls +
        '" style="display:block;width:' + width.toFixed(1) + '%"></span></span>' +
        '<span class="num ai-strong">' + (g.share == null ? '—' : g.share.toFixed(1) + '%') + '</span>' +
        '<span class="num ' + dirCls(g.changePct) + '">' + fmtPctH(g.changePct) + '</span>' +
        '<span class="num ai-small ai-rotation-amount">' + fmtAmountH(g.amount) + '</span></div>';
    }).join('');
    html += '<p class="ai-note-line">今日成交金額占比前 ' + shown.length + ' 個產業（共 ' + list.length +
      ' 個產業、已掃描成交金額合計約 ' + fmtAmountH(totalAmount) + ' 元）；橫條長度依占比、顏色依產業漲跌（紅漲綠跌，' +
      '漲跌為成分股成交金額加權平均）。<strong>目前沒有歷史占比資料，無法計算占比變化（輪動方向）</strong>，' +
      '本表只顯示今日占比與漲跌；占比隨盤中掃描更新，盤中與收盤占比會不同。</p>';
    setHtml('aiRotationBody', html);
  }

  /* ================= localStorage 小工具 ================= */
  function loadLocal(key, fallback) {
    try {
      var raw = window.localStorage.getItem(key);
      if (!raw) return fallback;
      var parsed = JSON.parse(raw);
      return parsed == null ? fallback : parsed;
    } catch (e) { return fallback; }
  }
  function saveLocal(key, value) {
    try { window.localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (e) { return false; }
  }

  /* ================= 7 到價提醒 ================= */
  var ALERTS_KEY = 'tw-market-dashboard-alerts-v1';
  var alerts = loadLocal(ALERTS_KEY, []);
  if (!Array.isArray(alerts)) alerts = [];
  var alertSelectSignature = '';

  function saveAlerts() { saveLocal(ALERTS_KEY, alerts); }
  function refreshAlertSelect() {
    var sel = el('aiAlertCodeSelect');
    if (!sel) return;
    var watch = (S().watchlist || []).map(String);
    var signature = watch.map(function (c) { return c + ' ' + nameOf(c); }).join('|');
    if (signature === alertSelectSignature) return;   // 沒變不重建，避免清掉使用者選擇
    alertSelectSignature = signature;
    var prev = sel.value;
    sel.innerHTML = watch.length
      ? watch.map(function (c) {
          return '<option value="' + escH(c) + '">' + escH(c) + ' ' + escH(nameOf(c)) + '</option>';
        }).join('')
      : '<option value="">（自選清單是空的）</option>';
    if (prev && watch.indexOf(prev) !== -1) sel.value = prev;
  }
  function alertMsg(text) {
    var node = el('aiAlertMsg');
    if (node) node.textContent = text || '';
  }
  function addAlert() {
    var codeInput = el('aiAlertCodeInput');
    var sel = el('aiAlertCodeSelect');
    var priceInput = el('aiAlertPrice');
    var dirSel = el('aiAlertDir');
    var code = (codeInput && codeInput.value.trim()) || (sel && sel.value) || '';
    code = String(code).trim().toUpperCase();
    var price = priceInput ? toNum(priceInput.value) : null;
    var dir = dirSel && dirSel.value === 'below' ? 'below' : 'above';
    if (!/^[0-9A-Z]{4,6}$/.test(code)) {
      alertMsg('請選擇自選股或輸入 4–6 碼代碼。');
      return;
    }
    if (price == null || price <= 0) {
      alertMsg('請輸入大於 0 的提醒價格。');
      return;
    }
    alerts.push({
      id: 'a' + Date.now() + '-' + Math.floor(Math.random() * 100000),
      code: code, price: price, dir: dir,
      createdAt: new Date().toISOString(), triggeredAt: null, triggeredPrice: null
    });
    saveAlerts();
    if (codeInput) codeInput.value = '';
    if (priceInput) priceInput.value = '';
    /* 新增時請求瀏覽器通知授權；被拒就只用頁面橫幅 */
    var note = '已新增提醒：' + code + ' ' + nameOf(code) + ' ' +
      (dir === 'above' ? '漲到' : '跌到') + ' ' + fmtPriceH(price) + '。頁面開著才會提醒，關閉不通知。';
    if ('Notification' in window) {
      if (Notification.permission === 'default') {
        try {
          var req = Notification.requestPermission();
          if (req && typeof req.then === 'function') {
            req.then(function (perm) {
              alertMsg(note + (perm === 'granted'
                ? '瀏覽器通知已授權，觸發時會跳通知。'
                : '瀏覽器通知未授權，觸發時只用頁面橫幅提醒。'));
            });
          }
        } catch (e) { /* 舊瀏覽器同步版 API，忽略 */ }
      } else if (Notification.permission === 'denied') {
        note += '瀏覽器通知已被拒絕，觸發時只用頁面橫幅提醒。';
      }
    } else {
      note += '此瀏覽器不支援通知，觸發時只用頁面橫幅提醒。';
    }
    alertMsg(note);
    renderAlerts(true);
    checkAlerts();   // 若現價已達條件，立即觸發（不讓使用者等 8 秒）
  }
  function checkAlerts() {
    var fired = [];
    alerts.forEach(function (a) {
      if (a.triggeredAt) return;
      var q = quoteOf(a.code);
      if (!q || q.price == null) return;
      var hit = a.dir === 'below' ? q.price <= a.price : q.price >= a.price;
      if (hit) {
        a.triggeredAt = new Date().toISOString();
        a.triggeredPrice = q.price;
        fired.push(a);
      }
    });
    if (!fired.length) return;
    saveAlerts();
    var text = fired.map(function (a) {
      return a.code + ' ' + nameOf(a.code) + ' 已' + (a.dir === 'below' ? '跌到' : '漲到') +
        ' ' + fmtPriceH(a.triggeredPrice) + '（提醒價 ' + fmtPriceH(a.price) + '）';
    }).join('；');
    var banner = el('aiAlertBanner');
    var bannerText = el('aiAlertBannerText');
    if (banner && bannerText) {
      bannerText.textContent = '到價提醒：' + text;
      banner.hidden = false;
    }
    if ('Notification' in window && Notification.permission === 'granted') {
      try { new Notification('台股到價提醒', { body: text }); } catch (e) { /* 忽略 */ }
    }
    if (activeTab === 'alerts') renderAlerts(true);
  }
  function renderAlerts(force) {
    refreshAlertSelect();
    if (!alerts.length) {
      setHtml('aiAlertsBody', '<div class="empty-state">尚無到價提醒，用上方表單新增。</div>', force);
      return;
    }
    var html = alerts.map(function (a) {
      var q = quoteOf(a.code);
      var status = a.triggeredAt
        ? '<span class="ai-badge ai-badge-soon">已觸發 ' + escH(fmtDataTime(a.triggeredAt)) +
          '（觸發價 ' + fmtPriceH(a.triggeredPrice) + '）</span>'
        : '<span class="ai-badge ai-badge-low">監控中</span>';
      return '<div class="ai-item-row"><span class="ai-item-main">' +
        '<span class="ai-code">' + escH(a.code) + '</span> <span class="ai-name">' +
        escH(nameOf(a.code)) + '</span> ' + (a.dir === 'below' ? '跌到' : '漲到') +
        ' <span class="ai-strong">' + fmtPriceH(a.price) + '</span>' +
        ' <span class="ai-small">現價 ' + (q && q.price != null ? fmtPriceH(q.price) : '—（尚無報價）') +
        '</span></span>' + status +
        '<button type="button" class="ai-delete-btn" data-ai-delete-alert="' + escH(a.id) +
        '">刪除</button></div>';
    }).join('');
    html += '<p class="ai-note-line">每 8 秒檢查即時報價；已觸發的提醒不會重複跳出，刪除後可重新設定同條件。</p>';
    setHtml('aiAlertsBody', html, force);
  }

  /* ================= 8 AI 問股（規則式解析） ================= */
  function parseAskQuery(query) {
    var text = String(query || '').trim();
    if (!text) return null;
    var masterMap = S().masterMap || {};
    /* 先找代碼（4–6 碼英數），優先取主檔存在的 */
    var codeMatches = text.toUpperCase().match(/[0-9][0-9A-Z]{3,5}/g) || [];
    for (var i = 0; i < codeMatches.length; i++) {
      if (masterMap[codeMatches[i]]) return codeMatches[i];
    }
    if (codeMatches.length && quoteOf(codeMatches[0])) return codeMatches[0];
    /* 再找名稱：主檔名稱出現在問句中，取最長符合者；
       名稱帶 -KY 等後綴時也比對去掉後綴的核心名（例：環宇-KY 用「環宇」可查） */
    var best = null;
    Object.keys(masterMap).forEach(function (code) {
      var name = masterMap[code] && masterMap[code].name;
      if (!name) return;
      var candidates = [name, name.replace(/[-－].*$/, '')];
      candidates.forEach(function (cand) {
        if (cand && cand.length >= 2 && text.indexOf(cand) !== -1) {
          if (!best || cand.length > best.name.length) best = { code: code, name: cand };
        }
      });
    });
    if (best) return best.code;
    if (codeMatches.length) return codeMatches[0];   // 主檔沒有也試著查報價/資料
    return null;
  }
  function askSection(title, bodyHtml, focus) {
    return '<div class="ai-ask-section' + (focus ? ' ai-ask-focus' : '') + '">' +
      '<div class="ai-explain-title">' + escH(title) + (focus ? '（你問的重點）' : '') + '</div>' +
      bodyHtml + '</div>';
  }
  function runAsk() {
    var input = el('aiAskInput');
    var query = input ? input.value : '';
    var code = parseAskQuery(query);
    if (!code) {
      setHtml('aiAskBody',
        '<div class="empty-state">解析不到股票代碼或名稱，這題我答不了。' +
        '請輸入 4–6 碼代碼或完整名稱，例：「4991 貴嗎」「環宇 法人」「2330」「台積電 目標價」。</div>', true);
      return;
    }
    var q = quoteOf(code);
    var st = (S().historyStats || {})[code] || {};
    var wantValuation = /貴|便宜|目標價|估值|本益比|TP/i.test(query);
    var wantInst = /法人|外資|投信|自營|買超|賣超|籌碼/.test(query);
    var health = healthOf(code);
    var ratio = volRatioOf(code, q);
    var pct5 = q ? pctVs(q.price, st.close5Ago) : null;
    var pct20 = q ? pctVs(q.price, st.close20Ago) : null;

    var sections = {};
    sections.price = askSection('現價與量價',
      q && q.price != null
        ? '<p>成交量 ' + fmtIntH(q.volume) + ' 張，量比 ' +
          (ratio == null ? '—（無歷史均量）' : ratio.toFixed(2)) +
          '｜成交金額 ' + fmtAmountH(q.amount) + ' 元</p>' +
          '<p>5 日 <span class="' + dirCls(pct5) + '">' + fmtPctH(pct5) + '</span>' +
          '｜20 日 <span class="' + dirCls(pct20) + '">' + fmtPctH(pct20) + '</span>' +
          '｜20 日高 ' + fmtPriceH(st.high20) + '／低 ' + fmtPriceH(st.low20) + '</p>'
        : '<p>尚無即時報價（可能未掃描到、代碼不存在或非交易時段）。</p>', false);
    sections.health = askSection('健康檢查（風險分數）',
      '<p>風險分數 <span class="ai-strong">' +
      (health.total == null ? '—' : Math.round(health.total)) + '</span>／100，' +
      escH(health.level) + '。' + health.parts.map(function (p) {
        return escH(p.label) + ' ' + (p.score == null ? '—' : p.score.toFixed(1)) + '／' + p.max;
      }).join('｜') + '（詳見「健康檢查」分頁）</p>', false);
    sections.inst = askSection('法人籌碼', institutionalHtml(code), wantInst);
    sections.valuation = askSection('估值參考', valuationHtml(code, q), wantValuation);
    sections.news = askSection('相關新聞', newsHtml(code), false);
    var evts = eventsForCode(code).filter(function (e) {
      var d = daysFromToday(e.date);
      return d == null || d >= 0;
    });
    sections.events = askSection('近期事件',
      evts.length
        ? '<ul class="ai-list">' + evts.slice(0, 5).map(function (e) {
            var d = daysFromToday(e.date);
            return '<li>' + escH(e.date || '日期未定') +
              (d != null && d <= 3 ? ' <span class="ai-badge ai-badge-soon">' +
                (d === 0 ? '今天' : d + ' 天內') + '</span>' : '') +
              ' ' + escH(e.title || '（無標題）') +
              '<span class="ai-news-meta">來源：' + escH(e.source || 'ai.json') + '</span></li>';
          }).join('') + '</ul>'
        : '<p>ai.json 無此股未來事件。</p>', false);

    var order = ['price', 'health', 'inst', 'valuation', 'news', 'events'];
    if (wantValuation) order = ['valuation', 'price', 'health', 'inst', 'news', 'events'];
    else if (wantInst) order = ['inst', 'price', 'health', 'valuation', 'news', 'events'];

    var html = '<div class="ai-ask-head">' +
      '<span class="ai-name" style="font-size:17px">' + escH(code) + ' ' + escH(nameOf(code)) + '</span>' +
      '<span class="ai-small">' + escH(industryOf(code)) + '</span>' +
      (q && q.price != null
        ? '<span class="ai-ask-price ' + dirCls(q.changePct) + '">' + fmtPriceH(q.price) + '</span>' +
          '<span class="' + dirCls(q.changePct) + ' ai-strong">' + fmtPctH(q.changePct) + '</span>'
        : '<span class="ai-small">尚無報價</span>') +
      '<button type="button" class="btn btn-small" data-ai-code="' + escH(code) + '">開啟個股詳情</button></div>' +
      order.map(function (k) { return sections[k]; }).join('') +
      '<p class="ai-note-line">規則式查詢，非即時 AI 生成｜報價時間：' +
      escH(q && q.time ? fmtTaipeiT(q.time) : '—') + '｜ai.json 產生時間：' +
      escH(aiData ? fmtDataTime(aiData.generated_at) : '未載入') +
      '｜只能查單一股票的量價、法人、新聞、健康分數、估值與事件，無法回答預測或買賣建議問題。</p>';
    setHtml('aiAskBody', html, true);
  }

  /* ================= 9 訊號回測（近 31 日歷史） ================= */
  var backtestCache = { key: null, html: null };
  function renderBacktest() {
    var h = S().history;
    if (!h || !h.data || !Array.isArray(h.dates) || h.dates.length < 10) {
      setHtml('aiBacktestBody', '<div class="empty-state">歷史資料尚未載入或不足，無法回測。</div>');
      return;
    }
    var cacheKey = h.dates[0] + '~' + h.dates[h.dates.length - 1] + ':' + Object.keys(h.data).length;
    if (backtestCache.key === cacheKey && backtestCache.html) {
      setHtml('aiBacktestBody', backtestCache.html);
      return;
    }
    var dates = h.dates;
    var lastT = dates.length - 6;   // 留 5 日後：t+5 必須存在
    var signals = [
      { key: 'volume', label: '爆量（量比 ≥ 2）', def: '當日量 ÷ 前 20 日均量 ≥ 2', minT: 20,
        test: function (d, t) {
          var sum = 0, n = 0;
          for (var i = t - 20; i < t; i++) {
            if (d.v && d.v[i] != null && d.v[i] > 0) { sum += d.v[i]; n++; }
          }
          return n >= 10 && d.v && d.v[t] != null && sum > 0 && d.v[t] / (sum / n) >= 2;
        } },
      { key: 'surge5', label: '5 日漲 ≥ 15%', def: '收盤較 5 日前收盤漲 15% 以上', minT: 5,
        test: function (d, t) {
          return d.c[t] > 0 && d.c[t - 5] > 0 && d.c[t] / d.c[t - 5] - 1 >= 0.15;
        } },
      { key: 'breakout', label: '突破 20 日高', def: '收盤高於前 20 日最高價', minT: 20,
        test: function (d, t) {
          if (!d.h || !(d.c[t] > 0)) return false;
          var hi = null;
          for (var i = t - 20; i < t; i++) {
            if (d.h[i] != null && d.h[i] > 0) hi = hi == null ? d.h[i] : Math.max(hi, d.h[i]);
          }
          return hi != null && d.c[t] > hi;
        } },
      { key: 'limitup', label: '漲停近似（漲幅 ≥ 9.5%）', def: '收盤較前日收盤漲 9.5% 以上', minT: 1,
        test: function (d, t) {
          return d.c[t] > 0 && d.c[t - 1] > 0 && d.c[t] / d.c[t - 1] - 1 >= 0.095;
        } }
    ];
    signals.forEach(function (s) {
      s.n = 0; s.sum1 = 0; s.win1 = 0; s.sum5 = 0; s.win5 = 0;
      s.firstDate = null; s.lastDate = null;
    });
    Object.keys(h.data).forEach(function (code) {
      var d = h.data[code] || {};
      if (!Array.isArray(d.c)) return;
      signals.forEach(function (s) {
        for (var t = s.minT; t <= lastT; t++) {
          if (!(d.c[t] > 0) || !(d.c[t + 1] > 0) || !(d.c[t + 5] > 0)) continue;
          if (!s.test(d, t)) continue;
          var r1 = d.c[t + 1] / d.c[t] - 1;
          var r5 = d.c[t + 5] / d.c[t] - 1;
          s.n++; s.sum1 += r1; s.sum5 += r5;
          if (r1 > 0) s.win1++;
          if (r5 > 0) s.win5++;
          if (!s.firstDate || dates[t] < s.firstDate) s.firstDate = dates[t];
          if (!s.lastDate || dates[t] > s.lastDate) s.lastDate = dates[t];
        }
      });
    });

    var html = '<div class="ai-table-wrap"><table class="ai-table"><thead><tr>' +
      '<th>訊號</th><th>樣本數</th><th>觸發後 1 日平均</th><th>1 日勝率</th>' +
      '<th>觸發後 5 日平均</th><th>5 日勝率</th><th>觸發日期範圍</th></tr></thead><tbody>' +
      signals.map(function (s) {
        if (!s.n) {
          return '<tr><td><span class="ai-name">' + escH(s.label) + '</span><br>' +
            '<span class="ai-small">' + escH(s.def) + '</span></td>' +
            '<td>0</td><td colspan="5" class="ai-small">期間內無觸發</td></tr>';
        }
        var avg1 = s.sum1 / s.n * 100, avg5 = s.sum5 / s.n * 100;
        return '<tr><td><span class="ai-name">' + escH(s.label) + '</span><br>' +
          '<span class="ai-small">' + escH(s.def) + '</span></td>' +
          '<td>' + fmtIntH(s.n) + '</td>' +
          '<td class="' + dirCls(avg1) + '">' + fmtPctH(avg1) + '</td>' +
          '<td>' + (s.win1 / s.n * 100).toFixed(1) + '%</td>' +
          '<td class="' + dirCls(avg5) + '">' + fmtPctH(avg5) + '</td>' +
          '<td>' + (s.win5 / s.n * 100).toFixed(1) + '%</td>' +
          '<td class="ai-small">' + escH(s.firstDate) + ' ~ ' + escH(s.lastDate) + '</td></tr>';
      }).join('') + '</tbody></table></div>' +
      '<p class="ai-warn-line">期間僅 ' + escH(dates[0]) + ' ~ ' + escH(dates[dates.length - 1]) +
      '（近 31 個交易日），樣本小、僅供參考不可靠：同一檔股票可重複觸發、樣本彼此重疊，' +
      '未計交易成本、滑價與漲跌停買不到的問題，也未做存活者偏差校正。訊號觸發日 t 之後留 5 日計算報酬；' +
      '各訊號因所需歷史長度不同，觸發日期範圍不同。</p>';
    backtestCache = { key: cacheKey, html: html };
    setHtml('aiBacktestBody', html);
  }

  /* ================= 10 持股組合 ================= */
  var PORTFOLIO_KEY = 'tw-market-dashboard-portfolio-v1';
  var portfolio = loadLocal(PORTFOLIO_KEY, []);
  if (!Array.isArray(portfolio)) portfolio = [];

  function savePortfolio() { saveLocal(PORTFOLIO_KEY, portfolio); }
  function pfMsg(text) {
    var node = el('aiPfMsg');
    if (node) node.textContent = text || '';
  }
  function addHolding() {
    var codeInput = el('aiPfCode');
    var sharesInput = el('aiPfShares');
    var code = String(codeInput ? codeInput.value : '').trim().toUpperCase();
    var shares = sharesInput ? toNum(sharesInput.value) : null;
    if (!/^[0-9A-Z]{4,6}$/.test(code)) { pfMsg('請輸入 4–6 碼代碼。'); return; }
    if (shares == null || shares <= 0) { pfMsg('請輸入大於 0 的股數。'); return; }
    var existing = null;
    portfolio.forEach(function (p) { if (p.code === code) existing = p; });
    if (existing) existing.shares = Number(existing.shares) + shares;
    else portfolio.push({ code: code, shares: shares });
    savePortfolio();
    if (codeInput) codeInput.value = '';
    if (sharesInput) sharesInput.value = '';
    pfMsg('已' + (existing ? '合併' : '新增') + '持股：' + code + ' ' + nameOf(code) +
      '，目前共 ' + fmtIntH(existing ? existing.shares : shares) + ' 股。');
    renderPortfolio(true);
  }
  function pearson(xs, ys) {
    var n = xs.length;
    if (n < 10) return null;
    var mx = xs.reduce(function (a, b) { return a + b; }, 0) / n;
    var my = ys.reduce(function (a, b) { return a + b; }, 0) / n;
    var sxy = 0, sxx = 0, syy = 0;
    for (var i = 0; i < n; i++) {
      sxy += (xs[i] - mx) * (ys[i] - my);
      sxx += (xs[i] - mx) * (xs[i] - mx);
      syy += (ys[i] - my) * (ys[i] - my);
    }
    if (sxx <= 0 || syy <= 0) return null;
    return sxy / Math.sqrt(sxx * syy);
  }
  function renderPortfolio(force) {
    if (!portfolio.length) {
      setHtml('aiPortfolioBody',
        '<div class="empty-state">尚無持股，輸入代碼與股數新增（同代碼再次新增會合併股數）。</div>', force);
      return;
    }
    var rows = portfolio.map(function (p) {
      var q = quoteOf(p.code);
      var price = q ? toNum(q.price) : null;
      return { code: p.code, shares: Number(p.shares), price: price,
               value: price == null ? null : price * Number(p.shares),
               changePct: q ? toNum(q.changePct) : null,
               industry: industryOf(p.code) };
    });
    var totalValue = rows.reduce(function (a, r) { return a + (r.value || 0); }, 0);
    var missingPrice = rows.filter(function (r) { return r.value == null; }).length;
    rows.forEach(function (r) {
      r.weight = (r.value != null && totalValue > 0) ? r.value / totalValue : null;
    });
    var maxWeight = rows.reduce(function (a, r) {
      return r.weight != null && r.weight > a.weight ? r : a;
    }, { weight: 0, code: '—' });
    var hhi = rows.reduce(function (a, r) {
      return a + (r.weight == null ? 0 : r.weight * r.weight);
    }, 0);

    var html = '<div class="ai-pf-summary">' +
      '<div class="ai-pf-stat"><div class="ai-pf-stat-label">總市值（元）</div>' +
      '<div class="ai-pf-stat-value">' + fmtIntH(totalValue) + '</div></div>' +
      '<div class="ai-pf-stat"><div class="ai-pf-stat-label">持股檔數</div>' +
      '<div class="ai-pf-stat-value">' + rows.length + '</div></div>' +
      '<div class="ai-pf-stat"><div class="ai-pf-stat-label">最大單檔權重</div>' +
      '<div class="ai-pf-stat-value">' + (maxWeight.weight * 100).toFixed(1) + '%' +
      ' <span class="ai-small">' + escH(maxWeight.code) + ' ' + escH(nameOf(maxWeight.code)) + '</span></div></div>' +
      '<div class="ai-pf-stat"><div class="ai-pf-stat-label">集中度 HHI</div>' +
      '<div class="ai-pf-stat-value">' + hhi.toFixed(3) +
      ' <span class="ai-small">（0–10000 計 ' + Math.round(hhi * 10000) + '）</span></div></div></div>';

    html += '<div class="ai-table-wrap"><table class="ai-table"><thead><tr>' +
      '<th>代碼／名稱</th><th>產業</th><th>股數</th><th>現價</th><th>漲跌幅</th>' +
      '<th>市值（元）</th><th>權重</th><th></th></tr></thead><tbody>' +
      rows.map(function (r) {
        return '<tr><td><span class="ai-code">' + escH(r.code) + '</span> ' +
          '<span class="ai-name">' + escH(nameOf(r.code)) + '</span></td>' +
          '<td class="ai-small">' + escH(r.industry) + '</td>' +
          '<td>' + fmtIntH(r.shares) + '</td>' +
          '<td class="' + dirCls(r.changePct) + '">' + fmtPriceH(r.price) + '</td>' +
          '<td class="' + dirCls(r.changePct) + '">' + fmtPctH(r.changePct) + '</td>' +
          '<td>' + (r.value == null ? '—' : fmtIntH(r.value)) + '</td>' +
          '<td class="ai-strong">' + (r.weight == null ? '—' : (r.weight * 100).toFixed(1) + '%') + '</td>' +
          '<td><button type="button" class="ai-delete-btn" data-ai-delete-holding="' +
          escH(r.code) + '">刪除</button></td></tr>';
      }).join('') + '</tbody></table></div>';
    if (missingPrice) {
      html += '<p class="ai-warn-line">有 ' + missingPrice + ' 檔尚無即時報價，市值與權重未計入該檔，總市值可能低估。</p>';
    }

    /* 族群曝險 */
    var exposure = {};
    rows.forEach(function (r) {
      if (r.value == null) return;
      exposure[r.industry] = (exposure[r.industry] || 0) + r.value;
    });
    var exposureList = Object.keys(exposure).map(function (name) {
      return { name: name, value: exposure[name],
               pct: totalValue > 0 ? exposure[name] / totalValue * 100 : 0 };
    }).sort(function (a, b) { return b.pct - a.pct; });
    if (exposureList.length) {
      var maxPct = Math.max.apply(null, exposureList.map(function (x) { return x.pct; }).concat([0.01]));
      html += '<h3 class="ai-subhead">族群曝險占比</h3>' + exposureList.map(function (x) {
        return '<div class="ai-rotation-row">' +
          '<span class="ai-rotation-name" title="' + escH(x.name) + '">' + escH(x.name) + '</span>' +
          '<span class="ai-bar-track"><span class="ai-bar-fill ai-bar-flat" style="display:block;width:' +
          clamp(x.pct / maxPct * 100, 0, 100).toFixed(1) + '%"></span></span>' +
          '<span class="num ai-strong">' + x.pct.toFixed(1) + '%</span>' +
          '<span class="num ai-small">' + fmtAmountH(x.value) + '</span>' +
          '<span class="num ai-small ai-rotation-amount">元</span></div>';
      }).join('');
    }

    /* 相關係數矩陣 + 最高相關配對 */
    var h = S().history;
    html += '<h3 class="ai-subhead">個股日報酬相關係數</h3>';
    if (!h || !h.data || !Array.isArray(h.dates)) {
      html += '<p class="ai-small">歷史資料尚未載入，無法計算相關係數。</p>';
    } else if (rows.length < 2) {
      html += '<p class="ai-small">至少 2 檔持股才能計算相關係數。</p>';
    } else {
      var returnsByCode = {};
      rows.forEach(function (r) {
        var d = h.data[r.code];
        var closes = d && Array.isArray(d.c) ? d.c : [];
        var rets = [];
        for (var i = 0; i < closes.length; i++) {
          rets.push(i > 0 && closes[i] > 0 && closes[i - 1] > 0
            ? closes[i] / closes[i - 1] - 1 : null);
        }
        returnsByCode[r.code] = rets;
      });
      function corrOf(a, b) {
        if (a === b) return 1;
        var ra = returnsByCode[a], rb = returnsByCode[b];
        var xs = [], ys = [];
        var len = Math.min(ra.length, rb.length);
        for (var i = 0; i < len; i++) {
          if (ra[i] != null && rb[i] != null) { xs.push(ra[i]); ys.push(rb[i]); }
        }
        return pearson(xs, ys);
      }
      var pairs = [];
      for (var i = 0; i < rows.length; i++) {
        for (var j = i + 1; j < rows.length; j++) {
          var c = corrOf(rows[i].code, rows[j].code);
          if (c != null) pairs.push({ a: rows[i].code, b: rows[j].code, corr: c });
        }
      }
      pairs.sort(function (a, b) { return b.corr - a.corr; });
      if (pairs.length) {
        var top = pairs[0];
        html += '<p>最高相關配對：<span class="ai-strong">' + escH(top.a) + ' ' +
          escH(nameOf(top.a)) + ' × ' + escH(top.b) + ' ' + escH(nameOf(top.b)) +
          '</span>，相關係數 <span class="ai-strong">' + top.corr.toFixed(2) + '</span>' +
          (top.corr >= 0.7 ? '（高度同向，分散效果有限）' :
           top.corr >= 0.4 ? '（中度同向）' : '（同向程度不高）') + '。</p>';
      } else {
        html += '<p class="ai-small">共同交易日不足（需至少 10 日），無法計算相關係數。</p>';
      }
      if (rows.length <= 10) {
        html += '<div class="ai-table-wrap"><table class="ai-table"><thead><tr><th></th>' +
          rows.map(function (r) { return '<th>' + escH(r.code) + '</th>'; }).join('') +
          '</tr></thead><tbody>' +
          rows.map(function (r1) {
            return '<tr><td><span class="ai-code">' + escH(r1.code) + '</span> ' +
              escH(nameOf(r1.code)) + '</td>' +
              rows.map(function (r2) {
                var c = corrOf(r1.code, r2.code);
                var hot = c != null && r1.code !== r2.code && c >= 0.7;
                return '<td class="' + (hot ? 'ai-corr-hot' : '') + '">' +
                  (c == null ? '—' : c.toFixed(2)) + '</td>';
              }).join('') + '</tr>';
          }).join('') + '</tbody></table></div>';
      } else {
        html += '<p class="ai-small">持股超過 10 檔，不顯示完整矩陣；相關性最高的前 5 組配對：' +
          pairs.slice(0, 5).map(function (p) {
            return escH(p.a) + '×' + escH(p.b) + ' ' + p.corr.toFixed(2);
          }).join('｜') + '</p>';
      }
      html += '<p class="ai-note-line">歷史期間：' + escH(h.dates[0]) + ' ~ ' +
        escH(h.dates[h.dates.length - 1]) + '（近 31 個交易日日報酬，Pearson 相關係數；' +
        '期間短，係數不穩定，僅供參考）。HHI＝各檔權重平方和，越接近 1 越集中。</p>';
    }
    setHtml('aiPortfolioBody', html, force);
  }

  /* ================= 分頁切換與渲染調度 ================= */
  var TABS = ['briefing', 'health', 'institutional', 'events', 'rotation',
              'alerts', 'ask', 'backtest', 'portfolio'];
  var activeTab = 'briefing';
  var RENDERERS = {
    briefing: renderBriefing,
    health: renderHealth,
    institutional: renderInstitutional,
    events: renderEvents,
    rotation: renderRotation,
    alerts: function () { renderAlerts(false); },
    ask: null,               // 問股只在按下查詢時產生答案，定時重繪不覆蓋
    backtest: renderBacktest, // 有快取，歷史沒變幾乎零成本
    portfolio: function () { renderPortfolio(false); }
  };
  function renderActiveTab(force) {
    var fn = RENDERERS[activeTab];
    if (fn) {
      try { fn(); } catch (err) {
        /* 單一分頁計算出錯不拖垮整個看盤頁 */
        if (window.console && console.error) console.error('[ai] render ' + activeTab, err);
      }
    }
    if (force) refreshAlertSelect();
  }
  function switchTab(tab) {
    if (TABS.indexOf(tab) === -1) return;
    activeTab = tab;
    TABS.forEach(function (t) {
      var btn = el('aiTabBtn-' + t);
      var panel = el('aiTab-' + t);
      if (btn) {
        btn.classList.toggle('is-active', t === tab);
        btn.setAttribute('aria-selected', t === tab ? 'true' : 'false');
      }
      if (panel) panel.hidden = t !== tab;
    });
    renderActiveTab(true);
  }

  /* ================= 初始化 ================= */
  var initialized = false;
  function init() {
    if (initialized) return true;
    var panel = el('aiPanel');
    if (!panel) return false;   // 片段還沒插入 DOM，稍後重試
    initialized = true;

    /* 事件委派：分頁、開個股詳情、異常展開、刪除提醒/持股 */
    panel.addEventListener('click', function (ev) {
      var target = ev.target;
      function closestAttr(attr) {
        var node = target;
        while (node && node !== panel) {
          if (node.getAttribute && node.getAttribute(attr)) return node;
          node = node.parentNode;
        }
        return null;
      }
      var tabBtn = closestAttr('data-ai-tab');
      if (tabBtn) { switchTab(tabBtn.getAttribute('data-ai-tab')); return; }
      var toggle = closestAttr('data-ai-explain-toggle');
      if (toggle) {
        var code = toggle.getAttribute('data-ai-explain-toggle');
        if (expandedAbnormal[code]) delete expandedAbnormal[code];
        else expandedAbnormal[code] = true;
        htmlCache.aiAbnormalBody = null;   // 強制重繪異常清單
        renderAbnormal();
        return;
      }
      var delAlert = closestAttr('data-ai-delete-alert');
      if (delAlert) {
        var alertId = delAlert.getAttribute('data-ai-delete-alert');
        alerts = alerts.filter(function (a) { return a.id !== alertId; });
        saveAlerts();
        renderAlerts(true);
        return;
      }
      var delHolding = closestAttr('data-ai-delete-holding');
      if (delHolding) {
        var holdCode = delHolding.getAttribute('data-ai-delete-holding');
        portfolio = portfolio.filter(function (p) { return p.code !== holdCode; });
        savePortfolio();
        renderPortfolio(true);
        return;
      }
      var codeBtn = closestAttr('data-ai-code');
      if (codeBtn && typeof window.openModal === 'function') {
        window.openModal(codeBtn.getAttribute('data-ai-code'));
      }
    });

    var bannerClose = el('aiAlertBannerClose');
    if (bannerClose) {
      bannerClose.addEventListener('click', function () {
        var banner = el('aiAlertBanner');
        if (banner) banner.hidden = true;
      });
    }
    var alertAdd = el('aiAlertAddBtn');
    if (alertAdd) alertAdd.addEventListener('click', addAlert);
    var askBtn = el('aiAskBtn');
    if (askBtn) askBtn.addEventListener('click', runAsk);
    var askInput = el('aiAskInput');
    if (askInput) {
      askInput.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter') runAsk();
      });
    }
    var pfAdd = el('aiPfAddBtn');
    if (pfAdd) pfAdd.addEventListener('click', addHolding);

    renderPanelNote();
    refreshAlertSelect();
    renderActiveTab(true);
    checkAlerts();
    return true;
  }

  /* ai.json 立即抓（不等片段插入，window.aiExplainHtml 也能早點有法人/新聞）；
     之後每 5 分鐘重抓。 */
  loadAiJson();
  setInterval(loadAiJson, 5 * 60 * 1000);

  /* 每 8 秒：檢查到價提醒＋重繪目前分頁（內容沒變跳過 DOM 寫入） */
  setInterval(function () {
    if (!initialized) return;
    checkAlerts();
    renderActiveTab(false);
  }, 8000);

  if (!init()) {
    /* 片段可能在 ai.js 之後才插入：最多等約 10 秒 */
    var tries = 0;
    var waitTimer = setInterval(function () {
      tries++;
      if (init() || tries >= 20) clearInterval(waitTimer);
    }, 500);
  }
})();

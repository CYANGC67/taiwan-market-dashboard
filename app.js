'use strict';
/* 台股看盤終端 v2026.12.28.9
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

var VERSION = 'v2026.12.28.10';
var WATCH_GROUPS_KEY = 'tw-market-dashboard-watch-groups-v1';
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

var lastGlobalFetchAt = 0;
function loadGlobal(force) {
  /* 快照約 5 分鐘才更新：一般輪詢最多 55 秒抓一次，省請求；
     啟動/手動/回前景 force 立即抓。 */
  if (!force && Date.now() - lastGlobalFetchAt < 55000) return Promise.resolve(null);
  lastGlobalFetchAt = Date.now();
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
    source: '鉅亨',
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
        if (!q) return;
        /* 只採用不比現有舊的資料：來源偶回舊快照時不蓋掉較新報價 */
        var old = state.quotes[q.code];
        if (old && old.time && q.time && q.time.getTime() < old.time.getTime()) return;
        if (old && q.price == null && old.price != null) return;
        state.quotes[q.code] = q; ok++;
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
  /* 以 5 秒為單位顯示，避免每秒重繪整排指數卡 */
  var s = Math.max(0, Math.floor(lagSec / 5) * 5);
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
    return '<div class="index-card index-card-clickable ' + st.cardClass + '" data-index-key="' + def.key + '" role="button" tabindex="0" title="點看 K 線">' +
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
  /* 內容沒變不重寫 DOM/不重畫 canvas（1 秒時鐘呼叫時多半命中） */
  if (html !== renderIndices._lastHtml) {
    renderIndices._lastHtml = html;
    $('indicesGrid').innerHTML = html;
    INDEX_DEFS.forEach(function (def) {
      drawIntraday($('intraday-' + def.key), state.indices[def.key]);
    });
  }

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
  if (watchGroups.active !== 'all') {
    var ag = watchGroups.groups.filter(function (g) { return g.id === watchGroups.active; })[0];
    if (ag && ag.codes.indexOf(code) === -1) { ag.codes.push(code); saveWatchGroups(); }
  }
  saveWatchlist();
  renderWatchlist();
  refreshWatchlistQuotes();
}
function removeFromWatchlist(code) {
  state.watchlist = state.watchlist.filter(function (c) { return c !== code; });
  watchGroups.groups.forEach(function (g) { g.codes = g.codes.filter(function (c) { return c !== code; }); });
  saveWatchGroups();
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


/* ---- 自選分組（新 key，舊自選自動遷移：全部在「全部」，未分組不遺失） ---- */
var watchGroups = { groups: [], active: 'all' };
var watchDragging = false;
function loadWatchGroups() {
  try {
    var raw = localStorage.getItem(WATCH_GROUPS_KEY);
    if (raw) {
      var o = JSON.parse(raw);
      if (o && Array.isArray(o.groups)) {
        watchGroups.groups = o.groups.filter(function (g) { return g && g.id && g.name; }).map(function (g) {
          return { id: String(g.id), name: String(g.name).slice(0, 20),
            codes: Array.isArray(g.codes) ? g.codes.map(String) : [] };
        });
        watchGroups.active = o.active || 'all';
      }
    }
  } catch (e) {}
  if (watchGroups.active !== 'all' &&
      !watchGroups.groups.some(function (g) { return g.id === watchGroups.active; })) {
    watchGroups.active = 'all';
  }
}
function saveWatchGroups() {
  try { localStorage.setItem(WATCH_GROUPS_KEY, JSON.stringify(watchGroups)); } catch (e) {}
}
function groupOf(code) {
  for (var i = 0; i < watchGroups.groups.length; i++) {
    if (watchGroups.groups[i].codes.indexOf(code) !== -1) return watchGroups.groups[i].id;
  }
  return '';
}
function visibleWatchCodes() {
  if (watchGroups.active === 'all') return state.watchlist.slice();
  var g = watchGroups.groups.filter(function (x) { return x.id === watchGroups.active; })[0];
  if (!g) return state.watchlist.slice();
  return state.watchlist.filter(function (c) { return g.codes.indexOf(c) !== -1; });
}
function renderWatchGroupBar() {
  var bar = $('watchGroupBar');
  if (!bar) return;
  var html = '<button type="button" class="wg-tab' + (watchGroups.active === 'all' ? ' is-active' : '') +
    '" data-wg="all">全部 ' + state.watchlist.length + '</button>';
  watchGroups.groups.forEach(function (g) {
    var n = g.codes.filter(function (c) { return state.watchlist.indexOf(c) !== -1; }).length;
    html += '<button type="button" class="wg-tab' + (watchGroups.active === g.id ? ' is-active' : '') +
      '" data-wg="' + esc(g.id) + '">' + esc(g.name) + ' ' + n + '</button>';
  });
  html += '<button type="button" class="wg-btn" id="wgAdd" title="新增群組">＋群組</button>';
  if (watchGroups.active !== 'all') {
    html += '<button type="button" class="wg-btn" id="wgRename">改名</button>' +
      '<button type="button" class="wg-btn" id="wgDelete">刪群組</button>';
  }
  bar.innerHTML = html;
  bar.querySelectorAll('[data-wg]').forEach(function (b) {
    b.addEventListener('click', function () {
      watchGroups.active = b.getAttribute('data-wg');
      saveWatchGroups(); renderWatchlist();
    });
  });
  var add = $('wgAdd');
  if (add) add.addEventListener('click', function () {
    var name = window.prompt('群組名稱（例：光通訊）');
    if (!name || !name.trim()) return;
    var id = 'g' + Date.now().toString(36);
    watchGroups.groups.push({ id: id, name: name.trim().slice(0, 20), codes: [] });
    watchGroups.active = id;
    saveWatchGroups(); renderWatchlist();
  });
  var ren = $('wgRename');
  if (ren) ren.addEventListener('click', function () {
    var g = watchGroups.groups.filter(function (x) { return x.id === watchGroups.active; })[0];
    if (!g) return;
    var name = window.prompt('群組改名', g.name);
    if (!name || !name.trim()) return;
    g.name = name.trim().slice(0, 20);
    saveWatchGroups(); renderWatchlist();
  });
  var del = $('wgDelete');
  if (del) del.addEventListener('click', function () {
    var g = watchGroups.groups.filter(function (x) { return x.id === watchGroups.active; })[0];
    if (!g) return;
    if (!window.confirm('刪除群組「' + g.name + '」？股票本身不會被移除。')) return;
    watchGroups.groups = watchGroups.groups.filter(function (x) { return x.id !== g.id; });
    watchGroups.active = 'all';
    saveWatchGroups(); renderWatchlist();
  });
}
function bindWatchDrag(box) {
  box.querySelectorAll('.watch-drag').forEach(function (handle) {
    handle.addEventListener('pointerdown', function (e) {
      e.preventDefault(); e.stopPropagation();
      var row = handle.closest('.watch-row');
      if (!row) return;
      watchDragging = true;
      row.classList.add('dragging');
      var move = function (ev) {
        var rows = Array.prototype.slice.call(box.querySelectorAll('.watch-row'));
        var after = null;
        for (var i = 0; i < rows.length; i++) {
          if (rows[i] === row) continue;
          var r = rows[i].getBoundingClientRect();
          if (ev.clientY < r.top + r.height / 2) { after = rows[i]; break; }
        }
        if (after) box.insertBefore(row, after); else box.appendChild(row);
      };
      var up = function () {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        watchDragging = false;
        var order = Array.prototype.map.call(box.querySelectorAll('.watch-row'),
          function (r) { return r.getAttribute('data-code'); });
        if (watchGroups.active === 'all') {
          state.watchlist = order.concat(state.watchlist.filter(function (c) {
            return order.indexOf(c) === -1;
          }));
        } else {
          var rest = state.watchlist.filter(function (c) { return order.indexOf(c) === -1; });
          state.watchlist = order.concat(rest);
        }
        saveWatchlist(); renderWatchlist();
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });
    handle.addEventListener('click', function (e) { e.stopPropagation(); });
  });
  box.querySelectorAll('.wg-select').forEach(function (sel) {
    sel.addEventListener('click', function (e) { e.stopPropagation(); });
    sel.addEventListener('change', function () {
      var code = sel.getAttribute('data-wg-code');
      watchGroups.groups.forEach(function (g) {
        g.codes = g.codes.filter(function (c) { return c !== code; });
      });
      var target = watchGroups.groups.filter(function (g) { return g.id === sel.value; })[0];
      if (target) target.codes.push(code);
      saveWatchGroups(); renderWatchlist();
    });
  });
}

function renderWatchlist() {
  if (watchDragging) return;
  renderWatchGroupBar();
  var box = $('watchList');
  var visCodes = visibleWatchCodes();
  if (!state.watchlist.length) {
    box.innerHTML = '<div class="empty-state">自選清單是空的，用上方搜尋框輸入代碼或名稱加入。</div>';
  } else if (!visCodes.length) {
    box.innerHTML = '<div class="empty-state">此群組尚無股票：在「全部」用每列右側選單指定群組。</div>';
  } else {
    box.innerHTML = visCodes.map(function (code) {
      var q = state.quotes[code];
      var cls = q ? dirClass(q.changePct) : 'flat';
      var sub = esc(stockIndustry(code)) + (q && q.time ? '・' + fmtTaipeiTime(q.time) : '') +
        (q && q.source === '東財備援' ? '・東財備援' : '') + quoteStaleTag(q);
      return '<div class="watch-row" data-code="' + esc(code) + '" role="button" tabindex="0" ' +
        'aria-label="' + esc(code + ' ' + stockName(code)) + ' 詳情">' +
        '<div class="watch-id"><span class="watch-code">' + esc(code) + '</span>' +
        '<span class="watch-name">' + esc(stockName(code) || '—') + '</span>' +
        '<div class="watch-sub">' + sub + '</div></div>' +
        '<div class="num watch-price ' + cls + '">' + (q ? fmtStockPrice(q.price) : '—') + '</div>' +
        '<div class="num watch-pct ' + cls + '">' + (q ? fmtPct(q.changePct) : '—') + '</div>' +
        '<div class="num watch-vol">' + (q ? fmtInt(q.volume) : '—') + '</div>' +
        '<span class="watch-tools"><select class="wg-select" data-wg-code="' + esc(code) + '" aria-label="指定群組" title="指定群組">' +
        '<option value="">未分組</option>' +
        watchGroups.groups.map(function (g) {
          return '<option value="' + esc(g.id) + '"' + (groupOf(code) === g.id ? ' selected' : '') + '>' + esc(g.name) + '</option>';
        }).join('') + '</select>' +
        '<span class="watch-drag" title="拖曳排序" aria-label="拖曳排序">⠿</span>' +
        '<button type="button" class="watch-remove" data-remove="' + esc(code) + '" ' +
        'aria-label="移除 ' + esc(code) + '" title="移除">×</button></span></div>';
    }).join('');
    bindWatchDrag(box);
  }
  var note = state.watchlist.length + ' 檔';
  if (state.watchUpdatedAt) note += '｜更新 ' + fmtTaipeiTime(state.watchUpdatedAt);
  if (state.watchBackupNote) note += '｜' + state.watchBackupNote;
  if (state.watchError) note += '｜更新失敗（' + state.watchError + '），顯示上一筆';
  $('watchNote').textContent = note;
}

var watchFetching = false;
/* 自選備援：鉅亨失敗或盤中報價過期 >2 分時，改抓東財台股批次
   （secid 178.<代碼>，節點輪替、只採用比現有新的資料，明標來源）。
   2026-12-29 實測：部分節點回空、部分正常，故輪替最多 6 節點。 */
function fetchEastWatchBackup(codes) {
  if (!codes.length) return Promise.resolve(0);
  var secids = codes.map(function (c) { return '178.' + c; }).join(',');
  var path = '/api/qt/ulist.np/get?fltt=2&invt=2&secids=' + secids +
    '&fields=f2,f3,f12,f13,f15,f16,f17,f18,f124';
  return fetchEastmoneyParsed(path, eastmoneyStartIdx, function (json) {
    var diff = json && json.data && json.data.diff;
    if (!Array.isArray(diff) || !diff.length) return null;
    var out = {};
    diff.forEach(function (row) {
      var price = num(row.f2);
      if (!row.f12 || price == null || price <= 0) return;
      var ts = num(row.f124);
      out[String(row.f12)] = {
        price: price, prev: num(row.f18), changePct: num(row.f3),
        open: num(row.f17), high: num(row.f15), low: num(row.f16),
        time: (ts != null && ts > 0) ? new Date(ts * 1000) : null
      };
    });
    return Object.keys(out).length ? out : null;
  }, 6).then(function (map) {
    var adopted = 0;
    Object.keys(map).forEach(function (code) {
      var b = map[code], old = state.quotes[code];
      if (old && old.time && b.time && b.time.getTime() <= old.time.getTime()) return;
      var q = old || { code: code, name: stockName(code), volume: null, amount: null };
      q.price = b.price;
      if (b.prev != null && b.prev > 0) q.prev = b.prev;
      q.changePct = b.changePct != null ? b.changePct
        : (q.prev ? (q.price - q.prev) / q.prev * 100 : q.changePct);
      q.change = q.prev ? q.price - q.prev : q.change;
      if (b.open != null) q.open = b.open;
      if (b.high != null) q.high = b.high;
      if (b.low != null) q.low = b.low;
      q.time = b.time || q.time;
      q.source = '東財備援';
      q.fetchedAt = Date.now();
      state.quotes[code] = q;
      adopted++;
    });
    return adopted;
  }).catch(function () { return 0; });
}
function refreshWatchlistQuotes() {
  if (watchFetching || !state.watchlist.length) return Promise.resolve();
  watchFetching = true;
  var codes = state.watchlist.slice();
  var cnyesErr = null;
  return fetchCnyes(codes).then(function () {
    state.watchUpdatedAt = new Date();
    state.watchError = null;
  }).catch(function (err) {
    cnyesErr = err;
    state.watchError = err.message;
  }).then(function () {
    /* 盤中缺漏或過期 >2 分的檔才走備援，控制請求量 */
    var need = codes.filter(function (c) {
      var q = state.quotes[c];
      if (!q || q.price == null) return true;
      return taiwanMarketOpen() && q.time &&
        (Date.now() - q.time.getTime()) > 120000;
    });
    if (!need.length && !cnyesErr) { state.watchBackupNote = null; return 0; }
    return fetchEastWatchBackup(need.length ? need : codes).then(function (n) {
      state.watchBackupNote = n
        ? '東財備援 ' + n + ' 檔（鉅亨' + (cnyesErr ? '失敗' : '過期') + '）'
        : (cnyesErr ? '備援亦失敗，顯示上一筆' : null);
      if (n) { state.watchUpdatedAt = new Date(); state.watchError = null; }
      return n;
    });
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
    return '<div class="search-item" role="option">' +
      '<button type="button" class="search-main" data-search-detail="' + esc(code) + '">' +
      '<span class="s-code">' + esc(code) + '</span>' +
      '<span class="s-name">' + esc(row[1] || '') + '</span>' +
      '<span class="s-ind">' + esc(row[2] || '') + '</span></button>' +
      (added ? '<span class="s-added">已加入</span>'
        : '<button type="button" class="search-add" data-add="' + esc(code) + '">加入 +</button>') +
      '</div>';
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
    '<div id="modalOrderbookRoot"></div>' +
    '<div id="modalPriceVolRoot"></div>' +
    '<div class="modal-actions">' +
    '<button type="button" class="btn" id="modalWatchBtn">' +
    (inWatch ? '從自選移除' : '加入自選') + '</button>' +
    '<button type="button" class="btn" id="modalKlineBtn">看 K 棒</button>' +
    '<button type="button" class="btn btn-ghost" id="modalRefreshBtn">更新報價</button>' +
    '</div>' +
    '<p class="modal-source">報價來源：鉅亨網即時報價' +
    (q && q.time ? '，資料時間 ' + fmtTaipeiDateTime(q.time) + '（台北）' : '，尚無資料時間') +
    '。量比＝今日量 ÷ 過去 20 日均量，盤中未校正交易時間。5／20 日漲跌以歷史收盤為基準（不含今日）。</p>' +
    (window.aiExplainHtml ? window.aiExplainHtml(code) : '') +
    (window.AI2 && window.AI2.detailHtml ? window.AI2.detailHtml(code) : '');
  drawDetailChart(code);
  try { if (window.FeatOrderbook) window.FeatOrderbook.mount(document.getElementById('modalOrderbookRoot'), code); } catch (e) {}
  try { if (window.FeatPriceVol) window.FeatPriceVol.mount(document.getElementById('modalPriceVolRoot'), code); } catch (e) {}
  $('modalWatchBtn').addEventListener('click', function () {
    if (inWatchlist(code)) removeFromWatchlist(code);
    else addToWatchlist(code);
    renderModal();
    renderSearchDropdown();
  });
  $('modalKlineBtn').addEventListener('click', function () {
    if (window.openStockKline) {
      window.openStockKline(code, {
        label: (stockName(code) || code) + ' ' + code,
        price: q ? q.price : null, prev: q ? q.prev : null,
        changePct: q ? q.changePct : null, time: q ? q.time : null,
        source: '鉅亨即時報價'
      });
    }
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
  return Promise.allSettled([loadMaster(), loadHistory(), loadGlobal(true)]).then(function () {
    renderAll();
  });
}

/* 價格每 5 秒一輪；分時每 60 秒（includeIntraday 時一併重抓，如啟動/手動/回前景） */
function refreshRealtime(includeIntraday) {
  loadEastIndices();
  loadTxf();
  if (includeIntraday) loadIntraday();
  loadGlobal(!!includeIntraday).then(function () { renderIndices(); renderBanners(); })
    .catch(function () { renderIndices(); renderBanners(); });
  refreshWatchlistQuotes().then(renderBanners);
}

function init() {
  loadWatchlist();
  loadWatchGroups();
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
    var detailBtn = e.target.closest('[data-search-detail]');
    if (detailBtn) {
      hideSearchDropdown();
      openModal(detailBtn.getAttribute('data-search-detail'));
      return;
    }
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

  /* v2026.12.28.6：供 ai2/kline 模組唯讀存取與個股詳情開啟 */
  window.state = state;
  window.openModal = openModal;
  document.addEventListener('click', function (e) {
    var card = e.target && e.target.closest ? e.target.closest('[data-index-key]') : null;
    if (!card || typeof window.openIndexKline !== 'function') return;
    var key = card.getAttribute('data-index-key');
    var idx = state.indices[key] || {};
    window.openIndexKline(key, { label: idx.label, price: idx.price, prev: idx.prev,
      time: idx.time, source: idx.source, eastmoney: idx.eastmoney });
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var card = e.target && e.target.closest ? e.target.closest('[data-index-key]') : null;
    if (!card || typeof window.openIndexKline !== 'function') return;
    e.preventDefault();
    var key = card.getAttribute('data-index-key');
    var idx = state.indices[key] || {};
    window.openIndexKline(key, { label: idx.label, price: idx.price, prev: idx.prev,
      time: idx.time, source: idx.source, eastmoney: idx.eastmoney });
  });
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
  setInterval(function () { if (!document.hidden) loadAiJson(); }, 5 * 60 * 1000);

  /* 每 8 秒：檢查到價提醒＋重繪目前分頁（內容沒變跳過 DOM 寫入） */
  setInterval(function () {
    if (!initialized) return;
    checkAlerts(); /* 到價提醒背景分頁照常檢查 */
    if (!document.hidden) renderActiveTab(false);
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


/* ===== 指數 K 線模組（kline.js 併入，v2026.12.28.6） ===== */
'use strict';
/* 指數 K 線彈窗模組（自包含，配合 kline.css）
   介面：window.openIndexKline(indexId, meta) / window.closeIndexKline()
         window.IndexKline = { open, close, PERIODS, SOURCES, _test }
   indexId：TAIEX/OTC/TXF/ES/NQ/YM/SOX/NKY/KOSPI/SSE/SZSE/HSI（與 app.js INDEX_DEFS key 相同）
   meta（全部可選）：{ label, price, prev, changePct, time(Date|ms|字串), source,
                       eastmoney:'100.TWII'（覆寫 secid）, cnyesSymbol:'TWF:TXF:FUTURES'（覆寫） }
   資料（瀏覽器直連，2026-12-28 帶 Origin https://cyangc67.github.io 實測）：
   - 東方財富 push2his 編號節點 kline API：ACAO 回允許該 Origin；
     klt 1/5/15/30/60/101日/102週/103月。切換週期才抓、快取、失敗換節點最多 4 次。
   - 鉅亨 charting/history：CORS *；僅支援 resolution=1/5/10 且只回本交易時段（15/30/60 回 404、D/W/M 回空陣列），
     故台指期抓 1 分 K 後在本機聚合成 5/15/30/60 分，明標「本時段聚合」；
     日/週/月鉅亨回空陣列，不假圖、明標無資料。
   - CNBC：只有報價端點可用，圖表端點實測 404，不作 K 線備援（不假裝有備援）。
   原則：無資料就明標無資料，絕不產生模擬 K 棒。 */

var KLINE_PERIODS = [
  { id: '1m',  label: '1分',  klt: 1,   lmt: 320, intraday: true },
  { id: '5m',  label: '5分',  klt: 5,   lmt: 320, intraday: true },
  { id: '15m', label: '15分', klt: 15,  lmt: 320, intraday: true },
  { id: '30m', label: '30分', klt: 30,  lmt: 320, intraday: true },
  { id: '60m', label: '60分', klt: 60,  lmt: 320, intraday: true },
  { id: '1d',  label: '日K',  klt: 101, lmt: 400, intraday: false },
  { id: '1w',  label: '週K',  klt: 102, lmt: 320, intraday: false },
  { id: '1M',  label: '月K',  klt: 103, lmt: 320, intraday: false }
];

/* 來源對應表（secid 經實抓查證，見交付回報矩陣；無來源者明標無資料） */
var KLINE_SOURCES = {
  TAIEX: { label: '台股加權',      eastmoney: '100.TWII' },
  OTC:   { label: '櫃買指數',      eastmoney: null, noSourceNote: '櫃買指數目前無可用 K 線直連來源（東財無對應 secid、鉅亨無指數代碼），僅卡片快照報價。' },
  TXF:   { label: '台指期',        cnyesSymbol: 'TWF:TXF:FUTURES' },
  ES:    { label: 'S&P 500 期貨',  eastmoney: '103.ES00Y' },
  NQ:    { label: 'Nasdaq 期貨',   eastmoney: '103.NQ00Y' },
  YM:    { label: '道瓊期貨',      eastmoney: '103.YM00Y' },
  SOX:   { label: '費城半導體',    eastmoney: null, noSourceNote: '費城半導體目前無可用 K 線直連來源（東財無對應 secid、CNBC 無圖表端點），僅卡片快照報價。' },
  NKY:   { label: '日經 225',      eastmoney: '100.N225' },
  KOSPI: { label: 'KOSPI',         eastmoney: '100.KS11' },
  SSE:   { label: '上證指數',      eastmoney: '1.000001' },
  SZSE:  { label: '深證成指',      eastmoney: '0.399001' },
  HSI:   { label: '恒生指數',      eastmoney: '100.HSI' }
};

var EAST_HIS_NODES = [82, 48, 7, 17, 29, 40, 62, 90, 1, 4];
var EAST_UT = 'fa5fd1943c7b386f172d6893dbfba10b'; /* 東財網頁版公開 ut 參數 */
var KLINE_TIMEOUT_MS = 7000;
var KLINE_MAX_ATTEMPTS = 6;
var CACHE_TTL_INTRADAY_MS = 60 * 1000;
var CACHE_TTL_DAILY_MS = 5 * 60 * 1000;
var CACHE_TTL_CNYES_MS = 45 * 1000;

/* ================= 純函式（可 Node 測試） ================= */
function kNum(v) {
  if (v == null || v === '' || v === '-') return null;
  var n = Number(v);
  return isFinite(n) ? n : null;
}
function pad2(n) { return (n < 10 ? '0' : '') + n; }

/* 台北時間格式化（epoch ms -> 'YYYY-MM-DD HH:MM'），不依賴 Intl 時區資料 */
function taipeiLabel(ms) {
  var d = new Date(ms + 8 * 3600 * 1000);
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) +
    ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
}
function taipeiClock(ms) {
  var d = new Date(ms + 8 * 3600 * 1000);
  return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
}

/* 東財 klines 每筆："時間,開,收,高,低,量,額,振幅%,漲跌%,漲跌額,換手率"
   注意順序是開、收、高、低。回傳 { bars, name }；data 為 null 丟 {code:'nodata'}。 */
function parseEastKlines(json) {
  var d = json && json.data;
  if (!d) { var e = new Error('來源回傳無此商品資料'); e.code = 'nodata'; throw e; }
  var rows = Array.isArray(d.klines) ? d.klines : [];
  var bars = [];
  rows.forEach(function (row) {
    var p = String(row).split(',');
    if (p.length < 6) return;
    var o = kNum(p[1]), c = kNum(p[2]), h = kNum(p[3]), l = kNum(p[4]), v = kNum(p[5]);
    if (o == null || c == null || h == null || l == null) return;
    if (o <= 0 || c <= 0 || h <= 0 || l <= 0) return;
    bars.push({ t: p[0], ts: null, o: o, h: Math.max(h, o, c), l: Math.min(l, o, c), c: c, v: (v != null && v > 0) ? v : null });
  });
  bars = dedupeBars(bars);
  return { bars: bars, name: d.name || null };
}

/* 鉅亨 charting/history：data.{t,o,h,l,c,v} 平行陣列，t 為 epoch 秒、由新到舊 */
function parseCnyesHistory(json) {
  var d = json && json.data;
  if (!d || !Array.isArray(d.t)) {
    var e = new Error((json && json.message) || '鉅亨回傳格式異常'); e.code = 'nodata'; throw e;
  }
  var bars = [];
  for (var i = 0; i < d.t.length; i++) {
    var ts = kNum(d.t[i]);
    var o = kNum(d.o && d.o[i]), h = kNum(d.h && d.h[i]),
        l = kNum(d.l && d.l[i]), c = kNum(d.c && d.c[i]), v = kNum(d.v && d.v[i]);
    if (ts == null || o == null || h == null || l == null || c == null) continue;
    if (o <= 0 || c <= 0 || h <= 0 || l <= 0) continue;
    bars.push({ t: taipeiLabel(ts * 1000), ts: ts * 1000, o: o,
      h: Math.max(h, o, c), l: Math.min(l, o, c), c: c, v: (v != null && v >= 0) ? v : null });
  }
  bars.sort(function (a, b) { return a.ts - b.ts; });
  return { bars: dedupeBars(bars) };
}

function dedupeBars(bars) {
  var out = [], seen = {};
  /* 由舊到新掃，同時間保留最後一筆（較新修正值） */
  for (var i = bars.length - 1; i >= 0; i--) {
    var key = bars[i].ts != null ? 'ts' + bars[i].ts : 't' + bars[i].t;
    if (seen[key]) continue;
    seen[key] = 1;
    out.push(bars[i]);
  }
  out.reverse();
  return out;
}

/* 1 分 K 聚合成 N 分 K（時鐘對齊分桶；僅用於鉅亨本時段資料） */
function aggregateBars(bars, minutes) {
  if (!minutes || minutes <= 1) return bars.slice();
  var span = minutes * 60 * 1000, out = [], cur = null, curKey = null;
  bars.forEach(function (b) {
    if (b.ts == null) return;
    var key = Math.floor(b.ts / span);
    if (!cur || key !== curKey) {
      curKey = key;
      cur = { t: taipeiLabel(key * span), ts: key * span, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
      out.push(cur);
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v = (cur.v == null && b.v == null) ? null : (cur.v || 0) + (b.v || 0);
    }
  });
  return out;
}

/* 簡單移動平均（收盤價）；不足 n 根處為 null */
function computeMA(bars, n) {
  var out = new Array(bars.length), sum = 0;
  for (var i = 0; i < bars.length; i++) {
    sum += bars[i].c;
    if (i >= n) sum -= bars[i - n].c;
    out[i] = i >= n - 1 ? sum / n : null;
  }
  return out;
}

/* 均線自選：MA5/10/20/60季/120半年/240年，選擇存 localStorage（新 key） */
var KLINE_MA_DEFS = [
  { n: 5,   label: 'MA5',        color: '#f0b90b' },
  { n: 10,  label: 'MA10',       color: '#4cc2ff' },
  { n: 20,  label: 'MA20',       color: '#b388ff' },
  { n: 60,  label: 'MA60 季線',  color: '#2ebd85' },
  { n: 120, label: 'MA120 半年線', color: '#ff8a5c' },
  { n: 240, label: 'MA240 年線', color: '#f6465d' }
];
var KLINE_MA_KEY = 'tw-market-dashboard-ma-v1';
var klineMaSelected = null;
function loadMaSelected() {
  if (klineMaSelected) return klineMaSelected;
  var def = [5, 10, 20];
  try {
    var raw = (typeof localStorage !== 'undefined') && localStorage.getItem(KLINE_MA_KEY);
    if (raw) {
      var arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        var valid = arr.filter(function (n) {
          return KLINE_MA_DEFS.some(function (d) { return d.n === n; });
        });
        klineMaSelected = valid;
        return klineMaSelected;
      }
    }
  } catch (e) {}
  klineMaSelected = def.slice();
  return klineMaSelected;
}
function saveMaSelected() {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(KLINE_MA_KEY, JSON.stringify(klineMaSelected || []));
    }
  } catch (e) {}
}
function toggleMa(n) {
  var sel = loadMaSelected().slice();
  var i = sel.indexOf(n);
  if (i >= 0) sel.splice(i, 1); else sel.push(n);
  sel.sort(function (a, b) { return a - b; });
  klineMaSelected = sel;
  saveMaSelected();
  return sel;
}
function selectedMaSeries(bars) {
  var sel = loadMaSelected();
  return KLINE_MA_DEFS.filter(function (d) { return sel.indexOf(d.n) >= 0; })
    .map(function (d) {
      return { n: d.n, label: d.label, color: d.color, values: computeMA(bars, d.n),
               enough: bars.length >= d.n };
    });
}

function buildEastKlineUrl(node, secid, period) {
  return 'https://' + node + '.push2his.eastmoney.com/api/qt/stock/kline/get' +
    '?secid=' + encodeURIComponent(secid) + '&ut=' + EAST_UT +
    '&fields1=f1,f2,f3,f4,f5,f6' +
    '&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61' +
    '&klt=' + period.klt + '&fqt=0&end=20500101&lmt=' + period.lmt;
}
function buildCnyesUrl(symbol) {
  var now = Math.floor(Date.now() / 1000);
  return 'https://ws.api.cnyes.com/ws/api/v1/charting/history?resolution=1&symbol=' +
    encodeURIComponent(symbol) + '&from=' + (now - 86400) + '&to=' + now;
}

function fmtPrice2(v) {
  if (v == null || !isFinite(v)) return '—';
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtAxisPrice(v) {
  if (v == null || !isFinite(v)) return '—';
  var d = Math.abs(v) >= 1000 ? 0 : (Math.abs(v) >= 100 ? 1 : 2);
  return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtCompact(v) {
  if (v == null || !isFinite(v)) return '—';
  if (Math.abs(v) >= 1e8) return (v / 1e8).toFixed(2) + '億';
  if (Math.abs(v) >= 1e4) return (v / 1e4).toFixed(1) + '萬';
  return String(Math.round(v));
}
/* K 棒時間 -> 軸標籤（依週期縮短） */
function axisTimeLabel(bar, periodId) {
  var t = String(bar.t || '');
  if (periodId === '1M') return t.slice(0, 7).replace('-', '/');
  if (periodId === '1d' || periodId === '1w') return t.slice(5, 10).replace('-', '/');
  /* 分 K：'YYYY-MM-DD HH:MM' -> 'HH:MM'（跨日由讀數列顯示完整時間） */
  return t.length >= 16 ? t.slice(11, 16) : t;
}

/* ================= 抓取（快取 + 限流） ================= */
var klineCache = {};   /* key -> { at, result } */
var klineNodeIdx = Math.floor(Math.random() * EAST_HIS_NODES.length);

function fetchJsonTimeout(url, timeoutMs) {
  var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs) : null;
  return fetch(url, ctrl ? { signal: ctrl.signal, cache: 'no-store' } : { cache: 'no-store' })
    .then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .catch(function (err) {
      if (timer) clearTimeout(timer);
      if (err && err.name === 'AbortError') throw new Error('逾時 ' + Math.round(timeoutMs / 1000) + ' 秒');
      throw err;
    });
}

function fetchEastKline(secid, period) {
  var start = klineNodeIdx;
  klineNodeIdx = (klineNodeIdx + 1) % EAST_HIS_NODES.length;
  function attempt(offset) {
    var node = EAST_HIS_NODES[(start + offset) % EAST_HIS_NODES.length];
    return fetchJsonTimeout(buildEastKlineUrl(node, secid, period), KLINE_TIMEOUT_MS)
      .then(function (json) {
        var parsed = parseEastKlines(json); /* data null 會丟 nodata，不換節點重試 */
        if (!parsed.bars.length) {
          var e = new Error('此週期無 K 線資料'); e.code = 'empty';
          throw e;
        }
        return { bars: parsed.bars, sourceName: '東方財富', node: node, fetchedAt: Date.now() };
      })
      .catch(function (err) {
        if (err.code === 'nodata') throw err;
        /* 空陣列最多換一個節點確認，其餘錯誤最多 4 個節點 */
        var limit = err.code === 'empty' ? Math.min(2, KLINE_MAX_ATTEMPTS) : KLINE_MAX_ATTEMPTS;
        if (offset + 1 < limit) {
          /* 換節點前稍等，降低觸發東財限流（連線被重置）的機率 */
          return new Promise(function (resolve) { setTimeout(resolve, 350); })
            .then(function () { return attempt(offset + 1); });
        }
        throw err;
      });
  }
  return attempt(0);
}

function fetchCnyes1m(symbol) {
  return fetchJsonTimeout(buildCnyesUrl(symbol), KLINE_TIMEOUT_MS).then(function (json) {
    var parsed = parseCnyesHistory(json);
    if (!parsed.bars.length) {
      var e = new Error('鉅亨本時段尚無 1 分 K 資料'); e.code = 'empty'; throw e;
    }
    return { bars: parsed.bars, sourceName: '鉅亨', fetchedAt: Date.now() };
  });
}

/* 取得某指數某週期 K 棒（快取命中不發請求）；回傳 Promise<result>，
   result = { bars, sourceText, fetchedAt, fromCache }；無來源/無資料丟 {code:'nosource'|'empty'|'nodata'} */
function loadKline(indexId, meta, period, force) {
  var src = KLINE_SOURCES[indexId] || {};
  var secid = (meta && meta.eastmoney) || src.eastmoney || null;
  var cnyesSymbol = (meta && meta.cnyesSymbol) || src.cnyesSymbol || null;
  /* 台股個股：分K走鉅亨即時（本時段聚合），日/週/月走東財 178 代碼（最新根日期以狀態列標示） */
  if (meta && meta.stock) {
    if (period.intraday) secid = null; else cnyesSymbol = null;
  }
  var ttl = period.intraday ? CACHE_TTL_INTRADAY_MS : CACHE_TTL_DAILY_MS;

  if (secid) {
    var key = indexId + '|' + period.id + '|' + secid;
    var hit = klineCache[key];
    if (!force && hit && Date.now() - hit.at < ttl) {
      return Promise.resolve(withCacheFlag(hit.result, true));
    }
    return fetchEastKline(secid, period).then(function (r) {
      var result = { bars: r.bars, fetchedAt: r.fetchedAt,
        sourceText: '東方財富 push2his（節點 ' + r.node + '）' };
      klineCache[key] = { at: Date.now(), result: result };
      return withCacheFlag(result, false);
    });
  }
  if (cnyesSymbol) {
    if (!period.intraday) {
      var e1 = new Error('此商品日/週/月 K 無可用直連來源（鉅亨僅提供本交易時段分 K），不顯示假圖。');
      e1.code = 'nosource';
      return Promise.reject(e1);
    }
    var ckey = indexId + '|cnyes1m|' + cnyesSymbol;
    var chit = klineCache[ckey];
    var rawPromise = (!force && chit && Date.now() - chit.at < CACHE_TTL_CNYES_MS)
      ? Promise.resolve({ raw: chit.result, fromCache: true })
      : fetchCnyes1m(cnyesSymbol).then(function (r) {
          klineCache[ckey] = { at: Date.now(), result: r };
          return { raw: r, fromCache: false };
        });
    return rawPromise.then(function (x) {
      var minutes = period.klt;
      var bars = minutes <= 1 ? x.raw.bars : aggregateBars(x.raw.bars, minutes);
      if (!bars.length) { var e = new Error('本時段資料不足以組成此週期'); e.code = 'empty'; throw e; }
      return { bars: bars, fetchedAt: x.raw.fetchedAt, fromCache: x.fromCache,
        sourceText: minutes <= 1
          ? '鉅亨本交易時段 1 分 K（僅本時段，非完整歷史）'
          : '鉅亨本交易時段 1 分 K 本機聚合 ' + minutes + ' 分（僅本時段，非完整歷史）' };
    });
  }
  var e2 = new Error(src.noSourceNote || '此指數目前無可用 K 線直連來源，不顯示假圖。');
  e2.code = 'nosource';
  return Promise.reject(e2);
}
function withCacheFlag(result, fromCache) {
  return { bars: result.bars, fetchedAt: result.fetchedAt,
           sourceText: result.sourceText, fromCache: fromCache };
}

/* ================= 彈窗 UI ================= */
var ui = null; /* { overlay, title, quote, periods, readout, canvas, state, status, closeBtn } */
var view = { indexId: null, meta: null, period: KLINE_PERIODS[5], bars: [], result: null,
             hoverIdx: -1, token: 0, open: false, zoomStart: 0, zoomEnd: 0 };
var KLINE_MIN_VISIBLE = 20;
var KLINE_DEFAULT_VISIBLE = 120;
function visibleRange() {
  var n = view.bars.length;
  if (!n) return { start: 0, end: 0, count: 0 };
  var start = Math.max(0, Math.min(view.zoomStart, n - 1));
  var end = Math.max(start + 1, Math.min(view.zoomEnd || n, n));
  return { start: start, end: end, count: end - start };
}
function resetZoom() {
  var n = view.bars.length;
  view.zoomEnd = n;
  view.zoomStart = Math.max(0, n - KLINE_DEFAULT_VISIBLE);
  updateZoomLabel();
}
function setZoom(start, end) {
  var n = view.bars.length;
  if (!n) return;
  var minCount = Math.min(KLINE_MIN_VISIBLE, n);
  var count = Math.max(minCount, Math.min(n, Math.round(end - start)));
  start = Math.round(start);
  if (start < 0) start = 0;
  if (start + count > n) start = n - count;
  view.zoomStart = start;
  view.zoomEnd = start + count;
  if (view.hoverIdx >= 0 && (view.hoverIdx < start || view.hoverIdx >= start + count)) view.hoverIdx = -1;
  updateZoomLabel();
  draw(); renderReadout();
}
function zoomBy(factor, centerRatio) {
  var r = visibleRange();
  if (!r.count) return;
  var ratio = (centerRatio == null ? 0.5 : Math.max(0, Math.min(1, centerRatio)));
  var center = r.start + r.count * ratio;
  var newCount = r.count * factor;
  setZoom(center - newCount * ratio, center + newCount * (1 - ratio));
}
function panByBars(delta) {
  var r = visibleRange();
  if (!r.count) return;
  setZoom(r.start + delta, r.end + delta);
}
function updateZoomLabel() {
  if (!ui || !ui.zoomLabel) return;
  var r = visibleRange();
  ui.zoomLabel.textContent = r.count
    ? '顯示 ' + r.count + ' / ' + view.bars.length + ' 根'
    : '';
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function renderMaBar() {
  if (!ui || !ui.maBar) return;
  var sel = loadMaSelected();
  var note = view.period && view.period.intraday ? '均線以 K 棒根數計' : '均線（日K為5日到年線）';
  ui.maBar.innerHTML = '<span class="kline-ma-note">' + note + '</span>' +
    KLINE_MA_DEFS.map(function (d) {
      var on = sel.indexOf(d.n) >= 0;
      var enough = !view.bars.length || view.bars.length >= d.n;
      return '<button type="button" class="kline-ma-btn' + (on ? ' is-on' : '') +
        '" data-ma="' + d.n + '" aria-pressed="' + on + '" title="' +
        (enough ? '' : '資料不足 ' + d.n + ' 根') + '">' +
        '<span class="kline-ma-dot" style="background:' + d.color + '"></span>' +
        d.label + (on && !enough && view.bars.length ? '（資料不足）' : '') + '</button>';
    }).join('');
}

function buildUi() {
  if (ui) return ui;
  var overlay = document.createElement('div');
  overlay.className = 'kline-overlay';
  overlay.hidden = true;
  overlay.innerHTML =
    '<div class="kline-modal" role="dialog" aria-modal="true" aria-labelledby="klineTitle">' +
      '<div class="kline-head"><div>' +
        '<div class="kline-title" id="klineTitle">指數 K 線</div>' +
        '<div class="kline-quote" id="klineQuote"></div>' +
      '</div>' +
      '<button type="button" class="kline-close" id="klineCloseBtn" aria-label="關閉 K 線">關閉 ×</button></div>' +
      '<div class="kline-periods" id="klinePeriods" role="group" aria-label="K 線週期"></div>' +
      '<div class="kline-zoombar">' +
        '<button type="button" class="kline-zoom-btn" id="klineZoomOut" aria-label="縮小 K 線">－ 縮小</button>' +
        '<button type="button" class="kline-zoom-btn" id="klineZoomIn" aria-label="放大 K 線">＋ 放大</button>' +
        '<button type="button" class="kline-zoom-btn" id="klineZoomReset">重置</button>' +
        '<span class="kline-zoom-label" id="klineZoomLabel"></span>' +
        '<span class="kline-zoom-hint">滾輪／雙指縮放・拖曳平移・點按看 OHLC</span>' +
      '</div>' +
      '<div class="kline-mabar" id="klineMaBar" role="group" aria-label="均線選擇"></div>' +
      '<div class="kline-readout" id="klineReadout" aria-live="off"></div>' +
      '<div class="kline-chart-wrap">' +
        '<canvas class="kline-canvas" id="klineCanvas" role="img" aria-label="K 線圖"></canvas>' +
        '<div class="kline-state" id="klineState" hidden></div>' +
      '</div>' +
      '<div class="kline-status" id="klineStatus"></div>' +
    '</div>';
  document.body.appendChild(overlay);
  ui = {
    overlay: overlay,
    title: overlay.querySelector('#klineTitle'),
    quote: overlay.querySelector('#klineQuote'),
    periods: overlay.querySelector('#klinePeriods'),
    readout: overlay.querySelector('#klineReadout'),
    canvas: overlay.querySelector('#klineCanvas'),
    state: overlay.querySelector('#klineState'),
    status: overlay.querySelector('#klineStatus'),
    closeBtn: overlay.querySelector('#klineCloseBtn'),
    zoomLabel: overlay.querySelector('#klineZoomLabel'),
    maBar: overlay.querySelector('#klineMaBar')
  };
  renderMaBar();
  ui.maBar.addEventListener('click', function (ev) {
    var btn = ev.target.closest ? ev.target.closest('[data-ma]') : null;
    if (!btn) return;
    toggleMa(Number(btn.getAttribute('data-ma')));
    renderMaBar();
    if (view.bars.length) { draw(); renderReadout(); }
  });
  overlay.querySelector('#klineZoomIn').addEventListener('click', function () { zoomBy(0.6, 0.5); });
  overlay.querySelector('#klineZoomOut').addEventListener('click', function () { zoomBy(1.7, 0.5); });
  overlay.querySelector('#klineZoomReset').addEventListener('click', function () {
    resetZoom(); draw(); renderReadout();
  });
  ui.periods.innerHTML = KLINE_PERIODS.map(function (p) {
    return '<button type="button" class="kline-period-btn" data-period="' + p.id +
      '" aria-pressed="false">' + p.label + '</button>';
  }).join('');
  ui.periods.addEventListener('click', function (ev) {
    var btn = ev.target.closest ? ev.target.closest('[data-period]') : null;
    if (!btn) return;
    var p = KLINE_PERIODS.filter(function (x) { return x.id === btn.getAttribute('data-period'); })[0];
    if (p && p.id !== view.period.id) { view.period = p; refresh(false); }
  });
  ui.closeBtn.addEventListener('click', closeIndexKline);
  overlay.addEventListener('mousedown', function (ev) {
    if (ev.target === overlay) closeIndexKline();
  });
  document.addEventListener('keydown', function (ev) {
    if (view.open && (ev.key === 'Escape' || ev.key === 'Esc')) closeIndexKline();
  });
  window.addEventListener('resize', function () { if (view.open && view.bars.length) draw(); });
  bindInteractions(ui.canvas);
  return ui;
}

function bindInteractions(canvas) {
  var pointers = {};
  var drag = null;   /* {x, start, end, moved} */
  var pinch = null;  /* {dist, start, end, centerRatio} */
  function posX(clientX) {
    var rect = canvas.getBoundingClientRect();
    return clientX - rect.left;
  }
  function ratioAt(x) {
    var g = geometry(), r = visibleRange();
    var lay = klineLayout(g, Math.max(1, r.count));
    return Math.max(0, Math.min(1, (x - lay.offsetX) / Math.max(1, lay.usedW)));
  }
  function hoverAt(x) {
    if (!view.bars.length) return;
    var idx = indexAtX(x);
    if (idx !== view.hoverIdx) { view.hoverIdx = idx; draw(); renderReadout(); }
  }
  canvas.addEventListener('wheel', function (ev) {
    if (!view.bars.length) return;
    ev.preventDefault();
    var factor = ev.deltaY < 0 ? 0.8 : 1.25;
    zoomBy(factor, ratioAt(posX(ev.clientX)));
  }, { passive: false });
  canvas.addEventListener('pointerdown', function (ev) {
    if (!view.bars.length) return;
    pointers[ev.pointerId] = { x: ev.clientX, y: ev.clientY };
    if (canvas.setPointerCapture) {
      try { canvas.setPointerCapture(ev.pointerId); } catch (e) {}
    }
    var ids = Object.keys(pointers);
    if (ids.length === 2) {
      var a = pointers[ids[0]], b = pointers[ids[1]];
      var r = visibleRange();
      pinch = {
        dist: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)),
        start: r.start, end: r.end,
        centerRatio: ratioAt(posX((a.x + b.x) / 2))
      };
      drag = null;
    } else if (ids.length === 1) {
      var r2 = visibleRange();
      drag = { x: ev.clientX, start: r2.start, end: r2.end, moved: false };
      hoverAt(posX(ev.clientX));
    }
    if (ev.cancelable) ev.preventDefault();
  });
  canvas.addEventListener('pointermove', function (ev) {
    if (!view.bars.length) return;
    if (pointers[ev.pointerId]) {
      pointers[ev.pointerId] = { x: ev.clientX, y: ev.clientY };
    }
    var ids = Object.keys(pointers);
    if (pinch && ids.length >= 2) {
      var a = pointers[ids[0]], b = pointers[ids[1]];
      var dist = Math.max(10, Math.hypot(a.x - b.x, a.y - b.y));
      var count = (pinch.end - pinch.start) * pinch.dist / dist;
      var center = pinch.start + (pinch.end - pinch.start) * pinch.centerRatio;
      setZoom(center - count * pinch.centerRatio, center + count * (1 - pinch.centerRatio));
      if (ev.cancelable) ev.preventDefault();
      return;
    }
    if (drag && pointers[ev.pointerId]) {
      var g = geometry();
      var count2 = drag.end - drag.start;
      var deltaBars = -(ev.clientX - drag.x) / klineLayout(g, count2).step;
      if (Math.abs(ev.clientX - drag.x) > 3) drag.moved = true;
      if (drag.moved) setZoom(drag.start + deltaBars, drag.end + deltaBars);
      if (ev.cancelable) ev.preventDefault();
      return;
    }
    if (ev.pointerType === 'mouse') hoverAt(posX(ev.clientX));
  });
  function endPointer(ev) {
    var wasDrag = drag && drag.moved;
    delete pointers[ev.pointerId];
    if (Object.keys(pointers).length < 2) pinch = null;
    if (!Object.keys(pointers).length) {
      if (!wasDrag && view.bars.length) hoverAt(posX(ev.clientX));
      drag = null;
    }
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('mouseleave', function () {
    if (!Object.keys(pointers).length) {
      view.hoverIdx = -1; draw(); renderReadout();
    }
  });
  canvas.addEventListener('dblclick', function (ev) {
    zoomBy(0.5, ratioAt(posX(ev.clientX)));
  });
}

/* 繪圖幾何（draw 與 indexAtX 共用） */
function geometry() {
  var canvas = ui.canvas;
  var w = canvas.clientWidth || 320, h = canvas.clientHeight || 320;
  var axisW = w < 420 ? 46 : 56;
  var vr = visibleRange();
  var hasVol = view.bars.slice(vr.start, vr.end).some(function (b) { return b.v != null && b.v > 0; });
  var padL = 6, padT = 8, timeH = 20;
  var plotW = Math.max(40, w - padL - axisW);
  var availH = h - padT - timeH;
  var volH = hasVol ? Math.max(36, Math.round(availH * 0.18)) : 0;
  var gap = hasVol ? 8 : 0;
  var priceH = availH - volH - gap;
  return { w: w, h: h, padL: padL, padT: padT, plotW: plotW, priceH: priceH,
           volTop: padT + priceH + gap, volH: volH, hasVol: hasVol, axisW: axisW };
}
/* K 棒版面：間距 step 有上限，根數少時不拉滿寬、靠右顯示；
   棒寬固定為 step 的 65%，間隙比例一致（修 13 根被拉滿、間隔過大） */
var KLINE_MAX_STEP = 44;
function klineLayout(g, count) {
  var step = count > 0 ? Math.min(g.plotW / count, KLINE_MAX_STEP) : KLINE_MAX_STEP;
  var usedW = step * count;
  var offsetX = g.padL + Math.max(0, g.plotW - usedW); /* 靠右，左側留白 */
  return { step: step, bodyW: Math.max(1, step * 0.65), offsetX: offsetX, usedW: usedW };
}
function indexAtX(x) {
  var g = geometry(), r = visibleRange();
  if (!r.count) return -1;
  var lay = klineLayout(g, r.count);
  var idx = r.start + Math.floor((x - lay.offsetX) / lay.step);
  return Math.max(r.start, Math.min(r.end - 1, idx));
}

function cssVar(name, fallback) {
  try {
    var v = getComputedStyle(document.documentElement).getPropertyValue(name);
    return (v && v.trim()) || fallback;
  } catch (e) { return fallback; }
}

function draw() {
  var bars = view.bars;
  if (!bars.length || !ui) return;
  var canvas = ui.canvas, ctx = canvas.getContext('2d');
  var dpr = window.devicePixelRatio || 1;
  var g = geometry();
  if (canvas.width !== Math.round(g.w * dpr) || canvas.height !== Math.round(g.h * dpr)) {
    canvas.width = Math.round(g.w * dpr);
    canvas.height = Math.round(g.h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, g.w, g.h);

  var up = cssVar('--up', '#f6465d'), down = cssVar('--down', '#2ebd85');
  var muted = cssVar('--muted', '#8b94a3'), faint = cssVar('--faint', '#5d6675');
  var grid = cssVar('--border-soft', '#1b212c');

  var maSeries = selectedMaSeries(bars);
  var vr = visibleRange();
  var vis = bars.slice(vr.start, vr.end);
  var hi = -Infinity, lo = Infinity, vmax = 0;
  vis.forEach(function (b, vi) {
    var i = vr.start + vi;
    hi = Math.max(hi, b.h); lo = Math.min(lo, b.l);
    maSeries.forEach(function (ms) {
      var m = ms.values[i];
      if (m != null) { hi = Math.max(hi, m); lo = Math.min(lo, m); }
    });
    if (b.v != null) vmax = Math.max(vmax, b.v);
  });
  if (!(hi > lo)) { hi += 1; lo -= 1; }
  var pad = (hi - lo) * 0.06; hi += pad; lo -= pad;
  function y(price) { return g.padT + (hi - price) / (hi - lo) * g.priceH; }
  var n = vis.length;
  var lay = klineLayout(g, n);
  var step = lay.step, bodyW = lay.bodyW;
  function cx(i) { return lay.offsetX + step * (i + 0.5); }

  /* 格線 + 右軸價格 */
  ctx.font = '11px -apple-system,"PingFang TC","Microsoft JhengHei",sans-serif';
  ctx.textBaseline = 'middle';
  for (var gi = 0; gi <= 4; gi++) {
    var price = lo + (hi - lo) * gi / 4, gy = y(price);
    ctx.strokeStyle = grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(g.padL, gy); ctx.lineTo(g.padL + g.plotW, gy); ctx.stroke();
    ctx.fillStyle = muted; ctx.textAlign = 'left';
    ctx.fillText(fmtAxisPrice(price), g.padL + g.plotW + 5, gy);
  }

  /* 成交量 */
  if (g.hasVol && vmax > 0) {
    vis.forEach(function (b, i) {
      if (b.v == null || b.v <= 0) return;
      var vh = b.v / vmax * g.volH;
      ctx.fillStyle = b.c >= b.o ? up : down;
      ctx.globalAlpha = 0.55;
      ctx.fillRect(cx(i) - bodyW / 2, g.volTop + g.volH - vh, bodyW, vh);
      ctx.globalAlpha = 1;
    });
    ctx.fillStyle = faint; ctx.textAlign = 'left';
    ctx.fillText('量（來源原始單位）最大 ' + fmtCompact(vmax), g.padL + 2, g.volTop + 7);
  }

  /* K 棒：紅漲綠跌 */
  vis.forEach(function (b, i) {
    var color = b.c >= b.o ? up : down;
    ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(cx(i), y(b.h)); ctx.lineTo(cx(i), y(b.l)); ctx.stroke();
    var top = y(Math.max(b.o, b.c)), bot = y(Math.min(b.o, b.c));
    ctx.fillRect(cx(i) - bodyW / 2, top, bodyW, Math.max(1, bot - top));
  });

  /* MA 線（使用者自選，資料夠才畫該段） */
  maSeries.forEach(function (ms) {
    var ma = ms.values;
    ctx.strokeStyle = ms.color; ctx.lineWidth = 1.2; ctx.beginPath();
    var started = false;
    for (var mi = vr.start; mi < vr.end; mi++) {
      var m = ma[mi];
      if (m == null) continue;
      if (!started) { ctx.moveTo(cx(mi - vr.start), y(m)); started = true; }
      else ctx.lineTo(cx(mi - vr.start), y(m));
    }
    if (started) ctx.stroke();
  });

  /* 最新價虛線 + 右軸標籤 */
  var last = vis[n - 1], lastY = y(last.c);
  ctx.strokeStyle = last.c >= last.o ? up : down;
  ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(g.padL, lastY); ctx.lineTo(g.padL + g.plotW, lastY); ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = last.c >= last.o ? up : down;
  var tagW = g.axisW - 2;
  ctx.fillRect(g.padL + g.plotW + 1, lastY - 8, tagW, 16);
  ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center';
  ctx.fillText(fmtAxisPrice(last.c), g.padL + g.plotW + 1 + tagW / 2, lastY);

  /* 時間軸（約 5 個標籤） */
  ctx.fillStyle = faint;
  var ticks = Math.min(5, n);
  for (var ti = 0; ti < ticks; ti++) {
    var idx = ticks === 1 ? 0 : Math.round(ti * (n - 1) / (ticks - 1));
    var label = axisTimeLabel(vis[idx], view.period.id);
    var tx = Math.max(lay.offsetX + 18, Math.min(g.padL + g.plotW - 18, cx(idx)));
    ctx.textAlign = 'center';
    ctx.fillText(label, tx, g.h - 10);
  }

  /* 十字游標 */
  var hiIdx = view.hoverIdx;
  if (hiIdx >= vr.start && hiIdx < vr.end) {
    var hb = bars[hiIdx], hx = cx(hiIdx - vr.start), hy = y(hb.c);
    ctx.strokeStyle = muted; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(hx, g.padT); ctx.lineTo(hx, g.padT + g.priceH + (g.hasVol ? g.volH + 8 : 0)); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(g.padL, hy); ctx.lineTo(g.padL + g.plotW, hy); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = hb.c >= hb.o ? up : down;
    ctx.beginPath(); ctx.arc(hx, hy, 3, 0, Math.PI * 2); ctx.fill();
  }
  canvas.setAttribute('aria-label',
    (view.meta && view.meta.label || view.indexId) + ' ' + view.period.label +
    ' K 線，顯示 ' + n + ' / ' + bars.length + ' 根，最新顯示 ' + last.t + ' 收 ' + fmtPrice2(last.c));
}

function renderReadout() {
  var bars = view.bars;
  if (!bars.length) { ui.readout.innerHTML = ''; return; }
  var i = view.hoverIdx >= 0 ? view.hoverIdx : bars.length - 1;
  var b = bars[i];
  var prevC = i > 0 ? bars[i - 1].c : b.o;
  var chg = b.c - prevC, pct = prevC ? chg / prevC * 100 : null;
  var cls = chg > 0 ? 'kline-up' : (chg < 0 ? 'kline-down' : '');
  var maSeries = selectedMaSeries(bars);
  var html = '<span><b>' + escHtml(b.t) + '</b></span>' +
    '<span>開 <b>' + fmtPrice2(b.o) + '</b></span>' +
    '<span>高 <b>' + fmtPrice2(b.h) + '</b></span>' +
    '<span>低 <b>' + fmtPrice2(b.l) + '</b></span>' +
    '<span>收 <b class="' + cls + '">' + fmtPrice2(b.c) + '</b></span>' +
    '<span class="' + cls + '">' + (chg > 0 ? '+' : '') + fmtPrice2(chg) +
      (pct == null ? '' : '（' + (pct > 0 ? '+' : '') + pct.toFixed(2) + '%）') + '</span>';
  if (b.v != null) html += '<span>量 <b>' + fmtCompact(b.v) + '</b></span>';
  maSeries.forEach(function (ms) {
    var v = ms.values[i];
    html += '<span style="color:' + ms.color + '">' + ms.label + ' ' +
      (v != null ? fmtPrice2(v) : '資料不足') + '</span>';
  });
  ui.readout.innerHTML = html;
}

function renderQuote() {
  var meta = view.meta || {}, src = KLINE_SOURCES[view.indexId] || {};
  ui.title.textContent = meta.label || src.label || view.indexId || '指數 K 線';
  var parts = [];
  if (meta.price != null && isFinite(meta.price)) {
    var cls = '';
    var chgText = '';
    if (meta.prev != null && meta.prev > 0) {
      var chg = meta.price - meta.prev;
      var pct = meta.changePct != null ? meta.changePct : chg / meta.prev * 100;
      cls = chg > 0 ? 'kline-up' : (chg < 0 ? 'kline-down' : '');
      chgText = ' ' + (chg > 0 ? '+' : '') + fmtPrice2(chg) +
        '（' + (pct > 0 ? '+' : '') + Number(pct).toFixed(2) + '%）';
    }
    parts.push('<span class="' + cls + '"><b>' + fmtPrice2(meta.price) + '</b>' + chgText + '</span>');
  }
  if (meta.time != null) {
    var ms = meta.time instanceof Date ? meta.time.getTime()
      : (typeof meta.time === 'number' ? meta.time : Date.parse(meta.time));
    if (isFinite(ms)) parts.push('報價時間（台北）' + taipeiLabel(ms));
  }
  if (meta.source) parts.push('卡片來源：' + escHtml(meta.source));
  ui.quote.innerHTML = parts.join('・');
}

function setPeriodButtons() {
  Array.prototype.forEach.call(ui.periods.querySelectorAll('[data-period]'), function (btn) {
    var active = btn.getAttribute('data-period') === view.period.id;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function showState(html, withRetry) {
  ui.canvas.hidden = true;
  ui.state.hidden = false;
  ui.state.innerHTML = '<div>' + html + '</div>' +
    (withRetry ? '<button type="button" class="kline-retry" id="klineRetryBtn">重新載入</button>' : '');
  var btn = ui.state.querySelector('#klineRetryBtn');
  if (btn) btn.addEventListener('click', function () { refresh(true); });
}
function showChart() {
  ui.state.hidden = true;
  ui.canvas.hidden = false;
}

function refresh(force) {
  setPeriodButtons();
  renderMaBar();
  renderQuote();
  var token = ++view.token;
  view.hoverIdx = -1;
  showState('載入 ' + view.period.label + ' K 線中…', false);
  ui.readout.innerHTML = '';
  ui.status.textContent = '';
  loadKline(view.indexId, view.meta, view.period, force).then(function (result) {
    if (token !== view.token || !view.open) return;
    view.bars = result.bars;
    view.result = result;
    resetZoom();
    renderMaBar();
    showChart();
    draw();
    renderReadout();
    var last = result.bars[result.bars.length - 1];
    ui.status.textContent = '來源：' + result.sourceText +
      '・共 ' + result.bars.length + ' 根' + view.period.label +
      '（預設顯示最近 ' + visibleRange().count + ' 根，可縮放平移）' +
      '・最新 K 棒時間（來源標示）' + last.t +
      '・抓取於台北 ' + taipeiClock(result.fetchedAt) +
      (result.fromCache ? '（快取，未重新抓取）' : '') +
      '・紅漲綠跌，均線可點選 MA5 到 MA240 年線，資料不足不畫。';
  }).catch(function (err) {
    if (token !== view.token || !view.open) return;
    view.bars = []; view.result = null; view.zoomStart = 0; view.zoomEnd = 0; updateZoomLabel();
    var noSource = err.code === 'nosource' || err.code === 'nodata' || err.code === 'empty';
    showState(escHtml(noSource ? err.message
      : 'K 線載入失敗：' + err.message + '（已換節點重試，仍失敗；不顯示假圖）'), !noSource || err.code === 'empty');
    ui.status.textContent = '來源狀態：' + (noSource ? '無可用資料' : '抓取失敗') +
      '・週期 ' + view.period.label + '・可切換其他週期或稍後重試。';
  });
}

function openIndexKline(indexId, meta) {
  buildUi();
  view.indexId = indexId;
  view.meta = meta || {};
  /* 預設日K；只有鉅亨分K來源者（台指期）預設 5 分，避免先撞無資料 */
  var srcDef = KLINE_SOURCES[indexId] || {};
  var hasEast = (meta && meta.eastmoney) || srcDef.eastmoney;
  view.period = hasEast ? KLINE_PERIODS[5] : KLINE_PERIODS[1];
  view.open = true;
  ui.overlay.hidden = false;
  refresh(false);
  if (ui.closeBtn.focus) ui.closeBtn.focus();
}
function openStockKline(code, meta) {
  buildUi();
  view.indexId = 'STOCK:' + code;
  view.meta = Object.assign({}, meta || {}, {
    stock: true,
    eastmoney: '178.' + code,
    cnyesSymbol: 'TWS:' + code + ':STOCK'
  });
  if (!view.meta.label) view.meta.label = code;
  view.period = KLINE_PERIODS[5]; /* 預設日K */
  view.open = true;
  ui.overlay.hidden = false;
  refresh(false);
  if (ui.closeBtn.focus) ui.closeBtn.focus();
}
function closeIndexKline() {
  if (!ui) return;
  view.open = false;
  view.token++; /* 取消進行中回應的渲染 */
  ui.overlay.hidden = true;
}

var IndexKline = {
  open: openIndexKline,
  openStock: openStockKline,
  close: closeIndexKline,
  PERIODS: KLINE_PERIODS,
  SOURCES: KLINE_SOURCES,
  _test: {
    parseEastKlines: parseEastKlines,
    parseCnyesHistory: parseCnyesHistory,
    aggregateBars: aggregateBars,
    computeMA: computeMA,
    buildEastKlineUrl: buildEastKlineUrl,
    buildCnyesUrl: buildCnyesUrl,
    axisTimeLabel: axisTimeLabel,
    klineLayout: klineLayout,
    toggleMa: toggleMa,
    loadMaSelected: loadMaSelected,
    selectedMaSeries: selectedMaSeries,
    MA_DEFS: KLINE_MA_DEFS,
    loadKline: loadKline,
    fmtCompact: fmtCompact,
    visibleRange: visibleRange,
    zoomBy: zoomBy,
    panByBars: panByBars,
    resetZoom: resetZoom,
    setViewBars: function (bars) { view.bars = bars; resetZoom(); },
    getView: function () { return view; }
  }
};

if (typeof window !== 'undefined') {
  window.IndexKline = IndexKline;
  window.openIndexKline = openIndexKline;
  window.openStockKline = openStockKline;
  window.closeIndexKline = closeIndexKline;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = IndexKline;
}


/* ===== AI 功能第二批模組（ai2.js 併入，v2026.12.28.6） ===== */
'use strict';
/* AI 功能第二批（3–12）自包含模組 ai2.js
 *
 * 整合方式（統籌整合時照做即可，不需改本檔）：
 *   1. index.html <head> 加：<link rel="stylesheet" href="ai2.css">
 *   2. index.html 想要的位置（建議 AI 面板之後、footer 之前）加容器：
 *        <section class="panel ai2-panel" aria-label="AI 功能第二批">
 *          <div class="panel-head"><h2>AI 功能第二批</h2>
 *          <span class="panel-note" id="ai2Note"></span></div>
 *          <div id="ai2Root"></div>
 *        </section>
 *   3. index.html 在 app.js 之後加：<script src="ai2.js"></script>
 *      本模組偵測到 #ai2Root 會自動 init；也可手動 window.AI2.init('ai2Root')。
 *   4. （可選）個股詳情彈窗塞入：在 renderModalInner 的 aiExplainHtml 之後加
 *        (window.AI2 ? window.AI2.detailHtml(code) : '')
 *      detailHtml = 深度報告摘要 + 技術指標 + 籌碼進階三段 HTML 字串。
 *
 * 資料取得（優先用 app.js 全域，拿不到自己抓，不依賴 app.js 改版）：
 *   - window.state.masterMap / history / quotes / watchlist（唯讀，不寫入）
 *   - 自己 fetch data/ai.json（法人/新聞/事件/籌碼 chips，每 5 分鐘重抓）
 *   - state 缺主檔/歷史時自己 fetch data/master.json、data/history.json
 *   - 台股報價缺漏時自己直連鉅亨（與 app.js 同端點，每批 200 檔）
 *   - 美股/宏觀直連 CNBC（CORS *，2026-12-28 帶 Origin 實測）；
 *     CNBC 失敗才試東方財富 ulist 備援（secid 對照見 EM_SECID，未經本機實測成功）
 *   - localStorage 只用新 key：tw-market-dashboard-us-watchlist-v1
 *     （既有 watchlist/alerts/portfolio key 完全不碰）
 *
 * 誠實原則：無資料明說無資料；估值河流只有 31 日價格 + 前瞻 EPS，
 * 標「前瞻本益比帶」不冒充多年歷史河流；法說無逐字稿不編摘要；
 * 回測/技術指標標 31 日樣本限制。本模組不提供投資建議。
 */
(function () {

  /* ================= 常數資料 ================= */

  /* 個股深度報告（我們模型，2026-12-22；數字來自研究員模型與報告） */
  var REPORTS = {
    '4991': {
      code: '4991', name: '環宇-KY', tp: 330, tpLabel: '目標價 330 元',
      tpNote: '2027E EPS 9.43 元 × 35 倍本益比',
      eps2027: 9.43, eps2028: 17.99, modelDate: '2026-12-22',
      thesis: [
        '200G PD 驗證完成，預估 2027Q2 大批量出貨；CW Laser 100mW 預估 2027Q3 小量、Q4 大量。',
        '2027E 營收約 49.7 億元、毛利率約 50.7%；2028E 營收約 76.3 億元、EPS 17.99 元（2028 年以 20 倍計約 360 元）。',
        '基板 2027 年已鎖定；但 PD 至 2027 年整年尚無確定訂單、僅客戶預測，200G 市佔低於 100G，是主要不確定性。'
      ],
      verify: ['2026Q4 指引：營收 3,000–3,400 萬美元、毛利率 46–50% 是否達成',
               '2027Q2 200G PD 是否如期大批量', '2027Q3 CW Laser 是否小量出貨', '基板供應是否順暢'],
      risks: ['訂單能見度低（客戶預測非確定訂單）', '費用含 RSA 酬勞成本持續認列', '股價波動大（曾單日跌停）']
    },
    '1569': {
      code: '1569', name: '濱川', tp: 107, tpLabel: '目標價 107 元',
      tpNote: '2027E EPS 6.30 元 × 17 倍本益比',
      eps2027: 6.30, eps2028: 6.80, modelDate: '2026-12-22',
      thesis: [
        'AI 水冷零組件放量轉型：2026 年 9–10 月單月自結淨利率逾 21%（未經查核），隱含毛利率約 30%，與舊季度約 7–8% 完全不同結構。',
        '2027E 營收約 64.7 億元（水冷約占 84%）、毛利率約 27.4%、EPS 6.30 元；2028E EPS 6.80 元。',
        '情境：Bear EPS 3.78 元（約 64 元）／ Bull EPS 8.05 元（約 137 元）。'
      ],
      verify: ['2026Q4 財報毛利率能否延續單月自結水準', '2027 年水冷出貨量與客戶集中度', '現金增資稀釋（增資後 TP 約 103 元）'],
      risks: ['單月自結未經查核', '毛利率持續性未驗證', '客戶集中與價格正常化']
    },
    '8033': {
      code: '8033', name: '雷虎', tp: 78, tpLabel: '機率加權約 78 元（樂觀情境 268 元）',
      tpNote: '樂觀 268 元 = 2027E EPS 7.66 元 × 35 倍（標案份額 15%＋2028 同額重複採購）；機率加權約 78 元',
      eps2027: 7.66, eps2027Note: '樂觀情境（份額 15%）；份額 10% 時 EPS 5.28 元、0% 時 0.52 元',
      eps2028: null, modelDate: '2026-12-22',
      thesis: [
        '獲利幾乎全繫於國防部 321.94 億元無人機標案份額：每增 5 個百分點份額，2027E EPS 約增 2.37 元。',
        '標案為一次性採購、約五個月認列；2028 年無重複採購時 EPS 回落至約 0.45 元，一次性利潤不能直接乘本益比。',
        '三版本估值：一次性約 23–25 元／機率加權約 78 元／樂觀（重複採購成立）268 元；市價隱含的重複採購機率曾高達約 65%。'
      ],
      verify: ['2027-01-15 國防部無人機標案開標結果與份額', '2028 年國防預算是否編列同額重複採購', '台銀共同供應契約約 1 億元訂單出貨（2027Q1–Q2）'],
      risks: ['尚未得標，15% 份額高於管理層瞄準的 10%', '重複採購僅公司主張、未經預算驗證', '本業 2026 前三季仍虧損']
    },
    '2455': {
      code: '2455', name: '全新', tp: null, tpLabel: '未定目標價（本益比敏感度：35 倍約 283 元／50 倍約 405 元）',
      tpNote: '分歧在市場給幾倍本益比，非獲利假設；前高 600 元約等於 74 倍 2027E EPS',
      eps2027: 8.09, eps2028: 9.79, modelDate: '2026-12-22',
      thesis: [
        '三條產品線（微電子射頻、光電子 PD、光電子發射端 CW／VCSEL）P×Q 推營收；2027E 營收約 59.3 億元、EPS 8.09 元，2028E 約 69.5 億元、EPS 9.79 元。',
        '2028 年成長放緩：微電子持平、ASP 持平、毛利率僅由 43.8% 升至 44.6%。',
        '法人共識 EPS 明顯高於我們模型（曾有報告估 2027E 11.39 元），差距在光電子放量速度，待財報驗證。'
      ],
      verify: ['光電子（PD／CW）放量速度與毛利率（法人估 2026Q4 毛利率 46.53%）', 'MOCVD 產能利用率', '微電子射頻需求是否持平'],
      risks: ['估值倍數分歧大（35–74 倍）', '光電子放量不如預期時 EPS 下修空間大']
    }
  };

  /* 主題成分股（研究員整理，2026-12-28；僅供熱度計算，成分不代表公司營收占比） */
  var THEMES = [
    { key: 'optical', name: '光通訊', codes: ['4991','3081','6442','4979','6426','2455','3234','6588','3363','3450','3163','4977','6451','6205'],
      note: 'PD／CW Laser／光模組與 CPO 相關' },
    { key: 'cooling', name: '水冷', codes: ['3324','3017','1569','7711','3653','2421','6230','8996','2308','2059','8210','2376','2382'],
      note: 'AI 伺服器液冷零組件、散熱與機殼' },
    { key: 'drone', name: '無人機', codes: ['8033','2634','2645','8222','3718','4916','4577','5222','6753','2354'],
      note: '無人載具、航太與軍工相關' },
    { key: 'qkd', name: 'QKD', codes: ['6442','3081','4979','6426','6588','3234','2412','2317','2313','3491'],
      note: '量子通訊潛在供應鏈；台廠 QKD 營收占比均未揭露／極低，股價主要由 AI 光通訊與低軌衛星本業驅動' },
    { key: 'leo', name: '低軌衛星', codes: ['3491','2313','6285','4906','3596','5388','3152','5222','4968','2412','2345'],
      note: '衛星通訊地面設備與零組件' }
  ];

  /* FOMC 2027（Fed 2026-11-12 修訂版 tentative schedule，官方新聞稿查證 2026-12-28）
     10/26–27 為貨幣政策策略會議，不公布利率決策；12 月會議取消、改 11/16–17。 */
  var FOMC_2027 = [
    { start: '2027-01-26', end: '2027-01-27', decision: true },
    { start: '2027-03-16', end: '2027-03-17', decision: true },
    { start: '2027-04-27', end: '2027-04-28', decision: true },
    { start: '2027-06-08', end: '2027-06-09', decision: true },
    { start: '2027-07-27', end: '2027-07-28', decision: true },
    { start: '2027-09-14', end: '2027-09-15', decision: true },
    { start: '2027-10-26', end: '2027-10-27', decision: false, note: '策略會議，不公布利率決策' },
    { start: '2027-11-16', end: '2027-11-17', decision: true }
  ];
  var FOMC_SOURCE = 'Federal Reserve 2026-11-12 修訂版 2027 FOMC 行事曆（tentative，決策於會議第二天公布，10 月策略會議除外）';
  var FOMC_URL = 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20261112a.htm';

  var US_DEFAULT = ['AXTI', 'NVDA', 'AVGO', 'MRVL', 'COHR'];
  var US_KEY = 'tw-market-dashboard-us-watchlist-v1';
  /* 美股隔夜對照台股族群（對照關係為研究員整理，非統計迴歸） */
  var US_TW_LINK = {
    AXTI: ['optical'], COHR: ['optical'], NVDA: ['cooling', 'optical'],
    AVGO: ['optical', 'cooling'], MRVL: ['optical']
  };
  var MACRO_DEFS = [
    { key: 'US10Y', symbol: 'US10Y', name: '美債 10 年殖利率', unit: '%', decimals: 3 },
    { key: 'DXY', symbol: '.DXY', name: '美元指數 DXY', unit: '', decimals: 2 },
    { key: 'VIX', symbol: '.VIX', name: 'VIX 恐慌指數', unit: '', decimals: 2 },
    { key: 'WTI', symbol: 'CLcv1', name: 'WTI 原油期貨', unit: ' 美元', decimals: 2 },
    { key: 'GOLD', symbol: 'GCcv1', name: '黃金期貨', unit: ' 美元', decimals: 1 }
  ];
  /* 東財備援 secid（CNBC 失敗時才試；2026-12-28 本機實測東財節點連線中斷，未驗證成功） */
  var EM_SECID = {
    AXTI: '105.AXTI', NVDA: '105.NVDA', AVGO: '105.AVGO', MRVL: '105.MRVL', COHR: '106.COHR',
    US10Y: '171.US10Y', '.DXY': '100.UDI', '.VIX': '100.VIX', CLcv1: '102.CL00Y', GCcv1: '101.GC00Y'
  };

  /* ================= 工具 ================= */
  function isNum(v) { return v != null && v !== '' && isFinite(Number(v)); }
  function toNum(v) { return isNum(v) ? Number(v) : null; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function fmt(v, d) {
    v = toNum(v); if (v == null) return '—';
    return v.toLocaleString('en-US', { minimumFractionDigits: d == null ? 2 : d, maximumFractionDigits: d == null ? 2 : d });
  }
  function fmtInt(v) { v = toNum(v); return v == null ? '—' : Math.round(v).toLocaleString('en-US'); }
  function fmtSignedInt(v) { v = toNum(v); return v == null ? '—' : (v > 0 ? '+' : '') + fmtInt(v); }
  function fmtPct(v, d) {
    v = toNum(v); if (v == null) return '—';
    return (v > 0 ? '+' : '') + v.toFixed(d == null ? 2 : d) + '%';
  }
  function dirCls(v) { v = toNum(v); return v == null || v === 0 ? 'ai2-flat' : (v > 0 ? 'ai2-up' : 'ai2-down'); }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function mean(arr) {
    var a = arr.filter(isNum).map(Number);
    return a.length ? a.reduce(function (x, y) { return x + y; }, 0) / a.length : null;
  }
  function median(arr) {
    var a = arr.filter(isNum).map(Number).sort(function (x, y) { return x - y; });
    if (!a.length) return null;
    var m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }
  function taipeiToday() {
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
    } catch (e) {
      var d = new Date();
      return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
    }
  }
  function fmtTimeTaipei(date) {
    if (!date || isNaN(date.getTime())) return '—';
    try {
      return new Intl.DateTimeFormat('zh-TW', {
        timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }).format(date);
    } catch (e) { return date.toISOString().slice(0, 16).replace('T', ' '); }
  }

  /* ================= 純計算：技術指標 ================= */
  function smaSeries(values, n) {
    var out = new Array(values.length).fill(null);
    var sum = 0;
    for (var i = 0; i < values.length; i++) {
      sum += values[i];
      if (i >= n) sum -= values[i - n];
      if (i >= n - 1) out[i] = sum / n;
    }
    return out;
  }
  function emaSeries(values, n) {
    var k = 2 / (n + 1), out = [], prev = null;
    for (var i = 0; i < values.length; i++) {
      prev = prev == null ? values[i] : values[i] * k + prev * (1 - k);
      out.push(prev);
    }
    return out;
  }
  function macdSeries(closes) {
    var e12 = emaSeries(closes, 12), e26 = emaSeries(closes, 26);
    var dif = closes.map(function (_, i) { return e12[i] - e26[i]; });
    var dea = emaSeries(dif, 9);
    var hist = dif.map(function (v, i) { return (v - dea[i]) * 2; });
    return { dif: dif, dea: dea, hist: hist };
  }
  function kdSeries(highs, lows, closes, n) {
    n = n || 9;
    var K = [], D = [], kPrev = 50, dPrev = 50;
    for (var i = 0; i < closes.length; i++) {
      var from = Math.max(0, i - n + 1);
      var hh = Math.max.apply(null, highs.slice(from, i + 1));
      var ll = Math.min.apply(null, lows.slice(from, i + 1));
      var rsv = hh > ll ? (closes[i] - ll) / (hh - ll) * 100 : 50;
      kPrev = kPrev * 2 / 3 + rsv / 3;
      dPrev = dPrev * 2 / 3 + kPrev / 3;
      K.push(kPrev); D.push(dPrev);
    }
    return { k: K, d: D };
  }
  function rsiSeries(closes, n) {
    n = n || 14;
    var out = new Array(closes.length).fill(null);
    if (closes.length <= n) return out;
    var gain = 0, loss = 0, i;
    for (i = 1; i <= n; i++) {
      var ch = closes[i] - closes[i - 1];
      if (ch > 0) gain += ch; else loss -= ch;
    }
    gain /= n; loss /= n;
    out[n] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    for (i = n + 1; i < closes.length; i++) {
      var c = closes[i] - closes[i - 1];
      gain = (gain * (n - 1) + Math.max(c, 0)) / n;
      loss = (loss * (n - 1) + Math.max(-c, 0)) / n;
      out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    }
    return out;
  }
  /* series: {dates:[], c:[], h:[], l:[], v:[]}（已去除 null 對齊） */
  function indicatorsFromSeries(series) {
    var c = series.c || [];
    var h = (series.h && series.h.length === c.length) ? series.h : c;
    var l = (series.l && series.l.length === c.length) ? series.l : c;
    var v = series.v || [];
    var n = c.length;
    if (!n) return null;
    var ma5 = smaSeries(c, 5), ma10 = smaSeries(c, 10), ma20 = smaSeries(c, 20);
    var macd = macdSeries(c), kd = kdSeries(h, l, c, 9), rsi = rsiSeries(c, 14);
    var last = n - 1;
    var hi20 = Math.max.apply(null, h.slice(Math.max(0, n - 20)));
    var lo20 = Math.min.apply(null, l.slice(Math.max(0, n - 20)));
    var vol20 = v.slice(Math.max(0, n - 21), Math.max(0, n - 1)).filter(function (x) { return x > 0; });
    var avgVol20 = vol20.length ? mean(vol20) : null;
    var alignment = '—';
    if (ma5[last] != null && ma10[last] != null && ma20[last] != null) {
      if (ma5[last] > ma10[last] && ma10[last] > ma20[last]) alignment = '多頭排列';
      else if (ma5[last] < ma10[last] && ma10[last] < ma20[last]) alignment = '空頭排列';
      else alignment = '均線糾結';
    }
    return {
      n: n, close: c[last], date: (series.dates || [])[last] || null,
      ma5: ma5[last], ma10: ma10[last], ma20: ma20[last], alignment: alignment,
      aboveMa20: ma20[last] != null ? c[last] > ma20[last] : null,
      macdDif: macd.dif[last], macdDea: macd.dea[last], macdHist: macd.hist[last],
      macdHistPrev: last > 0 ? macd.hist[last - 1] : null,
      k: kd.k[last], d: kd.d[last], kPrev: last > 0 ? kd.k[last - 1] : null, dPrev: last > 0 ? kd.d[last - 1] : null,
      rsi14: rsi[last],
      support: lo20, resistance: hi20,
      volRatio: (avgVol20 && v[last] != null) ? v[last] / avgVol20 : null,
      _series: { ma5: ma5, ma10: ma10, ma20: ma20, macd: macd, kd: kd, rsi: rsi }
    };
  }

  /* ================= 純計算：主題熱度 / 選股 / 回測 / 估值 ================= */
  /* ctx: {quotes:{code:{price,changePct,volume}}, history:{dates,data},
           news:[{codes}], masterMap:{}}；無即時報價時用歷史最後一日漲跌/量比 */
  function historyLastChange(code, history) {
    if (!history || !history.data || !history.data[code]) return null;
    var c = (history.data[code].c || []).filter(isNum);
    if (c.length < 2) return null;
    return (c[c.length - 1] / c[c.length - 2] - 1) * 100;
  }
  function historyVolRatio(code, history, todayVolume) {
    if (!history || !history.data || !history.data[code]) return null;
    var v = (history.data[code].v || []).filter(function (x) { return isNum(x) && x > 0; });
    if (v.length < 6) return null;
    if (todayVolume != null && todayVolume > 0) {
      var base = v.slice(-20);
      return todayVolume / mean(base);
    }
    var last = v[v.length - 1], prior = v.slice(-21, -1);
    return prior.length >= 5 ? last / mean(prior) : null;
  }
  function themeHeat(theme, ctx) {
    ctx = ctx || {};
    var quotes = ctx.quotes || {}, history = ctx.history || null, news = ctx.news || [];
    var rows = theme.codes.map(function (code) {
      var q = quotes[code] || null;
      var chg = q && q.changePct != null ? q.changePct : historyLastChange(code, history);
      var vr = historyVolRatio(code, history, q ? q.volume : null);
      var newsCount = news.filter(function (item) {
        return (item.codes || []).indexOf(code) !== -1;
      }).length;
      return { code: code, price: q ? q.price : null, changePct: chg,
               volRatio: vr, newsCount: newsCount, live: !!(q && q.changePct != null) };
    });
    var avgChg = mean(rows.map(function (r) { return r.changePct; }));
    var medVr = median(rows.map(function (r) { return r.volRatio; }));
    var newsTotal = rows.reduce(function (s, r) { return s + r.newsCount; }, 0);
    var upCount = rows.filter(function (r) { return r.changePct > 0; }).length;
    var quoted = rows.filter(function (r) { return r.changePct != null; }).length;
    /* 熱度分 0–100 = 50 + 漲跌分(±25) + 量能分(±15) + 新聞分(0–10) */
    var chgScore = avgChg == null ? 0 : clamp(avgChg, -5, 5) / 5 * 25;
    var volScore = medVr == null ? 0 : clamp(medVr - 1, -1, 1) * 15;
    var newsScore = Math.min(newsTotal, 5) / 5 * 10;
    return {
      theme: theme, rows: rows, avgChangePct: avgChg, medianVolRatio: medVr,
      newsTotal: newsTotal, upCount: upCount, quoted: quoted,
      heat: Math.round(clamp(50 + chgScore + volScore + newsScore, 0, 100)),
      parts: { chg: chgScore, vol: volScore, news: newsScore },
      liveCount: rows.filter(function (r) { return r.live; }).length
    };
  }

  function epsOf(code, ai) {
    if (REPORTS[code]) return { eps2027: REPORTS[code].eps2027, eps2028: REPORTS[code].eps2028, source: '我們模型 ' + REPORTS[code].modelDate };
    var e = ai && ai.eps && ai.eps[code];
    if (e && (e.eps2027 != null || e.eps_2027 != null)) {
      return { eps2027: toNum(e.eps2027 != null ? e.eps2027 : e.eps_2027),
               eps2028: toNum(e.eps2028 != null ? e.eps2028 : e.eps_2028),
               source: e.source || 'data/ai.json' };
    }
    return null;
  }
  /* criteria: {streakTotal, streakForeign, volRatio, chgMin, chgMax, peMax,
                industry, themeKey, instTotalMin}
     ctx: {master:[[code,name,industry]], quotes, history, ai} */
  function screenStocks(criteria, ctx) {
    criteria = criteria || {}; ctx = ctx || {};
    var inst = (ctx.ai && ctx.ai.institutional && ctx.ai.institutional.rows) || {};
    var themeCodes = null;
    if (criteria.themeKey) {
      var t = THEMES.filter(function (x) { return x.key === criteria.themeKey; })[0];
      themeCodes = t ? t.codes : [];
    }
    var out = [], universe = 0, withQuote = 0;
    (ctx.master || []).forEach(function (row) {
      var code = String(row[0]), name = row[1] || '', industry = row[2] || '';
      if (themeCodes && themeCodes.indexOf(code) === -1) return;
      if (criteria.industry && industry !== criteria.industry) return;
      universe++;
      var q = (ctx.quotes || {})[code] || null;
      if (q && q.price != null) withQuote++;
      var rowInst = inst[code] || null;
      var vr = historyVolRatio(code, ctx.history, q ? q.volume : null);
      var chg = q ? q.changePct : null;
      var eps = epsOf(code, ctx.ai);
      var pe = (eps && eps.eps2027 > 0 && q && q.price) ? q.price / eps.eps2027 : null;
      if (criteria.streakTotal != null && !(rowInst && rowInst.streak_total >= criteria.streakTotal)) return;
      if (criteria.streakForeign != null && !(rowInst && rowInst.streak_foreign >= criteria.streakForeign)) return;
      if (criteria.instTotalMin != null && !(rowInst && rowInst.total >= criteria.instTotalMin)) return;
      if (criteria.volRatio != null && !(vr != null && vr >= criteria.volRatio)) return;
      if (criteria.chgMin != null && !(chg != null && chg >= criteria.chgMin)) return;
      if (criteria.chgMax != null && !(chg != null && chg <= criteria.chgMax)) return;
      if (criteria.peMax != null && !(pe != null && pe <= criteria.peMax)) return;
      out.push({ code: code, name: name, industry: industry, price: q ? q.price : null,
                 changePct: chg, volume: q ? q.volume : null, volRatio: vr, pe2027: pe,
                 inst: rowInst });
    });
    out.sort(function (a, b) {
      var sa = a.inst ? a.inst.streak_total : -99, sb = b.inst ? b.inst.streak_total : -99;
      if (sb !== sa) return sb - sa;
      return (b.volRatio || 0) - (a.volRatio || 0);
    });
    return { rows: out, universe: universe, withQuote: withQuote };
  }

  /* 回測：訊號日 t 收盤進場、t+hold 收盤出場（不含交易成本/滑價）
     opts: {strategy:'rsi'|'ma_cross'|'volume'|'breakout'|'drop', threshold, holdDays, codes:[]}
     ctx: {history:{dates,data}} */
  function backtest(opts, ctx) {
    opts = opts || {}; ctx = ctx || {};
    var history = ctx.history;
    if (!history || !history.data) return { trades: [], error: '歷史資料未載入' };
    var hold = Math.max(1, Math.min(10, opts.holdDays || 3));
    var thr = opts.threshold;
    var trades = [];
    (opts.codes || []).forEach(function (code) {
      var d = history.data[code];
      if (!d || !Array.isArray(d.c)) return;
      var idx = [];
      for (var i = 0; i < d.c.length; i++) if (isNum(d.c[i]) && d.c[i] > 0) idx.push(i);
      var c = idx.map(function (i) { return d.c[i]; });
      var h = idx.map(function (i) { return isNum(d.h && d.h[i]) ? d.h[i] : d.c[i]; });
      var v = idx.map(function (i) { return isNum(d.v && d.v[i]) ? d.v[i] : null; });
      var dates = idx.map(function (i) { return (history.dates || [])[i]; });
      var ma5 = smaSeries(c, 5), ma20 = smaSeries(c, 20), rsi = rsiSeries(c, 14);
      for (var t = 1; t + hold < c.length; t++) {
        var signal = false;
        if (opts.strategy === 'rsi') signal = rsi[t] != null && rsi[t] < (thr == null ? 30 : thr);
        else if (opts.strategy === 'ma_cross') {
          signal = ma5[t] != null && ma20[t] != null && ma5[t - 1] != null && ma20[t - 1] != null &&
                   ma5[t - 1] <= ma20[t - 1] && ma5[t] > ma20[t];
        } else if (opts.strategy === 'volume') {
          var prior = v.slice(Math.max(0, t - 20), t).filter(function (x) { return x > 0; });
          signal = prior.length >= 5 && v[t] != null &&
                   v[t] / mean(prior) >= (thr == null ? 2 : thr) && c[t] > c[t - 1];
        } else if (opts.strategy === 'breakout') {
          var look = Math.max(5, Math.min(20, thr == null ? 20 : thr));
          if (t >= look) {
            var hi = Math.max.apply(null, h.slice(t - look, t));
            signal = c[t] > hi;
          }
        } else if (opts.strategy === 'drop') {
          signal = (c[t] / c[t - 1] - 1) * 100 <= -(thr == null ? 5 : thr);
        }
        if (signal) {
          trades.push({ code: code, entryDate: dates[t], exitDate: dates[t + hold],
                        entry: c[t], exit: c[t + hold],
                        ret: (c[t + hold] / c[t] - 1) * 100 });
        }
      }
    });
    trades.sort(function (a, b) {
      return String(a.exitDate).localeCompare(String(b.exitDate)) || a.code.localeCompare(b.code);
    });
    var rets = trades.map(function (t) { return t.ret; });
    /* 資金曲線近似：同一出場日的交易等權平均成單日報酬，再逐日複利
       （逐筆複利在上千筆時會失真至 -100%，不可用） */
    var byExit = {};
    trades.forEach(function (t) {
      (byExit[t.exitDate] = byExit[t.exitDate] || []).push(t.ret);
    });
    var equity = 1, peak = 1, mdd = 0;
    Object.keys(byExit).sort().forEach(function (day) {
      equity *= (1 + mean(byExit[day]) / 100);
      if (equity > peak) peak = equity;
      mdd = Math.min(mdd, (equity / peak - 1) * 100);
    });
    return {
      trades: trades, holdDays: hold,
      count: trades.length,
      winRate: trades.length ? rets.filter(function (r) { return r > 0; }).length / trades.length * 100 : null,
      avgRet: mean(rets), medianRet: median(rets),
      best: rets.length ? Math.max.apply(null, rets) : null,
      worst: rets.length ? Math.min.apply(null, rets) : null,
      cumRet: trades.length ? (equity - 1) * 100 : null,
      maxDrawdown: trades.length ? mdd : null,
      sampleDays: (history.dates || []).length,
      from: (history.dates || [])[0] || null,
      to: (history.dates || [])[(history.dates || []).length - 1] || null
    };
  }

  function peBands(eps, multiples) {
    if (!(eps > 0)) return [];
    return (multiples || [10, 15, 20, 25, 30, 35, 40]).map(function (m) {
      return { multiple: m, price: eps * m };
    });
  }

  /* CNBC 回應解析（純函式，可測） */
  function parseCnbc(json) {
    var rows = (json && json.FormattedQuoteResult && json.FormattedQuoteResult.FormattedQuote) || [];
    var out = {};
    rows.forEach(function (r) {
      if (!r || !r.symbol || r.code !== 0) return;
      function pnum(s) {
        if (s == null) return null;
        var n = Number(String(s).replace(/[,%]/g, ''));
        return isFinite(n) ? n : null;
      }
      var ext = r.ExtendedMktQuote || null;
      out[r.symbol] = {
        symbol: r.symbol,
        name: r.name || r.altName || r.symbol,
        last: pnum(r.last),
        change: pnum(r.change),
        changePct: pnum(r.change_pct),
        prevClose: pnum(r.previous_day_closing),
        lastTime: r.last_time || null,
        realTime: r.realTime === true,
        status: r.curmktstatus || null,
        extLast: ext ? pnum(ext.last) : null,
        extChangePct: ext ? pnum(ext.change_pct) : null,
        extTime: ext ? ext.last_time : null,
        extType: ext ? ext.type : null
      };
    });
    return out;
  }
  function cnbcDelayLabel(q, nowMs) {
    if (!q) return '—';
    if (!q.lastTime) return '時間不明';
    var t = new Date(q.lastTime);
    if (isNaN(t.getTime())) return '資料日期 ' + q.lastTime;
    var lagMin = Math.round(((nowMs || Date.now()) - t.getTime()) / 60000);
    if (!q.realTime) return '延遲約 ' + Math.max(lagMin, 0) + ' 分（來源標示非即時）';
    if (lagMin > 30) return '最近成交 ' + fmtTimeTaipei(t) + '（台北）';
    return '即時（來源標示）';
  }

  /* ================= 資料層 ================= */
  var D = {
    master: [], masterMap: {}, masterDate: null,
    history: null, ai: null, aiError: null, aiFetchedAt: null,
    quotesOwn: {}, quotesOwnAt: {}, watchlist: [],
    usQuotes: {}, usError: null, usFetchedAt: null,
    macroQuotes: {}, macroError: null, macroFetchedAt: null,
    scanningAll: false, scanProgress: null, errors: []
  };
  function appState() {
    return (typeof window !== 'undefined' && window.state) || null;
  }
  function syncFromApp() {
    var s = appState();
    if (!s) return;
    if (s.masterMap && Object.keys(s.masterMap).length) {
      D.masterMap = s.masterMap;
      D.master = Object.keys(s.masterMap).map(function (code) {
        var m = s.masterMap[code];
        return [code, m.name || '', m.industry || '', m.type || ''];
      });
      D.masterDate = s.masterDate || D.masterDate;
    }
    if (s.history && s.history.data) D.history = s.history;
    if (Array.isArray(s.watchlist) && s.watchlist.length) D.watchlist = s.watchlist.slice();
  }
  function quoteOf(code) {
    if (D.quotesOwn[code]) return D.quotesOwn[code];
    var s = appState();
    return (s && s.quotes && s.quotes[code]) || null;
  }
  function allQuotes() {
    var s = appState(), out = {};
    if (s && s.quotes) Object.keys(s.quotes).forEach(function (c) { out[c] = s.quotes[c]; });
    Object.keys(D.quotesOwn).forEach(function (c) { out[c] = D.quotesOwn[c]; });
    return out;
  }
  function nameOf(code) {
    var m = D.masterMap[code];
    if (m && m.name) return m.name;
    var q = quoteOf(code);
    return (q && q.name) || (REPORTS[code] ? REPORTS[code].name : '');
  }
  function industryOf(code) {
    var m = D.masterMap[code];
    return m ? (m.industry || '—') : '—';
  }
  function fetchJson(url, timeoutMs) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 10000) : null;
    return fetch(url, ctrl ? { signal: ctrl.signal } : undefined).then(function (resp) {
      if (timer) clearTimeout(timer);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      return resp.json();
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }
  function loadOwnData() {
    syncFromApp();
    var jobs = [];
    if (!D.master.length) {
      jobs.push(fetchJson('data/master.json?ts=' + Date.now(), 10000).then(function (json) {
        D.master = json.stocks || [];
        D.masterDate = json.date || null;
        D.masterMap = {};
        D.master.forEach(function (row) {
          D.masterMap[String(row[0])] = { code: String(row[0]), name: row[1] || '', industry: row[2] || '未分類', type: row[3] || '' };
        });
      }).catch(function (e) { D.errors.push('data/master.json 載入失敗：' + e.message); }));
    }
    if (!D.history) {
      jobs.push(fetchJson('data/history.json?ts=' + Date.now(), 15000).then(function (json) {
        D.history = json;
      }).catch(function (e) { D.errors.push('data/history.json 載入失敗：' + e.message); }));
    }
    jobs.push(loadAi());
    return Promise.all(jobs).then(function () { syncFromApp(); });
  }
  function loadAi() {
    return fetchJson('data/ai.json?ts=' + Date.now(), 10000).then(function (json) {
      D.ai = json; D.aiError = null; D.aiFetchedAt = new Date();
    }).catch(function (e) {
      D.aiError = 'data/ai.json 載入失敗（' + e.message + '）' + (D.ai ? '，顯示上一份' : '');
    });
  }
  /* 鉅亨台股報價（與 app.js 同端點；只補缺漏/過期，不寫入 app.js state） */
  function parseCnyesRow(row) {
    if (!row || row['200010'] == null) return null;
    var price = toNum(row['6']), prev = toNum(row['21']);
    var chg = toNum(row['56']);
    if (chg == null && price != null && prev) chg = (price - prev) / prev * 100;
    var ts = toNum(row['200007']);
    return {
      code: String(row['200010']), name: row['200009'] || '',
      price: price != null && price > 0 ? price : null, prev: prev,
      open: toNum(row['19']), high: toNum(row['12']), low: toNum(row['13']),
      changePct: chg, volume: toNum(row['200013']), amount: toNum(row['200067']),
      time: ts ? new Date(ts * 1000) : null, fetchedAt: Date.now()
    };
  }
  function fetchTwQuotes(codes) {
    var chunks = [];
    for (var i = 0; i < codes.length; i += 200) chunks.push(codes.slice(i, i + 200));
    var chain = Promise.resolve(0);
    chunks.forEach(function (chunk, ci) {
      chain = chain.then(function (ok) {
        var path = chunk.map(function (c) { return 'TWS:' + c + ':STOCK'; }).join(',');
        return fetchJson('https://ws.api.cnyes.com/ws/api/v1/quote/quotes/' + path, 8000)
          .then(function (json) {
            var rows = Array.isArray(json) ? json
              : (json && Array.isArray(json.data) ? json.data
              : (json && json.data && Array.isArray(json.data.quotes) ? json.data.quotes : []));
            rows.forEach(function (row) {
              var q = parseCnyesRow(row);
              if (q) { D.quotesOwn[q.code] = q; D.quotesOwnAt[q.code] = Date.now(); ok++; }
            });
            if (D.scanProgress) D.scanProgress(Math.round((ci + 1) / chunks.length * 100));
            return ok;
          }).catch(function () { return ok; });
      });
    });
    return chain;
  }
  function ensureQuotes(codes, maxAgeMs) {
    var now = Date.now();
    var need = codes.filter(function (code) {
      var q = quoteOf(code);
      if (!q || q.price == null) return true;
      var at = D.quotesOwnAt[code] || q.fetchedAt || 0;
      return now - at > (maxAgeMs || 60000);
    });
    return need.length ? fetchTwQuotes(need) : Promise.resolve(0);
  }
  function fetchCnbc(symbols) {
    var url = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol' +
      '?symbols=' + encodeURIComponent(symbols.join('|')) +
      '&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json';
    return fetchJson(url, 8000).then(parseCnbc);
  }
  function fetchEastmoneyFallback(symbols) {
    var secids = symbols.map(function (s) { return EM_SECID[s]; }).filter(Boolean);
    if (!secids.length) return Promise.reject(new Error('無東財 secid 對照'));
    var hosts = ['82.push2.eastmoney.com', '48.push2.eastmoney.com'];
    function attempt(i) {
      if (i >= hosts.length) return Promise.reject(new Error('東財節點皆失敗'));
      var url = 'https://' + hosts[i] + '/api/qt/ulist.np/get?fltt=2&invt=2&secids=' +
        secids.join(',') + '&fields=f2,f3,f12,f13,f14,f18,f124';
      return fetchJson(url, 6000).then(function (json) {
        var diff = json && json.data && json.data.diff;
        if (!Array.isArray(diff) || !diff.length) throw new Error('東財回傳無資料');
        var bySecid = {};
        Object.keys(EM_SECID).forEach(function (sym) { bySecid[EM_SECID[sym]] = sym; });
        var out = {};
        diff.forEach(function (row) {
          var sym = bySecid[row.f13 + '.' + row.f12];
          var price = toNum(row.f2);
          if (!sym || price == null || price <= 0) return;
          var prev = toNum(row.f18), ts = toNum(row.f124);
          out[sym] = { symbol: sym, name: row.f14 || sym, last: price,
            change: prev ? price - prev : null,
            changePct: toNum(row.f3), prevClose: prev,
            lastTime: ts ? new Date(ts * 1000).toISOString() : null,
            realTime: false, status: 'EASTMONEY', extLast: null, extChangePct: null, extTime: null };
        });
        if (!Object.keys(out).length) throw new Error('東財回傳無可用報價');
        return out;
      }).catch(function () { return attempt(i + 1); });
    }
    return attempt(0);
  }
  function loadUsQuotes(symbols) {
    if (!symbols.length) { D.usQuotes = {}; D.usError = null; D.usFetchedAt = new Date(); return Promise.resolve({}); }
    return fetchCnbc(symbols).then(function (map) {
      D.usQuotes = map; D.usError = null; D.usFetchedAt = new Date(); D.usSource = 'CNBC 直連';
      return map;
    }).catch(function (e) {
      return fetchEastmoneyFallback(symbols).then(function (map) {
        D.usQuotes = map; D.usFetchedAt = new Date(); D.usSource = '東方財富備援';
        D.usError = 'CNBC 直連失敗（' + e.message + '），改東方財富備援';
        return map;
      }).catch(function (e2) {
        D.usError = '美股報價抓取失敗：CNBC ' + e.message + '；東財 ' + e2.message +
          (Object.keys(D.usQuotes).length ? '（顯示上一筆）' : '');
        return D.usQuotes;
      });
    });
  }
  function loadMacroQuotes() {
    var symbols = MACRO_DEFS.map(function (d) { return d.symbol; });
    return fetchCnbc(symbols).then(function (map) {
      D.macroQuotes = map; D.macroError = null; D.macroFetchedAt = new Date(); D.macroSource = 'CNBC 直連';
      return map;
    }).catch(function (e) {
      return fetchEastmoneyFallback(symbols).then(function (map) {
        D.macroQuotes = map; D.macroFetchedAt = new Date(); D.macroSource = '東方財富備援';
        D.macroError = 'CNBC 直連失敗（' + e.message + '），改東方財富備援';
        return map;
      }).catch(function (e2) {
        D.macroError = '宏觀報價抓取失敗：CNBC ' + e.message + '；東財 ' + e2.message +
          (Object.keys(D.macroQuotes).length ? '（顯示上一筆）' : '');
        return D.macroQuotes;
      });
    });
  }

  /* ================= HTML 產生（各功能） ================= */
  function codeCell(code) {
    return '<span class="ai2-code">' + esc(code) + '</span> <span class="ai2-name">' + esc(nameOf(code)) + '</span>';
  }
  function noteLine(text) { return '<p class="ai2-note">' + text + '</p>'; }
  function aiDataNote() {
    if (D.aiError) return noteLine('<span class="ai2-warn">' + esc(D.aiError) + '</span>');
    if (!D.ai) return noteLine('data/ai.json 載入中…');
    return noteLine('ai.json 產生時間：' + esc(D.ai.generated_at || '—') +
      '；法人日期：' + esc((D.ai.institutional || {}).date || '—') + '（盤後資料，非即時）');
  }

  /* ---- 3 深度報告 ---- */
  function reportCardHtml(code) {
    var r = REPORTS[code];
    if (!r) {
      return '<div class="ai2-card"><p class="ai2-card-title">' + codeCell(code) + '</p>' +
        '<p>尚無深度報告。請在聊天請研究員做（提供代碼即可，研究員會建模型後把結論加進這裡）。</p></div>';
    }
    var q = quoteOf(code);
    var price = q ? q.price : null;
    var upside = (r.tp && price) ? (r.tp / price - 1) * 100 : null;
    var pe27 = (r.eps2027 > 0 && price) ? price / r.eps2027 : null;
    var pe28 = (r.eps2028 > 0 && price) ? price / r.eps2028 : null;
    var html = '<div class="ai2-card ai2-report-card">' +
      '<p class="ai2-card-title">' + codeCell(code) +
      ' <span class="ai2-badge">我們模型 ' + esc(r.modelDate) + '</span></p>' +
      '<div class="ai2-kv"><span>' + esc(r.tpLabel) + '</span><span class="ai2-strong">' +
      (r.tp ? fmt(r.tp, 0) + ' 元' : '—') + '</span></div>' +
      '<div class="ai2-kv"><span>現價' + (q && q.time ? '（' + fmtTimeTaipei(q.time) + '）' : '') + '</span><span class="' + dirCls(q ? q.changePct : null) + '">' +
      (price != null ? fmt(price) + ' 元 ' + fmtPct(q.changePct) : '尚無報價') + '</span></div>' +
      (upside != null ? '<div class="ai2-kv"><span>距目標價空間</span><span class="' + dirCls(upside) + '">' + fmtPct(upside, 1) + '</span></div>' : '') +
      '<div class="ai2-kv"><span>EPS 2027E / 2028E</span><span>' + fmt(r.eps2027) + ' / ' +
      (r.eps2028 != null ? fmt(r.eps2028) : '—') + ' 元</span></div>' +
      (r.eps2027Note ? noteLine('EPS 口徑：' + esc(r.eps2027Note)) : '') +
      '<div class="ai2-kv"><span>現價本益比 2027E / 2028E</span><span>' +
      (pe27 != null ? fmt(pe27, 1) + ' 倍' : '—') + ' / ' + (pe28 != null ? fmt(pe28, 1) + ' 倍' : '—') + '</span></div>' +
      noteLine('目標價形成：' + esc(r.tpNote)) +
      '<p class="ai2-sub">投資論點</p><ul class="ai2-ul">' +
      r.thesis.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ul>' +
      '<p class="ai2-sub">驗證點</p><ul class="ai2-ul">' +
      r.verify.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ul>' +
      '<p class="ai2-sub">主要風險</p><ul class="ai2-ul">' +
      r.risks.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ul>' +
      '<p class="ai2-actions"><button type="button" class="btn btn-small" data-ai2-detail="' + esc(code) + '">個股詳情</button> ' +
      '<button type="button" class="btn btn-small" data-ai2-goto="valuation" data-ai2-code="' + esc(code) + '">估值河流</button> ' +
      '<button type="button" class="btn btn-small" data-ai2-goto="tech" data-ai2-code="' + esc(code) + '">技術指標</button></p>' +
      '</div>';
    return html;
  }
  function reportHtml() {
    var codes = Object.keys(REPORTS);
    return '<div class="ai2-grid">' + codes.map(reportCardHtml).join('') + '</div>' +
      noteLine('以上為研究員 ' + '2026-12-22' + ' 模型與報告結論摘要，假設與完整推導在聊天交付的模型/報告檔；現價為即時報價，目標價不隨股價自動調整。其他股票尚無報告，請在聊天請研究員做。本頁不提供投資建議。');
  }

  /* ---- 4 主題熱度 ---- */
  function themeHtml(expandedKey) {
    var ctx = { quotes: allQuotes(), history: D.history, news: (D.ai && D.ai.news) || [] };
    var results = THEMES.map(function (t) { return themeHeat(t, ctx); })
      .sort(function (a, b) { return b.heat - a.heat; });
    var histDate = D.history && D.history.dates ? D.history.dates[D.history.dates.length - 1] : null;
    var html = results.map(function (res) {
      var t = res.theme;
      var open = expandedKey === t.key;
      var head = '<div class="ai2-theme-head">' +
        '<button type="button" class="ai2-theme-toggle" data-ai2-theme="' + esc(t.key) + '" aria-expanded="' + open + '">' +
        '<span class="ai2-name">' + esc(t.name) + '</span>' +
        '<span class="ai2-heat ' + (res.heat >= 65 ? 'ai2-heat-hot' : res.heat >= 50 ? 'ai2-heat-mid' : 'ai2-heat-cool') + '">熱度 ' + res.heat + '</span>' +
        '<span class="' + dirCls(res.avgChangePct) + '">平均 ' + fmtPct(res.avgChangePct) + '</span>' +
        '<span class="ai2-small">上漲 ' + res.upCount + '/' + res.quoted + ' 檔</span>' +
        '<span class="ai2-small">量比中位 ' + (res.medianVolRatio != null ? fmt(res.medianVolRatio) : '—') + '</span>' +
        '<span class="ai2-small">新聞 ' + res.newsTotal + ' 則</span>' +
        '<span class="ai2-caret">' + (open ? '▾' : '▸') + '</span></button></div>';
      var body = '';
      if (open) {
        var rows = res.rows.slice().sort(function (a, b) {
          return (b.changePct == null ? -999 : b.changePct) - (a.changePct == null ? -999 : a.changePct);
        }).map(function (r) {
          return '<tr class="ai2-clickable" data-ai2-detail="' + esc(r.code) + '"><td>' + codeCell(r.code) + '</td>' +
            '<td class="ai2-num">' + (r.price != null ? fmt(r.price) : '—') + '</td>' +
            '<td class="ai2-num ' + dirCls(r.changePct) + '">' + fmtPct(r.changePct) + '</td>' +
            '<td class="ai2-num">' + (r.volRatio != null ? fmt(r.volRatio) : '—') + '</td>' +
            '<td class="ai2-num">' + r.newsCount + '</td></tr>';
        }).join('');
        body = '<div class="ai2-table-wrap"><table class="ai2-table"><thead><tr>' +
          '<th>成分股</th><th>現價</th><th>漲跌幅</th><th>量比</th><th>新聞數</th></tr></thead>' +
          '<tbody>' + rows + '</tbody></table></div>' +
          noteLine(esc(t.note) + '。點列開啟個股詳情。');
      }
      return '<div class="ai2-theme">' + head + body + '</div>';
    }).join('');
    return html + noteLine('算法：熱度分（0–100）＝ 50 ＋ 漲跌分 ＋ 量能分 ＋ 新聞分；' +
      '漲跌分＝成分股平均漲跌幅（截斷 ±5%）÷5×25；量能分＝成分股量比中位數（今日量÷過去20日均量，盤中未校正時間）與 1 的差截斷 ±1 後 ×15；' +
      '新聞分＝ai.json 新聞標記成分股代碼則數（上限 5 則）÷5×10。成分股清單為研究員整理（2026-12-28），等權平均、未依市值加權。' +
      '即時報價不足時漲跌/量比改用歷史最後一日（' + esc(histDate || '—') + '）。') + aiDataNote();
  }

  /* ---- 5 法說摘要 ---- */
  function eventType(title) {
    if (/法說/.test(title)) return '法說會';
    if (/論壇|會議|CES/.test(title)) return '論壇/會議';
    return '其他事件';
  }
  function eventsHtml(filter) {
    var events = ((D.ai && D.ai.events) || []).slice()
      .sort(function (a, b) { return String(a.date).localeCompare(String(b.date)); });
    if (filter === 'calls') {
      events = events.filter(function (e) { return eventType(e.title) !== '其他事件'; });
    }
    if (!events.length) {
      return '<div class="ai2-empty">ai.json 無' + (filter === 'calls' ? '法說/論壇' : '') + '事件資料。</div>' + aiDataNote();
    }
    var today = taipeiToday();
    var html = events.map(function (e) {
      var type = eventType(e.title);
      var past = String(e.date) < today;
      var codes = (e.codes || []).filter(function (c) { return /^\d{4,6}[A-Z]?$/.test(c); });
      return '<div class="ai2-event' + (past ? ' ai2-past' : '') + '">' +
        '<div class="ai2-event-top"><span class="ai2-badge">' + esc(e.date) + '</span>' +
        '<span class="ai2-badge">' + esc(type) + '</span>' +
        '<span class="ai2-name">' + esc(e.title) + '</span>' +
        codes.map(function (c) {
          return '<button type="button" class="btn btn-small" data-ai2-detail="' + esc(c) + '">' + esc(c) + ' 詳情</button>';
        }).join(' ') + '</div>' +
        (type !== '其他事件'
          ? '<p class="ai2-small">逐字稿/摘要：尚無。提供逐字稿或簡報資料給研究員後，才會在這裡放重點摘要；本站不自行編寫法說內容。</p>'
          : '') +
        '<p class="ai2-small">來源：' + esc(e.source || 'ai.json') + (past ? '（已過期）' : '') + '</p></div>';
    }).join('');
    return html + aiDataNote();
  }

  /* ---- 6 估值河流（前瞻本益比帶） ---- */
  function valuationHtml(code) {
    code = code || '4991';
    var eps = epsOf(code, D.ai);
    var head = '<p class="ai2-card-title">' + codeCell(code) + ' ' +
      '<span class="ai2-small">' + esc(industryOf(code)) + '</span></p>';
    if (!eps || !(eps.eps2027 > 0)) {
      return head + '<div class="ai2-empty">此股無已知 EPS（我們模型僅有 4991 環宇、1569 濱川、8033 雷虎、2455 全新 4 檔' +
        (D.ai && D.ai.eps ? '，ai.json 另有 EPS 欄位' : '，ai.json 目前無 EPS 欄位') +
        '），無法計算本益比帶，不以猜測數字代替。請在聊天請研究員建模型。</div>';
    }
    var q = quoteOf(code);
    var price = q ? q.price : null;
    var series = historySeriesOf(code);
    var closes = series ? series.c : [];
    var bands = peBands(eps.eps2027);
    var bandRows = bands.map(function (b) {
      var vs = price ? (b.price / price - 1) * 100 : null;
      return '<tr><td>' + b.multiple + ' 倍</td><td class="ai2-num">' + fmt(b.price, 0) + ' 元</td>' +
        '<td class="ai2-num ' + dirCls(vs) + '">' + (vs != null ? fmtPct(vs, 1) : '—') + '</td></tr>';
    }).join('');
    var r = REPORTS[code];
    return head +
      '<div class="ai2-kv"><span>EPS 2027E（' + esc(eps.source) + '）</span><span>' + fmt(eps.eps2027) + ' 元</span></div>' +
      (eps.eps2028 != null ? '<div class="ai2-kv"><span>EPS 2028E</span><span>' + fmt(eps.eps2028) + ' 元</span></div>' : '') +
      '<div class="ai2-kv"><span>現價</span><span class="' + dirCls(q ? q.changePct : null) + '">' +
      (price != null ? fmt(price) + ' 元 ' + fmtPct(q.changePct) : '尚無報價') + '</span></div>' +
      '<div class="ai2-kv"><span>現價本益比（2027E / 2028E）</span><span>' +
      (price ? fmt(price / eps.eps2027, 1) + ' 倍' : '—') + ' / ' +
      (price && eps.eps2028 > 0 ? fmt(price / eps.eps2028, 1) + ' 倍' : '—') + '</span></div>' +
      (r && r.tp ? '<div class="ai2-kv"><span>目標價（我們模型 ' + esc(r.modelDate) + '）</span><span>' + fmt(r.tp, 0) + ' 元（' + fmt(r.tp / eps.eps2027, 1) + ' 倍 2027E）</span></div>' : '') +
      '<canvas class="ai2-chart" id="ai2ValuationChart" height="220" aria-label="前瞻本益比帶圖"></canvas>' +
      '<div class="ai2-table-wrap"><table class="ai2-table"><thead><tr><th>2027E 本益比</th><th>對應價格</th><th>距現價</th></tr></thead>' +
      '<tbody>' + bandRows + '</tbody></table></div>' +
      noteLine('圖：近 ' + closes.length + ' 日收盤價（' +
        (series && series.dates.length ? esc(series.dates[0]) + ' ～ ' + esc(series.dates[series.dates.length - 1]) : '無歷史') +
        '）＋以 2027E EPS 固定推算的本益比水平帶。真正的估值河流圖需要多年歷史 EPS，本站只有 31 日價格與前瞻 EPS，' +
        '故標示為「前瞻本益比帶」，不是歷史河流圖；EPS 來源：' + esc(eps.source) + '。');
  }
  function drawValuationChart(code) {
    var canvas = document.getElementById('ai2ValuationChart');
    if (!canvas || !canvas.getContext) return;
    var eps = epsOf(code, D.ai);
    var series = historySeriesOf(code);
    if (!eps || !series || series.c.length < 2) return;
    var dpr = window.devicePixelRatio || 1;
    var cssW = canvas.clientWidth || 640, cssH = 220;
    canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr);
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    var closes = series.c;
    var q = quoteOf(code);
    var bands = peBands(eps.eps2027).filter(function (b) {
      var lo = Math.min.apply(null, closes) * 0.8, hi = Math.max.apply(null, closes) * 1.25;
      return b.price >= lo && b.price <= hi;
    });
    var vals = closes.concat(bands.map(function (b) { return b.price; }));
    if (q && q.price) vals.push(q.price);
    var min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
    var pad = (max - min) * 0.08 || max * 0.02 || 1;
    min -= pad; max += pad;
    var left = 44, right = cssW - 64, top = 10, bottom = cssH - 24;
    function X(i) { return left + (right - left) * i / (closes.length - 1); }
    function Y(v) { return bottom - (bottom - top) * (v - min) / (max - min); }
    ctx.font = '11px sans-serif';
    bands.forEach(function (b) {
      ctx.strokeStyle = 'rgba(139,148,163,0.45)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(left, Y(b.price)); ctx.lineTo(right, Y(b.price)); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#8b94a3'; ctx.textAlign = 'left';
      ctx.fillText(b.multiple + 'x ' + Math.round(b.price), right + 4, Y(b.price) + 3);
    });
    ctx.strokeStyle = '#4cc2ff'; ctx.lineWidth = 1.8; ctx.lineJoin = 'round';
    ctx.beginPath();
    closes.forEach(function (v, i) { if (i === 0) ctx.moveTo(X(i), Y(v)); else ctx.lineTo(X(i), Y(v)); });
    ctx.stroke();
    if (q && q.price) {
      ctx.fillStyle = '#f0b90b';
      ctx.beginPath(); ctx.arc(X(closes.length - 1), Y(q.price), 3.5, 0, Math.PI * 2); ctx.fill();
      ctx.textAlign = 'right';
      ctx.fillText('現價 ' + fmt(q.price, 0), X(closes.length - 1) - 6, Y(q.price) - 6);
    }
    ctx.fillStyle = '#5d6675'; ctx.textAlign = 'left';
    ctx.fillText(series.dates[0] || '', left, cssH - 6);
    ctx.textAlign = 'right';
    ctx.fillText(series.dates[series.dates.length - 1] || '', right, cssH - 6);
  }

  /* ---- 7 技術指標 ---- */
  function historySeriesOf(code, includeToday) {
    if (!D.history || !D.history.data || !D.history.data[code]) return null;
    var d = D.history.data[code];
    var dates = [], c = [], h = [], l = [], v = [];
    (D.history.dates || []).forEach(function (date, i) {
      if (isNum(d.c && d.c[i]) && d.c[i] > 0) {
        dates.push(date); c.push(Number(d.c[i]));
        h.push(isNum(d.h && d.h[i]) ? Number(d.h[i]) : Number(d.c[i]));
        l.push(isNum(d.l && d.l[i]) ? Number(d.l[i]) : Number(d.c[i]));
        v.push(isNum(d.v && d.v[i]) ? Number(d.v[i]) : null);
      }
    });
    var provisional = false;
    if (includeToday) {
      var q = quoteOf(code);
      var today = taipeiToday();
      if (q && q.price && dates[dates.length - 1] !== today) {
        dates.push(today); c.push(q.price);
        h.push(q.high || q.price); l.push(q.low || q.price); v.push(q.volume);
        provisional = true;
      }
    }
    return { dates: dates, c: c, h: h, l: l, v: v, provisional: provisional };
  }
  function indicatorsForCode(code) {
    var series = historySeriesOf(code, true);
    if (!series || series.c.length < 5) return null;
    var ind = indicatorsFromSeries(series);
    ind.provisional = series.provisional;
    ind.from = series.dates[0];
    return ind;
  }
  function techSignalText(ind) {
    if (!ind) return '—';
    var parts = [ind.alignment];
    if (ind.macdHist != null) parts.push('MACD柱' + (ind.macdHist >= 0 ? '正' : '負'));
    if (ind.k != null && ind.d != null) {
      parts.push(ind.k > ind.d ? 'K>D' : 'K<D');
      if (ind.k >= 80) parts.push('KD高檔');
      if (ind.k <= 20) parts.push('KD低檔');
    }
    if (ind.rsi14 != null) {
      if (ind.rsi14 >= 70) parts.push('RSI過熱');
      else if (ind.rsi14 <= 30) parts.push('RSI超賣');
    }
    return parts.join('・');
  }
  function technicalHtml(code) {
    var ind = indicatorsForCode(code);
    if (!ind) {
      return '<div class="ai2-empty">' + esc(code) + ' 無足夠歷史資料（history.json 無此股或筆數不足），無法計算技術指標。</div>';
    }
    var q = quoteOf(code);
    function kv(label, value, cls) {
      return '<div class="ai2-kv"><span>' + label + '</span><span class="' + (cls || '') + '">' + value + '</span></div>';
    }
    return '<p class="ai2-card-title">' + codeCell(code) + ' 技術指標</p>' +
      kv('收盤/現價', fmt(ind.close) + ' 元' + (q ? ' ' + fmtPct(q.changePct) : ''), dirCls(q ? q.changePct : null)) +
      kv('均線 MA5 / MA10 / MA20',
         [ind.ma5, ind.ma10, ind.ma20].map(function (x) { return x != null ? fmt(x) : '—'; }).join(' / ') +
         '（' + esc(ind.alignment) + (ind.aboveMa20 == null ? '' : ind.aboveMa20 ? '，站上月線' : '，跌破月線') + '）') +
      kv('MACD DIF / DEA / 柱',
         [ind.macdDif, ind.macdDea, ind.macdHist].map(function (x) { return x != null ? fmt(x) : '—'; }).join(' / '),
         dirCls(ind.macdHist)) +
      kv('KD K / D', (ind.k != null ? fmt(ind.k, 1) : '—') + ' / ' + (ind.d != null ? fmt(ind.d, 1) : '—')) +
      kv('RSI(14)', ind.rsi14 != null ? fmt(ind.rsi14, 1) : '樣本不足（需 15 日以上）') +
      kv('支撐 / 壓力（近20日低/高）', fmt(ind.support) + ' / ' + fmt(ind.resistance) + ' 元') +
      kv('量比（今日量÷過去20日均量）', ind.volRatio != null ? fmt(ind.volRatio) : '—') +
      kv('綜合判讀', esc(techSignalText(ind))) +
      noteLine('樣本：' + esc(ind.from || '—') + ' ～ ' + esc(ind.date || '—') + ' 共 ' + ind.n + ' 日' +
        (ind.provisional ? '（含今日盤中價，暫定，收盤後會變）' : '') +
        '。僅 31 日歷史，MACD(12,26,9)/KD/RSI 暖機不足，數值僅供參考、會隨資料累積改變；量比盤中未校正交易時間。');
  }
  function techWatchlistHtml() {
    var codes = D.watchlist.length ? D.watchlist : ['1569', '8033', '4991', '2455'];
    var rows = codes.map(function (code) {
      var ind = indicatorsForCode(code);
      var q = quoteOf(code);
      if (!ind) {
        return '<tr class="ai2-clickable" data-ai2-detail="' + esc(code) + '"><td>' + codeCell(code) +
          '</td><td colspan="6" class="ai2-small">無足夠歷史資料</td></tr>';
      }
      return '<tr class="ai2-clickable" data-ai2-detail="' + esc(code) + '"><td>' + codeCell(code) + '</td>' +
        '<td class="ai2-num ' + dirCls(q ? q.changePct : null) + '">' + fmt(ind.close) + '<br><span class="ai2-small">' + fmtPct(q ? q.changePct : null) + '</span></td>' +
        '<td>' + esc(ind.alignment) + '</td>' +
        '<td class="ai2-num ' + dirCls(ind.macdHist) + '">' + (ind.macdHist != null ? fmt(ind.macdHist) : '—') + '</td>' +
        '<td class="ai2-num">' + (ind.k != null ? fmt(ind.k, 0) + '/' + fmt(ind.d, 0) : '—') + '</td>' +
        '<td class="ai2-num">' + (ind.rsi14 != null ? fmt(ind.rsi14, 0) : '—') + '</td>' +
        '<td class="ai2-num">' + fmt(ind.support, 0) + ' / ' + fmt(ind.resistance, 0) + '</td></tr>';
    }).join('');
    return '<p class="ai2-sub">自選清單技術總覽（點列看詳情）</p>' +
      '<div class="ai2-table-wrap"><table class="ai2-table"><thead><tr>' +
      '<th>股票</th><th>價格</th><th>均線</th><th>MACD柱</th><th>K/D</th><th>RSI</th><th>支撐/壓力</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
      noteLine('以近 31 日歷史計算（含今日盤中價時為暫定值）；MACD/KD/RSI 暖機不足，僅供參考。');
  }

  /* ---- 8 籌碼進階 ---- */
  function chipsData() { return (D.ai && D.ai.chips) || null; }
  function chipsRow(code) {
    var chips = chipsData();
    return chips && chips.rows ? chips.rows[code] || null : null;
  }
  function chipsHtml(code) {
    var chips = chipsData();
    if (!chips) {
      return '<div class="ai2-empty">ai.json 尚無籌碼進階（chips）欄位。需以新版 scripts/build_ai_data.py 重跑產生 data/ai.json 後才有融資融券/借券/大戶持股資料。</div>';
    }
    var r = chipsRow(code);
    if (!r) {
      return '<div class="ai2-empty">' + esc(code) + ' 在籌碼資料中查無紀錄（融資融券日期 ' +
        esc(chips.margin_date || '—') + '）。</div>';
    }
    function kv(label, value, cls) {
      return '<div class="ai2-kv"><span>' + label + '</span><span class="' + (cls || '') + '">' + value + '</span></div>';
    }
    var ratio = (r.margin_balance > 0 && r.short_balance != null)
      ? r.short_balance / r.margin_balance * 100 : null;
    return '<p class="ai2-card-title">' + codeCell(code) + ' 籌碼進階</p>' +
      kv('融資餘額（增減）', fmtInt(r.margin_balance) + ' 張（' + fmtSignedInt(r.margin_change) + '）', dirCls(r.margin_change)) +
      kv('融券餘額（增減）', fmtInt(r.short_balance) + ' 張（' + fmtSignedInt(r.short_change) + '）', dirCls(r.short_change)) +
      kv('券資比', ratio != null ? fmt(ratio, 1) + '%' : '—') +
      kv('借券餘額（增減）', r.sbl_balance != null
        ? fmtInt(r.sbl_balance) + ' 張（' + fmtSignedInt(r.sbl_change) + '）' : '無資料', dirCls(r.sbl_change)) +
      kv('借券賣出餘額', r.sbl_sell_balance != null ? fmtInt(r.sbl_sell_balance) + ' 張'
        : '無資料（TWT93U 僅上市，上櫃無此欄）') +
      kv('大戶持股 >1,000 張', r.big1000_pct != null
        ? fmt(r.big1000_pct) + '%（' + fmtInt(r.big1000_holders) + ' 人）' : '無資料') +
      kv('大戶持股 >400 張', r.big400_pct != null ? fmt(r.big400_pct) + '%' : '無資料') +
      noteLine('日期：融資融券 ' + esc(chips.margin_date || '—') +
        (chips.margin_tpex_date && chips.margin_tpex_date !== chips.margin_date
          ? '（上櫃 ' + esc(chips.margin_tpex_date) + '）' : '') +
        '；借券 ' + esc(chips.sbl_date || '—') + '；集保大戶 ' + esc(chips.tdcc_date || '—') +
        '（週資料）。來源：' + esc(chips.source || '') + '。盤後公布，非即時。');
  }
  function chipsTabHtml() {
    var chips = chipsData();
    if (!chips) return chipsHtml('4991') + aiDataNote();
    var codes = D.watchlist.length ? D.watchlist : ['1569', '8033', '4991', '2455'];
    var rows = codes.map(function (code) {
      var r = chipsRow(code);
      if (!r) return '<tr><td>' + codeCell(code) + '</td><td colspan="5" class="ai2-small">查無紀錄</td></tr>';
      var ratio = (r.margin_balance > 0 && r.short_balance != null)
        ? r.short_balance / r.margin_balance * 100 : null;
      return '<tr class="ai2-clickable" data-ai2-detail="' + esc(code) + '"><td>' + codeCell(code) + '</td>' +
        '<td class="ai2-num">' + fmtInt(r.margin_balance) + '<br><span class="' + dirCls(r.margin_change) + ' ai2-small">' + fmtSignedInt(r.margin_change) + '</span></td>' +
        '<td class="ai2-num">' + fmtInt(r.short_balance) + '<br><span class="' + dirCls(r.short_change) + ' ai2-small">' + fmtSignedInt(r.short_change) + '</span></td>' +
        '<td class="ai2-num">' + (ratio != null ? fmt(ratio, 1) + '%' : '—') + '</td>' +
        '<td class="ai2-num">' + (r.sbl_balance != null ? fmtInt(r.sbl_balance) : '—') + '</td>' +
        '<td class="ai2-num">' + (r.big1000_pct != null ? fmt(r.big1000_pct, 1) + '%' : '—') + '</td></tr>';
    }).join('');
    function rank(title, key, ascending) {
      var all = Object.keys(chips.rows || {}).map(function (code) {
        return { code: code, val: chips.rows[code][key] };
      }).filter(function (x) { return x.val != null && D.masterMap[x.code]; })
        .sort(function (a, b) { return ascending ? a.val - b.val : b.val - a.val; }).slice(0, 10);
      if (!all.length) return '';
      return '<div class="ai2-card"><p class="ai2-card-title">' + esc(title) + '</p>' +
        all.map(function (x) {
          return '<div class="ai2-kv ai2-clickable" data-ai2-detail="' + esc(x.code) + '"><span>' +
            codeCell(x.code) + '</span><span class="' + dirCls(x.val) + '">' + fmtSignedInt(x.val) + ' 張</span></div>';
        }).join('') + '</div>';
    }
    var errHtml = (chips.errors && chips.errors.length)
      ? noteLine('<span class="ai2-warn">籌碼資料警告：' + chips.errors.map(esc).join('；') + '</span>') : '';
    return '<p class="ai2-sub">自選籌碼總覽（單位：張；括號外為餘額、下行小字為單日增減）</p>' +
      '<div class="ai2-table-wrap"><table class="ai2-table"><thead><tr>' +
      '<th>股票</th><th>融資餘額</th><th>融券餘額</th><th>券資比</th><th>借券餘額</th><th>大戶&gt;1000張</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
      '<div class="ai2-grid">' +
      rank('融資增加前 10', 'margin_change') +
      rank('融資減少前 10', 'margin_change', true) +
      rank('借券餘額增加前 10', 'sbl_change') +
      rank('融券增加前 10', 'short_change') +
      '</div>' + errHtml +
      noteLine('日期：融資融券 ' + esc(chips.margin_date || '—') +
        (chips.margin_tpex_date && chips.margin_tpex_date !== chips.margin_date
          ? '（上櫃 ' + esc(chips.margin_tpex_date) + '）' : '') +
        '；借券 ' + esc(chips.sbl_date || '—') + '；集保大戶 ' + esc(chips.tdcc_date || '—') +
        '。來源：' + esc(chips.source || '') + '。盤後公布，非即時；排行僅含主檔內股票。') + aiDataNote();
  }

  /* ---- 9 多條件選股器 ---- */
  function screenerResultHtml(result, criteria) {
    var inst = (D.ai && D.ai.institutional) || {};
    if (!result.rows.length) {
      return '<div class="ai2-empty">無符合條件的股票（篩選範圍 ' + result.universe +
        ' 檔，其中有即時報價 ' + result.withQuote + ' 檔）。' +
        (result.withQuote < result.universe * 0.5
          ? '報價覆蓋不足，請先按「抓全市場報價」再篩選。' : '請放寬條件。') + '</div>';
    }
    var shown = result.rows.slice(0, 100);
    var rows = shown.map(function (r) {
      return '<tr class="ai2-clickable" data-ai2-detail="' + esc(r.code) + '"><td>' + codeCell(r.code) +
        '<br><span class="ai2-small">' + esc(r.industry) + '</span></td>' +
        '<td class="ai2-num">' + (r.price != null ? fmt(r.price) : '—') + '</td>' +
        '<td class="ai2-num ' + dirCls(r.changePct) + '">' + fmtPct(r.changePct) + '</td>' +
        '<td class="ai2-num">' + (r.volRatio != null ? fmt(r.volRatio) : '—') + '</td>' +
        '<td class="ai2-num">' + (r.inst ? fmtSignedInt(r.inst.total) : '—') +
        '<br><span class="ai2-small">連' + (r.inst
          ? (r.inst.streak_total > 0 ? '買' + r.inst.streak_total : r.inst.streak_total < 0 ? '賣' + (-r.inst.streak_total) : '—')
          : '—') + '</span></td>' +
        '<td class="ai2-num">' + (r.pe2027 != null ? fmt(r.pe2027, 1) + ' 倍' : '—') + '</td></tr>';
    }).join('');
    return '<p class="ai2-sub">符合 ' + result.rows.length + ' 檔' +
      (result.rows.length > shown.length ? '（顯示前 ' + shown.length + ' 檔，依法人連買天數、量比排序）' : '') +
      '；篩選範圍 ' + result.universe + ' 檔、有報價 ' + result.withQuote + ' 檔</p>' +
      '<div class="ai2-table-wrap"><table class="ai2-table"><thead><tr>' +
      '<th>股票</th><th>現價</th><th>漲跌幅</th><th>量比</th><th>法人買賣超（張）</th><th>2027E 本益比</th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
      noteLine('法人資料日期 ' + esc(inst.date || '—') + '（盤後）；量比＝今日量÷過去20日均量（盤中未校正時間）；' +
        '本益比僅有 EPS 資料者可算（目前我們模型 4 檔' + (D.ai && D.ai.eps ? '＋ai.json EPS 欄位' : '') +
        '），其餘顯示「—」，設定本益比上限時無 EPS 者會被排除。點列開啟個股詳情。');
  }

  /* ---- 10 策略回測進階 ---- */
  function backtestResultHtml(res, label) {
    if (res.error) return '<div class="ai2-empty">' + esc(res.error) + '</div>';
    if (!res.count) {
      return '<div class="ai2-empty">此條件在樣本期間（' + esc(res.from || '—') + ' ～ ' + esc(res.to || '—') +
        '，' + res.sampleDays + ' 日）內無任何訊號。請放寬門檻或換策略/範圍。</div>';
    }
    function kv(k, v, cls) {
      return '<div class="ai2-kv"><span>' + k + '</span><span class="' + (cls || '') + '">' + v + '</span></div>';
    }
    var recent = res.trades.slice(-15).reverse().map(function (t) {
      return '<tr class="ai2-clickable" data-ai2-detail="' + esc(t.code) + '"><td>' + codeCell(t.code) + '</td>' +
        '<td>' + esc(t.entryDate) + ' → ' + esc(t.exitDate) + '</td>' +
        '<td class="ai2-num">' + fmt(t.entry) + ' → ' + fmt(t.exit) + '</td>' +
        '<td class="ai2-num ' + dirCls(t.ret) + '">' + fmtPct(t.ret) + '</td></tr>';
    }).join('');
    return '<p class="ai2-sub">' + esc(label) + '｜持有 ' + res.holdDays + ' 日</p>' +
      '<div class="ai2-grid"><div class="ai2-card">' +
      kv('交易次數', fmtInt(res.count) + ' 筆') +
      kv('勝率', fmt(res.winRate, 1) + '%') +
      kv('平均報酬/筆', fmtPct(res.avgRet), dirCls(res.avgRet)) +
      kv('中位數報酬/筆', fmtPct(res.medianRet), dirCls(res.medianRet)) +
      kv('最佳 / 最差單筆', fmtPct(res.best) + ' / ' + fmtPct(res.worst)) +
      kv('累計報酬（每日等權複利近似）', fmtPct(res.cumRet, 1), dirCls(res.cumRet)) +
      kv('最大回撤（資金曲線近似）', fmtPct(res.maxDrawdown, 1), 'ai2-down') +
      '</div></div>' +
      '<p class="ai2-sub">最近 15 筆交易</p>' +
      '<div class="ai2-table-wrap"><table class="ai2-table"><thead><tr>' +
      '<th>股票</th><th>進場 → 出場</th><th>價格</th><th>報酬</th></tr></thead>' +
      '<tbody>' + recent + '</tbody></table></div>' +
      noteLine('樣本僅 ' + res.sampleDays + ' 個交易日（' + esc(res.from || '—') + ' ～ ' + esc(res.to || '—') +
        '），樣本很小、結果不具統計顯著性；訊號日收盤進場、持有期滿收盤出場，未計手續費/證交稅/滑價，' +
        '同一檔股票訊號可重疊，累計報酬與最大回撤為「同一出場日交易等權平均、逐日複利」的近似值，非真實資金曲線。過去績效不代表未來。');
  }

  /* ---- 11 美股連動 ---- */
  function loadUsWatchlist() {
    try {
      var raw = localStorage.getItem(US_KEY);
      if (raw) {
        var arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          return arr.map(function (s) { return String(s).toUpperCase(); })
            .filter(function (s) { return /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s); });
        }
      }
    } catch (e) { /* localStorage 不可用時用預設 */ }
    return US_DEFAULT.slice();
  }
  function saveUsWatchlist(list) {
    try { localStorage.setItem(US_KEY, JSON.stringify(list)); } catch (e) { /* 忽略 */ }
  }
  function usHtml(list) {
    if (!list.length) return '<div class="ai2-empty">美股清單是空的，輸入代碼加入（例：AXTI、NVDA）。</div>';
    if (D.usError && !Object.keys(D.usQuotes).length) {
      return '<div class="ai2-empty"><span class="ai2-warn">' + esc(D.usError) + '</span></div>';
    }
    var ctx = { quotes: allQuotes(), history: D.history, news: (D.ai && D.ai.news) || [] };
    var themeByKey = {};
    THEMES.forEach(function (t) { themeByKey[t.key] = themeHeat(t, ctx); });
    var rows = list.map(function (sym) {
      var q = D.usQuotes[sym];
      if (!q) {
        return '<tr><td><span class="ai2-code">' + esc(sym) + '</span></td>' +
          '<td colspan="4" class="ai2-small">尚無報價（代碼可能錯誤或來源無此股）</td>' +
          '<td><button type="button" class="btn btn-small" data-ai2-us-remove="' + esc(sym) + '">移除</button></td></tr>';
      }
      var mainPrice = q.extLast != null ? q.extLast : q.last;
      var mainChg = q.extLast != null ? q.extChangePct : q.changePct;
      var extLabel = q.extLast != null
        ? (q.extType === 'PRE_MKT' ? '盤前' : q.extType === 'POST_MKT' ? '盤後' : '延長盤')
        : '一般盤';
      var links = (US_TW_LINK[sym] || []).map(function (key) {
        var res = themeByKey[key];
        return res ? esc(res.theme.name) + ' <span class="' + dirCls(res.avgChangePct) + '">' +
          fmtPct(res.avgChangePct) + '</span>' : '';
      }).filter(Boolean).join('；');
      return '<tr><td><span class="ai2-code">' + esc(sym) + '</span> <span class="ai2-small">' + esc(q.name) + '</span></td>' +
        '<td class="ai2-num ' + dirCls(mainChg) + '">' + fmt(mainPrice) + '<br><span class="ai2-small">' +
        extLabel + ' ' + fmtPct(mainChg) + '</span></td>' +
        '<td class="ai2-num">' + fmt(q.last) + '<br><span class="ai2-small">前收盤/一般盤 ' + fmtPct(q.changePct) + '</span></td>' +
        '<td class="ai2-small">' + esc(cnbcDelayLabel(q)) +
        (q.extTime ? '<br>延長盤 ' + fmtTimeTaipei(new Date(q.extTime)) + '（台北）' : '') + '</td>' +
        '<td class="ai2-small">' + (links || '—') + '</td>' +
        '<td><button type="button" class="btn btn-small" data-ai2-us-remove="' + esc(sym) + '">移除</button></td></tr>';
    }).join('');
    return (D.usError ? noteLine('<span class="ai2-warn">' + esc(D.usError) + '</span>') : '') +
      '<div class="ai2-table-wrap"><table class="ai2-table"><thead><tr>' +
      '<th>美股</th><th>最新（美元）</th><th>一般盤</th><th>時間/延遲</th><th>台股對照族群今日平均</th><th></th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
      noteLine('來源：' + esc(D.usSource || 'CNBC 直連') + '，抓取時間 ' +
        (D.usFetchedAt ? fmtTimeTaipei(D.usFetchedAt) : '—') + '（台北），每 60 秒自動更新（分頁開啟時）。' +
        '盤前/盤後價與一般盤收盤分開標示；延遲依來源 realTime 標記與成交時間計算。' +
        '台股對照族群為研究員整理的連動關係（非統計迴歸），族群漲跌為成分股等權平均。清單保存在此瀏覽器（' + US_KEY + '）。');
  }

  /* ---- 12 宏觀儀表 ---- */
  function macroHtml() {
    var cards = MACRO_DEFS.map(function (def) {
      var q = D.macroQuotes[def.symbol];
      if (!q) {
        return '<div class="ai2-card"><p class="ai2-card-title">' + esc(def.name) + '</p>' +
          '<p class="ai2-small">尚無報價</p></div>';
      }
      var chgText = def.key === 'US10Y' && q.change != null
        ? (q.change > 0 ? '+' : '') + fmt(q.change * 100, 1) + ' bp（' + fmtPct(q.changePct) + '）'
        : fmtPct(q.changePct);
      return '<div class="ai2-card"><p class="ai2-card-title">' + esc(def.name) +
        ' <span class="ai2-code">' + esc(def.symbol) + '</span></p>' +
        '<p class="ai2-big ' + dirCls(q.changePct) + '">' + fmt(q.last, def.decimals) + esc(def.unit) + '</p>' +
        '<div class="ai2-kv"><span>漲跌</span><span class="' + dirCls(q.changePct) + '">' + chgText + '</span></div>' +
        '<div class="ai2-kv"><span>前收</span><span>' + fmt(q.prevClose, def.decimals) + '</span></div>' +
        '<p class="ai2-small">' + esc(cnbcDelayLabel(q)) + '</p></div>';
    }).join('');
    var today = taipeiToday();
    var next = FOMC_2027.filter(function (m) { return m.end >= today; })[0];
    var fomcRows = FOMC_2027.map(function (m) {
      var isNext = next && m.start === next.start;
      var past = m.end < today;
      return '<tr class="' + (past ? 'ai2-past' : '') + '"><td>' + esc(m.start) + ' ～ ' + esc(m.end) +
        (isNext ? ' <span class="ai2-badge ai2-badge-soon">下一場</span>' : '') + '</td>' +
        '<td>' + (m.decision ? '利率決策（第二天公布）' : esc(m.note || '無決策')) + '</td></tr>';
    }).join('');
    return (D.macroError ? noteLine('<span class="ai2-warn">' + esc(D.macroError) + '</span>') : '') +
      '<div class="ai2-grid">' + cards + '</div>' +
      noteLine('來源：' + esc(D.macroSource || 'CNBC 直連') + '（代碼 US10Y／.DXY／.VIX／CLcv1／GCcv1，2026-12-28 實測 CORS 允許跨域），抓取時間 ' +
        (D.macroFetchedAt ? fmtTimeTaipei(D.macroFetchedAt) : '—') + '（台北），每 60 秒自動更新（分頁開啟時）；' +
        '期貨（原油/黃金）來源標示非即時，延遲約 10 分鐘，卡片依成交時間計算標示。') +
      '<p class="ai2-sub">Fed FOMC 2027 會議日期</p>' +
      '<div class="ai2-table-wrap"><table class="ai2-table"><thead><tr><th>會議日期</th><th>內容</th></tr></thead>' +
      '<tbody>' + fomcRows + '</tbody></table></div>' +
      noteLine('來源：' + esc(FOMC_SOURCE) + '。<a class="ai2-link" href="' + FOMC_URL +
        '" target="_blank" rel="noopener">Federal Reserve 官方新聞稿</a>。日期為 tentative，可能異動，請以 Fed 公告為準。');
  }

  /* 個股詳情三段（供 app.js 彈窗整合） */
  function detailHtml(code) {
    var html = '';
    if (REPORTS[code]) {
      html += '<h3 class="ai2-sub">深度報告摘要（我們模型 ' + REPORTS[code].modelDate + '）</h3>' + reportCardHtml(code);
    }
    html += '<h3 class="ai2-sub">技術指標</h3>' + technicalHtml(code);
    html += '<h3 class="ai2-sub">籌碼進階</h3>' + chipsHtml(code);
    return html;
  }

  /* ================= UI ================= */
  var TABS = [
    { key: 'report', label: '深度報告' },
    { key: 'theme', label: '主題熱度' },
    { key: 'events', label: '法說' },
    { key: 'valuation', label: '估值河流' },
    { key: 'tech', label: '技術指標' },
    { key: 'chips', label: '籌碼進階' },
    { key: 'screener', label: '選股器' },
    { key: 'backtest', label: '回測進階' },
    { key: 'us', label: '美股連動' },
    { key: 'macro', label: '宏觀' }
  ];
  var UI = {
    root: null, activeTab: 'report', expandedTheme: null,
    valuationCode: '4991', techCode: '4991', chipsCode: '4991',
    eventsFilter: 'all', usList: null, timers: [], rendered: {}, reportQueryCode: null
  };
  function el(id) { return document.getElementById(id); }
  function setBody(tab, html) {
    var node = el('ai2Body-' + tab);
    if (node && UI.rendered[tab] !== html) { node.innerHTML = html; UI.rendered[tab] = html; }
  }
  function skeletonHtml() {
    var tabs = TABS.map(function (t) {
      return '<button type="button" class="ai2-tab-btn' + (t.key === UI.activeTab ? ' is-active' : '') +
        '" data-ai2-tab="' + t.key + '" role="tab" aria-selected="' + (t.key === UI.activeTab) + '">' +
        t.label + '</button>';
    }).join('');
    function panel(key, inner) {
      return '<div class="ai2-tab-panel" id="ai2Panel-' + key + '"' +
        (key === UI.activeTab ? '' : ' hidden') + '>' + inner + '</div>';
    }
    function codeForm(prefix, placeholder, btnLabel) {
      return '<div class="ai2-form"><label class="ai2-field"><span>股票代碼</span>' +
        '<input class="ai2-input" id="' + prefix + 'Code" type="text" inputmode="text" autocomplete="off" spellcheck="false" placeholder="' + placeholder + '"></label>' +
        '<button type="button" class="btn" id="' + prefix + 'Btn">' + btnLabel + '</button></div>';
    }
    return '<div class="ai2-tabs" role="tablist" aria-label="AI 功能第二批分頁">' + tabs + '</div>' +
      '<div id="ai2DetailBox" hidden></div>' +
      panel('report',
        codeForm('ai2Report', '例：2330（查有無報告）', '查詢報告') +
        '<div id="ai2Body-report"><div class="ai2-empty">載入中…</div></div>') +
      panel('theme', '<div id="ai2Body-theme"><div class="ai2-empty">載入中…</div></div>') +
      panel('events',
        '<div class="ai2-form"><button type="button" class="btn btn-small" data-ai2-events-filter="all">全部事件</button>' +
        '<button type="button" class="btn btn-small" data-ai2-events-filter="calls">只看法說/論壇</button></div>' +
        '<div id="ai2Body-events"><div class="ai2-empty">載入中…</div></div>') +
      panel('valuation',
        '<div class="ai2-form"><label class="ai2-field"><span>模型股</span>' +
        '<select class="ai2-select" id="ai2ValuationSelect">' +
        Object.keys(REPORTS).map(function (c) {
          return '<option value="' + c + '"' + (c === UI.valuationCode ? ' selected' : '') + '>' +
            c + ' ' + esc(REPORTS[c].name) + '</option>';
        }).join('') + '</select></label>' +
        '<label class="ai2-field"><span>或輸入代碼（優先）</span>' +
        '<input class="ai2-input" id="ai2ValuationCode" type="text" autocomplete="off" spellcheck="false" placeholder="例：2330"></label>' +
        '<button type="button" class="btn" id="ai2ValuationBtn">查詢</button></div>' +
        '<div id="ai2Body-valuation"><div class="ai2-empty">載入中…</div></div>') +
      panel('tech',
        codeForm('ai2Tech', '例：4991', '查詢指標') +
        '<div id="ai2Body-tech"><div class="ai2-empty">載入中…</div></div>') +
      panel('chips',
        codeForm('ai2Chips', '例：4991', '查詢籌碼') +
        '<div id="ai2Body-chips"><div class="ai2-empty">載入中…</div></div>') +
      panel('screener',
        '<div class="ai2-form">' +
        '<label class="ai2-field"><span>法人連買 ≥（天）</span><select class="ai2-select" id="ai2ScrStreak">' +
        '<option value="">不限</option><option value="1">1</option><option value="2">2</option>' +
        '<option value="3">3</option><option value="5">5</option></select></label>' +
        '<label class="ai2-field"><span>外資連買 ≥（天）</span><select class="ai2-select" id="ai2ScrForeign">' +
        '<option value="">不限</option><option value="1">1</option><option value="2">2</option>' +
        '<option value="3">3</option><option value="5">5</option></select></label>' +
        '<label class="ai2-field"><span>量比 ≥</span><input class="ai2-input" id="ai2ScrVol" type="number" step="any" min="0" placeholder="例：2"></label>' +
        '<label class="ai2-field"><span>漲跌幅 ≥ %</span><input class="ai2-input" id="ai2ScrChgMin" type="number" step="any" placeholder="例：3"></label>' +
        '<label class="ai2-field"><span>漲跌幅 ≤ %</span><input class="ai2-input" id="ai2ScrChgMax" type="number" step="any" placeholder="例：9"></label>' +
        '<label class="ai2-field"><span>2027E 本益比 ≤（僅有 EPS 者）</span><input class="ai2-input" id="ai2ScrPe" type="number" step="any" min="0" placeholder="例：25"></label>' +
        '<label class="ai2-field"><span>產業</span><select class="ai2-select" id="ai2ScrIndustry"><option value="">全部產業</option></select></label>' +
        '<label class="ai2-field"><span>主題</span><select class="ai2-select" id="ai2ScrTheme"><option value="">全部</option>' +
        THEMES.map(function (t) { return '<option value="' + t.key + '">' + esc(t.name) + '</option>'; }).join('') +
        '</select></label>' +
        '<button type="button" class="btn" id="ai2ScrBtn">開始篩選</button>' +
        '<button type="button" class="btn btn-ghost" id="ai2ScrFetchAllBtn">抓全市場報價</button>' +
        '</div><p class="ai2-form-msg" id="ai2ScrMsg" aria-live="polite"></p>' +
        '<div id="ai2Body-screener"><div class="ai2-empty">設定條件後按「開始篩選」。報價覆蓋不足時先按「抓全市場報價」（約 12 批鉅亨請求）。</div></div>') +
      panel('backtest',
        '<div class="ai2-form">' +
        '<label class="ai2-field"><span>策略</span><select class="ai2-select" id="ai2BtStrategy">' +
        '<option value="rsi">RSI 低檔買進</option>' +
        '<option value="ma_cross">MA5 上穿 MA20</option>' +
        '<option value="volume">爆量上漲</option>' +
        '<option value="breakout">突破 N 日高</option>' +
        '<option value="drop">大跌承接</option></select></label>' +
        '<label class="ai2-field"><span id="ai2BtThrLabel">門檻（RSI &lt;）</span>' +
        '<input class="ai2-input" id="ai2BtThr" type="number" step="any" value="30"></label>' +
        '<label class="ai2-field"><span>持有天數</span><select class="ai2-select" id="ai2BtHold">' +
        '<option value="1">1 日</option><option value="3" selected>3 日</option>' +
        '<option value="5">5 日</option><option value="10">10 日</option></select></label>' +
        '<label class="ai2-field"><span>範圍</span><select class="ai2-select" id="ai2BtScope">' +
        '<option value="watchlist">自選清單</option>' +
        THEMES.map(function (t) { return '<option value="theme:' + t.key + '">主題：' + esc(t.name) + '</option>'; }).join('') +
        '<option value="all">全市場（不含 ETF）</option></select></label>' +
        '<button type="button" class="btn" id="ai2BtBtn">執行回測</button></div>' +
        '<div id="ai2Body-backtest"><div class="ai2-empty">設定策略後按「執行回測」。樣本僅近 31 日，結果僅供參考。</div></div>') +
      panel('us',
        '<div class="ai2-form"><label class="ai2-field"><span>新增美股代碼</span>' +
        '<input class="ai2-input" id="ai2UsInput" type="text" autocomplete="off" spellcheck="false" placeholder="例：TSM、AMD"></label>' +
        '<button type="button" class="btn" id="ai2UsAddBtn">加入</button>' +
        '<button type="button" class="btn btn-ghost" id="ai2UsRefreshBtn">立即更新</button></div>' +
        '<p class="ai2-form-msg" id="ai2UsMsg" aria-live="polite"></p>' +
        '<div id="ai2Body-us"><div class="ai2-empty">美股報價載入中…</div></div>') +
      panel('macro',
        '<div class="ai2-form"><button type="button" class="btn btn-ghost" id="ai2MacroRefreshBtn">立即更新</button></div>' +
        '<div id="ai2Body-macro"><div class="ai2-empty">宏觀報價載入中…</div></div>') +
      '<p class="ai2-note">AI 功能第二批：深度報告／主題熱度／法說／估值／技術／籌碼／選股／回測／美股／宏觀。' +
      '規則式計算，非即時 AI 生成，不提供投資建議。</p>';
  }

  function switchTab(key, code) {
    UI.activeTab = key;
    TABS.forEach(function (t) {
      var panel = el('ai2Panel-' + t.key);
      if (panel) panel.hidden = t.key !== key;
    });
    Array.prototype.forEach.call(UI.root.querySelectorAll('[data-ai2-tab]'), function (btn) {
      var on = btn.getAttribute('data-ai2-tab') === key;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    fillIndustryOptions();
    if (code) {
      if (key === 'valuation') UI.valuationCode = code;
      if (key === 'tech') UI.techCode = code;
      if (key === 'chips') UI.chipsCode = code;
    }
    renderTab(key);
  }
  function neededQuoteCodes(tab) {
    var codes = Object.keys(REPORTS).concat(D.watchlist);
    if (tab === 'theme' || tab === 'us') {
      THEMES.forEach(function (t) { codes = codes.concat(t.codes); });
    }
    if (tab === 'valuation') codes.push(UI.valuationCode);
    if (tab === 'tech') codes.push(UI.techCode);
    if (tab === 'chips') codes.push(UI.chipsCode);
    return Array.from(new Set(codes));
  }
  function renderTab(tab) {
    syncFromApp();
    var jobs = [ensureQuotes(neededQuoteCodes(tab), 45000)];
    if (tab === 'us') {
      if (!UI.usList) UI.usList = loadUsWatchlist();
      if (!D.usFetchedAt || Date.now() - D.usFetchedAt.getTime() > 55000) {
        jobs.push(loadUsQuotes(UI.usList));
      }
    }
    if (tab === 'macro' && (!D.macroFetchedAt || Date.now() - D.macroFetchedAt.getTime() > 55000)) {
      jobs.push(loadMacroQuotes());
    }
    return Promise.all(jobs).then(function () {
      if (tab === 'report') setBody('report', (UI.reportQueryCode ? reportCardHtml(UI.reportQueryCode) : '') + reportHtml());
      else if (tab === 'theme') setBody('theme', themeHtml(UI.expandedTheme));
      else if (tab === 'events') setBody('events', eventsHtml(UI.eventsFilter));
      else if (tab === 'valuation') {
        setBody('valuation', valuationHtml(UI.valuationCode));
        drawValuationChart(UI.valuationCode);
      } else if (tab === 'tech') {
        setBody('tech', technicalHtml(UI.techCode) + techWatchlistHtml());
      } else if (tab === 'chips') {
        setBody('chips', chipsHtml(UI.chipsCode) + chipsTabHtml());
      } else if (tab === 'us') {
        if (!UI.usList) UI.usList = loadUsWatchlist();
        setBody('us', usHtml(UI.usList));
      } else if (tab === 'macro') setBody('macro', macroHtml());
      var note = el('ai2Note');
      if (note) {
        note.textContent = D.aiError ? 'ai.json 載入失敗，即時功能照常'
          : 'ai.json ' + ((D.ai && D.ai.generated_at) || '載入中…');
      }
    }).catch(function () { /* 單一來源失敗不卡 UI，各區塊自行標示 */ });
  }
  function openDetail(code) {
    if (typeof window !== 'undefined' && typeof window.openModal === 'function') {
      window.openModal(code);
      return;
    }
    var box = el('ai2DetailBox');
    if (!box) return;
    box.hidden = false;
    box.innerHTML = '<div class="ai2-card"><p class="ai2-card-title">' + codeCell(code) + ' 詳情 ' +
      '<button type="button" class="btn btn-small" id="ai2DetailClose">關閉</button></p>' +
      detailHtml(code) + '</div>';
    var close = el('ai2DetailClose');
    if (close) close.addEventListener('click', function () { box.hidden = true; box.innerHTML = ''; });
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  function resolveCodeInput(inputId) {
    var node = el(inputId);
    var raw = node ? String(node.value || '').trim() : '';
    if (!raw) return null;
    if (/^\d{4,6}[A-Za-z]?$/.test(raw)) return raw.toUpperCase();
    var hit = D.master.filter(function (row) { return String(row[1]).indexOf(raw) !== -1; })[0];
    return hit ? String(hit[0]) : raw;
  }
  function bindEvents() {
    UI.root.addEventListener('click', function (e) {
      var tabBtn = e.target.closest('[data-ai2-tab]');
      if (tabBtn) { switchTab(tabBtn.getAttribute('data-ai2-tab')); return; }
      var gotoBtn = e.target.closest('[data-ai2-goto]');
      if (gotoBtn) {
        switchTab(gotoBtn.getAttribute('data-ai2-goto'), gotoBtn.getAttribute('data-ai2-code'));
        return;
      }
      var themeBtn = e.target.closest('[data-ai2-theme]');
      if (themeBtn) {
        var key = themeBtn.getAttribute('data-ai2-theme');
        UI.expandedTheme = UI.expandedTheme === key ? null : key;
        UI.rendered.theme = null;
        renderTab('theme');
        return;
      }
      var filterBtn = e.target.closest('[data-ai2-events-filter]');
      if (filterBtn) {
        UI.eventsFilter = filterBtn.getAttribute('data-ai2-events-filter');
        UI.rendered.events = null;
        renderTab('events');
        return;
      }
      var removeBtn = e.target.closest('[data-ai2-us-remove]');
      if (removeBtn) {
        var sym = removeBtn.getAttribute('data-ai2-us-remove');
        UI.usList = (UI.usList || loadUsWatchlist()).filter(function (s) { return s !== sym; });
        saveUsWatchlist(UI.usList);
        UI.rendered.us = null;
        renderTab('us');
        return;
      }
      var detailNode = e.target.closest('[data-ai2-detail]');
      if (detailNode && !e.target.closest('button[data-ai2-goto]')) {
        openDetail(detailNode.getAttribute('data-ai2-detail'));
      }
    });
    function on(id, event, fn) { var n = el(id); if (n) n.addEventListener(event, fn); }
    on('ai2ReportBtn', 'click', function () {
      var code = resolveCodeInput('ai2ReportCode');
      if (!code) return;
      UI.reportQueryCode = code;
      ensureQuotes([code], 45000).then(function () {
        UI.rendered.report = null;
        renderTab('report');
      });
    });
    on('ai2ValuationBtn', 'click', function () {
      var code = resolveCodeInput('ai2ValuationCode') || el('ai2ValuationSelect').value;
      UI.valuationCode = code;
      UI.rendered.valuation = null;
      renderTab('valuation');
    });
    on('ai2ValuationSelect', 'change', function () {
      UI.valuationCode = el('ai2ValuationSelect').value;
      UI.rendered.valuation = null;
      renderTab('valuation');
    });
    on('ai2TechBtn', 'click', function () {
      var code = resolveCodeInput('ai2TechCode');
      if (!code) return;
      UI.techCode = code; UI.rendered.tech = null; renderTab('tech');
    });
    on('ai2ChipsBtn', 'click', function () {
      var code = resolveCodeInput('ai2ChipsCode');
      if (!code) return;
      UI.chipsCode = code; UI.rendered.chips = null; renderTab('chips');
    });
    on('ai2ScrFetchAllBtn', 'click', function () {
      if (D.scanningAll) return;
      D.scanningAll = true;
      var msg = el('ai2ScrMsg');
      var codes = D.master.map(function (row) { return String(row[0]); });
      D.scanProgress = function (pct) { if (msg) msg.textContent = '抓全市場報價中… ' + pct + '%'; };
      fetchTwQuotes(codes).then(function (ok) {
        D.scanningAll = false; D.scanProgress = null;
        if (msg) msg.textContent = '全市場報價更新完成（' + ok + '/' + codes.length + ' 檔），可開始篩選。';
      });
    });
    on('ai2ScrBtn', 'click', function () {
      syncFromApp(); fillIndustryOptions();
      function val(id) { var n = el(id); return n && n.value !== '' ? Number(n.value) : null; }
      var criteria = {
        streakTotal: val('ai2ScrStreak'), streakForeign: val('ai2ScrForeign'),
        volRatio: val('ai2ScrVol'), chgMin: val('ai2ScrChgMin'), chgMax: val('ai2ScrChgMax'),
        peMax: val('ai2ScrPe'),
        industry: el('ai2ScrIndustry').value || null,
        themeKey: el('ai2ScrTheme').value || null
      };
      var result = screenStocks(criteria, {
        master: D.master, quotes: allQuotes(), history: D.history, ai: D.ai
      });
      setBody('screener', screenerResultHtml(result, criteria));
    });
    var btLabels = {
      rsi: '門檻（RSI <）', ma_cross: '門檻（此策略不用）', volume: '門檻（量比 ≥）',
      breakout: '門檻（突破 N 日高，5–20）', drop: '門檻（單日跌幅 ≥ %）'
    };
    var btDefaults = { rsi: 30, ma_cross: '', volume: 2, breakout: 20, drop: 5 };
    on('ai2BtStrategy', 'change', function () {
      var s = el('ai2BtStrategy').value;
      el('ai2BtThrLabel').textContent = btLabels[s];
      el('ai2BtThr').value = btDefaults[s];
    });
    on('ai2BtBtn', 'click', function () {
      syncFromApp();
      var strategy = el('ai2BtStrategy').value;
      var thrRaw = el('ai2BtThr').value;
      var scope = el('ai2BtScope').value;
      var codes, label;
      if (scope === 'all') {
        codes = D.master.filter(function (row) { return row[2] !== 'ETF'; })
          .map(function (row) { return String(row[0]); });
        label = '全市場（不含 ETF，' + codes.length + ' 檔）';
      } else if (scope.indexOf('theme:') === 0) {
        var t = THEMES.filter(function (x) { return x.key === scope.slice(6); })[0];
        codes = t ? t.codes : [];
        label = '主題：' + (t ? t.name : scope);
      } else {
        codes = D.watchlist.length ? D.watchlist : ['1569', '8033', '4991', '2455'];
        label = '自選清單（' + codes.length + ' 檔）';
      }
      var stratNames = { rsi: 'RSI 低檔買進', ma_cross: 'MA5 上穿 MA20', volume: '爆量上漲',
                         breakout: '突破 N 日高', drop: '大跌承接' };
      var res = backtest({
        strategy: strategy,
        threshold: thrRaw === '' ? null : Number(thrRaw),
        holdDays: Number(el('ai2BtHold').value),
        codes: codes
      }, { history: D.history });
      setBody('backtest', backtestResultHtml(res,
        stratNames[strategy] + (thrRaw !== '' ? '（門檻 ' + thrRaw + '）' : '') + '｜' + label));
    });
    on('ai2UsAddBtn', 'click', function () {
      var input = el('ai2UsInput'), msg = el('ai2UsMsg');
      var sym = String(input.value || '').trim().toUpperCase();
      if (!/^[A-Z][A-Z0-9.\-]{0,9}$/.test(sym)) {
        if (msg) msg.textContent = '代碼格式不正確（英文字母開頭，例：TSM、BRK.B）。';
        return;
      }
      if (!UI.usList) UI.usList = loadUsWatchlist();
      if (UI.usList.indexOf(sym) === -1) {
        UI.usList.push(sym);
        saveUsWatchlist(UI.usList);
      }
      input.value = '';
      if (msg) msg.textContent = '';
      D.usFetchedAt = null; UI.rendered.us = null;
      renderTab('us');
    });
    on('ai2UsRefreshBtn', 'click', function () {
      D.usFetchedAt = null; UI.rendered.us = null; renderTab('us');
    });
    on('ai2MacroRefreshBtn', 'click', function () {
      D.macroFetchedAt = null; UI.rendered.macro = null; renderTab('macro');
    });
  }
  function fillIndustryOptions() {
    var select = el('ai2ScrIndustry');
    if (!select || select.options.length > 1) return;
    var seen = {};
    D.master.forEach(function (row) { if (row[2]) seen[row[2]] = true; });
    Object.keys(seen).sort().forEach(function (ind) {
      var opt = document.createElement('option');
      opt.value = ind; opt.textContent = ind;
      select.appendChild(opt);
    });
  }
  function init(rootOrId) {
    var root = typeof rootOrId === 'string' ? el(rootOrId) : rootOrId;
    if (!root) root = el('ai2Root');
    if (!root || UI.root === root) return Promise.resolve(false);
    UI.root = root;
    UI.usList = loadUsWatchlist();
    root.innerHTML = skeletonHtml();
    bindEvents();
    return loadOwnData().then(function () {
      fillIndustryOptions();
      return renderTab(UI.activeTab);
    }).then(function () {
      /* 自動更新：目前分頁每 20 秒重算（表單分頁不自動覆蓋結果）；
         ai.json 每 5 分鐘重抓。背景分頁暫停。 */
      var autoTabs = { report: 1, theme: 1, events: 1, valuation: 1, tech: 1, chips: 1, us: 1, macro: 1 };
      UI.timers.push(setInterval(function () {
        if (document.hidden) return;
        if (autoTabs[UI.activeTab]) renderTab(UI.activeTab);
      }, 20000));
      UI.timers.push(setInterval(function () {
        if (document.hidden) return;
        loadAi().then(function () {
          if (autoTabs[UI.activeTab]) { UI.rendered[UI.activeTab] = null; renderTab(UI.activeTab); }
        });
      }, 300000));
      return true;
    });
  }

  /* ================= 對外 API ================= */
  var API = {
    init: init,
    detailHtml: detailHtml,
    reportHtml: reportCardHtml,
    technicalHtml: technicalHtml,
    chipsHtml: chipsHtml,
    valuationHtml: valuationHtml,
    indicatorsForCode: indicatorsForCode,
    /* 純函式（測試/整合用） */
    indicatorsFromSeries: indicatorsFromSeries,
    themeHeat: themeHeat,
    screenStocks: screenStocks,
    backtest: backtest,
    peBands: peBands,
    epsOf: epsOf,
    parseCnbc: parseCnbc,
    cnbcDelayLabel: cnbcDelayLabel,
    REPORTS: REPORTS, THEMES: THEMES, FOMC_2027: FOMC_2027, MACRO_DEFS: MACRO_DEFS,
    _setDataForTest: function (data) {
      if (data.master) {
        D.master = data.master;
        D.masterMap = {};
        D.master.forEach(function (row) {
          D.masterMap[String(row[0])] = { code: String(row[0]), name: row[1] || '', industry: row[2] || '', type: row[3] || '' };
        });
      }
      if (data.history) D.history = data.history;
      if (data.ai) D.ai = data.ai;
      if (data.quotes) D.quotesOwn = data.quotes;
      if (data.watchlist) D.watchlist = data.watchlist;
      return D;
    },
    _data: D
  };
  if (typeof window !== 'undefined') {
    window.AI2 = API;
    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () {
          if (el('ai2Root')) init('ai2Root');
        });
      } else if (el('ai2Root')) {
        init('ai2Root');
      }
    }
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();

/* ===== 進階功能第三批：美股盤前盤後＋一年回測（feat-us/feat-backtest 內嵌） ===== */
'use strict';
/* 美股盤前 / 盤中 / 盤後價（feat-us.js，自包含模組）
 *
 * 整合方式（統籌整合時照做即可，不需改本檔）：
 *   1. index.html <head> 加：<link rel="stylesheet" href="feat-us.css">
 *   2. 想要的位置加容器：<div id="featUsRoot"></div>
 *   3. app.js 之後加：<script src="feat-us.js"></script>
 *      再呼叫 window.FeatUS.mount(document.getElementById('featUsRoot'))
 *      （mount 也接受 id 字串；回傳 { refresh, destroy }）
 *
 * 資料來源（2026-12-29 帶 Origin 實測查證）：
 *   CNBC quote API（與現站 CNBC 備援同一端點，CORS: *）：
 *   https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol
 *     ?symbols=AXTI|NVDA&requestMethod=itv&noform=1&partnerId=2&fund=1
 *     &exthrs=1&output=json
 *   exthrs=1 時每檔多帶 ExtendedMktQuote：
 *     { type: 'PRE_MKT'|'POST_MKT', last, change, change_pct,
 *       last_time（ISO 含 -0500/-0400 位移）, volume, volume_alt }
 *   主欄位：last / change / change_pct（一般盤；盤前時段 last 為前一
 *   交易日收盤）、previous_day_closing、curmktstatus（PRE_MKT 等）、
 *   realTime（注意：回傳是字串 "true"/"false"，不是布林）、exchange、name。
 *   實測範例（2026-12-29 15:11 台北 = 02:11 EST）：curmktstatus=PRE_MKT，
 *   ExtendedMktQuote.last_time 為 02:09 EST 的盤前成交 —— CNBC 的延長盤
 *   標示比一般認知的 04:00 ET 盤前更早，故時段標示以來源 type 為準，
 *   並同時顯示美東時鐘供對照，不自行改判。
 *
 * 清單存 localStorage 新 key tw-market-dashboard-us-ext-v1
 * （不動既有 tw-market-dashboard-us-watchlist-v1 與 watchlist/alerts/portfolio）。
 * 紅漲綠跌。延遲依來源 realTime 標記與成交時間計算明標，不假裝即時。
 */
(function () {

  var KEY = 'tw-market-dashboard-us-ext-v1';
  var DEFAULT_LIST = ['AXTI', 'NVDA', 'AVGO', 'MRVL', 'COHR'];
  var MAX_LIST = 20;
  var SYMBOL_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  var REFRESH_MS = 60000;

  /* ================= 工具 ================= */
  function isNum(v) { return v != null && v !== '' && isFinite(Number(v)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function fmt(v, d) {
    if (!isNum(v)) return '—';
    return Number(v).toLocaleString('en-US', {
      minimumFractionDigits: d == null ? 2 : d,
      maximumFractionDigits: d == null ? 2 : d
    });
  }
  function fmtSigned(v, d) {
    if (!isNum(v)) return '—';
    v = Number(v);
    return (v > 0 ? '+' : '') + fmt(v, d);
  }
  function fmtPct(v) {
    if (!isNum(v)) return '—';
    v = Number(v);
    return (v > 0 ? '+' : '') + v.toFixed(2) + '%';
  }
  function dirCls(v) {
    if (!isNum(v) || Number(v) === 0) return 'fu-flat';
    return Number(v) > 0 ? 'fu-up' : 'fu-down';
  }
  function pnum(s) {
    if (s == null) return null;
    var n = Number(String(s).replace(/[,%]/g, ''));
    return isFinite(n) ? n : null;
  }

  /* 美東時間零件（Intl 處理 EST/EDT 夏令時，不寫死 UTC 位移） */
  function etParts(date) {
    try {
      var parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', weekday: 'short',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
      }).formatToParts(date);
      var o = {};
      parts.forEach(function (p) { o[p.type] = p.value; });
      return {
        weekday: o.weekday, year: o.year, month: o.month, day: o.day,
        hour: Number(o.hour) % 24, minute: Number(o.minute), second: Number(o.second)
      };
    } catch (e) { return null; }
  }
  function etLabel(date) {
    var p = etParts(date);
    if (!p) return '—';
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return p.month + '/' + p.day + ' ' + pad(p.hour) + ':' + pad(p.minute) + ':' + pad(p.second);
  }
  function taipeiLabel(date) {
    try {
      return new Intl.DateTimeFormat('zh-TW', {
        timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
      }).format(date);
    } catch (e) { return '—'; }
  }

  /* 依美東時鐘判時段（一般認知：盤前 04:00–09:30、盤中 09:30–16:00、
     盤後 16:00–20:00 ET，週末休市；不含假日/提早收盤行事曆） */
  function clockSession(date) {
    var p = etParts(date || new Date());
    if (!p) return { key: 'closed', label: '休市' };
    if (p.weekday === 'Sat' || p.weekday === 'Sun') return { key: 'closed', label: '休市（週末）' };
    var mins = p.hour * 60 + p.minute;
    if (mins >= 4 * 60 && mins < 9 * 60 + 30) return { key: 'pre', label: '盤前' };
    if (mins >= 9 * 60 + 30 && mins < 16 * 60) return { key: 'reg', label: '盤中' };
    if (mins >= 16 * 60 && mins < 20 * 60) return { key: 'post', label: '盤後' };
    return { key: 'closed', label: '休市' };
  }
  /* CNBC 狀態字串 → 時段（未知值回 null，改用時鐘判） */
  function sourceSession(status) {
    if (!status) return null;
    var s = String(status).toUpperCase();
    if (s === 'PRE_MKT' || s === 'PRE' || s === 'PREMARKET') return { key: 'pre', label: '盤前' };
    if (s === 'POST_MKT' || s === 'POST' || s === 'AFTER_HOURS') return { key: 'post', label: '盤後' };
    if (s === 'REG_MKT' || s === 'REGULAR' || s === 'OPEN' || s === 'MKT_OPEN') return { key: 'reg', label: '盤中' };
    if (s === 'CLOSED' || s === 'MKT_CLOSED') return { key: 'closed', label: '休市' };
    return null;
  }

  /* CNBC 回應解析（純函式，可測） */
  function parseCnbc(json) {
    var rows = (json && json.FormattedQuoteResult &&
                json.FormattedQuoteResult.FormattedQuote) || [];
    var out = {};
    rows.forEach(function (r) {
      if (!r || !r.symbol || r.code !== 0) return;
      var ext = r.ExtendedMktQuote || null;
      out[r.symbol] = {
        symbol: r.symbol,
        name: r.name || r.altName || r.symbol,
        exchange: r.exchange || '',
        last: pnum(r.last),
        change: pnum(r.change),
        changePct: pnum(r.change_pct),
        prevClose: pnum(r.previous_day_closing),
        lastTime: r.last_time || null,
        /* realTime 回傳為字串 "true"/"false"（2026-12-29 實測），兩種都認 */
        realTime: r.realTime === true || r.realTime === 'true',
        status: r.curmktstatus || null,
        volumeAlt: r.volume_alt || null,
        extLast: ext ? pnum(ext.last) : null,
        extChange: ext ? pnum(ext.change) : null,
        extChangePct: ext ? pnum(ext.change_pct) : null,
        extTime: ext ? (ext.last_time || null) : null,
        extType: ext ? (ext.type || null) : null,
        extVolumeAlt: ext ? (ext.volume_alt || null) : null
      };
    });
    return out;
  }

  /* 一檔的顯示時段：curmktstatus 優先（盤中時 ExtendedMktQuote 可能殘留
     盤前報價，不可反客為主），其次延長盤 type，最後美東時鐘 */
  function quoteSession(q, now) {
    return sourceSession(q && q.status) ||
           sourceSession(q && q.extType) ||
           clockSession(now || new Date());
  }
  /* 是否顯示延長盤價：時段為盤前/盤後且延長盤 type 與時段相符 */
  function usesExt(q, now) {
    if (!q || q.extLast == null) return false;
    var sess = quoteSession(q, now);
    if (sess.key !== 'pre' && sess.key !== 'post') return false;
    var extSess = sourceSession(q.extType);
    return !extSess || extSess.key === sess.key;
  }

  /* 延遲明標：以「顯示中那個價」的成交時間為準 */
  function delayLabel(q, nowMs) {
    if (!q) return '—';
    var useExt = usesExt(q, nowMs ? new Date(nowMs) : new Date());
    var tRaw = useExt ? q.extTime : q.lastTime;
    if (!tRaw) return '成交時間不明';
    var t = new Date(tRaw);
    if (isNaN(t.getTime())) return '資料日期 ' + tRaw + '（一般盤收盤）';
    var lagMin = Math.round(((nowMs || Date.now()) - t.getTime()) / 60000);
    var when = 'ET ' + etLabel(t) + '／台北 ' + taipeiLabel(t);
    if (lagMin < 0) return when + '（來源時間在未來，僅供參考）';
    if (lagMin > 24 * 60) return '最近成交 ' + when + '（約 ' + Math.round(lagMin / 60) + ' 小時前）';
    if (!q.realTime) return '延遲約 ' + lagMin + ' 分（來源標示非即時）｜' + when;
    if (lagMin <= 15) return '即時（來源標示 realTime）｜成交 ' + when;
    return '最近成交 ' + when + '（約 ' + lagMin + ' 分前，非即時顯示）';
  }

  /* ================= 清單存取 ================= */
  function loadList() {
    try {
      var raw = localStorage.getItem(KEY);
      if (raw) {
        var arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          var seen = {}, out = [];
          arr.forEach(function (s) {
            s = String(s).toUpperCase().trim();
            if (SYMBOL_RE.test(s) && !seen[s]) { seen[s] = 1; out.push(s); }
          });
          return out.slice(0, MAX_LIST);
        }
      }
    } catch (e) { /* localStorage 不可用時用預設 */ }
    return DEFAULT_LIST.slice();
  }
  function saveList(list) {
    try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (e) { /* 忽略 */ }
  }

  /* ================= 抓價 ================= */
  function fetchJson(url, timeoutMs) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 10000) : null;
    return fetch(url, ctrl ? { signal: ctrl.signal } : undefined).then(function (resp) {
      if (timer) clearTimeout(timer);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      return resp.json();
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }
  function fetchCnbc(symbols) {
    var url = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol' +
      '?symbols=' + encodeURIComponent(symbols.join('|')) +
      '&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json';
    return fetchJson(url, 10000).then(parseCnbc);
  }

  /* ================= 掛載 ================= */
  function mount(el) {
    if (typeof el === 'string') el = document.getElementById(el);
    if (!el) throw new Error('FeatUS.mount: 找不到容器元素');

    var state = {
      list: loadList(),
      quotes: {},
      error: null,
      fetchedAt: null,
      loading: false,
      timer: null,
      destroyed: false
    };

    el.innerHTML =
      '<div class="fu-root">' +
        '<div class="fu-status" data-fu="status"></div>' +
        '<form class="fu-form" data-fu="form">' +
          '<label class="fu-field">加入美股代碼' +
            '<input class="fu-input" data-fu="input" type="text" placeholder="例：TSM、AMD"' +
            ' autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="10">' +
          '</label>' +
          '<button type="submit" class="fu-btn">加入</button>' +
          '<button type="button" class="fu-btn" data-fu="reset">還原預設清單</button>' +
          '<button type="button" class="fu-btn" data-fu="refresh">立即更新</button>' +
        '</form>' +
        '<p class="fu-msg" data-fu="msg" role="status"></p>' +
        '<div data-fu="body"><div class="fu-empty">美股報價載入中…</div></div>' +
        '<p class="fu-note">來源：CNBC quote API（exthrs=1 延長盤欄位 ExtendedMktQuote，' +
        '2026-12-29 實測 CORS 允許跨域），每 60 秒自動更新（頁面可見時）。' +
        '時段標示以來源 type／curmktstatus 為準（CNBC 盤前標示可能早於 04:00 ET），' +
        '並列美東時鐘對照；一般時段為盤前 04:00–09:30、盤中 09:30–16:00、盤後 16:00–20:00 ET' +
        '（不含美股假日／提早收盤行事曆）。盤前／盤後漲跌以「前一交易日一般盤收盤」為基準；' +
        '延長盤流動性低、價差大，僅供參考。清單保存在此瀏覽器（' + KEY + '）。</p>' +
      '</div>';

    var statusEl = el.querySelector('[data-fu="status"]');
    var bodyEl = el.querySelector('[data-fu="body"]');
    var msgEl = el.querySelector('[data-fu="msg"]');
    var inputEl = el.querySelector('[data-fu="input"]');

    function setMsg(text, warn) {
      msgEl.innerHTML = warn ? '<span class="fu-warn">' + esc(text) + '</span>' : esc(text);
    }

    function renderStatus() {
      var now = new Date();
      var clock = clockSession(now);
      /* 清單第一檔有來源狀態時，以來源時段為主標示 */
      var first = state.list.map(function (s) { return state.quotes[s]; })
        .filter(Boolean)[0];
      var sess = first ? quoteSession(first, now) : clock;
      var mismatch = sess.key !== clock.key;
      statusEl.innerHTML =
        '<span class="fu-badge fu-badge-' + sess.key + '">' + esc(sess.label) + '</span>' +
        '<span class="fu-clock">美東 ET ' + esc(etLabel(now)) +
        '｜台北 ' + esc(taipeiLabel(now)) + '</span>' +
        (mismatch
          ? '<span class="fu-clock">（依美東時鐘為「' + esc(clock.label) +
            '」，標示以 CNBC 來源狀態為準）</span>'
          : '') +
        (state.fetchedAt
          ? '<span class="fu-clock">抓取 ' + esc(taipeiLabel(state.fetchedAt)) + '（台北）</span>'
          : '');
    }

    function renderBody() {
      if (!state.list.length) {
        bodyEl.innerHTML = '<div class="fu-empty">清單是空的，輸入美股代碼加入' +
          '（例：AXTI、NVDA），或按「還原預設清單」。</div>';
        return;
      }
      if (state.error && !Object.keys(state.quotes).length) {
        bodyEl.innerHTML = '<div class="fu-empty"><span class="fu-warn">' +
          esc(state.error) + '</span></div>';
        return;
      }
      var now = new Date();
      var rows = state.list.map(function (sym) {
        var q = state.quotes[sym];
        var removeBtn = '<button type="button" class="fu-btn fu-btn-small" data-fu-remove="' +
          esc(sym) + '">移除</button>';
        if (!q) {
          return '<tr><td><span class="fu-sym">' + esc(sym) + '</span></td>' +
            '<td colspan="4" class="fu-small">' +
            (state.loading ? '載入中…' : '尚無報價（代碼可能錯誤或來源無此股）') +
            '</td><td>' + removeBtn + '</td></tr>';
        }
        var sess = quoteSession(q, now);
        var useExt = usesExt(q, now);
        var mainPrice = useExt ? q.extLast : q.last;
        var mainChg = useExt ? q.extChange : q.change;
        var mainPct = useExt ? q.extChangePct : q.changePct;
        var mainLabel = useExt ? sess.label + '價（vs 前收）'
          : (sess.key === 'reg' ? '盤中價' : '一般盤收盤');
        var regLabel = sess.key === 'reg' ? '前收' : '一般盤收盤';
        var volText = useExt
          ? (q.extVolumeAlt ? '延長盤量 ' + esc(q.extVolumeAlt) : '延長盤量 —')
          : (q.volumeAlt ? '成交量 ' + esc(q.volumeAlt) : '成交量 —');
        return '<tr>' +
          '<td><span class="fu-sym">' + esc(sym) + '</span>' +
            '<span class="fu-name" title="' + esc(q.name) + '">' + esc(q.name) +
            (q.exchange ? '｜' + esc(q.exchange) : '') + '</span></td>' +
          '<td><span class="fu-badge fu-badge-' + sess.key + '">' + esc(sess.label) + '</span></td>' +
          '<td><span class="fu-price ' + dirCls(mainPct) + '">' + fmt(mainPrice) + '</span>' +
            '<span class="fu-sub ' + dirCls(mainPct) + '">' + esc(mainLabel) + ' ' +
            fmtSigned(mainChg) + '（' + fmtPct(mainPct) + '）</span></td>' +
          '<td>' + fmt(q.last) +
            '<span class="fu-sub">' + esc(regLabel) + ' ' + fmtPct(q.changePct) +
            (q.prevClose != null && q.prevClose !== q.last
              ? '｜前收 ' + fmt(q.prevClose) : '') + '</span></td>' +
          '<td class="fu-time">' + esc(delayLabel(q)) +
            '<span class="fu-sub">' + volText + '</span></td>' +
          '<td>' + removeBtn + '</td></tr>';
      }).join('');
      bodyEl.innerHTML =
        (state.error
          ? '<p class="fu-msg"><span class="fu-warn">' + esc(state.error) + '（顯示上一筆）</span></p>'
          : '') +
        '<div class="fu-table-wrap"><table class="fu-table"><thead><tr>' +
        '<th>美股</th><th>時段</th><th>最新價（美元）</th><th>一般盤</th>' +
        '<th>成交時間／延遲</th><th></th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table></div>';
    }

    function render() { renderStatus(); renderBody(); }

    function refresh() {
      if (state.destroyed || state.loading) return Promise.resolve();
      if (!state.list.length) { state.quotes = {}; render(); return Promise.resolve(); }
      state.loading = true;
      return fetchCnbc(state.list).then(function (map) {
        state.quotes = map;
        state.error = null;
        state.fetchedAt = new Date();
        var missing = state.list.filter(function (s) { return !map[s]; });
        setMsg(missing.length
          ? '以下代碼來源無報價（請確認代碼）：' + missing.join('、')
          : '', !!missing.length);
      }).catch(function (e) {
        state.error = 'CNBC 美股報價抓取失敗：' + (e && e.message ? e.message : e);
      }).then(function () {
        state.loading = false;
        if (!state.destroyed) render();
      });
    }

    el.querySelector('[data-fu="form"]').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var sym = String(inputEl.value || '').toUpperCase().trim();
      if (!SYMBOL_RE.test(sym)) { setMsg('代碼格式不正確（英文字母開頭，例：NVDA、BRK.B）', true); return; }
      if (state.list.indexOf(sym) >= 0) { setMsg(sym + ' 已在清單中', true); return; }
      if (state.list.length >= MAX_LIST) { setMsg('清單最多 ' + MAX_LIST + ' 檔，請先移除', true); return; }
      state.list.push(sym);
      saveList(state.list);
      inputEl.value = '';
      setMsg('已加入 ' + sym);
      render();
      refresh();
    });
    el.querySelector('[data-fu="reset"]').addEventListener('click', function () {
      state.list = DEFAULT_LIST.slice();
      saveList(state.list);
      setMsg('已還原預設清單');
      render();
      refresh();
    });
    el.querySelector('[data-fu="refresh"]').addEventListener('click', function () {
      setMsg('更新中…');
      refresh().then(function () { if (!state.error) setMsg('已更新'); });
    });
    bodyEl.addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-fu-remove]') : null;
      if (!btn) return;
      var sym = btn.getAttribute('data-fu-remove');
      state.list = state.list.filter(function (s) { return s !== sym; });
      delete state.quotes[sym];
      saveList(state.list);
      setMsg('已移除 ' + sym);
      render();
    });

    render();
    refresh();
    state.timer = setInterval(function () {
      if (state.destroyed) return;
      if (typeof document !== 'undefined' && document.hidden) { renderStatus(); return; }
      refresh();
    }, REFRESH_MS);

    return {
      refresh: refresh,
      destroy: function () {
        state.destroyed = true;
        if (state.timer) clearInterval(state.timer);
        el.innerHTML = '';
      }
    };
  }

  window.FeatUS = {
    mount: mount,
    /* 以下供測試／整合查核，非必要介面 */
    _parseCnbc: parseCnbc,
    _clockSession: clockSession,
    _sourceSession: sourceSession,
    _delayLabel: delayLabel,
    _etLabel: etLabel,
    _key: KEY,
    _defaultList: DEFAULT_LIST.slice()
  };
})();

'use strict';
/* 全市場一年歷史回測（feat-backtest.js，自包含模組）
 *
 * 整合方式（統籌整合時照做即可，不需改本檔）：
 *   1. index.html <head> 加：<link rel="stylesheet" href="feat-us.css">
 *      （fb- 樣式與 fu- 共用同一檔）
 *   2. 想要的位置加容器：<div id="featBacktestRoot"></div>
 *   3. app.js 之後加：<script src="feat-backtest.js"></script>
 *      再呼叫 window.FeatBacktest.mount(document.getElementById('featBacktestRoot'))
 *      （mount 也接受 id 字串；可選第二參數 { base: 'data/history1y/' }）
 *
 * 資料：data/history1y/index.json + part-*.json（scripts/build_history1y.py
 * 產生，證交所 MI_INDEX + 櫃買 otc_quotes 逐日行情，約一年）。
 * 使用者按「載入一年資料」才分段 fetch，不拖首屏；載入後快取在記憶體，
 * 重新 mount 不重抓。打包格式（欄位極精簡）：
 *   index.json: { generated_at, source, dates:[...], codes, parts:[{file,codes,bytes}], ... }
 *   part-*.json: { data: { 代號: { c:[收盤價×100 整數|null],
 *                                  v:[成交量(張)|null],
 *                                  hd:[(最高價-收盤價)×100 整數|null] } } }
 *   陣列與 index.dates 對齊；hd 讓「突破 20 日高」能還原最高價，
 *   又比直接存最高價省空間。
 *
 * 訊號定義與現站 app.js「訊號回測（近 31 日）」完全一致：
 *   爆量：當日量 ÷ 前 20 日均量 ≥ 2（前 20 日至少 10 日有量）
 *   5 日漲 ≥ 15%：收盤較 5 日前收盤漲 15% 以上
 *   突破 20 日高：收盤高於前 20 日最高價
 *   漲停近似：收盤較前日收盤漲 9.5% 以上
 * 報酬：訊號日 t 收盤進場、t+持有天數收盤出場。
 */
(function () {

  var DEFAULT_BASE = 'data/history1y/';
  var HOLDS = [1, 5, 10];
  var SIGNALS = [
    { key: 'volume', label: '爆量（量比 ≥ 2）', def: '當日量 ÷ 前 20 日均量 ≥ 2', minT: 20 },
    { key: 'surge5', label: '5 日漲 ≥ 15%', def: '收盤較 5 日前收盤漲 15% 以上', minT: 5 },
    { key: 'breakout', label: '突破 20 日高', def: '收盤高於前 20 日最高價', minT: 20 },
    { key: 'limitup', label: '漲停近似（漲幅 ≥ 9.5%）', def: '收盤較前日收盤漲 9.5% 以上', minT: 1 }
  ];

  /* 模組層快取：同頁多次 mount 共用已載入資料 */
  var cache = { base: null, index: null, data: null, loading: null };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function fmtInt(v) {
    return v == null || !isFinite(v) ? '—' : Math.round(v).toLocaleString('en-US');
  }
  function fmtPct(v, d) {
    if (v == null || !isFinite(v)) return '—';
    return (v > 0 ? '+' : '') + v.toFixed(d == null ? 2 : d) + '%';
  }
  function dirCls(v) {
    if (v == null || !isFinite(v) || v === 0) return 'fb-flat';
    return v > 0 ? 'fb-up' : 'fb-down';
  }
  function fmtBytes(n) {
    if (!n) return '—';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    return Math.round(n / 1024) + ' KB';
  }

  function fetchJson(url, timeoutMs) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 30000) : null;
    return fetch(url, ctrl ? { signal: ctrl.signal } : undefined).then(function (resp) {
      if (timer) clearTimeout(timer);
      if (!resp.ok) throw new Error('HTTP ' + resp.status + '（' + url + '）');
      return resp.json();
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  /* 分段載入：先 index，再逐片 part（逐片顯示進度，不一次全抓） */
  function loadData(base, onProgress) {
    if (cache.data && cache.base === base) {
      if (onProgress) onProgress(1, 1, cache.index);
      return Promise.resolve(cache);
    }
    if (cache.loading && cache.base === base) return cache.loading;
    cache.base = base;
    cache.loading = fetchJson(base + 'index.json?ts=' + Date.now(), 15000)
      .then(function (index) {
        cache.index = index;
        var parts = index.parts || [];
        var data = {};
        var chain = Promise.resolve();
        parts.forEach(function (part, i) {
          chain = chain.then(function () {
            if (onProgress) onProgress(i, parts.length, index);
            return fetchJson(base + part.file, 60000).then(function (json) {
              var d = (json && json.data) || {};
              Object.keys(d).forEach(function (code) { data[code] = d[code]; });
              if (onProgress) onProgress(i + 1, parts.length, index);
            });
          });
        });
        return chain.then(function () {
          cache.data = data;
          cache.loading = null;
          return cache;
        });
      })
      .catch(function (e) {
        cache.loading = null;
        cache.data = null;
        throw e;
      });
    return cache.loading;
  }

  /* 單檔訊號判定（d 為打包格式；c 為收盤分、hd 為高低差分、v 為張） */
  function signalTest(key, d, t) {
    var c = d.c;
    if (key === 'volume') {
      if (!d.v || d.v[t] == null || !(d.v[t] > 0)) return false;
      var sum = 0, n = 0;
      for (var i = t - 20; i < t; i++) {
        if (d.v[i] != null && d.v[i] > 0) { sum += d.v[i]; n++; }
      }
      return n >= 10 && sum > 0 && d.v[t] / (sum / n) >= 2;
    }
    if (key === 'surge5') {
      return c[t] > 0 && c[t - 5] > 0 && c[t] / c[t - 5] - 1 >= 0.15;
    }
    if (key === 'breakout') {
      if (!(c[t] > 0)) return false;
      var hi = null;
      for (var j = t - 20; j < t; j++) {
        if (c[j] != null && c[j] > 0) {
          var h = c[j] + (d.hd && d.hd[j] != null ? d.hd[j] : 0);
          hi = hi == null ? h : Math.max(hi, h);
        }
      }
      return hi != null && c[t] > hi;
    }
    if (key === 'limitup') {
      return c[t] > 0 && c[t - 1] > 0 && c[t] / c[t - 1] - 1 >= 0.095;
    }
    return false;
  }

  /* 回測主計算（分塊非同步，避免卡住畫面；onProgress(doneCodes,totalCodes)）
     回傳 { results: { signalKey: { hold: {n,win,avg,median,best,worst,first,last} } },
            codes, days, from, to } */
  function runBacktest(index, data, signalKeys, holds, onProgress) {
    var dates = index.dates || [];
    var codes = Object.keys(data);
    var acc = {};
    signalKeys.forEach(function (key) {
      acc[key] = {};
      holds.forEach(function (h) {
        acc[key][h] = { rets: [], first: null, last: null };
      });
    });
    var sigDefs = SIGNALS.filter(function (s) { return signalKeys.indexOf(s.key) >= 0; });

    return new Promise(function (resolve) {
      var ci = 0;
      function chunk() {
        var end = Math.min(codes.length, ci + 200);
        for (; ci < end; ci++) {
          var d = data[codes[ci]];
          if (!d || !Array.isArray(d.c)) continue;
          var len = Math.min(d.c.length, dates.length);
          sigDefs.forEach(function (s) {
            /* 各持有天數各自要求 t+h 存在（樣本數可不同），不以最長持有截斷短持有 */
            for (var t = s.minT; t + 1 < len; t++) {
              if (!(d.c[t] > 0)) continue;
              if (!signalTest(s.key, d, t)) continue;
              holds.forEach(function (h) {
                if (!(d.c[t + h] > 0)) return;
                var a = acc[s.key][h];
                a.rets.push((d.c[t + h] / d.c[t] - 1) * 100);
                if (!a.first || dates[t] < a.first) a.first = dates[t];
                if (!a.last || dates[t] > a.last) a.last = dates[t];
              });
            }
          });
        }
        if (onProgress) onProgress(ci, codes.length);
        if (ci < codes.length) { setTimeout(chunk, 0); return; }
        var results = {};
        signalKeys.forEach(function (key) {
          results[key] = {};
          holds.forEach(function (h) {
            var a = acc[key][h];
            var rets = a.rets.slice().sort(function (x, y) { return x - y; });
            var n = rets.length;
            var sum = rets.reduce(function (x, y) { return x + y; }, 0);
            results[key][h] = {
              n: n,
              winRate: n ? rets.filter(function (r) { return r > 0; }).length / n * 100 : null,
              avg: n ? sum / n : null,
              median: n ? (n % 2 ? rets[(n - 1) / 2] : (rets[n / 2 - 1] + rets[n / 2]) / 2) : null,
              best: n ? rets[n - 1] : null,
              worst: n ? rets[0] : null,
              first: a.first, last: a.last
            };
          });
        });
        resolve({
          results: results, codes: codes.length, days: dates.length,
          from: dates[0] || null, to: dates[dates.length - 1] || null
        });
      }
      chunk();
    });
  }

  /* ================= 掛載 ================= */
  function mount(el, opts) {
    if (typeof el === 'string') el = document.getElementById(el);
    if (!el) throw new Error('FeatBacktest.mount: 找不到容器元素');
    opts = opts || {};
    var base = opts.base || DEFAULT_BASE;
    if (base.slice(-1) !== '/') base += '/';

    var state = { loaded: !!(cache.data && cache.base === base), running: false, destroyed: false };

    var sigChecks = SIGNALS.map(function (s) {
      return '<label class="fb-check"><input type="checkbox" data-fb-sig="' + s.key +
        '" checked>' + esc(s.label) + '</label>';
    }).join('');
    var holdChecks = HOLDS.map(function (h) {
      return '<label class="fb-check"><input type="checkbox" data-fb-hold="' + h +
        '" checked>持有 ' + h + ' 日</label>';
    }).join('');

    el.innerHTML =
      '<div class="fb-root">' +
        '<div class="fb-form">' +
          '<button type="button" class="fb-btn" data-fb="load">' +
            (state.loaded ? '一年資料已載入' : '載入一年資料') + '</button>' +
          '<span class="fb-small" data-fb="loadinfo">' +
            (state.loaded ? '' : '全市場約一年日線分段載入，不影響首屏；載入後才能回測。') +
          '</span>' +
        '</div>' +
        '<div class="fb-progress" data-fb="progresswrap" hidden>' +
          '<div class="fb-progress-bar" data-fb="progressbar"></div></div>' +
        '<p class="fb-msg" data-fb="msg" role="status"></p>' +
        '<div class="fb-form">' +
          '<div class="fb-field">訊號（可複選）<div class="fb-checks">' + sigChecks + '</div></div>' +
        '</div>' +
        '<div class="fb-form">' +
          '<div class="fb-field">持有天數（可複選）<div class="fb-checks">' + holdChecks + '</div></div>' +
          '<button type="button" class="fb-btn" data-fb="run" disabled>執行回測</button>' +
        '</div>' +
        '<div data-fb="body"><div class="fb-empty">尚未載入一年資料。' +
          '按「載入一年資料」後，自動以所選訊號與持有天數執行回測。</div></div>' +
        '<p class="fb-note">訊號定義與現站近 31 日訊號回測一致；訊號日收盤進場、' +
        '持有期滿收盤出場。限制：① 倖存者偏差——以目前上市櫃清單回溯，' +
        '期間內下市股票不在樣本、新上市股票期間較短；② 未還原權息，' +
        '除權息日價格跳空會影響報酬與「漲停近似」判定；③ 未計手續費、證交稅、' +
        '滑價與漲跌停買不到／賣不掉；④ 同一檔可重複觸發、樣本彼此重疊，' +
        '非獨立樣本，勝率不具嚴格統計顯著性；⑤ 樣本含 ETF。' +
        '過去績效不代表未來，本工具不提供投資建議。</p>' +
      '</div>';

    var loadBtn = el.querySelector('[data-fb="load"]');
    var runBtn = el.querySelector('[data-fb="run"]');
    var msgEl = el.querySelector('[data-fb="msg"]');
    var bodyEl = el.querySelector('[data-fb="body"]');
    var infoEl = el.querySelector('[data-fb="loadinfo"]');
    var progWrap = el.querySelector('[data-fb="progresswrap"]');
    var progBar = el.querySelector('[data-fb="progressbar"]');

    function setMsg(text, warn) {
      msgEl.innerHTML = warn ? '<span class="fb-warn">' + esc(text) + '</span>' : esc(text);
    }
    function setProgress(done, total) {
      progWrap.hidden = false;
      progBar.style.width = (total ? Math.round(done / total * 100) : 0) + '%';
    }
    function selectedSignals() {
      return SIGNALS.filter(function (s) {
        var box = el.querySelector('[data-fb-sig="' + s.key + '"]');
        return box && box.checked;
      }).map(function (s) { return s.key; });
    }
    function selectedHolds() {
      return HOLDS.filter(function (h) {
        var box = el.querySelector('[data-fb-hold="' + h + '"]');
        return box && box.checked;
      });
    }
    function indexInfoText(index) {
      if (!index) return '';
      var totalBytes = (index.parts || []).reduce(function (a, p) { return a + (p.bytes || 0); }, 0);
      return '期間 ' + esc((index.dates || [])[0] || '—') + ' ～ ' +
        esc((index.dates || [])[(index.dates || []).length - 1] || '—') +
        '（' + fmtInt((index.dates || []).length) + ' 個交易日）、' +
        fmtInt(index.codes) + ' 檔、' + (index.parts || []).length + ' 片共 ' +
        fmtBytes(totalBytes) + '（未壓縮）' +
        (index.generated_at ? '｜資料產生 ' + esc(index.generated_at) : '') +
        (index.source ? '｜來源 ' + esc(index.source) : '');
    }

    function renderResults(out, signalKeys, holds) {
      var head = '<th>訊號</th>' + holds.map(function (h) {
        return '<th>持有 ' + h + ' 日<br>樣本／勝率／平均（中位數）</th>';
      }).join('') + '<th>觸發日期範圍</th>';
      var rows = signalKeys.map(function (key) {
        var def = SIGNALS.filter(function (s) { return s.key === key; })[0];
        var cells = holds.map(function (h) {
          var r = out.results[key][h];
          if (!r.n) return '<td class="fb-small">無觸發</td>';
          return '<td>' + fmtInt(r.n) + ' 筆｜' + r.winRate.toFixed(1) + '%｜' +
            '<span class="' + dirCls(r.avg) + ' fb-strong">' + fmtPct(r.avg) + '</span>' +
            '<span class="fb-small">（' + fmtPct(r.median) + '）</span></td>';
        }).join('');
        var any = out.results[key][holds[0]];
        var range = any && any.first ? esc(any.first) + ' ~ ' + esc(any.last) : '—';
        return '<tr><td><span class="fb-sig-name">' + esc(def.label) + '</span>' +
          '<span class="fb-sig-def">' + esc(def.def) + '</span></td>' +
          cells + '<td class="fb-small">' + range + '</td></tr>';
      }).join('');
      bodyEl.innerHTML =
        '<div class="fb-table-wrap"><table class="fb-table"><thead><tr>' + head +
        '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '<p class="fb-note">回測期間 ' + esc(out.from || '—') + ' ～ ' + esc(out.to || '—') +
        '（' + fmtInt(out.days) + ' 個交易日）、樣本 ' + fmtInt(out.codes) + ' 檔（含 ETF）；' +
        '各持有天數樣本數可不同（持有越久，末端可觸發日越少）。' +
        '平均報酬為每筆等權平均，未計交易成本。</p>';
    }

    function run() {
      if (!state.loaded || state.running || state.destroyed) return;
      var signalKeys = selectedSignals();
      var holds = selectedHolds();
      if (!signalKeys.length) { setMsg('請至少選一個訊號', true); return; }
      if (!holds.length) { setMsg('請至少選一個持有天數', true); return; }
      state.running = true;
      runBtn.disabled = true;
      setMsg('回測計算中…');
      runBacktest(cache.index, cache.data, signalKeys, holds, function (done, total) {
        if (!state.destroyed) setProgress(done, total);
      }).then(function (out) {
        state.running = false;
        if (state.destroyed) return;
        runBtn.disabled = false;
        progWrap.hidden = true;
        setMsg('回測完成');
        renderResults(out, signalKeys, holds);
      });
    }

    function doLoad() {
      if (state.loaded) { run(); return; }
      loadBtn.disabled = true;
      setMsg('載入一年資料中（分段抓取）…');
      loadData(base, function (done, total, index) {
        if (state.destroyed) return;
        setProgress(done, total);
        setMsg('載入一年資料中：第 ' + done + ' / ' + total + ' 片' +
          (index ? '（' + fmtInt(index.codes) + ' 檔、' +
            fmtInt((index.dates || []).length) + ' 個交易日）' : ''));
      }).then(function () {
        state.loaded = true;
        if (state.destroyed) return;
        loadBtn.textContent = '一年資料已載入';
        loadBtn.disabled = true;
        runBtn.disabled = false;
        progWrap.hidden = true;
        infoEl.textContent = indexInfoText(cache.index);
        setMsg('載入完成，執行回測…');
        run();
      }).catch(function (e) {
        if (state.destroyed) return;
        loadBtn.disabled = false;
        progWrap.hidden = true;
        setMsg('一年資料載入失敗：' + (e && e.message ? e.message : e) +
          '。請確認 data/history1y/ 已部署，或稍後重試。', true);
        bodyEl.innerHTML = '<div class="fb-empty"><span class="fb-warn">' +
          '無法載入 data/history1y/index.json，回測未執行。</span></div>';
      });
    }

    loadBtn.addEventListener('click', doLoad);
    runBtn.addEventListener('click', run);
    el.addEventListener('change', function (ev) {
      if (state.loaded && ev.target &&
          (ev.target.hasAttribute('data-fb-sig') || ev.target.hasAttribute('data-fb-hold'))) {
        run();
      }
    });

    if (state.loaded) {
      loadBtn.disabled = true;
      runBtn.disabled = false;
      infoEl.textContent = indexInfoText(cache.index);
      bodyEl.innerHTML = '<div class="fb-empty">一年資料已在記憶體，按「執行回測」或改選項即計算。</div>';
    }

    return {
      load: doLoad,
      run: run,
      destroy: function () { state.destroyed = true; el.innerHTML = ''; }
    };
  }

  window.FeatBacktest = {
    mount: mount,
    /* 以下供測試／整合查核，非必要介面 */
    _runBacktest: runBacktest,
    _signalTest: signalTest,
    _signals: SIGNALS,
    _holds: HOLDS.slice()
  };
})();

/* 進階功能掛載 */
(function () {
  function mountFeat() {
    try { if (window.FeatUS && document.getElementById('featUsRoot')) window.FeatUS.mount('featUsRoot'); } catch (e) {}
    try { if (window.FeatBacktest && document.getElementById('featBacktestRoot')) window.FeatBacktest.mount('featBacktestRoot'); } catch (e) {}
    try { if (window.FeatChips && document.getElementById('featChipsRoot')) window.FeatChips.mount('featChipsRoot'); } catch (e) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountFeat);
  else mountFeat();
})();

/* ===== 籌碼/期貨/選擇權/公布提醒（feat-chips 內嵌） ===== */
'use strict';
/* feat-chips.js — 籌碼/期貨/選擇權/公布提醒（任務 5/6/7/9），自包含模組。
 *
 * 整合方式（統籌整合時照做即可，不需改本檔）：
 *   1. index.html <head> 加：<link rel="stylesheet" href="feat-chips.css">
 *   2. index.html 想要的位置加容器：<div id="featChipsRoot"></div>
 *      （建議包在既有 .panel 區塊內，標題由整合端決定）
 *   3. index.html 在 app.js 之後加：<script src="feat-chips.js"></script>
 *      本模組偵測到 #featChipsRoot 會自動 mount；也可手動
 *      window.FeatChips.mount(document.getElementById('featChipsRoot'))。
 *      資料路徑預設 data/extra.json，可用容器 data-src 屬性覆寫。
 *
 * 資料：data/extra.json（scripts/build_extra.py 盤後產出）。全部為盤後資料：
 *   5 三大法人買賣超近 5 日（證交所 T86／櫃買日報；盤中估計與分點無免費
 *     公開來源，區塊內明說，不假裝即時）
 *   6 期交所三大法人臺股期貨未平倉淨額＋外資近 20 日趨勢
 *   7 臺指選擇權 P/C 比（全 TXO）＋最近月未平倉分布與最大痛點
 *   9 關注 10 檔月營收/財報最近公布（OpenAPI 快照，非秒級）
 * 紅漲綠跌與全站一致；圖表為自繪 SVG，無第三方函式庫。
 */
(function () {

  /* ---------- 小工具 ---------- */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function fmtInt(v) {
    if (!isNum(v)) return '—';
    return Math.round(v).toLocaleString('en-US');
  }
  function fmtSigned(v) {
    if (!isNum(v)) return '—';
    return (v > 0 ? '+' : '') + fmtInt(v);
  }
  function cls(v) { return !isNum(v) || v === 0 ? 'fc-flat' : (v > 0 ? 'fc-up' : 'fc-down'); }
  function signedHtml(v, suffix) {
    return '<span class="' + cls(v) + '">' + fmtSigned(v) + (suffix || '') + '</span>';
  }
  function fmtYiFromK(k) { /* 千元 -> 億元字串 */
    if (!isNum(k)) return '—';
    var yi = k / 100000;
    return (yi > 0 ? '+' : '') + yi.toLocaleString('en-US', { maximumFractionDigits: 1 }) + ' 億';
  }
  function shortDate(iso) { /* 2026-12-29 -> 12/29 */
    if (!iso || typeof iso !== 'string') return '—';
    var p = iso.split('-');
    return p.length === 3 ? p[1] + '/' + p[2] : iso;
  }

  /* 折線圖 SVG：points=[{date,value}]（value 可為 null 斷線），含零線與極值標籤 */
  function lineChart(points, opts) {
    opts = opts || {};
    var W = 640, H = 190, padL = 8, padR = 8, padT = 18, padB = 22;
    var vals = points.filter(function (p) { return isNum(p.value); })
                     .map(function (p) { return p.value; });
    if (!vals.length) return '<p class="fc-empty">尚無趨勢資料</p>';
    var min = Math.min.apply(null, vals.concat([0]));
    var max = Math.max.apply(null, vals.concat([0]));
    if (min === max) { min -= 1; max += 1; }
    var iw = W - padL - padR, ih = H - padT - padB;
    function x(i) { return padL + (points.length <= 1 ? iw / 2 : iw * i / (points.length - 1)); }
    function y(v) { return padT + ih * (max - v) / (max - min); }
    var color = opts.color || 'var(--accent,#4cc2ff)';
    var seg = '', path = '';
    points.forEach(function (p, i) {
      if (!isNum(p.value)) { if (path) { seg += '<path d="' + path + '" fill="none" stroke="' + color + '" stroke-width="2"/>'; path = ''; } return; }
      path += (path ? ' L' : 'M') + x(i).toFixed(1) + ' ' + y(p.value).toFixed(1);
    });
    if (path) seg += '<path d="' + path + '" fill="none" stroke="' + color + '" stroke-width="2"/>';
    var dots = points.map(function (p, i) {
      if (!isNum(p.value)) return '';
      var last = i === points.length - 1;
      return '<circle cx="' + x(i).toFixed(1) + '" cy="' + y(p.value).toFixed(1) +
        '" r="' + (last ? 3.5 : 2) + '" fill="' + color + '">' +
        '<title>' + esc(p.date) + ' ' + fmtSigned(p.value) + esc(opts.unit || '') + '</title></circle>';
    }).join('');
    var zeroY = y(0);
    var lastP = points[points.length - 1];
    return '<svg class="fc-chart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' +
      esc(opts.label || '趨勢圖') + '">' +
      '<line x1="' + padL + '" y1="' + zeroY.toFixed(1) + '" x2="' + (W - padR) + '" y2="' +
      zeroY.toFixed(1) + '" stroke="var(--border,#232a35)" stroke-dasharray="4 3"/>' +
      seg + dots +
      '<text x="' + padL + '" y="12" fill="var(--muted,#8b94a3)" font-size="11">最高 ' +
      fmtSigned(max) + '</text>' +
      '<text x="' + (W - padR) + '" y="12" text-anchor="end" fill="var(--muted,#8b94a3)" font-size="11">最低 ' +
      fmtSigned(min) + '</text>' +
      '<text x="' + padL + '" y="' + (H - 6) + '" fill="var(--faint,#5d6675)" font-size="11">' +
      esc(shortDate(points[0].date)) + '</text>' +
      '<text x="' + (W - padR) + '" y="' + (H - 6) + '" text-anchor="end" fill="var(--faint,#5d6675)" font-size="11">' +
      esc(shortDate(lastP.date)) + (isNum(lastP.value) ? '　' + fmtSigned(lastP.value) + esc(opts.unit || '') : '') +
      '</text></svg>';
  }

  /* ---------- 9 公布提醒 ---------- */

  function annSummary(a) {
    var s = a.summary || {};
    if (a.type === '月營收') {
      var parts = [];
      if (isNum(s.revenue_yi)) parts.push('營收 ' + s.revenue_yi.toLocaleString('en-US') + ' 億');
      if (isNum(s.yoy_pct)) parts.push('年增 <span class="' + cls(s.yoy_pct) + '">' +
        (s.yoy_pct > 0 ? '+' : '') + s.yoy_pct + '%</span>');
      if (isNum(s.mom_pct)) parts.push('月增 <span class="' + cls(s.mom_pct) + '">' +
        (s.mom_pct > 0 ? '+' : '') + s.mom_pct + '%</span>');
      if (isNum(s.cum_yoy_pct)) parts.push('累計年增 <span class="' + cls(s.cum_yoy_pct) + '">' +
        (s.cum_yoy_pct > 0 ? '+' : '') + s.cum_yoy_pct + '%</span>');
      return parts.join('　') || '—';
    }
    var p2 = [];
    if (isNum(s.cum_revenue_yi)) p2.push('累計營收 ' + s.cum_revenue_yi.toLocaleString('en-US') + ' 億');
    if (isNum(s.eps)) p2.push('EPS <span class="' + cls(s.eps) + '">' + s.eps + ' 元</span>');
    if (s.note) p2.push('<span class="fc-muted">' + esc(s.note) + '</span>');
    return p2.join('　') || '—';
  }

  function renderAnnouncements(data) {
    var ann = data.announcements || {};
    var list = ann.announcements || [];
    var head = '<div class="fc-head"><h3>月營收／財報公布提醒（關注 10 檔）</h3>' +
      '<span class="fc-date">資料產生 ' + esc((data.generated_at || '').replace('T', ' ')) + '</span></div>' +
      '<p class="fc-warn"><strong>非秒級提醒</strong>：來自證交所／櫃買 OpenAPI 最新一期快照，' +
      '靠排程更新；日期為快照出表日期，非公司實際公告時刻。</p>';
    if (!list.length) return head + '<p class="fc-empty">目前無公布資料（見下方錯誤說明）</p>' +
      noteHtml(ann);
    var rows = list.map(function (a) {
      return '<div class="fc-ann"><span class="fc-ann-type">' + esc(a.type) + '</span>' +
        '<span class="fc-ann-main">' + esc(a.code) + ' ' + esc(a.name) + '</span>' +
        '<span class="fc-muted">' + esc(a.period) + '</span>' +
        '<span class="fc-ann-sum">' + annSummary(a) + '</span>' +
        '<span class="fc-ann-date">出表 ' + esc(a.published_at || '—') +
        (a.carried_over ? '・沿用上次資料' : '') + '</span>' +
        (a.summary && a.summary.note && a.type === '月營收'
          ? '<span class="fc-ann-note">' + esc(a.summary.note) + '</span>' : '') +
        '</div>';
    }).join('');
    return head + '<div class="fc-ann-list">' + rows + '</div>' + noteHtml(ann);
  }

  function noteHtml(section) {
    var out = '';
    if (section && section.note) out += '<p class="fc-note">' + esc(section.note) + '</p>';
    if (section && section.source) out += '<p class="fc-note">來源：' + esc(section.source) + '</p>';
    return out;
  }

  /* ---------- 5 三大法人 ---------- */

  function miniBars(series) {
    var vals = series.map(function (s) { return s.total; });
    var maxAbs = Math.max.apply(null, vals.map(function (v) { return isNum(v) ? Math.abs(v) : 0; }).concat([1]));
    return '<span class="fc-mini">' + series.map(function (s) {
      var v = s.total;
      var h = isNum(v) ? Math.max(1, Math.round(Math.abs(v) / maxAbs * 20)) : 1;
      var c = !isNum(v) || v === 0 ? '' : (v > 0 ? 'fc-pos' : 'fc-neg');
      return '<i class="' + c + '" style="height:' + h + 'px" title="' +
        esc(s.date) + ' 三大法人 ' + fmtSigned(v) + ' 張"></i>';
    }).join('') + '</span>';
  }

  function renderInstitutional(data) {
    var inst = data.institutional || {};
    var stocks = inst.stocks || [];
    var dates = inst.dates || [];
    var head = '<div class="fc-head"><h3>三大法人買賣超（關注 10 檔，近 ' + dates.length + ' 日）</h3>' +
      '<span class="fc-date">最新 ' + esc(inst.date || '—') + '・單位：張</span></div>' +
      '<p class="fc-warn"><strong>盤後資料，非盤中即時。</strong>' +
      '盤中法人估計買賣超無免費官方即時來源（三大法人為收盤後公布，盤中估計為各看盤軟體專有推估），故不提供盤中估計。</p>';
    if (!stocks.length || !dates.length) {
      return head + '<p class="fc-empty">目前無三大法人資料（見下方錯誤說明）</p>' + noteHtml(inst);
    }
    var rows = stocks.map(function (st) {
      var last = st.series[st.series.length - 1] || {};
      var sum5 = st.sum5 || {};
      return '<tr><td><span class="fc-name">' + esc(st.name) + '</span> ' +
        '<span class="fc-code">' + esc(st.code) + '</span></td>' +
        '<td>' + signedHtml(last.foreign) + '</td>' +
        '<td>' + signedHtml(last.trust) + '</td>' +
        '<td>' + signedHtml(last.dealer) + '</td>' +
        '<td><strong>' + signedHtml(last.total) + '</strong></td>' +
        '<td>' + signedHtml(sum5.foreign) + '</td>' +
        '<td>' + signedHtml(sum5.total) + '</td>' +
        '<td>' + miniBars(st.series) + '</td></tr>';
    }).join('');
    var branch = inst.broker_branch && !inst.broker_branch.available
      ? '<p class="fc-note">分點主力買賣超：' + esc(inst.broker_branch.reason) + '</p>' : '';
    return head +
      '<div class="fc-scroll"><table class="fc-table"><thead><tr>' +
      '<th>股票</th><th>外資（最新）</th><th>投信</th><th>自營</th><th>三大法人</th>' +
      '<th>外資 ' + dates.length + ' 日合計</th><th>三大法人 ' + dates.length + ' 日合計</th>' +
      '<th>' + dates.length + ' 日趨勢（三大法人）</th></tr></thead><tbody>' +
      rows + '</tbody></table></div>' +
      '<p class="fc-note">日期：' + dates.map(shortDate).join('、') +
      '；外資不含外資自營，紅為買超、綠為賣超。趨勢柱由舊到新，滑過看單日數字。</p>' +
      branch + noteHtml(inst);
  }

  /* ---------- 6 期貨籌碼 ---------- */

  function renderFutures(data) {
    var fut = data.futures || {};
    var latest = fut.latest || {};
    var trend = fut.trend || [];
    var head = '<div class="fc-head"><h3>期貨籌碼：三大法人臺股期貨未平倉</h3>' +
      '<span class="fc-date">資料日 ' + esc(fut.date || '—') + '・盤後公布</span></div>';
    var names = [['foreign', '外資及陸資'], ['trust', '投信'], ['dealer', '自營商']];
    var hasLatest = names.some(function (n) { return latest[n[0]]; });
    if (!hasLatest && !trend.length) {
      return head + '<p class="fc-empty">目前無期貨籌碼資料（見下方錯誤說明）</p>' + noteHtml(fut);
    }
    var cards = names.map(function (n) {
      var r = latest[n[0]];
      if (!r) return '<div class="fc-card"><p class="fc-card-label">' + n[1] + '淨部位</p>' +
        '<div class="fc-card-value fc-flat">—</div><div class="fc-card-sub">無資料</div></div>';
      return '<div class="fc-card"><p class="fc-card-label">' + n[1] + '未平倉淨額</p>' +
        '<div class="fc-card-value ' + cls(r.oi_net) + '">' + fmtSigned(r.oi_net) + ' 口</div>' +
        '<div class="fc-card-sub">多 ' + fmtInt(r.oi_long) + '／空 ' + fmtInt(r.oi_short) +
        ' 口<br>淨金額 <span class="' + cls(r.oi_net_value_k) + '">' + fmtYiFromK(r.oi_net_value_k) +
        '</span>（' + fmtSigned(r.oi_net_value_k) + ' 千元）</div></div>';
    }).join('');
    var last20 = trend.slice(-20);
    var points = last20.map(function (t) { return { date: t.date, value: t.foreign }; });
    var trendNote = last20.length < 20
      ? '目前累積 ' + last20.length + ' 個交易日（目標近 20 日，每日排程累積中，點數不足照實顯示）'
      : '近 20 個交易日';
    var chart = '<div class="fc-chart-wrap"><p class="fc-chart-title">外資臺股期貨未平倉淨部位（口）・' +
      trendNote + '・紅正（淨多）／綠負（淨空）以零線為界</p>' +
      lineChart(points, { label: '外資台指期未平倉淨部位趨勢', unit: ' 口',
        color: 'var(--amber,#f0b90b)' }) + '</div>';
    return head + '<div class="fc-cards">' + cards + '</div>' + chart + noteHtml(fut);
  }

  /* ---------- 7 選擇權 ---------- */

  function renderOptions(data) {
    var opt = data.options || {};
    var pc = opt.pc_ratio || {};
    var latest = pc.latest;
    var nm = opt.nearest_monthly;
    var nw = opt.nearest_weekly;
    var head = '<div class="fc-head"><h3>臺指選擇權 P/C Ratio＋最大痛點</h3>' +
      '<span class="fc-date">分布資料日 ' + esc(opt.date || '—') + '・盤後</span></div>';
    if (!latest && !nm) {
      return head + '<p class="fc-empty">目前無選擇權資料（見下方錯誤說明）</p>' + noteHtml(opt);
    }
    var cards = '';
    if (latest) {
      cards += '<div class="fc-card"><p class="fc-card-label">P/C 未平倉比（全 TXO，' +
        esc(shortDate(latest.date)) + '）</p><div class="fc-card-value">' +
        (isNum(latest.oi_ratio_pct) ? latest.oi_ratio_pct + '%' : '—') + '</div>' +
        '<div class="fc-card-sub">賣權未平倉 ' + fmtInt(latest.put_oi) + '／買權 ' +
        fmtInt(latest.call_oi) + ' 口</div></div>' +
        '<div class="fc-card"><p class="fc-card-label">P/C 成交量比（全 TXO）</p>' +
        '<div class="fc-card-value">' +
        (isNum(latest.vol_ratio_pct) ? latest.vol_ratio_pct + '%' : '—') + '</div>' +
        '<div class="fc-card-sub">賣權量 ' + fmtInt(latest.put_vol) + '／買權量 ' +
        fmtInt(latest.call_vol) + ' 口</div></div>';
    }
    if (nm) {
      cards += '<div class="fc-card"><p class="fc-card-label">最大痛點（最近月 ' + esc(nm.month) +
        '）</p><div class="fc-card-value" style="color:#ffd94d">' +
        (isNum(nm.max_pain) ? fmtInt(nm.max_pain) : '—') + '</div>' +
        '<div class="fc-card-sub">該月 P/C 未平倉比 ' +
        (isNum(nm.pc_oi_ratio_pct) ? nm.pc_oi_ratio_pct + '%' : '—') +
        '・成交量比 ' + (isNum(nm.pc_vol_ratio_pct) ? nm.pc_vol_ratio_pct + '%' : '—') +
        '</div></div>';
    }
    var hist = (pc.history || []).slice(-20);
    var pcChart = hist.length > 1
      ? '<div class="fc-chart-wrap"><p class="fc-chart-title">P/C 未平倉比走勢（全 TXO，%，近 ' +
        hist.length + ' 日）</p>' +
        lineChart(hist.map(function (h) { return { date: h.date, value: h.oi_ratio_pct }; }),
          { label: 'P/C 未平倉比走勢', unit: '%' }) + '</div>'
      : '';
    var strikesHtml = '';
    if (nm && nm.strikes && nm.strikes.length) {
      var maxOi = Math.max.apply(null, nm.strikes.map(function (s) {
        return Math.max(s.call_oi, s.put_oi);
      }).concat([1]));
      var rows = nm.strikes.slice().reverse().map(function (s) {
        var isPain = isNum(nm.max_pain) && s.strike === nm.max_pain;
        return '<div class="fc-strike-row' + (isPain ? ' fc-maxpain' : '') + '">' +
          '<span class="fc-bar-wrap fc-left"><span class="fc-bar-num">' + fmtInt(s.put_oi) +
          '</span><span class="fc-bar fc-put" style="width:' +
          Math.max(0, s.put_oi / maxOi * 100).toFixed(1) + '%"></span></span>' +
          '<span class="fc-strike-k">' + fmtInt(s.strike) + (isPain ? ' ★' : '') + '</span>' +
          '<span class="fc-bar-wrap"><span class="fc-bar fc-call" style="width:' +
          Math.max(0, s.call_oi / maxOi * 100).toFixed(1) + '%"></span>' +
          '<span class="fc-bar-num">' + fmtInt(s.call_oi) + '</span></span></div>';
      }).join('');
      strikesHtml = '<p class="fc-strike-legend"><span class="fc-down">← 賣權未平倉（口）</span>' +
        '<span class="fc-muted">最近月 ' + esc(nm.month) + ' 履約價分布' +
        (nm.strikes_shown < nm.strikes_total_active
          ? '（顯示最大痛點附近 ' + nm.strikes_shown + '／共 ' + nm.strikes_total_active + ' 檔有未平倉履約價）'
          : '') + '，★＝最大痛點</span>' +
        '<span class="fc-up">買權未平倉（口）→</span></p>' +
        '<div class="fc-strikes">' + rows + '</div>';
    }
    var weekly = nw
      ? '<p class="fc-note">最近週選 ' + esc(nw.month) + '：P/C 未平倉比 ' +
        (isNum(nw.pc_oi_ratio_pct) ? nw.pc_oi_ratio_pct + '%' : '—') + '、最大痛點 ' +
        (isNum(nw.max_pain) ? fmtInt(nw.max_pain) : '—') + '（僅摘要，分布圖為最近月契約）。</p>'
      : '';
    return head + '<div class="fc-cards">' + cards + '</div>' + pcChart + strikesHtml +
      weekly + noteHtml(opt) +
      (pc.source ? '<p class="fc-note">P/C 比來源：' + esc(pc.source) + '（' + esc(pc.scope || '') + '）</p>' : '');
  }

  /* ---------- 組裝 ---------- */

  var TABS = [
    ['ann', '公布提醒', renderAnnouncements],
    ['inst', '法人買賣超', renderInstitutional],
    ['fut', '期貨籌碼', renderFutures],
    ['opt', '選擇權 P/C', renderOptions]
  ];

  function render(root, data) {
    var errors = data.errors || [];
    var errHtml = errors.length
      ? '<details class="fc-errors"><summary>資料抓取有 ' + errors.length +
        ' 項問題（點開看，缺漏欄位已留空不編造）</summary><ul>' +
        errors.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') +
        '</ul></details>'
      : '';
    root.innerHTML =
      '<p class="fc-warn"><strong>本區全部為盤後資料，非盤中即時。</strong>' +
      '資料產生時間 ' + esc((data.generated_at || '—').replace('T', ' ')) +
      '（台北），各區另標資料日與來源。</p>' +
      '<div class="fc-tabs" role="tablist">' +
      TABS.map(function (t, i) {
        return '<button type="button" class="fc-tab' + (i === 0 ? ' fc-active' : '') +
          '" data-fc-tab="' + t[0] + '" role="tab">' + t[1] + '</button>';
      }).join('') + '</div>' +
      TABS.map(function (t, i) {
        return '<div class="fc-panel" data-fc-panel="' + t[0] + '"' +
          (i === 0 ? '' : ' hidden') + '>' + t[2](data) + '</div>';
      }).join('') + errHtml;
    root.querySelectorAll('[data-fc-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        root.querySelectorAll('[data-fc-tab]').forEach(function (b) {
          b.classList.toggle('fc-active', b === btn);
        });
        root.querySelectorAll('[data-fc-panel]').forEach(function (p) {
          p.hidden = p.getAttribute('data-fc-panel') !== btn.getAttribute('data-fc-tab');
        });
      });
    });
  }

  function mount(el) {
    if (!el) return;
    el.classList.add('fc-root');
    var src = el.getAttribute('data-src') || 'data/extra.json';
    function load() {
      el.innerHTML = '<p class="fc-loading">籌碼資料載入中…</p>';
      fetch(src + (src.indexOf('?') >= 0 ? '&' : '?') + 'ts=' + Date.now())
        .then(function (resp) {
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          return resp.json();
        })
        .then(function (data) { render(el, data); })
        .catch(function (err) {
          el.innerHTML = '<div class="fc-error">籌碼資料（' + esc(src) + '）載入失敗：' +
            esc(err && err.message ? err.message : err) +
            '　<button type="button" class="fc-btn" data-fc-retry>重試</button></div>';
          var btn = el.querySelector('[data-fc-retry]');
          if (btn) btn.addEventListener('click', load);
        });
    }
    load();
  }

  window.FeatChips = { mount: mount };

  function autoMount() {
    var el = document.getElementById('featChipsRoot');
    if (el && !el.getAttribute('data-fc-mounted')) {
      el.setAttribute('data-fc-mounted', '1');
      mount(el);
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoMount);
  } else {
    autoMount();
  }
})();

/* ===== 權證專區（feat-warrant.js 內嵌） ===== */
'use strict';
/* 權證專區（feat-warrant.js，自包含模組）
 *
 * 整合方式（統籌整合時照做即可，不需改本檔）：
 *   1. index.html <head> 加：<link rel="stylesheet" href="feat-warrant.css">
 *   2. 想要的位置加容器：<div id="featWarrantRoot"></div>
 *   3. app.js 之後加：<script src="feat-warrant.js"></script>
 *      再呼叫 window.FeatWarrant.mount(document.getElementById('featWarrantRoot'))
 *      （mount 也接受 id 字串與第二參數 opts:{dataUrl, underlying}；
 *        回傳 { refresh, destroy, setUnderlying }）
 *   4. Actions 每日盤後跑 python3 scripts/build_warrants.py 產 data/warrants.json
 *      並比照 extra.json commit 回 repo / 部署（本模組只讀該檔）。
 *
 * 資料來源與 CORS（2026-12-29 帶 Origin https://cyangc67.github.io 實測）：
 *   - 權證基本資料＋盤後收盤/買賣價：data/warrants.json 打包檔
 *     （證交所 t187ap37_L 約 48MB 太重、櫃買 mopsfin_t187ap37_O 無 ACAO、
 *       鉅亨權證代碼無可用 mType、MIS/Yahoo 無 ACAO、東財權證回 null，
 *       詳見 scripts/build_warrants.py 檔頭）。權證價為盤後，明標日期。
 *   - 標的即時價：鉅亨 ws.api.cnyes.com/ws/api/v1/quote/quotes/TWS:{代碼}:STOCK
 *     （CORS *，與現站自選同一端點）。
 *
 * 隱波/理論價算法（自行計算，明標假設）：
 *   Black-Scholes 歐式、無股利 q=0、無風險利率 r=1.5%/年（固定假設）、
 *   T=(履約截止日-今日)/365。理論價 = BS(S,K,T,r,σ) × 行使比例。
 *   隱波以「權證最後買價（無買價時用收盤價）÷行使比例」對 BS 反解（二分法），
 *   標的價用打包檔的標的收盤價（與權證盤後價同一交易日口徑），
 *   無該收盤價時退用鉅亨標的昨收/現價並在表頭註明。
 *   實質槓桿 = Delta × 標的現價 × 行使比例 ÷ 權證價（認售為負）。
 *   價內外程度：認購 (S-K)/K、認售 (K-S)/K，正=價內、負=價外。
 *   重設型權證履約價可能再調整，BS 為近似。抓不到的數字顯示「—」，不編造。
 */
(function () {

  var RISK_FREE = 0.015;          /* 無風險利率假設 1.5%/年 */
  var DEFAULT_UNDER = '1569';
  var MAX_RENDER = 400;
  var REFRESH_MS = 60000;
  var dataCache = null;           /* warrants.json 快取（跨 mount 共用） */
  var dataPromise = null;

  /* ================= 工具 ================= */
  function isNum(v) { return v != null && v !== '' && isFinite(Number(v)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function fmt(v, d) {
    if (!isNum(v)) return '—';
    return Number(v).toLocaleString('en-US', {
      minimumFractionDigits: d == null ? 2 : d,
      maximumFractionDigits: d == null ? 2 : d
    });
  }
  function fmtSigned(v, d) {
    if (!isNum(v)) return '—';
    v = Number(v);
    return (v > 0 ? '+' : '') + fmt(v, d);
  }
  function fmtPct(v, d) {  /* v 為小數，如 0.7759 -> 77.59% */
    if (!isNum(v)) return '—';
    return (Number(v) * 100).toFixed(d == null ? 1 : d) + '%';
  }
  function fmtSignedPct(v, d) {
    if (!isNum(v)) return '—';
    v = Number(v);
    return (v > 0 ? '+' : '') + (v * 100).toFixed(d == null ? 1 : d) + '%';
  }
  function dirCls(v) {
    if (!isNum(v) || Number(v) === 0) return 'fw-flat';
    return Number(v) > 0 ? 'fw-up' : 'fw-down';
  }
  function expiryLabel(yyyymmdd) {
    var s = String(yyyymmdd || '');
    if (!/^\d{8}$/.test(s)) return '—';
    return s.slice(0, 4) + '/' + s.slice(4, 6) + '/' + s.slice(6, 8);
  }
  function yearsToExpiry(yyyymmdd, now) {
    var s = String(yyyymmdd || '');
    if (!/^\d{8}$/.test(s)) return null;
    var exp = Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
    var base = now ? now.getTime() : Date.now();
    return (exp - base) / (365 * 24 * 3600 * 1000);
  }
  function taipeiTimeLabel(date) {
    try {
      return new Intl.DateTimeFormat('zh-TW', {
        timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
      }).format(date);
    } catch (e) { return '—'; }
  }

  /* ================= Black-Scholes ================= */
  function normCdf(x) {
    /* Abramowitz-Stegun 26.2.17 近似，誤差 < 7.5e-8 */
    var t = 1 / (1 + 0.2316419 * Math.abs(x));
    var poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 +
      t * (-1.821255978 + t * 1.330274429))));
    var cdf = 1 - Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
    return x >= 0 ? cdf : 1 - cdf;
  }
  /* type: 'C' 認購 / 'P' 認售；回傳每 1 單位標的的選擇權價值（未乘行使比例） */
  function bsPrice(S, K, T, r, sigma, type) {
    if (!(S > 0) || !(K > 0)) return null;
    var intrinsic = type === 'P' ? Math.max(K - S, 0) : Math.max(S - K, 0);
    if (!(T > 0) || !(sigma > 0)) return intrinsic;
    var d1 = (Math.log(S / K) + (r + sigma * sigma / 2) * T) / (sigma * Math.sqrt(T));
    var d2 = d1 - sigma * Math.sqrt(T);
    if (type === 'P') {
      return K * Math.exp(-r * T) * normCdf(-d2) - S * normCdf(-d1);
    }
    return S * normCdf(d1) - K * Math.exp(-r * T) * normCdf(d2);
  }
  function bsDelta(S, K, T, r, sigma, type) {
    if (!(S > 0) || !(K > 0)) return null;
    if (!(T > 0) || !(sigma > 0)) {
      if (type === 'P') return S < K ? -1 : 0;
      return S > K ? 1 : 0;
    }
    var d1 = (Math.log(S / K) + (r + sigma * sigma / 2) * T) / (sigma * Math.sqrt(T));
    return type === 'P' ? normCdf(d1) - 1 : normCdf(d1);
  }
  /* 以選擇權價值（權證價÷行使比例）反解隱波；無解回 null（不編造） */
  function ivSolve(optionValue, S, K, T, r, type) {
    if (!(optionValue > 0) || !(S > 0) || !(K > 0) || !(T > 0)) return null;
    var lo = 0.001, hi = 5;
    var pLo = bsPrice(S, K, T, r, lo, type);
    var pHi = bsPrice(S, K, T, r, hi, type);
    if (optionValue <= pLo || optionValue >= pHi) return null;
    for (var i = 0; i < 80; i++) {
      var mid = (lo + hi) / 2;
      if (bsPrice(S, K, T, r, mid, type) < optionValue) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }

  /* ================= 資料列 ================= */
  /* warrants.json rows 欄位順序（見 build_warrants.py meta.fields） */
  function rowToWarrant(row) {
    return {
      code: row[0], name: row[1], underCode: row[2], type: row[3],
      strike: row[4], expiry: row[5], ratio: row[6],
      close: row[7], change: row[8], bid: row[9], ask: row[10],
      volLots: row[11]
    };
  }
  /* 補上隱波/Delta/實質槓桿/價內外。ctx: {liveS, ivS, now} */
  function enrich(w, ctx) {
    var T = yearsToExpiry(w.expiry, ctx.now);
    var price = null, basis = null;
    if (isNum(w.bid) && w.bid > 0) { price = w.bid; basis = '買價'; }
    else if (isNum(w.close) && w.close > 0) { price = w.close; basis = '收盤'; }
    var iv = (price != null && ctx.ivS > 0 && w.ratio > 0)
      ? ivSolve(price / w.ratio, ctx.ivS, w.strike, T, RISK_FREE, w.type)
      : null;
    var delta = iv != null && ctx.liveS > 0
      ? bsDelta(ctx.liveS, w.strike, T, RISK_FREE, iv, w.type) : null;
    var gearing = delta != null && price > 0
      ? delta * ctx.liveS * w.ratio / price : null;
    var moneyness = ctx.liveS > 0 && w.strike > 0
      ? (w.type === 'P' ? (w.strike - ctx.liveS) / w.strike
                        : (ctx.liveS - w.strike) / w.strike)
      : null;
    var changePct = isNum(w.close) && isNum(w.change) && (w.close - w.change) > 0
      ? w.change / (w.close - w.change) : null;
    return {
      w: w, T: T, price: price, basis: basis, iv: iv, delta: delta,
      gearing: gearing, moneyness: moneyness, changePct: changePct
    };
  }

  var SORT_KEYS = {
    expiry: function (e) { return e.w.expiry; },
    strike: function (e) { return e.w.strike; },
    price: function (e) { return e.price; },
    changePct: function (e) { return e.changePct; },
    iv: function (e) { return e.iv; },
    gearing: function (e) { return e.gearing == null ? null : Math.abs(e.gearing); },
    moneyness: function (e) { return e.moneyness; },
    vol: function (e) { return e.w.volLots; }
  };
  function sortEnriched(list, key, dir) {
    var get = SORT_KEYS[key] || SORT_KEYS.expiry;
    return list.slice().sort(function (a, b) {
      var va = get(a), vb = get(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;    /* 無值永遠排最後 */
      if (vb == null) return -1;
      return (va - vb) * dir;
    });
  }

  /* ================= 抓資料 ================= */
  function fetchJson(url, timeoutMs) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 15000) : null;
    return fetch(url, ctrl ? { signal: ctrl.signal } : undefined).then(function (resp) {
      if (timer) clearTimeout(timer);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      return resp.json();
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }
  function loadWarrantData(dataUrl) {
    if (dataCache) return Promise.resolve(dataCache);
    if (!dataPromise) {
      dataPromise = fetchJson(dataUrl, 30000).then(function (json) {
        if (!json || !Array.isArray(json.rows)) throw new Error('warrants.json 格式異常');
        dataCache = json;
        return json;
      }).catch(function (e) {
        dataPromise = null;  /* 失敗可重試，不卡在載入中 */
        throw e;
      });
    }
    return dataPromise;
  }
  /* 鉅亨標的報價（欄位同 app.js parseCnyesRow） */
  function parseCnyesUnder(json) {
    var rows = json && Array.isArray(json.data) ? json.data : null;
    if (!rows || !rows.length) return null;
    var r = rows[0];
    function n(v) { return isNum(v) && Number(v) > 0 ? Number(v) : null; }
    var ts = isNum(r['200007']) ? Number(r['200007']) : null;
    return {
      code: r['200010'] != null ? String(r['200010']) : null,
      name: r['200009'] || '',
      price: n(r['6']), prev: n(r['21']),
      change: isNum(r['11']) ? Number(r['11']) : null,
      changePct: isNum(r['56']) ? Number(r['56']) / 100 : null,
      limitUp: n(r['75']), limitDown: n(r['76']),
      time: ts ? new Date(ts * 1000) : null
    };
  }
  function fetchUnderlying(code) {
    var url = 'https://ws.api.cnyes.com/ws/api/v1/quote/quotes/TWS:' +
      encodeURIComponent(code) + ':STOCK';
    return fetchJson(url, 10000).then(parseCnyesUnder);
  }

  /* ================= 渲染（純字串，可測） ================= */
  function rowsHtml(list, selectedCode, sortKey, sortDir) {
    function th(label, key) {
      if (!key) return '<th>' + label + '</th>';
      var sorted = sortKey === key;
      var arrow = sorted ? (sortDir > 0 ? ' ▲' : ' ▼') : '';
      return '<th class="fw-sortable' + (sorted ? ' fw-sorted' : '') +
        '" data-fw-sort="' + key + '" title="點一下排序">' + label + arrow + '</th>';
    }
    var head = '<tr>' +
      th('權證') + th('類型') + th('履約價', 'strike') + th('到期日', 'expiry') +
      th('行使比例') + th('權證價', 'price') + th('漲跌', 'changePct') +
      th('成交量(張)', 'vol') + th('隱波', 'iv') + th('實質槓桿', 'gearing') +
      th('價內外', 'moneyness') + '</tr>';
    var body = list.map(function (e) {
      var w = e.w;
      var money = e.moneyness == null ? '—'
        : (e.moneyness >= 0 ? '價內 ' : '價外 ') + fmtPct(Math.abs(e.moneyness));
      return '<tr data-fw-code="' + esc(w.code) + '"' +
        (w.code === selectedCode ? ' class="fw-selected"' : '') +
        ' title="點一檔進試算">' +
        '<td><span class="fw-name">' + esc(w.name) + '</span> ' +
          '<span class="fw-code">' + esc(w.code) + '</span></td>' +
        '<td><span class="fw-badge ' + (w.type === 'P' ? 'fw-badge-put' : 'fw-badge-call') + '">' +
          (w.type === 'P' ? '認售' : '認購') + '</span></td>' +
        '<td>' + fmt(w.strike) + '</td>' +
        '<td>' + expiryLabel(w.expiry) +
          (e.T != null && e.T > 0 ? '<span class="fw-basis">（' + Math.round(e.T * 365) + '天）</span>' : '') + '</td>' +
        '<td>' + fmt(w.ratio, 4) + '</td>' +
        '<td>' + fmt(e.price) +
          (e.basis ? '<span class="fw-basis"> ' + e.basis + '</span>' : '') +
          (isNum(w.ask) && w.ask > 0 ? '<span class="fw-basis">／賣 ' + fmt(w.ask) + '</span>' : '') + '</td>' +
        '<td class="' + dirCls(e.changePct) + '">' +
          (e.changePct == null ? '—' : fmtSigned(w.change) + '（' + fmtSignedPct(e.changePct) + '）') + '</td>' +
        '<td>' + (isNum(w.volLots) ? fmt(w.volLots, 0) : '—') + '</td>' +
        '<td>' + fmtPct(e.iv) + '</td>' +
        '<td>' + (e.gearing == null ? '—' : fmt(e.gearing, 1) + ' 倍') + '</td>' +
        '<td class="' + (e.moneyness == null ? 'fw-flat' : e.moneyness >= 0 ? 'fw-up' : 'fw-flat') + '">' +
          money + '</td></tr>';
    }).join('');
    return '<div class="fw-scroll"><table class="fw-table"><thead>' + head +
      '</thead><tbody>' + body + '</tbody></table></div>';
  }

  /* 試算：w=權證, S=假設標的價, iv=假設隱波, under=鉅亨標的報價（可 null） */
  function calcResult(w, S, iv, now) {
    var T = yearsToExpiry(w.expiry, now);
    var unit = bsPrice(S, w.strike, T, RISK_FREE, iv, w.type);
    var theoretical = unit == null ? null : unit * w.ratio;
    var delta = bsDelta(S, w.strike, T, RISK_FREE, iv, w.type);
    var intrinsic = (w.type === 'P' ? Math.max(w.strike - S, 0)
                                    : Math.max(S - w.strike, 0)) * w.ratio;
    return {
      T: T, theoretical: theoretical, delta: delta, intrinsic: intrinsic,
      timeValue: theoretical == null ? null : theoretical - intrinsic,
      gearing: delta != null && theoretical > 0
        ? delta * S * w.ratio / theoretical : null
    };
  }
  function scenarioHtml(w, S, iv, under, now) {
    var limitUp = under && under.limitUp ? under.limitUp
      : (under && under.prev ? under.prev * 1.1 : S * 1.1);
    var limitDown = under && under.limitDown ? under.limitDown
      : (under && under.prev ? under.prev * 0.9 : S * 0.9);
    var limitNote = under && under.limitUp && under.limitDown
      ? '漲跌停價取鉅亨標的報價' : '漲跌停價以昨收/現價 ±10% 推估（鉅亨未提供）';
    var scen = [
      { label: '標的跌停', s: limitDown },
      { label: '標的 -5%', s: S * 0.95 },
      { label: '目前假設標的價', s: S, now: true },
      { label: '標的 +5%', s: S * 1.05 },
      { label: '標的漲停', s: limitUp }
    ];
    var basePrice = isNum(w.bid) && w.bid > 0 ? w.bid
      : (isNum(w.close) && w.close > 0 ? w.close : null);
    var rows = scen.map(function (sc) {
      var r = calcResult(w, sc.s, iv, now);
      var vs = basePrice && r.theoretical != null
        ? r.theoretical / basePrice - 1 : null;
      return '<tr' + (sc.now ? ' class="fw-scen-now"' : '') + '><td>' + sc.label + '</td>' +
        '<td>' + fmt(sc.s) + '</td><td>' + fmt(r.theoretical, 3) + '</td>' +
        '<td class="' + dirCls(vs) + '">' + fmtSignedPct(vs) + '</td>' +
        '<td>' + fmt(r.delta, 3) + '</td></tr>';
    }).join('');
    return '<div class="fw-scroll"><table class="fw-scen"><thead><tr>' +
      '<th>情境（隱波不變 ' + fmtPct(iv, 0) + '）</th><th>標的價</th>' +
      '<th>權證理論價</th><th>vs 盤後權證價</th><th>Delta</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>' +
      '<p class="fw-note">' + limitNote + '。權證本身的漲跌幅限制是依「標的漲跌停價差 × ' +
      '行使比例」換算，不是權證價格的 ±10%；深價外權證 Delta 小，標的漲停時理論價漲幅' +
      '也可能遠小於 10%，再加上隱波下降、時間價值流失，權證不一定跟著漲停。</p>';
  }

  /* ================= 掛載 ================= */
  function mount(el, opts) {
    if (typeof el === 'string') el = document.getElementById(el);
    if (!el) throw new Error('FeatWarrant.mount: 找不到容器元素');
    opts = opts || {};
    var dataUrl = opts.dataUrl || 'data/warrants.json';

    var state = {
      underCode: String(opts.underlying || DEFAULT_UNDER).toUpperCase(),
      typeFilter: 'ALL', onlyTraded: false,
      sortKey: 'expiry', sortDir: 1,
      data: null, dataError: null, loading: true,
      under: null, underError: null,
      selected: null, calcS: null, calcIv: null,
      timer: null, destroyed: false
    };

    el.innerHTML =
      '<div class="fw-root">' +
        '<form class="fw-controls" data-fw="form">' +
          '<label class="fw-field">標的代碼' +
            '<input class="fw-input" data-fw="input" type="text" value="' +
              esc(state.underCode) + '" placeholder="例：1569、2330" ' +
              'autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="10">' +
          '</label>' +
          '<button type="submit" class="fw-btn">查詢權證</button>' +
          '<span class="fw-seg" data-fw="type-seg">' +
            '<button type="button" data-fw-type="ALL" class="fw-active">全部</button>' +
            '<button type="button" data-fw-type="C">認購</button>' +
            '<button type="button" data-fw-type="P">認售</button>' +
          '</span>' +
          '<label class="fw-check"><input type="checkbox" data-fw="only-traded"> 只看有成交</label>' +
          '<button type="button" class="fw-btn" data-fw="refresh">更新標的價</button>' +
        '</form>' +
        '<div data-fw="summary"></div>' +
        '<div data-fw="body"><div class="fw-loading">權證資料載入中…</div></div>' +
        '<div data-fw="calc"></div>' +
        '<p class="fw-note" data-fw="note"></p>' +
      '</div>';

    function q(sel) { return el.querySelector('[data-fw="' + sel + '"]'); }
    var inputEl = q('input'), summaryEl = q('summary'), bodyEl = q('body'),
        calcEl = q('calc'), noteEl = q('note');

    function warrantsForUnder() {
      if (!state.data) return [];
      return state.data.rows
        .filter(function (r) { return r[2] === state.underCode; })
        .map(rowToWarrant);
    }
    function ivBaseS() {
      var pkg = state.data && state.data.under_close
        ? state.data.under_close[state.underCode] : null;
      if (isNum(pkg) && pkg > 0) return { s: pkg, label: '打包檔標的收盤價 ' + fmt(pkg) };
      if (state.under && state.under.prev) {
        return { s: state.under.prev, label: '鉅亨標的昨收 ' + fmt(state.under.prev) };
      }
      if (state.under && state.under.price) {
        return { s: state.under.price, label: '鉅亨標的現價 ' + fmt(state.under.price) };
      }
      return { s: null, label: '無標的收盤價' };
    }
    function liveS() {
      if (state.under && state.under.price) return state.under.price;
      var b = ivBaseS();
      return b.s;
    }

    function renderSummary() {
      var meta = state.data && state.data.meta;
      var u = state.under;
      var html = '<div class="fw-summary">';
      if (u && u.price) {
        html += '<span class="fw-under-name">' + esc(u.name || '') + ' ' +
          esc(state.underCode) + '</span>' +
          '<span class="fw-under-price ' + dirCls(u.changePct) + '">' + fmt(u.price) + '</span>' +
          '<span class="' + dirCls(u.changePct) + '">' + fmtSigned(u.change) +
            '（' + fmtSignedPct(u.changePct) + '）</span>' +
          '<span class="fw-meta">標的即時價：鉅亨' +
            (u.time ? '，資料時間 ' + taipeiTimeLabel(u.time) + '（台北）' : '') +
            (u.limitUp ? '，漲停 ' + fmt(u.limitUp) + '／跌停 ' + fmt(u.limitDown) : '') +
            '</span>';
      } else if (state.underError) {
        html += '<span class="fw-under-name">' + esc(state.underCode) + '</span>' +
          '<span class="fw-meta">標的即時價抓取失敗（' + esc(state.underError) +
          '），價內外/槓桿以打包收盤價計算或顯示 —</span>';
      } else {
        html += '<span class="fw-under-name">' + esc(state.underCode) + '</span>' +
          '<span class="fw-meta">標的報價載入中…</span>';
      }
      if (meta) {
        html += '<span class="fw-meta">權證價為盤後資料：上市 ' +
          esc(meta.quote_date_twse || '—') + '／上櫃 ' + esc(meta.quote_date_tpex || '—') +
          '（打包 ' + esc(meta.count) + ' 檔一般型權證，產生 ' +
          esc(String(meta.generated_at || '').replace('T', ' ').slice(0, 16)) + '）</span>';
      }
      summaryEl.innerHTML = html + '</div>';
    }

    function renderBody() {
      if (state.loading) {
        bodyEl.innerHTML = '<div class="fw-loading">權證資料載入中…</div>';
        return;
      }
      if (state.dataError) {
        bodyEl.innerHTML = '<div class="fw-error">權證資料載入失敗：' +
          esc(state.dataError) + '<br><button type="button" class="fw-btn" ' +
          'data-fw-retry="1">重試</button></div>';
        return;
      }
      var all = warrantsForUnder();
      if (!all.length) {
        bodyEl.innerHTML = '<div class="fw-empty">打包資料中查無標的 ' +
          esc(state.underCode) + ' 的一般型權證（可能無權證發行、代碼錯誤，' +
          '或標的名稱對不到代碼）。換一檔代碼試試，例：2330、1569。</div>';
        return;
      }
      var base = ivBaseS();
      var ctx = { liveS: liveS(), ivS: base.s, now: new Date() };
      var list = all
        .filter(function (w) {
          return state.typeFilter === 'ALL' || w.type === state.typeFilter;
        })
        .filter(function (w) {
          return !state.onlyTraded || (isNum(w.volLots) && w.volLots > 0);
        })
        .map(function (w) { return enrich(w, ctx); });
      list = sortEnriched(list, state.sortKey, state.sortDir);
      var total = list.length;
      var shown = list.slice(0, MAX_RENDER);
      bodyEl.innerHTML =
        '<p class="fw-note" style="margin:0 0 6px">共 ' + all.length + ' 檔' +
        (total !== all.length ? '，篩選後 ' + total + ' 檔' : '') +
        (total > MAX_RENDER ? '，只顯示前 ' + MAX_RENDER + ' 檔（請用篩選/排序縮小）' : '') +
        '。點表頭排序、點一檔進試算。隱波以權證買價（無買價用收盤價）反解，' +
        '標的價用' + esc(base.label) + '。</p>' +
        (shown.length ? rowsHtml(shown, state.selected && state.selected.code,
                                 state.sortKey, state.sortDir)
                      : '<div class="fw-empty">篩選後無權證（試著取消「只看有成交」）。</div>');
    }

    function renderCalc() {
      var w = state.selected;
      if (!w) { calcEl.innerHTML = ''; return; }
      var S = state.calcS, iv = state.calcIv;
      var r = calcResult(w, S, iv, new Date());
      var sMin = Math.max(0.01, S * 0.7), sMax = S * 1.3;
      calcEl.innerHTML =
        '<div class="fw-calc"><h4>試算：' + esc(w.name) + ' ' +
          '<span class="fw-code">' + esc(w.code) + '</span> ' +
          '<span class="fw-badge ' + (w.type === 'P' ? 'fw-badge-put' : 'fw-badge-call') + '">' +
          (w.type === 'P' ? '認售' : '認購') + '</span></h4>' +
        '<div class="fw-muted fw-small">履約價 ' + fmt(w.strike) + '，到期 ' +
          expiryLabel(w.expiry) + '（約 ' + Math.round((r.T || 0) * 365) + ' 天），' +
          '行使比例 ' + fmt(w.ratio, 4) + '，盤後權證價 ' +
          (isNum(w.bid) && w.bid > 0 ? fmt(w.bid) + '（買價）'
            : isNum(w.close) && w.close > 0 ? fmt(w.close) + '（收盤）'
            : '—（無買價/收盤價，隱波無法反解，下方隱波為預設 50%，請自行調整）') +
          '</div>' +
        '<div class="fw-calc-grid">' +
          '<div><div class="fw-small fw-muted">假設標的價</div>' +
            '<div class="fw-slider-row">' +
              '<input type="range" data-fw="calc-s-range" min="' + sMin + '" max="' + sMax +
                '" step="' + Math.max(0.01, S * 0.001) + '" value="' + S + '">' +
              '<input class="fw-input" data-fw="calc-s" type="number" step="0.1" value="' + fmt(S) + '">' +
            '</div></div>' +
          '<div><div class="fw-small fw-muted">假設隱波</div>' +
            '<div class="fw-slider-row">' +
              '<input type="range" data-fw="calc-iv-range" min="5" max="200" step="0.5" value="' +
                (iv * 100) + '">' +
              '<input class="fw-input" data-fw="calc-iv" type="number" step="0.5" value="' +
                (iv * 100).toFixed(1) + '">' +
              '<span class="fw-muted">%</span>' +
            '</div></div>' +
        '</div>' +
        '<div class="fw-calc-out">' +
          '<span>理論價 <span class="fw-big">' + fmt(r.theoretical, 3) + '</span></span>' +
          '<span>內含價值 ' + fmt(r.intrinsic, 3) + '</span>' +
          '<span>時間價值 ' + fmt(r.timeValue, 3) + '</span>' +
          '<span>Delta ' + fmt(r.delta, 3) + '</span>' +
          '<span>實質槓桿 ' + (r.gearing == null ? '—' : fmt(r.gearing, 1) + ' 倍') + '</span>' +
        '</div>' +
        scenarioHtml(w, S, iv, state.under, new Date()) +
        '</div>';
      bindCalcInputs();
    }

    function bindCalcInputs() {
      var sRange = q('calc-s-range'), sNum = q('calc-s'),
          ivRange = q('calc-iv-range'), ivNum = q('calc-iv');
      if (!sRange) return;
      sRange.addEventListener('input', function () {
        state.calcS = Number(sRange.value); renderCalcKeepFocus('calc-s-range');
      });
      sNum.addEventListener('change', function () {
        var v = Number(sNum.value);
        if (v > 0) { state.calcS = v; renderCalc(); }
      });
      ivRange.addEventListener('input', function () {
        state.calcIv = Number(ivRange.value) / 100; renderCalcKeepFocus('calc-iv-range');
      });
      ivNum.addEventListener('change', function () {
        var v = Number(ivNum.value);
        if (v > 0) { state.calcIv = v / 100; renderCalc(); }
      });
    }
    /* 拖滑桿時重繪會失去焦點：重繪後把焦點還給同一滑桿 */
    function renderCalcKeepFocus(which) {
      renderCalc();
      var node = q(which);
      if (node && node.focus) node.focus();
    }

    function renderNote() {
      var meta = state.data && state.data.meta;
      noteEl.textContent =
        '來源：權證基本資料（證交所 t187ap37_L／櫃買 mopsfin_t187ap37_O）與盤後收盤' +
        '（證交所 MI_INDEX 0999/0999P／櫃買 otc_quotes se=WW）由 Actions 打包為 ' +
        'data/warrants.json，權證價非即時；標的即時價直連鉅亨。' +
        '隱波/理論價以 Black-Scholes 歐式自行計算：無股利、無風險利率假設 ' +
        (RISK_FREE * 100) + '%/年、T=(到期日-今日)/365，理論價=BS×行使比例；' +
        '重設型權證履約價可能再調整，試算為近似，僅供參考、非投資建議。' +
        (meta && meta.errors && meta.errors.length
          ? '打包警告：' + meta.errors.join('；') : '');
    }
    function render() { renderSummary(); renderBody(); renderCalc(); renderNote(); }

    function selectWarrant(code) {
      var all = warrantsForUnder();
      var w = null;
      all.forEach(function (x) { if (x.code === code) w = x; });
      if (!w) return;
      state.selected = w;
      var base = ivBaseS();
      var e = enrich(w, { liveS: liveS(), ivS: base.s, now: new Date() });
      state.calcS = liveS() || w.strike;
      state.calcIv = e.iv != null ? e.iv : 0.5;
      renderBody();
      renderCalc();
      if (calcEl.scrollIntoView) calcEl.scrollIntoView({ block: 'nearest' });
    }

    function refreshUnderlying() {
      return fetchUnderlying(state.underCode).then(function (u) {
        if (!u || !u.price) throw new Error('鉅亨無此標的報價');
        state.under = u;
        state.underError = null;
      }).catch(function (e) {
        state.under = null;
        state.underError = e && e.message ? e.message : String(e);
      }).then(function () {
        if (!state.destroyed) { renderSummary(); renderBody(); renderCalc(); }
      });
    }
    function loadAll() {
      state.loading = true;
      state.dataError = null;
      render();
      return Promise.all([
        loadWarrantData(dataUrl).then(function (json) {
          state.data = json;
        }).catch(function (e) {
          state.dataError = 'data/warrants.json 抓取失敗：' +
            (e && e.message ? e.message : e) +
            '（請確認 Actions 已跑 scripts/build_warrants.py 並部署該檔）';
        }),
        refreshUnderlying()
      ]).then(function () {
        state.loading = false;
        if (!state.destroyed) render();
      });
    }

    q('form').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var code = String(inputEl.value || '').toUpperCase().trim();
      if (!/^[0-9A-Z]{4,6}$/.test(code)) {
        bodyEl.innerHTML = '<div class="fw-empty">標的代碼格式不正確（例：1569、2330、0050）。</div>';
        return;
      }
      state.underCode = code;
      state.selected = null;
      state.under = null;
      render();
      refreshUnderlying();
    });
    q('type-seg').addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-fw-type]') : null;
      if (!btn) return;
      state.typeFilter = btn.getAttribute('data-fw-type');
      var seg = q('type-seg');
      if (seg.querySelectorAll) {
        seg.querySelectorAll('button').forEach(function (b) {
          b.classList.toggle('fw-active', b === btn);
        });
      }
      renderBody();
    });
    q('only-traded').addEventListener('change', function (ev) {
      state.onlyTraded = !!ev.target.checked;
      renderBody();
    });
    q('refresh').addEventListener('click', function () { refreshUnderlying(); });
    bodyEl.addEventListener('click', function (ev) {
      if (!ev.target.closest) return;
      if (ev.target.closest('[data-fw-retry]')) { loadAll(); return; }
      var th = ev.target.closest('[data-fw-sort]');
      if (th) {
        var key = th.getAttribute('data-fw-sort');
        if (state.sortKey === key) state.sortDir = -state.sortDir;
        else { state.sortKey = key; state.sortDir = 1; }
        renderBody();
        return;
      }
      var tr = ev.target.closest('[data-fw-code]');
      if (tr) selectWarrant(tr.getAttribute('data-fw-code'));
    });

    loadAll();
    state.timer = setInterval(function () {
      if (state.destroyed) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      refreshUnderlying();
    }, REFRESH_MS);

    return {
      refresh: function () { return loadAll(); },
      setUnderlying: function (code) {
        state.underCode = String(code).toUpperCase();
        inputEl.value = state.underCode;
        state.selected = null;
        render();
        return refreshUnderlying();
      },
      destroy: function () {
        state.destroyed = true;
        if (state.timer) clearInterval(state.timer);
        el.innerHTML = '';
      }
    };
  }

  window.FeatWarrant = {
    mount: mount,
    /* 以下供測試／整合查核，非必要介面 */
    _bsPrice: bsPrice,
    _bsDelta: bsDelta,
    _ivSolve: ivSolve,
    _enrich: enrich,
    _rowToWarrant: rowToWarrant,
    _rowsHtml: rowsHtml,
    _calcResult: calcResult,
    _scenarioHtml: scenarioHtml,
    _parseCnyesUnder: parseCnyesUnder,
    _riskFree: RISK_FREE
  };
})();


/* ===== 五檔內外盤（feat-orderbook.js 內嵌） ===== */
'use strict';
/* 五檔委買委賣＋內外盤（feat-orderbook.js，自包含模組，CSS class 全 fo- 前綴）
 *
 * 整合方式（統籌整合時照做即可，不需改本檔）：
 *   1. index.html <head> 加：<link rel="stylesheet" href="feat-orderbook.css">
 *   2. 個股 modal 內放容器：<div id="featOrderbookRoot"></div>
 *   3. app.js 之後加：<script src="feat-orderbook.js"></script>
 *      開個股時呼叫 window.FeatOrderbook.mount(el, code)
 *      （el 可傳元素或 id 字串；code 如 '2330' 上市、'1569' 上櫃，不必分市場）
 *      關 modal 可呼叫 window.FeatOrderbook.stop(el)，不呼叫也可以：
 *      容器被移除會自動停輪詢，容器隱藏（modal 關閉）會暫停抓取、
 *      重新顯示自動恢復。重複 mount 同一容器會先停掉舊輪詢。
 *      mount 回傳 { stop, refresh }。
 *   4. 可選 opts：mount(el, code, { intervalMs: 6000, name: '台積電',
 *        misUrl: function (code) { return '...'; } })
 *      intervalMs 盤中輪詢間隔，夾在 5000–8000ms（預設 6000）；
 *      非交易時段自動放慢到 30 秒。misUrl 是日後若有自有代理時的
 *      注入點（回傳完整 MIS URL），預設不用任何第三方代理。
 *
 * 資料來源與查證（2026-12-29 16:12–16:15 台北，盤後，帶
 * Origin: https://cyangc67.github.io 實抓 2330／1569）：
 *
 *   1) 證交所 MIS（五檔最完整，但瀏覽器直連目前被 CORS 擋）：
 *      GET https://mis.twse.com.tw/stock/api/getStockInfo.jsp
 *          ?ex_ch=tse_<代碼>.tw|otc_<代碼>.tw&json=1&delay=0
 *      同時查上市＋上櫃、取 c 欄位等於代碼的那列（查錯市場的列
 *      c 為空字串），所以模組不必先判斷上市/上櫃。
 *      欄位：a=委賣價五檔、f=委賣量（張）、b=委買價五檔、
 *      g=委買量（張），皆以 '_' 分隔、'-' 表示無此檔（例：1569
 *      漲停 a='-' 無委賣）；z=成交價、y=昨收、v=總量（張）、
 *      n=名稱、ex=tse/otc、d=日期、t=最後成交時間、
 *      '%'=快照時間（盤後 14:30）、tlong=快照 epoch ms。
 *      實例 2330：a=2140_2145_2150_2155_2160、f=300_519_904_926_891、
 *      b=2135_2130_2125_2120_2115、g=359_414_819_755_237。
 *      CORS：回應無 Access-Control-Allow-Origin（帶 MIS 自己的
 *      Referer 也一樣），callback 參數被忽略、不是 JSONP，
 *      所以 github.io 頁面 fetch 會被瀏覽器擋下。模組仍每輪
 *      （失敗後退避 60 秒）嘗試：若證交所日後開放 CORS 或整合時
 *      注入 misUrl 代理，不改本檔就能顯示真五檔。MIS 無內外盤欄位。
 *
 *   2) 東方財富（CORS 可直連，但台股五檔/內外盤欄位目前未提供）：
 *      GET https://<節點>.push2.eastmoney.com/api/qt/stock/get
 *          ?fltt=2&invt=2&secid=178.<代碼>&fields=...
 *      節點輪替同 app.js（82/48/7/17/29/40/62/90/1/4），
 *      ACAO 回 echo 該 Origin（實測 17/29/48/82 節點）。
 *      五檔欄位對照（東財 stock/get 通用定義）：
 *        委賣五→一價 f19/f17/f15/f13/f11、量 f20/f18/f16/f14/f12
 *        委買一→五價 f39/f37/f35/f33/f31、量 f40/f38/f36/f34/f32
 *      內外盤：f49=外盤量、f161=內盤量、f47=總量、f43=成交價、
 *      f60=昨收、f58=名稱、f86=資料時間 epoch 秒。台股量單位為股
 *      （2330 f47=16,742,407 股），顯示時除以 1000 換張。
 *      實測結果：178.2330／178.1569 的五檔欄位整組未回傳
 *      （連 A 股 1.600519 對照組盤後也未回傳，盤中是否回傳未驗證）；
 *      f49 等於總量 f47、f161='-'（無 fltt 時為 0），即台股沒有
 *      內外盤拆分——直接拿 f49 當外盤會變成假的 100% 外盤，
 *      所以模組做合理性檢查（f161>0 且 f49+f161≈f47）不過就
 *      明標未提供、不顯示。逐筆明細 details/get 台股只回彙總列，
 *      也算不出內外盤。盤中若東財開始回五檔欄位，模組會自動採用。
 *
 *   3) 鉅亨（CORS *，現站個股來源，但無五檔/內外盤欄位）：
 *      GET https://ws.api.cnyes.com/ws/api/v1/quote/quotes/TWS:<代碼>:STOCK
 *      實抓完整欄位只有成交價 '6'、漲跌 '11'、高 '12'、低 '13'、
 *      開 '19'、昨收 '21'、漲跌幅 '56'、總量（張）'200013'、
 *      時間 epoch 秒 '200007'、名稱 '200009' 等，無委買賣/內外盤。
 *      只作最後備援：五檔抓不到時至少顯示成交價/總量/資料時間，
 *      並明標五檔與內外盤未提供及原因，不編造、不卡載入。
 *
 * 備援順序（每輪）：MIS 五檔 → 東財五檔/內外盤（驗證通過才用）
 *   → 鉅亨成交價脈絡（明標五檔未提供）。任一來源成功即渲染，
 *   全部失敗保留上一筆成功資料並標明本輪失敗，繼續重試。
 * 內外盤定義：外盤=主動買（成交價在委賣價）、內盤=主動賣
 *   （成交價在委買價），數字直接取來源欄位 f49/f161 並標明，
 *   不用逐筆推估冒充全日內外盤。
 * 紅漲綠跌；委買 bar 紅、委賣 bar 綠，價格顏色依相對昨收。
 */
(function () {

  var EM_HOSTS = [
    'https://82.push2.eastmoney.com', 'https://48.push2.eastmoney.com',
    'https://7.push2.eastmoney.com', 'https://17.push2.eastmoney.com',
    'https://29.push2.eastmoney.com', 'https://40.push2.eastmoney.com',
    'https://62.push2.eastmoney.com', 'https://90.push2.eastmoney.com',
    'https://1.push2.eastmoney.com', 'https://4.push2.eastmoney.com'
  ];
  var EM_FIELDS = 'f11,f12,f13,f14,f15,f16,f17,f18,f19,f20,' +
    'f31,f32,f33,f34,f35,f36,f37,f38,f39,f40,' +
    'f43,f47,f49,f57,f58,f60,f86,f161';
  var MIS_RETRY_MS = 60000;   /* MIS 被 CORS 擋時退避，避免每輪 console 報錯 */
  var OFFHOURS_MS = 30000;    /* 非交易時段放慢輪詢 */
  var HIDDEN_RECHECK_MS = 2000;
  var FETCH_TIMEOUT_MS = 6000;

  var registry = new Map(); /* el -> state */

  /* ================= 工具 ================= */
  function isNum(v) { return v != null && v !== '' && v !== '-' && isFinite(Number(v)); }
  function num(v) { return isNum(v) ? Number(v) : null; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtPrice(v) {
    if (!isNum(v)) return '—';
    var n = Number(v);
    return n.toLocaleString('en-US', {
      minimumFractionDigits: n >= 1000 ? 0 : 2,
      maximumFractionDigits: 2
    });
  }
  function fmtLots(v) {
    if (!isNum(v)) return '—';
    var n = Number(v);
    if (Math.round(n) === n) return Math.round(n).toLocaleString('en-US');
    return n.toLocaleString('en-US', { maximumFractionDigits: 1 });
  }
  function fmtPct1(v) { return isNum(v) ? Number(v).toFixed(1) + '%' : '—'; }
  function dirCls(price, prev) {
    if (!isNum(price) || !isNum(prev) || Number(price) === Number(prev)) return 'fo-flat';
    return Number(price) > Number(prev) ? 'fo-up' : 'fo-down';
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /* 台北時間零件（Intl 處理時區，不寫死位移） */
  function taipeiParts(date) {
    try {
      var parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Taipei', weekday: 'short', year: 'numeric',
        month: '2-digit', day: '2-digit', hour: '2-digit',
        minute: '2-digit', second: '2-digit', hourCycle: 'h23'
      }).formatToParts(date);
      var o = {};
      parts.forEach(function (p) { o[p.type] = p.value; });
      return {
        ymd: o.year + '-' + o.month + '-' + o.day,
        hms: o.hour + ':' + o.minute + ':' + o.second,
        weekday: o.weekday,
        minutes: Number(o.hour) * 60 + Number(o.minute)
      };
    } catch (e) { return null; }
  }
  function fmtEpochTaipei(sec) {
    if (!isNum(sec)) return null;
    var p = taipeiParts(new Date(Number(sec) * 1000));
    return p ? (p.ymd + ' ' + p.hms) : null;
  }
  /* 交易時段粗判（週一至五 08:30–13:35，含盤前試撮；假日不判，
     只影響輪詢速度與標籤，不影響資料正確性） */
  function isTradingHours(now) {
    var p = taipeiParts(now || new Date());
    if (!p) return true;
    if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
    return p.minutes >= 510 && p.minutes <= 815;
  }

  function fetchJson(url) {
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, FETCH_TIMEOUT_MS) : null;
    var opts = { cache: 'no-store' };
    if (ctrl) opts.signal = ctrl.signal;
    return fetch(url, opts).then(function (r) {
      if (timer) clearTimeout(timer);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  /* ================= 來源解析（純函式，可單獨測） ================= */
  function splitLevels(prices, vols) {
    var p = String(prices == null ? '' : prices).split('_');
    var v = String(vols == null ? '' : vols).split('_');
    var out = [];
    for (var i = 0; i < 5; i++) {
      out.push({ price: num(p[i]), lots: num(v[i]) });
    }
    return out;
  }
  function hasBook(levels) {
    return levels && levels.some(function (l) { return l.price != null && l.price > 0; });
  }
  function sumLots(levels) {
    var s = 0, any = false;
    (levels || []).forEach(function (l) {
      if (l.lots != null) { s += l.lots; any = true; }
    });
    return any ? s : null;
  }

  /* MIS：同時查 tse+otc，取 c===code 的列。回傳 null 表示無此股資料。 */
  function parseMis(json, code) {
    var rows = (json && Array.isArray(json.msgArray)) ? json.msgArray : [];
    var row = null;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i] && String(rows[i].c) === String(code)) { row = rows[i]; break; }
    }
    if (!row) return null;
    var asks = splitLevels(row.a, row.f);  /* 委賣一→五 */
    var bids = splitLevels(row.b, row.g);  /* 委買一→五 */
    var d = String(row.d || '');
    var dateStr = /^\d{8}$/.test(d)
      ? d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8) : d;
    return {
      source: 'mis',
      sourceLabel: '證交所 MIS',
      code: String(code),
      name: row.n || null,
      exchange: row.ex === 'otc' ? '上櫃' : (row.ex === 'tse' ? '上市' : null),
      last: num(row.z), prev: num(row.y),
      volumeLots: num(row.v),
      asks: asks, bids: bids,
      hasBook: hasBook(asks) || hasBook(bids),
      innerLots: null, outerLots: null, innerOuterNote: 'MIS 無內外盤欄位',
      dataTime: dateStr && (row['%'] || row.t)
        ? dateStr + ' ' + (row['%'] || row.t) : null,
      tradeTime: dateStr && row.t ? dateStr + ' ' + row.t : null
    };
  }

  /* 東財：五檔欄位對照見檔頭；量單位股→張；內外盤做合理性檢查。 */
  function parseEm(json, code) {
    var d = json && json.data;
    if (!d || String(d.f57) !== String(code)) return null;
    var askPrice = ['f11', 'f13', 'f15', 'f17', 'f19']; /* 委賣一→五 */
    var askVol = ['f12', 'f14', 'f16', 'f18', 'f20'];
    var bidPrice = ['f39', 'f37', 'f35', 'f33', 'f31']; /* 委買一→五 */
    var bidVol = ['f40', 'f38', 'f36', 'f34', 'f32'];
    function levels(pKeys, vKeys) {
      return pKeys.map(function (pk, i) {
        var vol = num(d[vKeys[i]]);
        return { price: num(d[pk]), lots: vol == null ? null : vol / 1000 };
      });
    }
    var asks = levels(askPrice, askVol);
    var bids = levels(bidPrice, bidVol);
    var totalShares = num(d.f47);
    var outerShares = num(d.f49);   /* 外盤（主動買） */
    var innerShares = num(d.f161);  /* 內盤（主動賣） */
    var innerLots = null, outerLots = null, ioNote = null;
    if (innerShares != null && innerShares > 0 && outerShares != null && outerShares > 0 &&
        (totalShares == null || totalShares <= 0 ||
         Math.abs(innerShares + outerShares - totalShares) <= Math.max(2000, totalShares * 0.02))) {
      innerLots = innerShares / 1000;
      outerLots = outerShares / 1000;
    } else {
      ioNote = '東財台股 f161（內盤）未提供、f49（外盤）等於總量，不可直接當外盤';
    }
    return {
      source: 'em',
      sourceLabel: '東方財富',
      code: String(code),
      name: d.f58 || null,
      exchange: null,
      last: num(d.f43), prev: num(d.f60),
      volumeLots: totalShares == null ? null : totalShares / 1000,
      asks: asks, bids: bids,
      hasBook: hasBook(asks) || hasBook(bids),
      innerLots: innerLots, outerLots: outerLots, innerOuterNote: ioNote,
      dataTime: fmtEpochTaipei(d.f86),
      tradeTime: null
    };
  }

  /* 鉅亨：只有成交價脈絡，無五檔/內外盤。 */
  function parseCnyes(json, code) {
    var rows = (json && Array.isArray(json.data)) ? json.data : [];
    var row = null;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i] && String(rows[i]['200010']) === String(code)) { row = rows[i]; break; }
    }
    if (!row && rows.length === 1) row = rows[0];
    if (!row) return null;
    return {
      source: 'cnyes',
      sourceLabel: '鉅亨',
      code: String(code),
      name: row['200009'] || null,
      exchange: null,
      last: num(row['6']), prev: num(row['21']),
      volumeLots: num(row['200013']),
      asks: null, bids: null, hasBook: false,
      innerLots: null, outerLots: null,
      innerOuterNote: '鉅亨 quote 無內外盤欄位',
      dataTime: fmtEpochTaipei(row['200007']),
      tradeTime: null
    };
  }

  /* ================= 渲染 ================= */
  function levelRow(label, level, prev, maxLots, sideCls) {
    var price = level ? level.price : null;
    var lots = level ? level.lots : null;
    var pct = (lots != null && maxLots > 0) ? Math.min(100, lots / maxLots * 100) : 0;
    return '<div class="fo-row">' +
      '<span class="fo-lv">' + esc(label) + '</span>' +
      '<span class="fo-price ' + dirCls(price, prev) + '">' + fmtPrice(price) + '</span>' +
      '<span class="fo-lots">' + fmtLots(lots) + '</span>' +
      '<span class="fo-bar-wrap"><span class="fo-bar ' + sideCls +
        '" style="width:' + pct.toFixed(1) + '%"></span></span>' +
      '</div>';
  }

  function renderBook(data) {
    var maxLots = 0;
    data.asks.concat(data.bids).forEach(function (l) {
      if (l.lots != null && l.lots > maxLots) maxLots = l.lots;
    });
    var html = '<div class="fo-book">' +
      '<div class="fo-row fo-head"><span class="fo-lv">檔位</span>' +
      '<span class="fo-price">價格</span><span class="fo-lots">張數</span>' +
      '<span class="fo-bar-wrap"></span></div>';
    var i;
    for (i = 4; i >= 0; i--) {
      html += levelRow('委賣' + '一二三四五'[i], data.asks[i], data.prev, maxLots, 'fo-bar-ask');
    }
    html += '<div class="fo-mid"><span>成交</span>' +
      '<span class="fo-mid-price ' + dirCls(data.last, data.prev) + '">' +
      fmtPrice(data.last) + '</span>' +
      (data.prev != null ? '<span class="fo-mid-prev">昨收 ' + fmtPrice(data.prev) + '</span>' : '') +
      '</div>';
    for (i = 0; i < 5; i++) {
      html += levelRow('委買' + '一二三四五'[i], data.bids[i], data.prev, maxLots, 'fo-bar-bid');
    }
    html += '</div>';

    /* 整側無檔（如漲停無委賣 a='-'）總量為 0，不是未知 */
    var bidTotal = sumLots(data.bids);
    if (bidTotal == null) bidTotal = 0;
    var askTotal = sumLots(data.asks);
    if (askTotal == null) askTotal = 0;
    var ratio = (bidTotal != null && askTotal != null && askTotal > 0)
      ? (bidTotal / askTotal) : null;
    var bidShare = (bidTotal != null && askTotal != null && (bidTotal + askTotal) > 0)
      ? bidTotal / (bidTotal + askTotal) * 100 : null;
    html += '<div class="fo-totals">' +
      '<span>總委買 <b class="fo-up">' + fmtLots(bidTotal) + '</b> 張</span>' +
      '<span>總委賣 <b class="fo-down">' + fmtLots(askTotal) + '</b> 張</span>' +
      '<span>委買/委賣比 <b>' + (ratio == null
        ? (askTotal === 0 ? '—（無委賣）' : '—') : ratio.toFixed(2)) + '</b></span>' +
      (bidShare != null ? '<span>委買占比 <b>' + fmtPct1(bidShare) + '</b></span>' : '') +
      '</div>';
    return html;
  }

  function renderInnerOuter(data) {
    var html = '<div class="fo-io"><div class="fo-io-title">內外盤</div>';
    if (data.innerLots != null && data.outerLots != null &&
        (data.innerLots + data.outerLots) > 0) {
      var total = data.innerLots + data.outerLots;
      var outerPct = data.outerLots / total * 100;
      var innerPct = 100 - outerPct;
      html += '<div class="fo-io-bar">' +
        '<span class="fo-io-outer" style="width:' + outerPct.toFixed(1) + '%"></span>' +
        '<span class="fo-io-inner" style="width:' + innerPct.toFixed(1) + '%"></span></div>' +
        '<div class="fo-io-nums">' +
        '<span>外盤（主動買）<b class="fo-up">' + fmtLots(data.outerLots) +
          ' 張・' + fmtPct1(outerPct) + '</b></span>' +
        '<span>內盤（主動賣）<b class="fo-down">' + fmtLots(data.innerLots) +
          ' 張・' + fmtPct1(innerPct) + '</b></span></div>' +
        '<p class="fo-note">算法：直接取來源欄位' +
        (data.source === 'em' ? '東財 f49=外盤量、f161=內盤量（股換算張）' : '') +
        '，外盤=成交在委賣價的主動買、內盤=成交在委買價的主動賣；' +
        '已檢查兩者合計與總量相符才顯示。</p>';
    } else {
      html += '<p class="fo-unavail">內外盤目前抓不到，不編造。' +
        esc(data.innerOuterNote || '來源未提供內外盤欄位') +
        '；鉅亨與 MIS 也無此欄位。</p>';
    }
    return html + '</div>';
  }

  function render(state, data, extraNote) {
    var trading = isTradingHours(new Date());
    var title = esc(state.code) +
      (data && data.name ? ' ' + esc(data.name) : (state.name ? ' ' + esc(state.name) : '')) +
      (data && data.exchange ? '（' + esc(data.exchange) + '）' : '');
    var html = '<div class="fo-root">' +
      '<div class="fo-header"><span class="fo-title">五檔委買委賣・' + title + '</span>' +
      '<span class="fo-badge">' + (trading ? '盤中' : '非交易時段・最後快照') + '</span></div>';

    if (!data) {
      html += '<p class="fo-unavail">' + esc(extraNote || '載入中…') + '</p></div>';
      state.el.innerHTML = html;
      return;
    }

    if (data.hasBook) {
      html += renderBook(data);
    } else {
      html += '<div class="fo-context">' +
        '<span>成交 <b class="' + dirCls(data.last, data.prev) + '">' +
          fmtPrice(data.last) + '</b></span>' +
        (data.prev != null ? '<span>昨收 ' + fmtPrice(data.prev) + '</span>' : '') +
        (data.volumeLots != null
          ? '<span>總量 ' + fmtLots(data.volumeLots) + ' 張</span>' : '') +
        '</div>' +
        '<p class="fo-unavail">五檔委買委賣目前直連抓不到，不編造：' +
        '證交所 MIS 有五檔（a/b/f/g 欄位）但未回 CORS 標頭、瀏覽器阻擋；' +
        '東財台股未回五檔欄位；鉅亨無五檔欄位。' +
        '盤中每 ' + Math.round(state.intervalMs / 1000) + ' 秒自動重試' +
        '（MIS 每 60 秒重試一次），任一來源開放即自動顯示。</p>';
    }
    html += renderInnerOuter(data);
    html += '<p class="fo-note">資料時間 ' + esc(data.dataTime || '—') +
      (data.tradeTime && data.tradeTime !== data.dataTime
        ? '・最後成交 ' + esc(data.tradeTime) : '') +
      '・來源 ' + esc(data.sourceLabel) +
      (extraNote ? '・' + esc(extraNote) : '') + '</p></div>';
    state.el.innerHTML = html;
  }

  /* ================= 輪詢 ================= */
  function isHidden(el) {
    if (typeof document !== 'undefined' && document.hidden) return true;
    var node = el;
    while (node && node.nodeType === 1) {
      if (node.hidden) return true;
      if (typeof getComputedStyle === 'function') {
        var cs = getComputedStyle(node);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  function misUrlFor(state) {
    if (typeof state.misUrl === 'function') return state.misUrl(state.code);
    if (typeof state.misUrl === 'string' && state.misUrl) {
      return state.misUrl + encodeURIComponent(state.code);
    }
    return 'https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=' +
      encodeURIComponent('tse_' + state.code + '.tw|otc_' + state.code + '.tw') +
      '&json=1&delay=0&_=' + Date.now();
  }

  function fetchCycle(state) {
    var gen = state.generation;
    var now = Date.now();
    var misDue = now >= state.misNextTry;
    var misPromise = misDue
      ? fetchJson(misUrlFor(state)).then(function (json) {
          var d = parseMis(json, state.code);
          if (d && d.hasBook) {
            if (state.misUrl) d.sourceLabel = '證交所 MIS（自訂代理）';
            return d;
          }
          state.misNextTry = Date.now() + MIS_RETRY_MS;
          return null;
        }, function () {
          state.misNextTry = Date.now() + MIS_RETRY_MS;
          return null;
        })
      : Promise.resolve(null);

    return misPromise.then(function (misData) {
      if (misData) return misData;
      var host = EM_HOSTS[state.emIdx % EM_HOSTS.length];
      state.emIdx++;
      var emUrl = host + '/api/qt/stock/get?fltt=2&invt=2&secid=178.' +
        encodeURIComponent(state.code) + '&fields=' + EM_FIELDS + '&_=' + Date.now();
      return fetchJson(emUrl).then(function (json) {
        return parseEm(json, state.code);
      }, function () { return null; });
    }).then(function (data) {
      if (data && data.hasBook) return data;
      /* 東財無五檔（或失敗）→ 鉅亨成交價脈絡；東財若有有效內外盤則併入 */
      var emData = data;
      var cnyesUrl = 'https://ws.api.cnyes.com/ws/api/v1/quote/quotes/TWS:' +
        encodeURIComponent(state.code) + ':STOCK';
      return fetchJson(cnyesUrl).then(function (json) {
        var c = parseCnyes(json, state.code);
        if (c && emData && emData.innerLots != null) {
          c.innerLots = emData.innerLots;
          c.outerLots = emData.outerLots;
          c.innerOuterNote = null;
          c.source = 'em';
        }
        return c || emData;
      }, function () { return emData; });
    }).then(function (data) {
      if (state.stopped || gen !== state.generation) return;
      if (data && (data.hasBook || data.last != null)) {
        state.lastData = data;
        render(state, data, null);
      } else if (state.lastData) {
        render(state, state.lastData, '本輪更新失敗，顯示上一筆，自動重試中');
      } else {
        render(state, null, '五檔與報價都抓不到（來源未回應），自動重試中，不顯示假資料。');
      }
    }, function () {
      if (state.stopped || gen !== state.generation) return;
      if (state.lastData) {
        render(state, state.lastData, '本輪更新失敗，顯示上一筆，自動重試中');
      } else {
        render(state, null, '抓取失敗，自動重試中，不顯示假資料。');
      }
    });
  }

  function schedule(state, delay) {
    if (state.stopped) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(function () { tick(state); }, delay);
  }

  function tick(state) {
    if (state.stopped) return;
    if (state.el.isConnected === false && state.everConnected) { stopState(state); return; }
    if (state.el.isConnected) state.everConnected = true;
    if (isHidden(state.el)) { schedule(state, HIDDEN_RECHECK_MS); return; }
    if (state.inFlight) { schedule(state, state.intervalMs); return; }
    state.inFlight = true;
    fetchCycle(state).then(function () {
      state.inFlight = false;
      if (state.stopped) return;
      if (state.el.isConnected === false && state.everConnected) { stopState(state); return; }
      schedule(state, isTradingHours(new Date()) ? state.intervalMs : OFFHOURS_MS);
    });
  }

  function stopState(state) {
    if (state.stopped) return;
    state.stopped = true;
    state.generation++;
    if (state.timer) clearTimeout(state.timer);
    if (state.observer) { state.observer.disconnect(); state.observer = null; }
    if (registry.get(state.el) === state) registry.delete(state.el);
  }

  function resolveEl(el) {
    if (typeof el === 'string') {
      return (typeof document !== 'undefined') ? document.getElementById(el) : null;
    }
    return el || null;
  }

  function mount(el, code, opts) {
    el = resolveEl(el);
    if (!el) return null;
    opts = opts || {};
    var old = registry.get(el);
    if (old) stopState(old);

    var codeStr = String(code == null ? '' : code).trim().toUpperCase();
    var intervalMs = Number(opts.intervalMs) || 6000;
    intervalMs = Math.max(5000, Math.min(8000, intervalMs));
    var state = {
      el: el, code: codeStr, name: opts.name || null,
      intervalMs: intervalMs, misUrl: opts.misUrl || null,
      timer: null, observer: null, inFlight: false, stopped: false,
      generation: 0, emIdx: Math.floor(Math.random() * EM_HOSTS.length),
      misNextTry: 0, lastData: null,
      everConnected: el.isConnected === true
    };
    registry.set(el, state);

    if (!/^[0-9A-Z]{4,6}$/.test(codeStr)) {
      render(state, null, '代碼格式不正確（需 4–6 碼英數，如 2330、1569、0050），未抓取。');
      return { stop: function () { stopState(state); }, refresh: function () {} };
    }

    render(state, null, '載入中…');
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' &&
        document.documentElement) {
      state.observer = new MutationObserver(function () {
        if (state.everConnected && state.el.isConnected === false) stopState(state);
      });
      state.observer.observe(document.documentElement, { childList: true, subtree: true });
    }
    tick(state);
    return {
      stop: function () { stopState(state); },
      refresh: function () {
        state.misNextTry = 0;
        if (!state.stopped && !state.inFlight) tick(state);
      }
    };
  }

  function stop(el) {
    el = resolveEl(el);
    if (!el) return;
    var state = registry.get(el);
    if (state) stopState(state);
  }

  window.FeatOrderbook = {
    mount: mount,
    stop: stop,
    /* 以下供驗證/除錯，不屬整合介面 */
    _parseMis: parseMis,
    _parseEm: parseEm,
    _parseCnyes: parseCnyes,
    _isTradingHours: isTradingHours
  };
})();


/* ===== 分價量表（feat-pricevol.js 內嵌） ===== */
/* feat-pricevol.js — 分價量表（估計）＋主力買賣超估計
 *
 * 整合方式（整合者做，本檔不改 app.js/index.html/style.css）：
 *   <link rel="stylesheet" href="feat-pricevol.css">
 *   <script src="feat-pricevol.js"></script>
 *   FeatPriceVol.mount(containerEl, '2330');   // 個股詳情 modal 內放容器呼叫
 *   // mount 回傳 Promise（完成/失敗都 resolve，錯誤顯示在容器內）；同容器重複
 *   // mount 會取消舊請求的渲染（token 防競態）。盤中手動重新整理按鈕內建，不輪詢。
 *
 * 來源查證（2026-12-29 實抓，Origin: https://cyangc67.github.io）：
 *   - 鉅亨 ws.api.cnyes.com：CORS Access-Control-Allow-Origin: *。
 *     quote/quotes/TWS:{code}:STOCK 與 charting/history?resolution=1 皆 200 有資料
 *     （2330：266 根 1 分 K、1569：147 根，09:00–13:30，量單位張）。
 *     猜測的逐筆 endpoint quote/deals、quote/trades 皆 404——鉅亨無公開逐筆/分價量。
 *   - 東方財富 178.{code}：trends2 有 CORS（回顯 Origin）但台股量全擠在 13:31
 *     一根（2330 全日量 16,742,407 股單根）、其餘分鐘量 0，價格亦非逐分鐘真值；
 *     details 只有收盤彙總 1–2 列（非逐筆）。兩者都不能做分價量，不採用。
 *   - 證交所 MIS getStockInfo.jsp：200 但無 Access-Control-Allow-Origin，瀏覽器擋；
 *     且只有五檔快照、無分價量。
 *   - Yahoo chart 1m：200 但無 CORS header，瀏覽器擋；且同為 1 分 K，無優勢。
 *   結論：無免費可直連的真分價量/逐筆來源。本模組用鉅亨 1 分 K 做「估計」，
 *   畫面明標估計與算法，不假裝官方主力/分價量資料。
 *
 * 估計算法（同步寫在畫面上）：
 *   分價量：每根 1 分 K 的量 v 分配到該分鐘 [低, 高] 內的價格桶，權重以典型價
 *     TP=(H+L+C)/3 為中心三角遞減 w=max(0, 1-|桶中心-TP|/max(H-L, 桶寬))，
 *     正規化後分配；H=L 時全歸該價。桶寬為跳動單位（tick）的整數倍，
 *     自動合併至 ≤36 列。POC=估計量最高價位；價值區間=自 POC 向外擴至含 70% 量。
 *   均價：鉅亨 1 分 K 附帶的累計 VWAP 末值（有值時）；否則 Σ(TP·v)/Σv 估計。
 *   買賣超估計（CLV 法）：每分鐘 CLV=((C-L)-(H-C))/(H-L) ∈[-1,1]（H=L 時以
 *     收盤對前一分鐘收盤方向取 ±1/0；09:00/13:30 集合競價分鐘 CLV=0 買賣各半），
 *     估計買方量=v(1+CLV)/2、賣方量=v(1-CLV)/2。
 *   主力代理＝「大量分鐘」：分鐘量 ≥3×當日分鐘量中位數（排除 09:00 開盤與
 *     13:30 收盤集合競價分鐘），其 CLV 加權淨流向 Σ(v·CLV)。這只是大單流向
 *     的代理指標，無法辨識特定主力/法人身分。
 *   限制：1 分 K 內真實成交價分布不可見，分配為模型假設；鉅亨 1 分 K 量合計
 *     可能略低於全日成交量（2026-12-29 2330：合計 15,883 張 vs 報價總量
 *     16,742 張；1569 兩者同為 1,836 張），畫面會並列兩數供對照。
 */
(function (global) {
  'use strict';

  var MAX_ROWS = 36;
  var FETCH_TIMEOUT_MS = 10000;

  /* ---------- 小工具 ---------- */
  function num(v) {
    if (v == null || v === '' || v === '-') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function taipeiParts(ms) {
    var d = new Date(ms + 8 * 3600 * 1000);
    return {
      date: d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()),
      hm: pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()),
      hms: pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds())
    };
  }
  function fmtPrice(v) {
    if (v == null || !isFinite(v)) return '—';
    var d = Math.abs(v) >= 1000 ? 0 : (Math.abs(v) >= 100 ? 1 : 2);
    /* 桶價可能帶小數尾巴（如 65.30000001），先以 2 位小數收斂再格式化 */
    var r = Math.round(v * 100) / 100;
    return r.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: 2 });
  }
  function fmtLots(v) {
    if (v == null || !isFinite(v)) return '—';
    var a = Math.abs(v);
    if (a >= 10000) return (v / 10000).toFixed(2) + '萬';
    if (a >= 100) return Math.round(v).toLocaleString('en-US');
    return v.toFixed(1);
  }
  function fmtSignedLots(v) {
    if (v == null || !isFinite(v)) return '—';
    return (v > 0 ? '+' : '') + fmtLots(v);
  }
  function fmtPct(v, digits) {
    if (v == null || !isFinite(v)) return '—';
    return v.toFixed(digits == null ? 1 : digits) + '%';
  }

  /* 台股跳動單位；00 開頭視為 ETF（<50 元 0.01、≥50 元 0.05） */
  function tickSize(price, code) {
    if (/^00/.test(String(code || ''))) return price < 50 ? 0.01 : 0.05;
    if (price < 10) return 0.01;
    if (price < 50) return 0.05;
    if (price < 100) return 0.1;
    if (price < 500) return 0.5;
    if (price < 1000) return 1;
    return 5;
  }

  /* ---------- 純計算（可單獨測試） ---------- */
  /* bars: [{ts(ms), o,h,l,c, v(張)}] 由舊到新；opts: {code, prevClose, dayVwap}
     回傳 profile rows（價高→低）、POC、價值區間、買賣超估計、大量分鐘統計。 */
  function compute(bars, opts) {
    opts = opts || {};
    var clean = (bars || []).filter(function (b) {
      return b && b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0 && b.v != null && b.v >= 0;
    });
    if (!clean.length) return null;

    var dayHigh = -Infinity, dayLow = Infinity, totalVol = 0;
    clean.forEach(function (b) {
      if (b.h > dayHigh) dayHigh = b.h;
      if (b.l < dayLow) dayLow = b.l;
      totalVol += b.v;
    });
    if (!(totalVol > 0)) return null;

    /* 桶寬：tick 整數倍，列數 ≤ MAX_ROWS */
    var tick = tickSize((dayHigh + dayLow) / 2, opts.code);
    var bucket = tick;
    var guard = 0;
    while ((dayHigh - dayLow) / bucket + 1 > MAX_ROWS && guard < 40) {
      bucket *= 2; guard++;
    }
    var base = Math.floor(dayLow / bucket) * bucket;
    var nRows = Math.max(1, Math.floor((dayHigh - base) / bucket) + 1);
    var rows = [];
    for (var i = 0; i < nRows; i++) {
      rows.push({ price: base + i * bucket, vol: 0 }); /* price=桶下緣（代表價） */
    }
    function bucketIdx(p) {
      var idx = Math.floor((p - base) / bucket + 1e-9);
      return Math.max(0, Math.min(nRows - 1, idx));
    }

    var tpVolSum = 0;
    var buyVol = 0, sellVol = 0;
    var minuteVols = [];
    var prevClose = opts.prevClose != null ? opts.prevClose : null;

    clean.forEach(function (b) {
      var tp = (b.h + b.l + b.c) / 3;
      tpVolSum += tp * b.v;
      minuteVols.push(b.v);

      /* 分價量分配：三角權重，中心 TP */
      if (b.v > 0) {
        var lo = bucketIdx(b.l), hi = bucketIdx(b.h);
        if (lo === hi || b.h === b.l) {
          rows[bucketIdx(tp)].vol += b.v;
        } else {
          var span = Math.max(b.h - b.l, bucket);
          var wSum = 0, weights = [];
          for (var k = lo; k <= hi; k++) {
            var center = rows[k].price + bucket / 2;
            var w = Math.max(0, 1 - Math.abs(center - tp) / span);
            weights.push(w); wSum += w;
          }
          if (wSum <= 0) {
            rows[bucketIdx(tp)].vol += b.v;
          } else {
            for (var k2 = lo; k2 <= hi; k2++) {
              rows[k2].vol += b.v * weights[k2 - lo] / wSum;
            }
          }
        }
      }

      /* CLV 買賣方向估計；09:00/13:30 集合競價分鐘方向不可判，CLV=0（買賣各半），
         否則收盤競價大單（如 2330 13:30 的 3,471 張平盤棒）會被全歸一邊而失真 */
      var hm0 = b.ts != null ? taipeiParts(b.ts).hm : '';
      var clv;
      if (hm0 === '09:00' || hm0 === '13:30') clv = 0;
      else if (b.h > b.l) clv = ((b.c - b.l) - (b.h - b.c)) / (b.h - b.l);
      else if (prevClose == null || b.c === prevClose) clv = 0;
      else clv = b.c > prevClose ? 1 : -1;
      b._clv = Math.max(-1, Math.min(1, clv));
      buyVol += b.v * (1 + b._clv) / 2;
      sellVol += b.v * (1 - b._clv) / 2;
      prevClose = b.c;
    });

    /* POC 與 70% 價值區間 */
    var pocIdx = 0;
    rows.forEach(function (r, idx) { if (r.vol > rows[pocIdx].vol) pocIdx = idx; });
    var vaLo = pocIdx, vaHi = pocIdx, vaVol = rows[pocIdx].vol;
    while (vaVol < totalVol * 0.7 && (vaLo > 0 || vaHi < nRows - 1)) {
      var down = vaLo > 0 ? rows[vaLo - 1].vol : -1;
      var up = vaHi < nRows - 1 ? rows[vaHi + 1].vol : -1;
      if (up >= down) { vaHi++; vaVol += rows[vaHi].vol; }
      else { vaLo--; vaVol += rows[vaLo].vol; }
    }
    rows.forEach(function (r, idx) {
      r.pct = totalVol > 0 ? r.vol / totalVol * 100 : 0;
      r.isPoc = idx === pocIdx;
      r.inVa = idx >= vaLo && idx <= vaHi;
    });

    /* 大量分鐘（主力代理）：≥3×中位數，排除 09:00 / 13:30 集合競價分鐘 */
    var sorted = minuteVols.slice().sort(function (a, b) { return a - b; });
    var median = sorted.length
      ? (sorted.length % 2 ? sorted[Math.floor(sorted.length / 2)]
        : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
      : 0;
    var threshold = median * 3;
    var large = { count: 0, vol: 0, buy: 0, sell: 0, net: 0, threshold: threshold, median: median };
    clean.forEach(function (b) {
      var hm = b.ts != null ? taipeiParts(b.ts).hm : '';
      if (hm === '09:00' || hm === '13:30') return;
      if (threshold > 0 && b.v >= threshold) {
        large.count++;
        large.vol += b.v;
        large.buy += b.v * (1 + b._clv) / 2;
        large.sell += b.v * (1 - b._clv) / 2;
        large.net += b.v * b._clv;
      }
    });

    var estVwap = tpVolSum / totalVol;
    var dayVwap = (opts.dayVwap != null && opts.dayVwap > 0) ? opts.dayVwap : null;

    return {
      rows: rows.slice().reverse(), /* 價高→低顯示 */
      bucket: bucket,
      tick: tick,
      totalVol: totalVol,
      dayHigh: dayHigh,
      dayLow: dayLow,
      pocPrice: rows[pocIdx].price,
      pocVol: rows[pocIdx].vol,
      pocPct: rows[pocIdx].pct,
      vaLow: rows[vaLo].price,
      vaHigh: rows[vaHi].price + bucket,
      vaPct: vaVol / totalVol * 100,
      vwap: dayVwap != null ? dayVwap : estVwap,
      vwapIsOfficialCum: dayVwap != null,
      estVwap: estVwap,
      buyVol: buyVol,
      sellVol: sellVol,
      netVol: buyVol - sellVol,
      buyPct: buyVol / totalVol * 100,
      large: large,
      barCount: clean.length,
      firstTs: clean[0].ts,
      lastTs: clean[clean.length - 1].ts,
      lastClose: clean[clean.length - 1].c
    };
  }

  /* ---------- 資料抓取 ---------- */
  function fetchJson(url) {
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, FETCH_TIMEOUT_MS) : null;
    return fetch(url, ctrl ? { signal: ctrl.signal, cache: 'no-store' } : { cache: 'no-store' })
      .then(function (res) {
        if (timer) clearTimeout(timer);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .catch(function (err) {
        if (timer) clearTimeout(timer);
        if (err && err.name === 'AbortError') throw new Error('逾時 ' + (FETCH_TIMEOUT_MS / 1000) + ' 秒');
        throw err;
      });
  }

  function parseQuote(json) {
    var row = json && Array.isArray(json.data) ? json.data[0] : null;
    if (!row) return null;
    return {
      name: row['200009'] || '',
      last: num(row['6']),
      open: num(row['19']),
      high: num(row['12']),
      low: num(row['13']),
      prevClose: num(row['21']),
      volumeLots: num(row['200013']),
      amount: num(row['200067']),
      quoteTs: num(row['200007']) != null ? num(row['200007']) * 1000 : null
    };
  }

  /* 鉅亨 1 分 K：data.{t,o,h,l,c,v,vwap} 平行陣列、t epoch 秒由新到舊。
     只取最新一個台北日期的 09:00–13:30（盤前開啟時即最近交易日，畫面標日期）。 */
  function parseBars(json) {
    var d = json && json.data;
    if (!d || !Array.isArray(d.t) || !d.t.length) return { bars: [], dayVwap: null, date: null };
    var all = [];
    for (var i = 0; i < d.t.length; i++) {
      var ts = num(d.t[i]);
      var o = num(d.o && d.o[i]), h = num(d.h && d.h[i]),
          l = num(d.l && d.l[i]), c = num(d.c && d.c[i]), v = num(d.v && d.v[i]);
      if (ts == null || o == null || h == null || l == null || c == null) continue;
      if (o <= 0 || h <= 0 || l <= 0 || c <= 0) continue;
      all.push({
        ts: ts * 1000, o: o, h: Math.max(h, o, c), l: Math.min(l, o, c), c: c,
        v: (v != null && v >= 0) ? v : 0,
        cumVwap: num(d.vwap && d.vwap[i])
      });
    }
    if (!all.length) return { bars: [], dayVwap: null, date: null };
    all.sort(function (a, b) { return a.ts - b.ts; });
    var latestDate = taipeiParts(all[all.length - 1].ts).date;
    var bars = all.filter(function (b) {
      var p = taipeiParts(b.ts);
      return p.date === latestDate && p.hm >= '09:00' && p.hm <= '13:30';
    });
    /* 累計 VWAP 取當日最後一根有值者 */
    var dayVwap = null;
    for (var j = bars.length - 1; j >= 0; j--) {
      if (bars[j].cumVwap != null && bars[j].cumVwap > 0) { dayVwap = bars[j].cumVwap; break; }
    }
    return { bars: bars, dayVwap: dayVwap, date: latestDate };
  }

  function loadData(code) {
    var symbol = 'TWS:' + code + ':STOCK';
    var now = Math.floor(Date.now() / 1000);
    var quoteUrl = 'https://ws.api.cnyes.com/ws/api/v1/quote/quotes/' + symbol;
    var barsUrl = 'https://ws.api.cnyes.com/ws/api/v1/charting/history?resolution=1&symbol=' +
      encodeURIComponent(symbol) + '&from=' + (now - 4 * 86400) + '&to=' + now;
    /* quote 失敗不擋分價量（名稱/昨收缺了仍可算），bars 失敗才是硬錯誤 */
    var quoteP = fetchJson(quoteUrl).then(parseQuote).catch(function () { return null; });
    var barsP = fetchJson(barsUrl).then(parseBars);
    return Promise.all([quoteP, barsP]).then(function (r) {
      return { quote: r[0], barsInfo: r[1], fetchedAt: Date.now() };
    });
  }

  /* ---------- 渲染 ---------- */
  function dirClass(v) { return v > 0 ? 'fp-up' : (v < 0 ? 'fp-down' : 'fp-flat'); }

  function renderResult(code, data) {
    var q = data.quote || {};
    var info = data.barsInfo;
    var result = compute(info.bars, {
      code: code, prevClose: q.prevClose, dayVwap: info.dayVwap
    });
    if (!result) {
      return '<div class="fp-empty">此代碼目前無當日 1 分 K 成交資料（可能尚未開盤、停牌或代碼錯誤），無法估計分價量。</div>';
    }
    var last = q.last != null ? q.last : result.lastClose;
    var prev = q.prevClose;
    var maxVol = Math.max.apply(null, result.rows.map(function (r) { return r.vol; }).concat([1e-9]));
    var net = result.netVol, large = result.large;
    var fetched = taipeiParts(data.fetchedAt);
    var lastBar = taipeiParts(result.lastTs);
    var isToday = info.date === taipeiParts(Date.now()).date;

    var html = '';
    html += '<div class="fp-head">' +
      '<h3>分價量表（估計）<span class="fp-code">' + esc(code) +
      (q.name ? ' ' + esc(q.name) : '') + '</span></h3>' +
      '<button type="button" class="fp-btn fp-refresh">重新整理</button></div>';

    html += '<p class="fp-meta">資料日 ' + esc(info.date) + (isToday ? '' : '（最近交易日，非今日）') +
      '・1 分 K ' + result.barCount + ' 根（至 ' + lastBar.hm + '）' +
      '・來源 鉅亨 ws.api.cnyes.com・抓取 ' + fetched.hms + '（台北）</p>';

    /* 摘要卡 */
    html += '<div class="fp-cards">' +
      card('最高量價位 POC', fmtPrice(result.pocPrice),
        fmtLots(result.pocVol) + ' 張・占 ' + fmtPct(result.pocPct)) +
      card('全日均價' + (result.vwapIsOfficialCum ? '（累計VWAP）' : '（估計）'),
        fmtPrice(result.vwap),
        '現價 ' + fmtPrice(last) + (prev != null
          ? '・昨收 ' + fmtPrice(prev) : '')) +
      card('70% 價值區間', fmtPrice(result.vaLow) + '–' + fmtPrice(result.vaHigh),
        '含估計量 ' + fmtPct(result.vaPct, 0)) +
      card('1分K量合計', fmtLots(result.totalVol) + ' 張',
        q.volumeLots != null
          ? '報價總量 ' + fmtLots(q.volumeLots) + ' 張' +
            (Math.abs(q.volumeLots - result.totalVol) / Math.max(q.volumeLots, 1) > 0.01
              ? '（合計略低，見限制）' : '')
          : '報價總量 —') +
      '</div>';

    /* 分價量橫條（價高在上） */
    html += '<div class="fp-profile" role="table" aria-label="分價量估計表">';
    result.rows.forEach(function (r) {
      var width = Math.max(r.vol > 0 ? 1.5 : 0, r.vol / maxVol * 100);
      var barCls = 'fp-bar';
      if (r.isPoc) barCls += ' fp-bar-poc';
      else if (prev != null) barCls += (r.price >= prev ? ' fp-bar-up' : ' fp-bar-down');
      var tags = '';
      if (r.isPoc) tags += '<span class="fp-tag fp-tag-poc">POC</span>';
      if (last != null && last >= r.price && last < r.price + result.bucket) {
        tags += '<span class="fp-tag fp-tag-last">現價</span>';
      }
      if (result.vwap >= r.price && result.vwap < r.price + result.bucket) {
        tags += '<span class="fp-tag fp-tag-vwap">均價</span>';
      }
      html += '<div class="fp-row' + (r.inVa ? ' fp-row-va' : '') + (r.isPoc ? ' fp-row-poc' : '') + '">' +
        '<span class="fp-price ' + (prev == null ? '' : dirClass(r.price - prev)) + '">' +
          fmtPrice(r.price) + tags + '</span>' +
        '<span class="fp-bar-wrap"><span class="' + barCls + '" style="width:' +
          width.toFixed(1) + '%"></span></span>' +
        '<span class="fp-vol">' + fmtLots(r.vol) + ' 張<span class="fp-vol-pct">' +
          fmtPct(r.pct) + '</span></span></div>';
    });
    html += '</div>';
    html += '<p class="fp-note">桶寬 ' + fmtPrice(result.bucket) + ' 元（跳動單位 ' +
      fmtPrice(result.tick) + ' 元的整數倍）；淺底＝70% 價值區間，' +
      '紅/綠＝價位高/低於昨收。量為 1 分 K 分配估計，非逐筆真實分價量。</p>';

    /* 主力買賣超估計 */
    var buyPct = result.buyPct;
    html += '<div class="fp-flow">' +
      '<div class="fp-head"><h3>主力買賣超<span class="fp-est-badge">估計</span></h3>' +
      '<span class="fp-meta">CLV 方向法＋大量分鐘代理</span></div>';

    html += '<div class="fp-cards">' +
      card('估計淨買超（全日）',
        '<span class="' + dirClass(net) + '">' + fmtSignedLots(net) + ' 張</span>',
        '買方估計 ' + fmtLots(result.buyVol) + ' 張（' + fmtPct(buyPct) + '）・賣方 ' +
          fmtLots(result.sellVol) + ' 張') +
      card('大量分鐘淨流向（主力代理）',
        '<span class="' + dirClass(large.net) + '">' + fmtSignedLots(large.net) + ' 張</span>',
        large.count > 0
          ? '共 ' + large.count + ' 分鐘・量 ' + fmtLots(large.vol) + ' 張（占 ' +
            fmtPct(large.vol / result.totalVol * 100) + '）'
          : '今日尚無達門檻的大量分鐘') +
      card('大量門檻', '≥ ' + fmtLots(large.threshold) + ' 張/分',
        '分鐘量中位數 ' + fmtLots(large.median) + ' 張 × 3') +
      '</div>';

    /* 買/賣占比條 */
    html += '<div class="fp-flow-bar" aria-hidden="true">' +
      '<span class="fp-flow-buy" style="width:' + buyPct.toFixed(1) + '%"></span>' +
      '<span class="fp-flow-sell" style="width:' + (100 - buyPct).toFixed(1) + '%"></span></div>' +
      '<div class="fp-flow-legend"><span class="fp-up">估計買方 ' + fmtPct(buyPct) + '</span>' +
      '<span class="fp-down">估計賣方 ' + fmtPct(100 - buyPct) + '</span></div>';

    html += '<div class="fp-method">' +
      '<strong>算法與限制（必讀）</strong>' +
      '<p>免費來源無逐筆成交/真分價量可直連（鉅亨無逐筆 endpoint；東財台股 ' +
      'details 僅收盤彙總、trends2 量全擠單根；證交所 MIS 與 Yahoo 無 CORS），' +
      '本表全為估計，不是官方主力或分價量資料。</p>' +
      '<p>分價量：每根 1 分 K 的量依典型價 TP=(高+低+收)/3 為中心、三角權重' +
      '分配到該分鐘高低價之間的價格桶。主力買賣超：每分鐘以收盤位置 ' +
      'CLV=((收-低)-(高-收))/(高-低) 切分買/賣量（09:00、13:30 集合競價分鐘方向不可判，買賣各半）；「大量分鐘」為分鐘量 ' +
      '≥3×中位數（排除 09:00、13:30 集合競價），作為大單流向代理，' +
      '無法辨識特定主力/法人身分。分鐘內真實成交分布不可見，' +
      '結果只適合看量能集中價位與流向方向，不可當成精確買賣超張數。</p>' +
      '</div></div>';

    return html;

    function card(label, value, sub) {
      return '<div class="fp-card"><p class="fp-card-label">' + label + '</p>' +
        '<p class="fp-card-value">' + value + '</p>' +
        '<p class="fp-card-sub">' + sub + '</p></div>';
    }
  }

  /* ---------- mount ---------- */
  var tokenSeq = 0;

  function mount(el, code) {
    if (!el) return Promise.resolve();
    code = String(code == null ? '' : code).trim().toUpperCase();
    var token = ++tokenSeq;
    el.__fpToken = token;
    el.classList.add('fp-root');

    function isCurrent() { return el.__fpToken === token; }

    function showLoading() {
      el.innerHTML = '<div class="fp-head"><h3>分價量表（估計）<span class="fp-code">' +
        esc(code) + '</span></h3></div>' +
        '<div class="fp-loading">載入鉅亨 1 分 K 中…</div>';
    }
    function showError(msg) {
      el.innerHTML = '<div class="fp-head"><h3>分價量表（估計）<span class="fp-code">' +
        esc(code) + '</span></h3>' +
        '<button type="button" class="fp-btn fp-refresh">重試</button></div>' +
        '<div class="fp-error">載入失敗：' + esc(msg) +
        '。來源為鉅亨 ws.api.cnyes.com，可稍後按重試。</div>';
      bindRefresh();
    }
    function bindRefresh() {
      var btn = el.querySelector ? el.querySelector('.fp-refresh') : null;
      if (btn && btn.addEventListener) {
        btn.addEventListener('click', function () { run(); });
      }
    }
    function run() {
      if (!/^[0-9A-Z]{4,6}$/.test(code)) {
        showError('代碼格式不正確（需 4–6 碼英數）');
        return Promise.resolve();
      }
      showLoading();
      return loadData(code).then(function (data) {
        if (!isCurrent()) return;
        el.innerHTML = renderResult(code, data);
        bindRefresh();
      }).catch(function (err) {
        if (!isCurrent()) return;
        showError((err && err.message) || String(err));
      });
    }
    return run();
  }

  var api = {
    mount: mount,
    _compute: compute,
    _parseBars: parseBars,
    _parseQuote: parseQuote,
    _tickSize: tickSize
  };
  global.FeatPriceVol = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);


/* 權證專區自動掛載 */
(function(){function m(){var el=document.getElementById('featWarrantRoot');if(el&&window.FeatWarrant&&!el.getAttribute('data-fw-mounted')){el.setAttribute('data-fw-mounted','1');try{window.FeatWarrant.mount(el);}catch(e){el.innerHTML='<div class="empty-state">權證專區載入失敗，請重新整理。</div>';}}}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',m);else m();})();

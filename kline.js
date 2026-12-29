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
  { id: '1d',  label: '日K',  klt: 101, lmt: 260, intraday: false },
  { id: '1w',  label: '週K',  klt: 102, lmt: 260, intraday: false },
  { id: '1M',  label: '月K',  klt: 103, lmt: 240, intraday: false }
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
      var e1 = new Error('此指數日/週/月 K 無可用直連來源（鉅亨僅提供本交易時段分 K），不顯示假圖。');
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
             hoverIdx: -1, token: 0, open: false };

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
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
    closeBtn: overlay.querySelector('#klineCloseBtn')
  };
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
  bindCrosshair(ui.canvas);
  return ui;
}

function bindCrosshair(canvas) {
  function pos(ev) {
    var rect = canvas.getBoundingClientRect();
    var cx = ev.touches && ev.touches.length ? ev.touches[0].clientX : ev.clientX;
    return cx - rect.left;
  }
  function move(ev) {
    if (!view.bars.length) return;
    var idx = indexAtX(pos(ev));
    if (idx !== view.hoverIdx) { view.hoverIdx = idx; draw(); renderReadout(); }
    if (ev.cancelable && ev.touches) ev.preventDefault();
  }
  canvas.addEventListener('mousemove', move);
  canvas.addEventListener('touchstart', move, { passive: false });
  canvas.addEventListener('touchmove', move, { passive: false });
  canvas.addEventListener('mouseleave', function () {
    view.hoverIdx = -1; draw(); renderReadout();
  });
}

/* 繪圖幾何（draw 與 indexAtX 共用） */
function geometry() {
  var canvas = ui.canvas;
  var w = canvas.clientWidth || 320, h = canvas.clientHeight || 320;
  var axisW = w < 420 ? 46 : 56;
  var hasVol = view.bars.some(function (b) { return b.v != null && b.v > 0; });
  var padL = 6, padT = 8, timeH = 20;
  var plotW = Math.max(40, w - padL - axisW);
  var availH = h - padT - timeH;
  var volH = hasVol ? Math.max(36, Math.round(availH * 0.18)) : 0;
  var gap = hasVol ? 8 : 0;
  var priceH = availH - volH - gap;
  return { w: w, h: h, padL: padL, padT: padT, plotW: plotW, priceH: priceH,
           volTop: padT + priceH + gap, volH: volH, hasVol: hasVol, axisW: axisW };
}
function indexAtX(x) {
  var g = geometry(), n = view.bars.length;
  if (!n) return -1;
  var step = g.plotW / n;
  var idx = Math.floor((x - g.padL) / step);
  return Math.max(0, Math.min(n - 1, idx));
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

  var ma5 = computeMA(bars, 5), ma10 = computeMA(bars, 10), ma20 = computeMA(bars, 20);
  var hi = -Infinity, lo = Infinity, vmax = 0;
  bars.forEach(function (b, i) {
    hi = Math.max(hi, b.h); lo = Math.min(lo, b.l);
    [ma5[i], ma10[i], ma20[i]].forEach(function (m) {
      if (m != null) { hi = Math.max(hi, m); lo = Math.min(lo, m); }
    });
    if (b.v != null) vmax = Math.max(vmax, b.v);
  });
  if (!(hi > lo)) { hi += 1; lo -= 1; }
  var pad = (hi - lo) * 0.06; hi += pad; lo -= pad;
  function y(price) { return g.padT + (hi - price) / (hi - lo) * g.priceH; }
  var n = bars.length, step = g.plotW / n;
  var bodyW = Math.max(1, Math.min(14, step * 0.68));
  function cx(i) { return g.padL + step * (i + 0.5); }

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
    bars.forEach(function (b, i) {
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
  bars.forEach(function (b, i) {
    var color = b.c >= b.o ? up : down;
    ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(cx(i), y(b.h)); ctx.lineTo(cx(i), y(b.l)); ctx.stroke();
    var top = y(Math.max(b.o, b.c)), bot = y(Math.min(b.o, b.c));
    ctx.fillRect(cx(i) - bodyW / 2, top, bodyW, Math.max(1, bot - top));
  });

  /* MA 線（資料夠才畫該段） */
  [[ma5, '#f0b90b'], [ma10, '#4cc2ff'], [ma20, '#b388ff']].forEach(function (pair) {
    var ma = pair[0];
    ctx.strokeStyle = pair[1]; ctx.lineWidth = 1.2; ctx.beginPath();
    var started = false;
    ma.forEach(function (m, i) {
      if (m == null) return;
      if (!started) { ctx.moveTo(cx(i), y(m)); started = true; }
      else ctx.lineTo(cx(i), y(m));
    });
    if (started) ctx.stroke();
  });

  /* 最新價虛線 + 右軸標籤 */
  var last = bars[n - 1], lastY = y(last.c);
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
    var label = axisTimeLabel(bars[idx], view.period.id);
    var tx = Math.max(g.padL + 18, Math.min(g.padL + g.plotW - 18, cx(idx)));
    ctx.textAlign = 'center';
    ctx.fillText(label, tx, g.h - 10);
  }

  /* 十字游標 */
  var hiIdx = view.hoverIdx;
  if (hiIdx >= 0 && hiIdx < n) {
    var hb = bars[hiIdx], hx = cx(hiIdx), hy = y(hb.c);
    ctx.strokeStyle = muted; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(hx, g.padT); ctx.lineTo(hx, g.padT + g.priceH + (g.hasVol ? g.volH + 8 : 0)); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(g.padL, hy); ctx.lineTo(g.padL + g.plotW, hy); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = hb.c >= hb.o ? up : down;
    ctx.beginPath(); ctx.arc(hx, hy, 3, 0, Math.PI * 2); ctx.fill();
  }
  canvas.setAttribute('aria-label',
    (view.meta && view.meta.label || view.indexId) + ' ' + view.period.label +
    ' K 線，共 ' + n + ' 根，最新 ' + last.t + ' 收 ' + fmtPrice2(last.c));
}

function renderReadout() {
  var bars = view.bars;
  if (!bars.length) { ui.readout.innerHTML = ''; return; }
  var i = view.hoverIdx >= 0 ? view.hoverIdx : bars.length - 1;
  var b = bars[i];
  var prevC = i > 0 ? bars[i - 1].c : b.o;
  var chg = b.c - prevC, pct = prevC ? chg / prevC * 100 : null;
  var cls = chg > 0 ? 'kline-up' : (chg < 0 ? 'kline-down' : '');
  var ma5 = computeMA(bars, 5)[i], ma10 = computeMA(bars, 10)[i], ma20 = computeMA(bars, 20)[i];
  var html = '<span><b>' + escHtml(b.t) + '</b></span>' +
    '<span>開 <b>' + fmtPrice2(b.o) + '</b></span>' +
    '<span>高 <b>' + fmtPrice2(b.h) + '</b></span>' +
    '<span>低 <b>' + fmtPrice2(b.l) + '</b></span>' +
    '<span>收 <b class="' + cls + '">' + fmtPrice2(b.c) + '</b></span>' +
    '<span class="' + cls + '">' + (chg > 0 ? '+' : '') + fmtPrice2(chg) +
      (pct == null ? '' : '（' + (pct > 0 ? '+' : '') + pct.toFixed(2) + '%）') + '</span>';
  if (b.v != null) html += '<span>量 <b>' + fmtCompact(b.v) + '</b></span>';
  if (ma5 != null) html += '<span class="kline-ma5">MA5 ' + fmtPrice2(ma5) + '</span>';
  if (ma10 != null) html += '<span class="kline-ma10">MA10 ' + fmtPrice2(ma10) + '</span>';
  if (ma20 != null) html += '<span class="kline-ma20">MA20 ' + fmtPrice2(ma20) + '</span>';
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
    showChart();
    draw();
    renderReadout();
    var last = result.bars[result.bars.length - 1];
    ui.status.textContent = '來源：' + result.sourceText +
      '・共 ' + result.bars.length + ' 根' + view.period.label +
      '・最新 K 棒時間（來源標示）' + last.t +
      '・抓取於台北 ' + taipeiClock(result.fetchedAt) +
      (result.fromCache ? '（快取，未重新抓取）' : '') +
      '・紅漲綠跌，MA5/10/20 資料足夠才顯示。';
  }).catch(function (err) {
    if (token !== view.token || !view.open) return;
    view.bars = []; view.result = null;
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
function closeIndexKline() {
  if (!ui) return;
  view.open = false;
  view.token++; /* 取消進行中回應的渲染 */
  ui.overlay.hidden = true;
}

var IndexKline = {
  open: openIndexKline,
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
    loadKline: loadKline,
    fmtCompact: fmtCompact
  }
};

if (typeof window !== 'undefined') {
  window.IndexKline = IndexKline;
  window.openIndexKline = openIndexKline;
  window.closeIndexKline = closeIndexKline;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = IndexKline;
}

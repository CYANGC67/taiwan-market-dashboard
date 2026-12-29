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

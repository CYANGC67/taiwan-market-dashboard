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

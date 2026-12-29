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

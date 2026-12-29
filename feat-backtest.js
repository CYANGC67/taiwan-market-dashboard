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

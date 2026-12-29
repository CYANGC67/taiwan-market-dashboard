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

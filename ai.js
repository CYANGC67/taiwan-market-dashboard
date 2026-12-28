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

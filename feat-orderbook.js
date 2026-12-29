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

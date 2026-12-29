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

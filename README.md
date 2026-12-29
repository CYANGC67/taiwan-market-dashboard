# 外部看盤網站（GitHub Pages 靜態站）

目前版本：v2026.12.28.8

台股即時看盤＋全球指數，部署在 GitHub Pages。前端是純靜態
`index.html` / `app.js` / `style.css`，資料由 `scripts/` 兩支 Python
腳本（僅標準函式庫）在 GitHub Actions 產生 `data/*.json`，再一起
force-push 到 orphan `gh-pages` 分支。

## 資料來源與延遲（誠實標示）

| 資料 | 來源 | 取得方式 | 延遲 |
|---|---|---|---|
| 台股即時報價（自選/類股/異常雷達） | 鉅亨 cnyes quote API | 前端直接抓（有 CORS） | 近即時 |
| 股票主檔 `data/master.json` | FinMind `TaiwanStockInfo` | Actions 每日抓 | 每日更新 |
| 31 日日線 `data/history.json` | TWSE MI_INDEX（上市）＋ TPEx 每日收盤（上櫃） | Actions 每日抓 | 收盤後更新，盤中為前一交易日止 |
| 加權/櫃買 `data/global.json` | 證交所基本市況 MIS | Actions 抓（無 CORS，瀏覽器抓不到）；前端加權主來源為東方財富即時、MIS 為備援 | 約 5 秒，5 分鐘一版快照 |
| 費半 SOX（價格＋當日分時） | Yahoo Finance chart（`^SOX`，5 分鐘 K） | Actions 抓（無 CORS） | 約 15 分鐘，價格與分時同來源同延遲 |
| 美股期貨/日經/KOSPI/上證/深證/恒生種子 | Yahoo Finance chart | Actions 抓價格種子；前端再以東方財富/新浪即時行情覆蓋價格與當日分時 | Yahoo 約 10–20 分鐘；東方財富/新浪近即時 |

`data/global.json` 每個指數都帶 `source`、`delay_note` 與資料時間
`time`；單一來源抓取失敗時保留上一版數值並標 `"stale": true`，
不會整份失敗。前端顯示時請一併呈現來源與延遲，不要把延遲資料
講成即時。

指數卡走勢為當日分時，與價格同來源、同延遲；休市時顯示最近
交易日的分時並標日期（`intraday.date`，台北日期）。分時來源分工：

- **費半 SOX**：Yahoo chart 5 分鐘序列（`intraday`），與價格同為
  Yahoo、延遲約 15 分鐘；休市即最近交易日序列。
- **櫃買 OTC**：無即時分時來源，由每 5 分鐘一次的 MIS 快照價格
  累積成快照分時（`intraday`，與價格同為證交所 MIS 來源，
  `source` 有標明）；當日中途才開始累積時，分時只從第一個快照點
  起，不回補盤中先前走勢。加權 TAIEX 比照累積 MIS 快照分時，
  供東方財富即時分時不可用時備援顯示。
- **其餘指數**（ES/NQ/YM/NKY/KOSPI/SSE/SZSE/HSI，及加權主來源）：
  正式分時由前端走東方財富/新浪即時行情，與前端價格同來源；
  `global.json` 裡的 `spark` 只是 Yahoo 種子備援，前端不再用它
  畫分時。

## 更新頻率（`.github/workflows/deploy.yml`）

- **每 5 分鐘**（週一至五 UTC 00–08、13–21，即台北 08:00–16:55 與
  21:00–05:55，涵蓋台股與美股時段）：跑 `fetch_global.py` 更新
  `data/global.json` 後重新部署。GitHub schedule 在尖峰時可能延遲
  數分鐘，5 分鐘是目標不是保證。
- **每日 UTC 07:10（台北 15:10，台股收盤後）**：先跑
  `build_seed.py` 重建主檔與 31 日歷史，commit 回 `main`
  （避免下一個 5 分鐘 run 用舊的 committed data 蓋掉新種子；
  `GITHUB_TOKEN` 的 push 不會再觸發 workflow，不會無限迴圈），
  再跑 `fetch_global.py` 部署。
- **push `main` / 手動 `workflow_dispatch`**：立即部署；
  手動觸發時也會重建種子。

部署方式：把 `index.html app.js style.css data/` 複製到 `dist/`，
force-push 成 orphan `gh-pages` 分支（歷史不累積）。
Repo 設定需啟用 GitHub Pages 並選 `gh-pages` 分支。

## 資料格式

- `data/master.json`：`{"date": FinMind 資料日期, "stocks": [[代號, 名稱, 產業, "twse"|"tpex"], ...]}`
  只留一般股票（4 碼代號）與 ETF（00 開頭，產業標 `ETF`），排除權證/
  ETN/興櫃與 FinMind 中已下市的殘留列（最新日期距資料集最大值
  超過 45 天者）。
- `data/history.json`：`{"date": 最後交易日, "dates": [31 個交易日，舊→新],
  "data": {代號: {"c": 收盤, "v": 成交量（張）, "o"/"h"/"l": 開高低}}}`
  陣列與 `dates` 對齊，缺值 `null`。
- `data/global.json`：`{"generated_at": ISO8601+08:00, "indices":
  {TAIEX/OTC/SOX/ES/NQ/YM/NKY/KOSPI/SSE/SZSE/HSI:
  {"price", "prev", "time", "source", "delay_note", "spark": [走勢種子備援]}}}`
  櫃買無 Yahoo 代號，`spark` 為空陣列。TAIEX/OTC/SOX 另帶
  `"intraday": {"date": "YYYY-MM-DD"（台北日期；SOX 以最後一點為準，
  TAIEX/OTC 為 MIS 交易日）, "points": [["HH:MM", 價格], ...]}`
  （台北時間、依時間排序）；SOX 為 Yahoo 5 分鐘序列，TAIEX/OTC 為
  5 分鐘 MIS 快照累積（同分鐘不重複，換日重置，MIS 抓取失敗不
  補假點、保留舊值標 `stale`）。`spark` 僅種子備援，正式分時走
  上節的同來源分時（東方財富/新浪即時、Yahoo SOX、MIS 快照累積）。

## 本機執行

```bash
python3 scripts/build_seed.py     # 主檔 + 31 日歷史（約 1–3 分鐘，TPEx 較慢）
python3 scripts/fetch_global.py   # 全球指數快照（數秒）
```

`build_seed.py` 抓不到足夠的 31 個完整交易日會報錯退出且不動既有
檔案（先寫暫存檔、成功才原子取代）。

## AI 投資功能（v2026.12.28.4）

`ai.js` / `ai.css` 為 AI 投資區塊（簡報、異常解釋、自選健康檢查、法人籌碼雷達、
事件日曆、族群資金輪動、到價提醒、AI 問股、訊號回測、持股組合分析）。
資料由 `scripts/build_ai_data.py` 在 Actions 產生 `data/ai.json`
（三大法人：證交所 T86／櫃買中心；新聞：鉅亨；美股收盤：Yahoo Finance；
事件：靜態已知行程＋月營收法規期限）。簡報與問股為規則式摘要／查詢，
不是即時 LLM 生成，頁面有明標。到價提醒只在頁面開著時通知。
新 localStorage key：`tw-market-dashboard-alerts-v1`（提醒）、
`tw-market-dashboard-portfolio-v1`（持股）；自選 key 不變。

## v2026.12.28.6 新增

- 指數 K 線頁：12 張指數卡點入看分K（1/5/15/30/60分）、日K、週K、月K（東方財富 kline 直連；台指期鉅亨 1 分 K 本時段聚合；櫃買/費半無直連 K 線來源明標無資料）。
- AI 功能第二批：深度報告摘要（僅有模型股票）、主題熱度、法說摘要入口、估值河流（前瞻本益比帶）、技術指標進階、籌碼進階（融資融券/借券/大戶持股，data/ai.json chips）、多條件選股器、策略回測進階、美股連動（CNBC 直連）、宏觀儀表板。模組 ai2.js/kline.js 已併入 app.js，樣式併入 style.css。

## v2026.12.28.8 新增

- K 線縮放互動：滾輪（游標中心）／雙指 pinch 縮放、拖曳平移、放大/縮小/重置按鈕、點按十字線 OHLC；預設顯示最近 120 根，最少 20 根，切換週期重置視圖。
- 個股 K 棒：個股詳情「看 K 棒」開啟共用 K 線頁（自選/產業/異常/熱門/選股器/法人/搜尋皆經詳情進入，搜尋列點名稱開詳情）。分K 1/5/15/30/60 走鉅亨即時 1 分 K 本時段聚合；日/週/月走東方財富台股 secid 178.<代碼>（最新根日期於狀態列標示）。

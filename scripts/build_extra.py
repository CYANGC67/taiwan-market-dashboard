#!/usr/bin/env python3
"""產生台股看盤網站的 data/extra.json（籌碼/期貨/選擇權/公布提醒，盤後資料）。

放置位置假設：repo 的 scripts/ 目錄下，輸出到 ../data/extra.json。
可用環境變數 EXTRA_OUT 覆寫輸出路徑。優先用 requests（若環境有），
否則退回標準函式庫 urllib；兩者皆可跑（GitHub Actions 無 requests 也能用）。

涵蓋任務 5/6/7/9，全部為盤後資料，誠實標來源/日期/限制：

5. 三大法人買賣超（盤後版，關注 10 檔近 5 日趨勢，單位：張）
   - 上市：證交所 T86 日報；上櫃：櫃買中心三大法人日報（同 build_ai_data.py 口徑：
     外資不含外資自營、投信、自營合計、三大法人合計）。
   - 盤中法人估計買賣超：無免費官方即時來源（三大法人為盤後公布；
     盤中「估計」為各券商/看盤軟體專有推估），故不做盤中版，前端明標盤後。
   - 分點主力買賣超：證交所買賣日報表（bsr.twse.com.tw）與櫃買中心券商買賣
     證券日報表皆需圖形驗證碼、一次一檔，且註明「不得逕自散布或販售」，
     無公開可自動抓取的盤後來源，故不提供（json 內 broker_branch 欄位明說）。

6. 期貨籌碼：期交所三大法人臺股期貨（TXF）未平倉多空淨額（口數與金額千元）
   - 主來源：期交所下載 CSV（區分各期貨契約-依日期）
     POST https://www.taifex.com.tw/cht/3/futContractsDateDown
     欄位 queryStartDate/queryEndDate（yyyy/MM/dd）、commodityId=TXF，Big5 編碼。
     一次抓近 45 日，可直接算外資淨部位近 20 日趨勢。
     注意：2026-12-29 本機實測此端點回 Cloudflare 挑戰頁（HTTP 429），
     GitHub Actions 環境不保證可用；失敗時自動退備援並記 errors。
   - 備援：期交所 OpenAPI（僅最新一個交易日）
     https://openapi.taifex.com.tw/v1/MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate
     此時趨勢靠「每日累積」：讀既有 data/extra.json 的 futures.trend 合併
     （workflow 需把 extra.json commit 回 repo，趨勢才會逐日長大；保留 30 日）。

7. 選擇權 P/C Ratio＋最大痛點（臺指選擇權 TXO）
   - P/C 比（全 TXO，含所有到期月份）：期交所 Put/Call 比下載 CSV
     POST https://www.taifex.com.tw/cht/3/pcRatioDown（queryStartDate/queryEndDate）；
     失敗退 OpenAPI https://openapi.taifex.com.tw/v1/PutCallRatio（近 20 日）。
   - 未平倉分布（最近月）：期交所選擇權每日交易行情下載 CSV
     POST https://www.taifex.com.tw/cht/3/optDataDown
     （down_type=1、commodity_id=TXO、queryStartDate=queryEndDate=當日，Big5）；
     失敗退 OpenAPI https://openapi.taifex.com.tw/v1/DailyMarketReportOpt
     （僅最新交易日、全部選擇權，篩 TXO）。只取「一般」交易時段列的
     未沖銷契約數與成交量（盤後列的未平倉為空值/0，不重複計）。
   - 「最近月」定義：到期月份為 6 碼年月（月契約，非週選 W/F）的最早一個；
     另附最近週選契約的 P/C 與最大痛點摘要（不附分布）供對照。
   - 最大痛點算法：對每個候選履約價 X（有未平倉的履約價），計算到期結算價=X 時
     全部買權/賣權的內含價值總和（口×點）：
       payout(X) = Σ_call OI(K)·max(0, X−K) + Σ_put OI(K)·max(0, K−X)
     最大痛點 = payout 最小的 X。此為常見的「賣方總賠付最小」定義，
     未計權利金、未計週選/其他月份，僅供參考、非預測。

9. 月營收/財報公布提醒（關注 10 檔）
   - 月營收：證交所 OpenAPI t187ap05_L（上市）＋櫃買 OpenAPI mopsfin_t187ap05_O（上櫃），
     僅最新一期快照，金額單位千元；「出表日期」是快照出表日、非公司實際公告時刻。
   - 財報：綜合損益表 t187ap06_L_ci／mopsfin_t187ap06_O_ci（一般業，累計至該季），
     僅最新一期快照；在快照中出現＝該期已申報，未出現＝快照未見（可能未公布
     或產業別分類不同），不推測公布時刻。非秒級提醒，靠排程重跑更新。

任何來源失敗都記進 JSON 的 errors 並留空該欄位，不編造數字；
HTTP 429／Cloudflare 挑戰不重試（避免加重封鎖），其餘網路錯誤重試 1 次。
"""

import csv
import gzip
import io
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

try:
    import requests
except Exception:  # 無 requests 時用 urllib
    requests = None

TZ_TAIPEI = timezone(timedelta(hours=8))
UA = "Mozilla/5.0 (compatible; market-dashboard-extra/1.0)"
TIMEOUT = 30
SLEEP_BETWEEN = 0.3

WATCH = [
    ("1569", "濱川"), ("8033", "雷虎"), ("4991", "環宇-KY"), ("2455", "全新"),
    ("3081", "聯亞"), ("6442", "光聖"), ("4979", "華星光"), ("6426", "統新"),
    ("3324", "雙鴻"), ("3017", "奇鋐"),
]
WATCH_CODES = [c for c, _ in WATCH]
WATCH_NAMES = dict(WATCH)


# ---------------------------------------------------------------------------
# 共用抓取
# ---------------------------------------------------------------------------

class FetchError(Exception):
    pass


def _fetch_once(url, data=None, timeout=TIMEOUT):
    """GET（data=None）或 POST form；回 bytes。429/挑戰頁 raise FetchError 不重試。"""
    if requests is not None:
        resp = requests.request(
            "POST" if data is not None else "GET", url, data=data,
            headers={"User-Agent": UA}, timeout=timeout,
        )
        if resp.status_code == 429 or b"Just a moment" in resp.content[:2000]:
            raise FetchError(f"HTTP {resp.status_code}（疑似 Cloudflare 挑戰/限流，不重試）")
        resp.raise_for_status()
        return resp.content
    headers = {"User-Agent": UA, "Accept-Encoding": "gzip"}
    body = urllib.parse.urlencode(data).encode() if data is not None else None
    req = urllib.request.Request(url, data=body, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            if resp.headers.get("Content-Encoding") == "gzip":
                raw = gzip.decompress(raw)
    except urllib.error.HTTPError as exc:
        raise FetchError(f"HTTP {exc.code}") from exc
    if b"Just a moment" in raw[:2000]:
        raise FetchError("疑似 Cloudflare 挑戰頁（不重試）")
    return raw


def fetch_bytes(url, data=None, timeout=TIMEOUT, retries=1):
    """抓取並在一般網路錯誤時重試 retries 次；每次請求後短暫 sleep。
    期交所 www CSV 端點遇 Cloudflare 挑戰時會久等，故該類呼叫用短逾時+不重試，
    快速退回 OpenAPI 備援（見各呼叫處）。"""
    attempt = 0
    while True:
        try:
            return _fetch_once(url, data, timeout)
        except FetchError:
            raise
        except Exception:
            if attempt >= retries:
                raise
            attempt += 1
            time.sleep(2)
        finally:
            time.sleep(SLEEP_BETWEEN)


def fetch_json(url, timeout=TIMEOUT, retries=1):
    return json.loads(fetch_bytes(url, timeout=timeout, retries=retries).decode("utf-8-sig"))


def parse_num(value):
    if value is None:
        return None
    text = str(value).strip().replace(",", "")
    if text in ("", "--", "-", "—"):
        return None
    try:
        return float(text)
    except ValueError:
        return None


def parse_int(value):
    num = parse_num(value)
    return int(round(num)) if num is not None else None


def shares_to_lots(shares):
    if shares is None:
        return None
    sign = -1 if shares < 0 else 1
    return sign * ((abs(shares) + 500) // 1000)


def roc_to_iso(roc):
    """民國日期字串 '1151217' -> '2026-12-17'；格式不符回 None。"""
    text = str(roc or "").strip()
    if len(text) == 7 and text.isdigit():
        return f"{int(text[:3]) + 1911:04d}-{text[3:5]}-{text[5:7]}"
    return None


def recent_weekdays(today, count):
    days, offset = [], 0
    while len(days) < count and offset < count * 2 + 7:
        day = today - timedelta(days=offset)
        offset += 1
        if day.weekday() < 5:
            days.append(day)
    return days


# ---------------------------------------------------------------------------
# 5. 三大法人買賣超（關注 10 檔近 5 日）
# ---------------------------------------------------------------------------

def fetch_twse_t86(day):
    url = ("https://www.twse.com.tw/rwd/zh/fund/T86"
           f"?date={day:%Y%m%d}&selectType=ALL&response=json")
    payload = fetch_json(url, timeout=12, retries=1)
    if payload.get("stat") != "OK" or not payload.get("data"):
        return None
    fields = payload.get("fields") or []
    if len(fields) < 19 or "外陸資買賣超" not in fields[4] or "三大法人買賣超" not in fields[18]:
        raise ValueError(f"T86 fields 格式不符預期：{fields!r}")
    rows = {}
    for row in payload["data"]:
        code = str(row[0]).strip()
        if code in WATCH_NAMES and len(row) >= 19:
            rows[code] = {
                "foreign": shares_to_lots(parse_int(row[4])),
                "trust": shares_to_lots(parse_int(row[10])),
                "dealer": shares_to_lots(parse_int(row[11])),
                "total": shares_to_lots(parse_int(row[18])),
            }
    return rows or None


def fetch_tpex_insti(day):
    url = ("https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade"
           f"?date={day:%Y/%m/%d}&type=Daily&sect=AL&response=json")
    payload = fetch_json(url, timeout=12, retries=1)
    tables = payload.get("tables") or []
    if not tables or not tables[0].get("data"):
        return None
    if str(payload.get("date")) != f"{day:%Y%m%d}":
        return None
    fields = tables[0].get("fields") or []
    if len(fields) != 24 or "三大法人" not in str(fields[23]):
        raise ValueError(f"櫃買 dailyTrade fields 格式不符預期（{len(fields)} 欄）")
    rows = {}
    for row in tables[0]["data"]:
        code = str(row[0]).strip()
        if code in WATCH_NAMES and len(row) >= 24:
            rows[code] = {
                "foreign": shares_to_lots(parse_int(row[4])),
                "trust": shares_to_lots(parse_int(row[13])),
                "dealer": shares_to_lots(parse_int(row[22])),
                "total": shares_to_lots(parse_int(row[23])),
            }
    return rows or None


def _institutional_day(day, skip=()):
    merged, got, errors = {}, [], []
    for label, fn in (("上市 T86", fetch_twse_t86), ("上櫃三大法人", fetch_tpex_insti)):
        if label in skip:
            continue
        try:
            rows = fn(day)
        except Exception as exc:
            errors.append(f"三大法人{label} {day.isoformat()} 抓取失敗：{exc}")
            rows = None
        if rows:
            got.append(label)
            for code, vals in rows.items():
                merged.setdefault(code, vals)
    return day, merged, got, errors


def build_institutional(today):
    errors = []
    days = []  # [(date, {code: vals})] 由新到舊
    # 循序抓最近平日、湊滿 5 個有效日就停（平行打櫃買會觸發 525/逾時，實測）。
    # 熔斷：同一市場連續 2 日抓取失敗就不再打它（避免逾時拖垮整支腳本），
    # 缺的市場該日留空並在 errors 明說，不編造。
    fail_streak = {"上市 T86": 0, "上櫃三大法人": 0}
    skip = set()
    for day in recent_weekdays(today, 10):
        if len(days) >= 5:
            break
        day, merged, got, day_errors = _institutional_day(day, skip)
        errors.extend(day_errors)
        for label in fail_streak:
            if label in skip:
                continue
            if any(label in e for e in day_errors):
                fail_streak[label] += 1
                if fail_streak[label] >= 2:
                    skip.add(label)
                    errors.append(f"三大法人{label}連續失敗，本次不再抓取該市場（缺漏留空）")
            elif label in got:
                fail_streak[label] = 0
        # 至少涵蓋半數關注股才算一個交易日；單邊市場時另一邊股票該日為空值
        if merged and len(merged) >= 5:
            days.append((day, merged))
            if len(got) == 1:
                errors.append(f"三大法人 {day.isoformat()} 僅{got[0]}有資料，另一市場該日缺漏")
    stocks = []
    for code in WATCH_CODES:
        series = []
        for day, merged in reversed(days):  # 舊到新，方便前端畫趨勢
            vals = merged.get(code)
            series.append({"date": day.isoformat(), **(vals or
                           {"foreign": None, "trust": None, "dealer": None, "total": None})})
        stocks.append({"code": code, "name": WATCH_NAMES[code], "series": series,
                       "sum5": {k: (sum(s[k] for s in series if s[k] is not None)
                                    if any(s[k] is not None for s in series) else None)
                                for k in ("foreign", "trust", "dealer", "total")}})
    return {
        "date": days[0][0].isoformat() if days else None,
        "dates": [d.isoformat() for d, _ in reversed(days)],
        "unit": "張",
        "source": "證交所 T86 三大法人日報／櫃買中心三大法人日報（盤後公布）",
        "note": "盤後資料，非盤中即時。外資不含外資自營；盤中法人估計買賣超無免費官方即時來源，故不提供盤中估計。",
        "broker_branch": {
            "available": False,
            "reason": "分點主力買賣超無公開可自動抓取來源：證交所買賣日報表與櫃買中心券商買賣證券日報表皆需圖形驗證碼、一次查一檔，且註明不得逕自散布或販售。",
        },
        "stocks": stocks,
        "errors": errors,
    }


# ---------------------------------------------------------------------------
# 6. 期貨籌碼：三大法人臺股期貨未平倉
# ---------------------------------------------------------------------------

INSTI_KEYS = {"外資及陸資": "foreign", "外資": "foreign", "投信": "trust", "自營商": "dealer"}


def _fut_row(date_iso, item, oi_long, oi_short, oi_net, val_net_k,
             trade_net=None, oi_long_val_k=None, oi_short_val_k=None):
    return {
        "date": date_iso, "item": item,
        "oi_long": oi_long, "oi_short": oi_short, "oi_net": oi_net,
        "oi_net_value_k": val_net_k,  # 千元
        "oi_long_value_k": oi_long_val_k, "oi_short_value_k": oi_short_val_k,
        "trade_net": trade_net,
    }


def fetch_futures_csv(today):
    """期交所下載 CSV（近 45 日）。回 {date_iso: {foreign/trust/dealer: row}}。"""
    start = today - timedelta(days=45)
    raw = fetch_bytes(
        "https://www.taifex.com.tw/cht/3/futContractsDateDown",
        {"queryStartDate": f"{start:%Y/%m/%d}", "queryEndDate": f"{today:%Y/%m/%d}",
         "commodityId": "TXF"}, timeout=15, retries=0,
    )
    text = raw.decode("cp950", "replace")
    rows = [r for r in csv.reader(io.StringIO(text)) if any(c.strip() for c in r)]
    if len(rows) < 2 or "日期" not in rows[0][0]:
        raise ValueError(f"futContractsDateDown 回應非預期 CSV（{len(rows)} 列）")
    header = [h.strip() for h in rows[0]]

    def col(*names):
        for name in names:
            for i, h in enumerate(header):
                if name in h:
                    return i
        return None

    # 期交所欄位（歷年格式）：日期,契約,身份別,多方交易口數,多方交易契約金額(千元),
    # 空方交易口數,空方交易契約金額(千元),多空交易口數淨額,多空交易契約金額淨額(千元),
    # 多方未平倉口數,多方未平倉契約金額(千元),空方未平倉口數,空方未平倉契約金額(千元),
    # 多空未平倉口數淨額,多空未平倉契約金額淨額(千元)（2026-12-29 實測欄名）
    idx = {
        "date": col("日期"), "item": col("身份別", "身分別"),
        "trade_net": col("多空交易口數淨額", "多空淨額口數"),
        "oi_long": col("多方未平倉口數"), "oi_long_val": col("多方未平倉契約金額"),
        "oi_short": col("空方未平倉口數"), "oi_short_val": col("空方未平倉契約金額"),
        "oi_net": col("多空未平倉口數淨額", "多空未平倉淨額口數"),
        "oi_net_val": col("多空未平倉契約金額淨額", "多空未平倉淨額契約金額"),
    }
    if any(v is None for v in idx.values()):
        raise ValueError(f"futContractsDateDown 欄位不符預期：{header!r}")
    by_date = {}
    for row in rows[1:]:
        if len(row) <= max(idx.values()):
            continue
        key = INSTI_KEYS.get(row[idx["item"]].strip())
        if not key:
            continue
        d = row[idx["date"]].strip().replace("/", "-")
        by_date.setdefault(d, {})[key] = _fut_row(
            d, row[idx["item"]].strip(),
            parse_int(row[idx["oi_long"]]), parse_int(row[idx["oi_short"]]),
            parse_int(row[idx["oi_net"]]), parse_int(row[idx["oi_net_val"]]),
            parse_int(row[idx["trade_net"]]),
            parse_int(row[idx["oi_long_val"]]), parse_int(row[idx["oi_short_val"]]),
        )
    if not by_date:
        raise ValueError("futContractsDateDown 無臺股期貨三大法人列")
    return by_date


def fetch_futures_openapi():
    """期交所 OpenAPI（僅最新交易日）。回 {date_iso: {key: row}}。"""
    data = fetch_json(
        "https://openapi.taifex.com.tw/v1/"
        "MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate")
    by_date = {}
    for r in data:
        if str(r.get("ContractCode", "")).strip() != "臺股期貨":
            continue
        key = INSTI_KEYS.get(str(r.get("Item", "")).strip())
        if not key:
            continue
        raw_date = str(r.get("Date", "")).strip()
        d = f"{raw_date[:4]}-{raw_date[4:6]}-{raw_date[6:8]}" if len(raw_date) == 8 else raw_date
        by_date.setdefault(d, {})[key] = _fut_row(
            d, str(r.get("Item", "")).strip(),
            parse_int(r.get("OpenInterest(Long)")), parse_int(r.get("OpenInterest(Short)")),
            parse_int(r.get("OpenInterest(Net)")),
            parse_int(r.get("ContractValueofOpenInterest(Net)(Thousands)")),
            parse_int(r.get("TradingVolume(Net)")),
            parse_int(r.get("ContractValueofOpenInterest(Long)(Thousands)")),
            parse_int(r.get("ContractValueofOpenInterest(Short)(Thousands)")),
        )
    if not by_date:
        raise ValueError("OpenAPI 三大法人期貨無臺股期貨列")
    return by_date


def load_previous_trend(out_path):
    """讀既有 extra.json 的 futures.trend（每日累積用）；讀不到回 []。"""
    try:
        prev = json.loads(Path(out_path).read_text(encoding="utf-8"))
        trend = prev.get("futures", {}).get("trend") or []
        return [t for t in trend if isinstance(t, dict) and t.get("date")]
    except Exception:
        return []


def build_futures(today, out_path):
    errors = []
    by_date, source = None, None
    try:
        by_date = fetch_futures_csv(today)
        source = "期交所三大法人下載 CSV（區分各期貨契約-依日期，commodityId=TXF）"
    except Exception as exc:
        errors.append(f"期交所三大法人 CSV 下載失敗，改用 OpenAPI 備援：{exc}")
    if not by_date:
        try:
            by_date = fetch_futures_openapi()
            source = "期交所 OpenAPI 三大法人期貨（僅最新交易日；趨勢靠每日累積）"
        except Exception as exc:
            errors.append(f"期交所 OpenAPI 三大法人期貨抓取失敗：{exc}")
            by_date = {}
    # 趨勢：本次抓到的日期併入既有累積（同日以新資料覆蓋），保留近 30 日
    trend_map = {t["date"]: t for t in load_previous_trend(out_path)}
    for d in sorted(by_date):
        entry = {"date": d}
        for key in ("foreign", "trust", "dealer"):
            row = by_date[d].get(key)
            entry[key] = row["oi_net"] if row else None
            entry[key + "_value_k"] = row["oi_net_value_k"] if row else None
        trend_map[d] = entry
    trend = [trend_map[d] for d in sorted(trend_map)][-30:]
    latest_date = max(by_date) if by_date else (trend[-1]["date"] if trend else None)
    latest = by_date.get(latest_date, {}) if latest_date else {}
    if not by_date and trend:
        errors.append("本次期貨籌碼抓取失敗，latest 為空，趨勢僅顯示既有累積資料")
    return {
        "date": latest_date,
        "contract": "臺股期貨（TXF）",
        "unit": "口；金額為千元",
        "source": source or "期交所三大法人（本次抓取失敗）",
        "note": "盤後公布。未平倉多空淨額＝多方未平倉−空方未平倉；趨勢圖取近 20 日，"
                "CSV 來源可一次回補，OpenAPI 備援時靠每日排程累積（點數不足 20 時照實顯示）。",
        "latest": latest,
        "trend": trend,
        "errors": errors,
    }


# ---------------------------------------------------------------------------
# 7. 選擇權 P/C Ratio＋最大痛點
# ---------------------------------------------------------------------------

def fetch_pc_ratio(today):
    """回 (rows 舊到新, source)。rows: {date, put_vol, call_vol, vol_ratio_pct,
    put_oi, call_oi, oi_ratio_pct}（全 TXO）。"""
    errors = []
    start = today - timedelta(days=28)  # pcRatioDown 區間過長會回錯誤頁（實測 45 日失敗、28 日可）
    try:
        raw = fetch_bytes("https://www.taifex.com.tw/cht/3/pcRatioDown",
                          {"queryStartDate": f"{start:%Y/%m/%d}",
                           "queryEndDate": f"{today:%Y/%m/%d}"}, timeout=15, retries=0)
        text = raw.decode("cp950", "replace")
        rows = []
        for r in csv.reader(io.StringIO(text)):
            if len(r) >= 7 and r[0].strip()[:4].isdigit():
                rows.append({
                    "date": r[0].strip().replace("/", "-"),
                    "put_vol": parse_int(r[1]), "call_vol": parse_int(r[2]),
                    "vol_ratio_pct": parse_num(r[3]),
                    "put_oi": parse_int(r[4]), "call_oi": parse_int(r[5]),
                    "oi_ratio_pct": parse_num(r[6]),
                })
        if rows:
            rows.sort(key=lambda x: x["date"])
            return rows[-30:], "期交所臺指選擇權 Put/Call 比下載 CSV（pcRatioDown）", errors
        raise ValueError("pcRatioDown 無資料列")
    except Exception as exc:
        errors.append(f"期交所 P/C 比 CSV 下載失敗，改用 OpenAPI 備援：{exc}")
    data = fetch_json("https://openapi.taifex.com.tw/v1/PutCallRatio")
    rows = [{
        "date": f"{str(r.get('Date',''))[:4]}-{str(r.get('Date',''))[4:6]}-{str(r.get('Date',''))[6:8]}",
        "put_vol": parse_int(r.get("PutVolume")), "call_vol": parse_int(r.get("CallVolume")),
        "vol_ratio_pct": parse_num(r.get("PutCallVolumeRatio%")),
        "put_oi": parse_int(r.get("PutOI")), "call_oi": parse_int(r.get("CallOI")),
        "oi_ratio_pct": parse_num(r.get("PutCallOIRatio%")),
    } for r in data if len(str(r.get("Date", ""))) == 8]
    rows.sort(key=lambda x: x["date"])
    if not rows:
        raise ValueError("OpenAPI PutCallRatio 無資料列")
    return rows[-30:], "期交所 OpenAPI PutCallRatio（近 20 日）", errors


def _opt_rows_from_csv(today):
    """optDataDown 當日 CSV；回 [{month, strike, cp, vol, oi}]（一般時段）與日期。"""
    raw = fetch_bytes("https://www.taifex.com.tw/cht/3/optDataDown",
                      {"down_type": "1", "commodity_id": "TXO",
                       "queryStartDate": f"{today:%Y/%m/%d}",
                       "queryEndDate": f"{today:%Y/%m/%d}"}, timeout=15, retries=0)
    text = raw.decode("cp950", "replace")
    rows = [r for r in csv.reader(io.StringIO(text)) if len(r) >= 18]
    if len(rows) < 2 or "交易日期" not in rows[0][0]:
        raise ValueError(f"optDataDown 回應非預期 CSV（{len(rows)} 列，當日可能尚未公布）")
    out, dates = [], set()
    for r in rows[1:]:
        if r[17].strip() != "一般":
            continue
        strike = parse_num(r[3])
        if strike is None:
            continue
        dates.add(r[0].strip().replace("/", "-"))
        out.append({"month": r[2].strip(), "strike": strike, "cp": r[4].strip(),
                    "vol": parse_int(r[9]) or 0, "oi": parse_int(r[11]) or 0})
    if not out:
        raise ValueError("optDataDown 無一般時段 TXO 列")
    return out, max(dates)


def _opt_rows_from_openapi():
    data = fetch_json("https://openapi.taifex.com.tw/v1/DailyMarketReportOpt")
    out, dates = [], set()
    for r in data:
        if str(r.get("Contract", "")).strip() != "TXO":
            continue
        if str(r.get("TradingSession", "")).strip() != "一般":
            continue
        strike = parse_num(r.get("StrikePrice"))
        if strike is None:
            continue
        raw_date = str(r.get("Date", "")).strip()
        if len(raw_date) == 8:
            dates.add(f"{raw_date[:4]}-{raw_date[4:6]}-{raw_date[6:8]}")
        out.append({"month": str(r.get("ContractMonth(Week)", "")).strip(),
                    "strike": strike, "cp": str(r.get("CallPut", "")).strip(),
                    "vol": parse_int(r.get("Volume")) or 0,
                    "oi": parse_int(r.get("OpenInterest")) or 0})
    if not out:
        raise ValueError("OpenAPI DailyMarketReportOpt 無 TXO 一般時段列")
    return out, (max(dates) if dates else None)


def summarize_contract(rows, month):
    """單一到期契約的分布、P/C、最大痛點。rows 為該契約全部列。"""
    strikes = {}
    for r in rows:
        s = strikes.setdefault(r["strike"], {"strike": r["strike"],
                                             "call_oi": 0, "put_oi": 0,
                                             "call_vol": 0, "put_vol": 0})
        if r["cp"] == "買權":
            s["call_oi"] += r["oi"]; s["call_vol"] += r["vol"]
        elif r["cp"] == "賣權":
            s["put_oi"] += r["oi"]; s["put_vol"] += r["vol"]
    lst = [strikes[k] for k in sorted(strikes)]
    call_oi = sum(s["call_oi"] for s in lst)
    put_oi = sum(s["put_oi"] for s in lst)
    call_vol = sum(s["call_vol"] for s in lst)
    put_vol = sum(s["put_vol"] for s in lst)
    # 最大痛點：候選 X 為有未平倉的履約價，payout(X)=ΣcallOI·max(0,X−K)+ΣputOI·max(0,K−X)
    active = [s for s in lst if s["call_oi"] + s["put_oi"] > 0]
    max_pain, min_payout = None, None
    for cand in active:
        x = cand["strike"]
        payout = sum(s["call_oi"] * max(0.0, x - s["strike"]) +
                     s["put_oi"] * max(0.0, s["strike"] - x) for s in active)
        if min_payout is None or payout < min_payout:
            max_pain, min_payout = x, payout
    return {
        "month": month,
        "call_oi": call_oi, "put_oi": put_oi,
        "pc_oi_ratio_pct": round(put_oi / call_oi * 100, 2) if call_oi else None,
        "call_vol": call_vol, "put_vol": put_vol,
        "pc_vol_ratio_pct": round(put_vol / call_vol * 100, 2) if call_vol else None,
        "max_pain": max_pain,
        "max_pain_payout": int(min_payout) if min_payout is not None else None,
        "_strikes": lst,
    }


def build_options(today):
    errors = []
    pc_rows, pc_source = [], None
    try:
        pc_rows, pc_source, pc_errors = fetch_pc_ratio(today)
        errors.extend(pc_errors)
    except Exception as exc:
        errors.append(f"P/C 比抓取失敗：{exc}")

    opt_rows, opt_date, opt_source = None, None, None
    try:
        opt_rows, opt_date = _opt_rows_from_csv(today)
        opt_source = "期交所選擇權每日交易行情下載 CSV（optDataDown，TXO 一般時段）"
    except Exception as exc:
        errors.append(f"選擇權行情 CSV 下載失敗，改用 OpenAPI 備援：{exc}")
    if not opt_rows:
        try:
            opt_rows, opt_date = _opt_rows_from_openapi()
            opt_source = "期交所 OpenAPI DailyMarketReportOpt（TXO 一般時段，僅最新交易日）"
        except Exception as exc:
            errors.append(f"選擇權行情 OpenAPI 抓取失敗：{exc}")

    nearest_monthly = None
    nearest_weekly = None
    if opt_rows:
        months = sorted({r["month"] for r in opt_rows})
        monthly = [m for m in months if len(m) == 6 and m.isdigit()]
        weekly = [m for m in months if m not in monthly]
        if monthly:
            m = monthly[0]
            nearest_monthly = summarize_contract([r for r in opt_rows if r["month"] == m], m)
            # 分布圖只保留最大痛點附近、且有未平倉的履約價（至多 81 檔），照實註明刪減
            active = [s for s in nearest_monthly.pop("_strikes")
                      if s["call_oi"] + s["put_oi"] > 0]
            total_active = len(active)
            if len(active) > 81 and nearest_monthly["max_pain"] is not None:
                center = min(range(len(active)),
                             key=lambda i: abs(active[i]["strike"] - nearest_monthly["max_pain"]))
                lo = max(0, min(center - 40, len(active) - 81))
                active = active[lo:lo + 81]
            nearest_monthly["strikes"] = active
            nearest_monthly["strikes_total_active"] = total_active
            nearest_monthly["strikes_shown"] = len(active)
        if weekly:
            w = weekly[0]
            nearest_weekly = summarize_contract([r for r in opt_rows if r["month"] == w], w)
            nearest_weekly.pop("_strikes", None)
    return {
        "date": opt_date,
        "pc_ratio": {
            "scope": "臺指選擇權 TXO 全部到期月份合計",
            "source": pc_source,
            "latest": pc_rows[-1] if pc_rows else None,
            "history": pc_rows,
        },
        "nearest_monthly": nearest_monthly,
        "nearest_weekly": nearest_weekly,
        "source": opt_source,
        "note": "盤後資料。P/C 比為全 TXO 合計；未平倉分布與最大痛點為最近月契約（一般時段）。"
                "最大痛點＝使全部買/賣權內含價值總和（口×點）最小的履約價，未計權利金與其他月份，僅供參考。",
        "errors": errors,
    }


# ---------------------------------------------------------------------------
# 9. 月營收/財報公布提醒
# ---------------------------------------------------------------------------

def fetch_openapi_rows(url, label, errors):
    try:
        data = fetch_json(url, timeout=25, retries=2)
        if not isinstance(data, list):
            raise ValueError(f"{label} 回應非陣列")
        return {str(r.get("公司代號") or r.get("SecuritiesCompanyCode") or "").strip(): r
                for r in data}
    except Exception as exc:
        errors.append(f"{label} 抓取失敗：{exc}")
        return {}


def build_announcements(out_path=None):
    errors = []
    endpoints = [
        ("rev", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O", "上櫃月營收 mopsfin_t187ap05_O"),
        ("rev", "https://openapi.twse.com.tw/v1/opendata/t187ap05_L", "上市月營收 t187ap05_L"),
        ("inc", "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap06_O_ci", "上櫃綜合損益表 mopsfin_t187ap06_O_ci"),
        ("inc", "https://openapi.twse.com.tw/v1/opendata/t187ap06_L_ci", "上市綜合損益表 t187ap06_L_ci"),
    ]
    rev, inc = {}, {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        fetched = list(pool.map(
            lambda e: (e[0], fetch_openapi_rows(e[1], e[2], errors)), endpoints))
    for kind, rows in fetched:
        (rev if kind == "rev" else inc).update(rows)

    announcements = []
    for code in WATCH_CODES:
        r = rev.get(code)
        if r:
            ym = str(r.get("資料年月", "")).strip()
            period = (f"{int(ym[:3]) + 1911}-{ym[3:5]}" if len(ym) == 5 and ym.isdigit() else ym)
            rev_k = parse_num(r.get("營業收入-當月營收"))
            announcements.append({
                "code": code, "name": WATCH_NAMES[code], "type": "月營收",
                "period": period,
                "published_at": roc_to_iso(r.get("出表日期")),
                "published_at_label": "OpenAPI 快照出表日期（非公司實際公告時刻）",
                "summary": {
                    "revenue_k": int(rev_k) if rev_k is not None else None,
                    "revenue_yi": round(rev_k / 100000, 2) if rev_k is not None else None,
                    "mom_pct": (round(parse_num(r.get("營業收入-上月比較增減(%)")), 2)
                                if parse_num(r.get("營業收入-上月比較增減(%)")) is not None else None),
                    "yoy_pct": (round(parse_num(r.get("營業收入-去年同月增減(%)")), 2)
                                if parse_num(r.get("營業收入-去年同月增減(%)")) is not None else None),
                    "cum_yoy_pct": (round(parse_num(r.get("累計營業收入-前期比較增減(%)")), 2)
                                    if parse_num(r.get("累計營業收入-前期比較增減(%)")) is not None else None),
                    "note": (str(r.get("備註", "")).strip() if str(r.get("備註", "")).strip() not in ("", "-") else None),
                },
            })
        else:
            errors.append(f"月營收快照未見 {code} {WATCH_NAMES[code]}（可能尚未公布或抓取失敗）")
        f = inc.get(code)
        if f:
            year = str(f.get("年度") or f.get("Year") or "").strip()
            season = str(f.get("季別") or f.get("Season") or "").strip()
            period = (f"{int(year) + 1911}Q{season}" if year.isdigit() else year)
            rev_k = parse_num(f.get("營業收入"))
            net_k = parse_num(f.get("本期淨利（淨損）"))
            announcements.append({
                "code": code, "name": WATCH_NAMES[code], "type": "財報（綜合損益表）",
                "period": period,
                "published_at": roc_to_iso(f.get("出表日期") or f.get("ReportDate") or f.get("Date")),
                "published_at_label": "OpenAPI 快照出表日期（非公司實際公告時刻）；在快照中＝該期已申報",
                "summary": {
                    "cum_revenue_k": int(rev_k) if rev_k is not None else None,
                    "cum_revenue_yi": round(rev_k / 100000, 2) if rev_k is not None else None,
                    "cum_net_income_k": int(net_k) if net_k is not None else None,
                    "eps": parse_num(f.get("基本每股盈餘（元）")),
                    "note": "累計至該季（非單季）",
                },
            })
        else:
            errors.append(f"財報快照未見 {code} {WATCH_NAMES[code]}（可能尚未公布、產業別不同或抓取失敗）")
    # 端點暫時失敗時沿用上次 extra.json 同代碼同類型資料並標 carried_over，
    # 避免整區空白；errors 仍會記錄本次失敗，不冒充新資料。
    if out_path is not None:
        have = {(a["code"], a["type"]) for a in announcements}
        try:
            prev = json.loads(Path(out_path).read_text(encoding="utf-8"))
            for a in prev.get("announcements", {}).get("announcements", []):
                if (a.get("code"), a.get("type")) not in have and a.get("code") in WATCH_NAMES:
                    carried = dict(a, carried_over=True)
                    announcements.append(carried)
                    errors.append(f"{a['code']} {a['name']} {a['type']} 本次抓取失敗，"
                                  f"沿用上次資料（出表 {a.get('published_at')}）")
        except Exception:
            pass
    announcements.sort(key=lambda a: (a["published_at"] or "", a["type"], a["code"]), reverse=True)
    return {
        "source": "證交所 OpenAPI t187ap05_L／t187ap06_L_ci、櫃買 OpenAPI mopsfin_t187ap05_O／mopsfin_t187ap06_O_ci（公開資訊觀測站申報資料，僅最新一期快照）",
        "note": "非秒級提醒：靠排程重跑本腳本更新；published_at 為快照出表日期，非公司實際公告時刻。金額單位千元（摘要另給億元）。",
        "announcements": announcements,
        "errors": errors,
    }


# ---------------------------------------------------------------------------
# 主程式
# ---------------------------------------------------------------------------

def main():
    today = datetime.now(TZ_TAIPEI).date()
    out_env = os.environ.get("EXTRA_OUT")
    out_path = Path(out_env) if out_env else \
        Path(__file__).resolve().parent.parent / "data" / "extra.json"

    started = time.time()
    builders = {
        "institutional": lambda: build_institutional(today),
        "futures": lambda: build_futures(today, out_path),
        "options": lambda: build_options(today),
        "announcements": lambda: build_announcements(out_path),
    }
    built = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures_map = {pool.submit(fn): name for name, fn in builders.items()}
        for fut in as_completed(futures_map):
            name = futures_map[fut]
            built[name] = fut.result()
            print(f"{name} done in {time.time() - started:.1f}s", file=sys.stderr, flush=True)
    institutional = built["institutional"]
    futures = built["futures"]
    options = built["options"]
    announcements = built["announcements"]

    payload = {
        "generated_at": datetime.now(TZ_TAIPEI).isoformat(timespec="seconds"),
        "watchlist": [{"code": c, "name": n} for c, n in WATCH],
        "institutional": institutional,
        "futures": futures,
        "options": options,
        "announcements": announcements,
        "errors": (institutional["errors"] + futures["errors"] +
                   options["errors"] + announcements["errors"]),
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
        fh.write("\n")
    size = out_path.stat().st_size
    print(f"wrote {out_path} ({size} bytes)")
    print(f"institutional date={institutional['date']} dates={institutional['dates']}")
    print(f"futures date={futures['date']} trend_points={len(futures['trend'])} "
          f"latest_keys={list(futures['latest'])}")
    nm = options["nearest_monthly"] or {}
    print(f"options date={options['date']} pc_latest={(options['pc_ratio']['latest'] or {}).get('date')} "
          f"monthly={nm.get('month')} max_pain={nm.get('max_pain')} "
          f"strikes={nm.get('strikes_shown')}/{nm.get('strikes_total_active')}")
    print(f"announcements={len(announcements['announcements'])} errors={len(payload['errors'])}")
    for err in payload["errors"]:
        print(f"  error: {err}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())

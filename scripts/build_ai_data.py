#!/usr/bin/env python3
"""產生台股看盤網站的 data/ai.json（只用 Python 標準函式庫）。

放置位置假設：repo 的 scripts/ 目錄下，輸出到 ../data/ai.json。
可用環境變數 AI_OUT 覆寫輸出路徑（方便測試）。
法人 rows 只保留 data/master.json 內的代碼（master 不存在時不過濾）；
master 路徑可用環境變數 AI_MASTER 覆寫。

資料來源：
  1. 三大法人上市：證交所 T86 日報
     https://www.twse.com.tw/rwd/zh/fund/T86?date=YYYYMMDD&selectType=ALL&response=json
  2. 三大法人上櫃：櫃買中心三大法人日報
     https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?date=YYYY/MM/DD&type=Daily&sect=AL&response=json
  3. 鉅亨新聞：https://api.cnyes.com/media/api/v1/newslist/category/tw_stock?limit=50
  4. 美股收盤：Yahoo Finance chart API

任何來源失敗都記進 JSON 的 errors 欄位並繼續，不編造數字；
沒有資料（假日／未公布）與抓取失敗（網路錯誤）分開處理。
"""

import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

try:
    from zoneinfo import ZoneInfo

    TZ_ET = ZoneInfo("America/New_York")
except Exception:  # 系統缺 tzdata 時退回固定美東標準時間（僅影響日期換算邊界）
    TZ_ET = timezone(timedelta(hours=-5))

TZ_TAIPEI = timezone(timedelta(hours=8))
UA = "Mozilla/5.0 (compatible; market-dashboard-ai-data/1.0)"
TIMEOUT = 15
SLEEP_BETWEEN_REQUESTS = 0.3
MAX_ATTEMPTS = 3  # 網路錯誤重試；櫃買中心回應慢且偶有逾時/525，重試可避免連買天數斷裂
RETRY_BACKOFF = (2, 5)  # 第 1、2 次失敗後額外等待秒數（在 0.3 秒間隔之外）


# ---------------------------------------------------------------------------
# 共用工具
# ---------------------------------------------------------------------------

def fetch_json(url):
    """GET JSON；失敗 raise。每次請求後 sleep，避免打太快。"""
    last_exc = None
    for attempt in range(MAX_ATTEMPTS):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as exc:  # URLError / timeout / JSON 解析錯誤等
            last_exc = exc
            if attempt < len(RETRY_BACKOFF):
                time.sleep(RETRY_BACKOFF[attempt])
        finally:
            time.sleep(SLEEP_BETWEEN_REQUESTS)
    raise last_exc


def parse_shares(value):
    """把 '1,234' / '-567' 轉成 int 股數；'--'、空字串等回 None。"""
    if value is None:
        return None
    text = str(value).strip().replace(",", "")
    if text in ("", "--", "-"):
        return None
    try:
        return int(float(text))
    except ValueError:
        return None


def shares_to_lots(shares):
    """股數轉張（/1000，四捨五入到整數；負數同理往遠離零的方向進位）。"""
    if shares is None:
        return None
    sign = -1 if shares < 0 else 1
    return sign * ((abs(shares) + 500) // 1000)


def iso_taipei(epoch_seconds):
    return datetime.fromtimestamp(epoch_seconds, TZ_TAIPEI).isoformat(timespec="seconds")


# ---------------------------------------------------------------------------
# 三大法人
# ---------------------------------------------------------------------------
# 上市 T86 fields（2026-12-24 實測）：
#   [0]證券代號 [4]外陸資買賣超(不含外資自營) [7]外資自營買賣超
#   [10]投信買賣超 [11]自營商買賣超(合計) [18]三大法人買賣超
#   恆等式：[4]+[7]+[10]+[11] == [18]
#
# 上櫃 dailyTrade fields 只有重複的「買進股數/賣出股數/買賣超股數」，
# 共 24 欄（[0]代號 [1]名稱，之後 7 組三欄，[23]三大法人買賣超合計）。
# 欄位對照依據（2026-12-24 實測 4033 列，恆等式全數成立）：
#   第1組 [2..4]   外資及陸資(不含外資自營)，買賣超 = [4]
#   第2組 [5..7]   外資自營商，買賣超 = [7]
#   第3組 [8..10]  外資及陸資合計，買賣超 = [10]，且 [10] == [4] + [7]
#   第4組 [11..13] 投信，買賣超 = [13]
#   第5組 [14..16] 自營商(自行買賣)，買賣超 = [16]
#   第6組 [17..19] 自營商(避險)，買賣超 = [19]
#   第7組 [20..22] 自營商合計，買賣超 = [22]，且 [22] == [16] + [19]
#   [23] 三大法人合計，且 [23] == [10] + [13] + [22]
#   每組皆滿足 買進 - 賣出 == 買賣超。
# 因此與上市口徑對齊取：foreign=[4]（不含外資自營）、trust=[13]、
# dealer=[22]（自營合計）、total=[23]。
# 注意：foreign 不含外資自營時，foreign+trust+dealer 與 total 的差額
# 即外資自營買賣超，與上市 T86 的定義一致。


def fetch_twse_day(day):
    """回傳 {code: {foreign,trust,dealer,total}}（股數）；無資料回 None。"""
    url = (
        "https://www.twse.com.tw/rwd/zh/fund/T86"
        f"?date={day:%Y%m%d}&selectType=ALL&response=json"
    )
    payload = fetch_json(url)
    if payload.get("stat") != "OK" or not payload.get("data"):
        return None  # 假日或尚未公布
    fields = payload.get("fields") or []
    # 欄位格式若變了就寧可報錯跳過，不要猜錯欄位
    if (
        len(fields) < 19
        or "外陸資買賣超" not in fields[4]
        or "投信買賣超" not in fields[10]
        or "三大法人買賣超" not in fields[18]
    ):
        raise ValueError(f"T86 fields 格式不符預期：{fields!r}")
    rows = {}
    for row in payload["data"]:
        if len(row) < 19:
            continue
        code = str(row[0]).strip()
        if not code:
            continue
        rows[code] = {
            "foreign": parse_shares(row[4]),
            "trust": parse_shares(row[10]),
            "dealer": parse_shares(row[11]),
            "total": parse_shares(row[18]),
        }
    return rows or None


def fetch_tpex_day(day):
    """回傳 {code: {foreign,trust,dealer,total}}（股數）；無資料回 None。"""
    url = (
        "https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade"
        f"?date={day:%Y/%m/%d}&type=Daily&sect=AL&response=json"
    )
    payload = fetch_json(url)
    tables = payload.get("tables") or []
    if not tables or not tables[0].get("data"):
        return None  # 假日或尚未公布
    fields = tables[0].get("fields") or []
    if len(fields) != 24 or "三大法人" not in str(fields[23]):
        raise ValueError(f"櫃買 dailyTrade fields 格式不符預期（{len(fields)} 欄）：{fields!r}")
    rows = {}
    for row in tables[0]["data"]:
        if len(row) < 24:
            continue
        code = str(row[0]).strip()
        if not code:
            continue
        rows[code] = {
            "foreign": parse_shares(row[4]),
            "trust": parse_shares(row[13]),
            "dealer": parse_shares(row[22]),
            "total": parse_shares(row[23]),
        }
    return rows or None


def streak(series):
    """series 為由新到舊的股數 list；回連續同向天數（正=連買、負=連賣、0=最新一日為 0 或無資料）。"""
    if not series or series[0] is None or series[0] == 0:
        return 0
    sign = 1 if series[0] > 0 else -1
    count = 0
    for value in series:
        if value is None or value == 0 or (value > 0) != (sign > 0):
            break
        count += 1
    return sign * count


def load_master_codes(out_path):
    """讀 data/master.json 的代碼集合，用來過濾法人 rows（T86 ALL 含權證等，
    不過濾 rows 近 1.9 萬筆、檔案約 3MB）。

    尋找順序：環境變數 AI_MASTER、輸出檔同目錄的 master.json、
    腳本 ../data/master.json（腳本在 scripts/ 時的 repo 佈局）。
    找不到或讀不到回 (None, errors)，呼叫端不過濾（不因 master 缺失丟資料）。
    master 格式：{"date": ..., "stocks": [[代碼, 名稱, 類型, 市場], ...]}，
    也容忍 stocks 為 dict list（取 code/代碼欄）或頂層 list/dict。
    """
    candidates = []
    if os.environ.get("AI_MASTER"):
        candidates.append(Path(os.environ["AI_MASTER"]))
    candidates.append(out_path.parent / "master.json")
    candidates.append(Path(__file__).resolve().parent.parent / "data" / "master.json")
    seen = set()
    for path in candidates:
        if str(path) in seen or not path.is_file():
            continue
        seen.add(str(path))
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
            stocks = payload.get("stocks") if isinstance(payload, dict) else payload
            codes = set()
            if isinstance(stocks, dict):
                codes = {str(c).strip() for c in stocks}
            elif isinstance(stocks, list):
                for item in stocks:
                    if isinstance(item, (list, tuple)) and item:
                        codes.add(str(item[0]).strip())
                    elif isinstance(item, dict):
                        code = item.get("code") or item.get("代碼")
                        if code:
                            codes.add(str(code).strip())
                    elif item:
                        codes.add(str(item).strip())
            codes.discard("")
            if codes:
                return codes, []
            return None, [f"master.json（{path}）無可用代碼，法人 rows 不過濾"]
        except Exception as exc:
            return None, [f"master.json（{path}）讀取失敗，法人 rows 不過濾：{exc}"]
    return None, []


def build_institutional(today, master_codes=None, master_errors=None):
    """往回抓最近 14 個曆日，取上市櫃都有資料的交易日（最多 10 日）算連續天數。

    採「上市櫃同日」為準，避免某一市場已公布、另一市場未公布時 rows 缺一邊；
    若 14 天內完全沒有同日資料，才退回用單邊有資料的日子。
    master_codes 非 None 時，rows 只保留 master 內的代碼。
    """
    errors = list(master_errors or [])
    common_days = []   # [(date, {code: vals})] 由新到舊，上市櫃都有
    partial_days = []  # [(date, {code: vals}, market)] 只有一邊有
    for offset in range(14):
        if len(common_days) >= 10:
            break
        day = today - timedelta(days=offset)
        if day.weekday() >= 5:
            continue  # 週末必無資料，不浪費請求（仍在 14 個曆日窗口內）
        merged = {}
        markets_with_data = []
        # 先查上市（回應快）確認是交易日，上市無資料（假日/未公布）就不查上櫃，
        # 減少對回應慢的櫃買中心的請求；上市抓取失敗時仍查上櫃作單邊備援。
        twse_rows = None
        twse_failed = False
        try:
            twse_rows = fetch_twse_day(day)
        except Exception as exc:
            errors.append(f"三大法人上市 {day.isoformat()} 抓取失敗：{exc}")
            twse_failed = True
        day_results = [("上市", twse_rows)]
        if twse_rows or twse_failed:
            try:
                day_results.append(("上櫃", fetch_tpex_day(day)))
            except Exception as exc:
                errors.append(f"三大法人上櫃 {day.isoformat()} 抓取失敗：{exc}")
        for market, rows in day_results:
            if rows:
                markets_with_data.append(market)
                for code, vals in rows.items():
                    if code in merged:
                        errors.append(f"三大法人 {day.isoformat()} 代號 {code} 上市櫃重複，保留先到者")
                        continue
                    merged[code] = vals
        if len(markets_with_data) == 2:
            common_days.append((day, merged))
        elif len(markets_with_data) == 1:
            partial_days.append((day, merged, markets_with_data[0]))

    if common_days:
        usable = common_days
        newer_partial = [p for p in partial_days if p[0] > common_days[0][0]]
        for day, _rows, market in newer_partial:
            errors.append(
                f"三大法人 {day.isoformat()} 僅{market}有資料（另一市場尚未公布或抓取失敗），"
                f"為求上市櫃同日，採用 {common_days[0][0].isoformat()}"
            )
    else:
        usable = [(day, rows) for day, rows, _market in partial_days[:10]]
        if usable:
            errors.append("三大法人近 14 日無上市櫃同日資料，退回單邊資料，rows 可能缺一邊市場")

    if not usable:
        errors.append("三大法人近 14 日無任何可用資料")
        return {
            "date": None,
            "source": "證交所 T86／櫃買中心三大法人日報",
            "rows": {},
            "errors": errors,
        }

    latest_date, latest_rows = usable[0]
    rows_out = {}
    for code, vals in latest_rows.items():
        if master_codes is not None and code not in master_codes:
            continue
        series = {key: [] for key in ("foreign", "trust", "total")}
        for _day, day_rows in usable:
            day_vals = day_rows.get(code)
            for key in series:
                # 該日查無此代號（新上市等）視為中斷連續天數
                series[key].append(day_vals[key] if day_vals else None)
        rows_out[code] = {
            "foreign": shares_to_lots(vals["foreign"]),
            "trust": shares_to_lots(vals["trust"]),
            "dealer": shares_to_lots(vals["dealer"]),
            "total": shares_to_lots(vals["total"]),
            "streak_total": streak(series["total"]),
            "streak_foreign": streak(series["foreign"]),
            "streak_trust": streak(series["trust"]),
        }
    return {
        "date": latest_date.isoformat(),
        "source": "證交所 T86／櫃買中心三大法人日報",
        "rows": rows_out,
        "errors": errors,
    }


# ---------------------------------------------------------------------------
# 鉅亨新聞
# ---------------------------------------------------------------------------

def build_news():
    """回傳 (news list, errors list)。API 實際回傳筆數可能少於 limit，照實輸出。"""
    url = "https://api.cnyes.com/media/api/v1/newslist/category/tw_stock?limit=50"
    try:
        payload = fetch_json(url)
        items = payload["items"]["data"]
    except Exception as exc:
        return [], [f"鉅亨新聞抓取失敗：{exc}"]
    news = []
    for item in items:
        news_id = item.get("newsId")
        title = (item.get("title") or "").strip()
        publish_at = item.get("publishAt")
        if not news_id or not title or not publish_at:
            continue
        codes = [str(c).strip() for c in (item.get("stock") or []) if str(c).strip()]
        news.append(
            {
                "title": title,
                "url": f"https://news.cnyes.com/news/id/{news_id}",
                "time": iso_taipei(publish_at),
                "codes": codes,
            }
        )
    errors = [] if news else ["鉅亨新聞回傳 0 則可用新聞"]
    return news[:50], errors


# ---------------------------------------------------------------------------
# 美股收盤（Yahoo chart API）
# ---------------------------------------------------------------------------

US_INDICES = [
    ("標普500", "^GSPC"),
    ("那斯達克", "^IXIC"),
    ("道瓊", "^DJI"),
    ("費城半導體", "^SOX"),
]


def build_us():
    """回傳 (us list, errors list)；單一指數失敗就略過該指數並記 error。"""
    us = []
    errors = []
    for name, symbol in US_INDICES:
        url = (
            "https://query1.finance.yahoo.com/v8/finance/chart/"
            f"{urllib.parse.quote(symbol, safe='')}?range=5d&interval=1d"
        )
        try:
            payload = fetch_json(url)
            result = payload["chart"]["result"][0]
            meta = result.get("meta") or {}
            timestamps = result.get("timestamp") or []
            closes = result["indicators"]["quote"][0].get("close") or []
            valid = [
                (ts, close)
                for ts, close in zip(timestamps, closes)
                if ts is not None and close is not None
            ]
            if len(valid) < 2:
                raise ValueError(f"日線有效收盤不足 2 筆（{len(valid)} 筆）")
            (prev_ts, prev_close), (last_ts, last_close) = valid[-2], valid[-1]
            price = meta.get("regularMarketPrice")
            if price is None:
                price = last_close
            us.append(
                {
                    "name": name,
                    "symbol": symbol,
                    "price": round(float(price), 2),
                    "change_pct": round((last_close / prev_close - 1) * 100, 2),
                    "date": datetime.fromtimestamp(last_ts, TZ_ET).date().isoformat(),
                }
            )
        except Exception as exc:
            errors.append(f"美股 {name}（{symbol}）抓取失敗：{exc}")
    return us, errors


# ---------------------------------------------------------------------------
# 事件行事曆
# ---------------------------------------------------------------------------
# 靜態已知行程（2026-12-28 整理，非自動抓取；過期後需人工更新此清單）。
STATIC_EVENTS = [
    {"date": "2026-12-28", "title": "永擎(7711)法說會", "codes": ["7711"]},
    {"date": "2026-12-30", "title": "詮欣(6205)線上法說", "codes": ["6205"]},
    {"date": "2027-01-01", "title": "雷虎(8033)嘉義二廠開始營運", "codes": ["8033"]},
    {"date": "2027-01-06", "title": "英業達(2356) Morgan Stanley 論壇", "codes": ["2356"]},
    {"date": "2027-01-06", "title": "CES 2027（至 01-09）", "codes": []},
    {"date": "2027-01-13", "title": "AXTI Needham 會議", "codes": ["AXTI"]},
    {"date": "2027-01-14", "title": "台積電(2330) Q4 法說會", "codes": ["2330"]},
    {"date": "2027-01-15", "title": "國防部無人機標案開標", "codes": ["8033"]},
]
STATIC_EVENT_SOURCE = "靜態已知行程（2026-12-28 整理，未自動更新）"


def build_events(today):
    events = [dict(event, source=STATIC_EVENT_SOURCE) for event in STATIC_EVENTS]
    # 未來 3 次月營收公布期限：每月 10 日（法規期限，非公司實際公告日）
    year, month = today.year, today.month
    if today.day > 10:
        month += 1
        if month > 12:
            year, month = year + 1, 1
    for i in range(3):
        y = year + (month - 1 + i) // 12
        m = (month - 1 + i) % 12 + 1
        events.append(
            {
                "date": date(y, m, 10).isoformat(),
                "title": "月營收公布期限（每月10日前，法規期限）",
                "codes": [],
                "source": "法規期限，非公司公告日",
            }
        )
    events.sort(key=lambda e: (e["date"], e["title"]))
    return events


# ---------------------------------------------------------------------------
# 主程式
# ---------------------------------------------------------------------------

def main():
    today = datetime.now(TZ_TAIPEI).date()

    out_env = os.environ.get("AI_OUT")
    if out_env:
        out_path = Path(out_env)
    else:
        # 腳本放在 repo 的 scripts/ 時，輸出到 repo 根目錄的 data/ai.json
        out_path = Path(__file__).resolve().parent.parent / "data" / "ai.json"

    master_codes, master_errors = load_master_codes(out_path)
    institutional = build_institutional(today, master_codes, master_errors)
    news, news_errors = build_news()
    us, us_errors = build_us()

    payload = {
        "generated_at": datetime.now(TZ_TAIPEI).isoformat(timespec="seconds"),
        "briefing": {
            "us": us,
            "headlines": news[:8],
            "errors": us_errors + news_errors,
        },
        "institutional": institutional,
        "news": news,
        "events": build_events(today),
    }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=1)
        fh.write("\n")

    print(f"wrote {out_path}")
    print(
        f"institutional date={institutional['date']} rows={len(institutional['rows'])} "
        f"errors={len(institutional['errors'])}"
    )
    print(f"news={len(news)} us={len(us)} events={len(payload['events'])}")
    for err in institutional["errors"] + payload["briefing"]["errors"]:
        print(f"  error: {err}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""產生 data/warrants.json（全市場一般型權證基本資料＋最近交易日盤後報價）。

為什麼打包（2026-12-29 帶 Origin: https://cyangc67.github.io 實測）：
  - 證交所權證基本資料 t187ap37_L：CORS *，但原始檔約 48MB（含長備註），
    瀏覽器直連太重。
  - 櫃買權證基本資料 mopsfin_t187ap37_O：約 15MB，且無
    Access-Control-Allow-Origin，瀏覽器直連會被 CORS 擋。
  - 鉅亨 ws.api.cnyes.com：權證代碼無可用 mType（WARRANT/WARRANTS/
    OPTION/CALL/PUT 皆回 Invalid parameter，STOCK 回 404），抓不到權證報價；
    但標的個股 TWS:{code}:STOCK 可用（CORS *），前端即時抓標的價。
  - 證交所 MIS getStockInfo / Yahoo chart：伺服器端抓得到權證價，
    但皆無 ACAO，瀏覽器直連被擋；東方財富 178.{權證代碼} 回 data:null。
  故：權證基本資料＋盤後收盤/買賣價由本腳本在 Actions 打包（每日盤後跑），
  前端只直連鉅亨抓標的即時價。權證價格明標盤後日期，不假裝即時。

來源：
  1. 上市基本：https://openapi.twse.com.tw/v1/opendata/t187ap37_L
  2. 上櫃基本：https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap37_O
     （欄位：權證代號/簡稱/類型/類別/最後交易日/履約截止日/標的證券/指數/
       最新標的履約配發數量(每仟單位)/最新履約價格；行使比例=配發數量/1000）
  3. 上市盤後：證交所 MI_INDEX type=0999（認購）+0999P（認售），
     含收盤/漲跌價差/最後買賣價/成交股數/標的代號/標的收盤價。
  4. 上櫃盤後：櫃買 otc_quotes_no1430 se=WW，
     含收盤/漲跌/最後買賣價/成交股數（無標的代號，靠基本資料標的名稱
     對 data/master.json 名稱→代碼；標的收盤價以 data/history.json
     最新收盤補，日期寫進 meta）。
  只保留「一般型」（含重設型，BS 試算為近似）且最後交易日未過者；
  牛熊證/界內證不適用 Black-Scholes，不打包。

輸出 data/warrants.json（可用環境變數 WARRANT_OUT 覆寫）：
  {meta:{...}, under_close:{標的代碼:收盤價},
   rows:[[代碼,名稱,標的代碼,類型C/P,履約價,到期日YYYYMMDD,行使比例,
          收盤價,漲跌,最後買價,最後賣價,成交量(張)], ...]}
  無成交/無報價欄位為 null，不編造。任一基本資料來源失敗即非零退出、
  不覆寫舊檔；盤後報價失敗則該市場報價欄位留 null 並記 errors。
優先用 requests（若環境有），否則退回 urllib（同 build_extra.py；
2026-12-29 本機 urllib 抓櫃買 15MB chunked gzip 會 IncompleteRead，
requests/curl 可完整抓下）。
"""

from __future__ import annotations

import gzip
import json
import os
import sys
import tempfile
import time
import urllib.request
from collections import Counter
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

try:
    import requests
except Exception:  # 無 requests 時用 urllib
    requests = None

TAIPEI = ZoneInfo("Asia/Taipei")
ROOT = Path(__file__).resolve().parent.parent
OUT = Path(os.environ.get("WARRANT_OUT", ROOT / "data" / "warrants.json"))

TWSE_BASIC = "https://openapi.twse.com.tw/v1/opendata/t187ap37_L"
TPEX_BASIC = "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap37_O"
TWSE_MI = ("https://www.twse.com.tw/exchangeReport/MI_INDEX"
           "?response=json&date={yyyymmdd}&type={type}")
TPEX_WW = ("https://www.tpex.org.tw/web/stock/aftertrading/otc_quotes_no1430/"
           "stk_wn1430_result.php?l=zh-tw&o=json&d={roc}&se=WW&s=0,asc,0")
TPEX_EW = ("https://www.tpex.org.tw/web/stock/aftertrading/otc_quotes_no1430/"
           "stk_wn1430_result.php?l=zh-tw&o=json&d={roc}&se=EW&s=0,asc,0")
HEADERS = {"User-Agent": "Mozilla/5.0 (market-dashboard warrant builder)",
           "Accept": "application/json", "Accept-Encoding": "gzip"}


def log(msg: str) -> None:
    print(f"[build_warrants] {msg}", flush=True)


def fetch_json(url: str, timeout: int = 90, retries: int = 3):
    last_err: Exception | None = None
    for attempt in range(retries):
        try:
            if requests is not None:
                resp = requests.get(url, headers=HEADERS, timeout=timeout)
                resp.raise_for_status()
                return resp.json()
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                if resp.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
            return json.loads(raw.decode("utf-8", errors="replace"))
        except Exception as err:  # noqa: BLE001 - 記錄後重試
            last_err = err
            if attempt < retries - 1:
                wait = 3 * (attempt + 1)
                log(f"retry {attempt + 1}/{retries - 1} in {wait}s "
                    f"({type(err).__name__}: {err}) {url[:90]}")
                time.sleep(wait)
    raise RuntimeError(f"fetch failed after {retries} tries: {url} ({last_err})")


def num(raw) -> float | None:
    if raw is None:
        return None
    text = str(raw).replace(",", "").strip()
    if text in ("", "--", "---", "-", "----", "除權息", "除息", "除權"):
        return None
    try:
        return float(text)
    except ValueError:
        return None


def roc_to_date(raw) -> date | None:
    """民國 1151228 -> date(2026,12,28)。"""
    text = str(raw or "").strip()
    if len(text) != 7 or not text.isdigit():
        return None
    try:
        return date(int(text[:3]) + 1911, int(text[3:5]), int(text[5:7]))
    except ValueError:
        return None


def ymd_int(d: date | None) -> int | None:
    return None if d is None else int(d.strftime("%Y%m%d"))


def trim(v: float | None, digits: int) -> float | None:
    if v is None:
        return None
    r = round(v, digits)
    return int(r) if r == int(r) and digits <= 2 else r


# ------------------------------------------------------------------ 基本資料

def parse_basic(rows: list, market: str) -> tuple[dict, Counter, date | None]:
    out: dict[str, dict] = {}
    stats: Counter = Counter()
    basic_date: date | None = None
    for r in rows or []:
        code = str(r.get("權證代號") or "").strip()
        if not code:
            continue
        stats["total"] += 1
        d = roc_to_date(r.get("出表日期"))
        if d and (basic_date is None or d > basic_date):
            basic_date = d
        category = str(r.get("類別") or "")
        if "一般型" not in category:
            stats[f"skip_category:{category or '空'}"] += 1
            continue
        strike = num(r.get("最新履約價格(元)/履約指數"))
        per1000 = num(r.get("最新標的履約配發數量(每仟單位權證)"))
        expiry = roc_to_date(r.get("履約截止日"))
        last_trade = roc_to_date(r.get("最後交易日"))
        if not strike or strike <= 0 or not per1000 or per1000 <= 0 or not expiry:
            stats["skip_bad_terms"] += 1
            continue
        wtype = str(r.get("權證類型") or "")
        out[code] = {
            "code": code,
            "name": str(r.get("權證簡稱") or "").strip(),
            "under_name": str(r.get("標的證券/指數") or "").strip(),
            "type": "P" if "售" in wtype else "C",
            "strike": strike,
            "expiry": expiry,
            "last_trade": last_trade,
            "ratio": per1000 / 1000.0,
            "market": market,
        }
        stats["kept_terms"] += 1
    return out, stats, basic_date


# ------------------------------------------------------------------ 盤後報價

def parse_twse_mi(payload: dict) -> dict:
    """{權證代碼: {close, change, bid, ask, vol_lots, under_code, under_close}}"""
    out = {}
    for table in payload.get("tables") or []:
        fields = [str(f).strip() for f in (table.get("fields") or [])]
        if "證券代號" not in fields or "標的代號" not in fields:
            continue
        idx = {n: fields.index(n) for n in fields}
        for row in table.get("data") or []:
            code = str(row[idx["證券代號"]]).strip()
            sign = str(row[idx["漲跌(+/-)"]] or "")
            diff = num(row[idx["漲跌價差"]])
            change = None
            if diff is not None:
                change = -diff if "green" in sign or "-" in sign else diff
            shares = num(row[idx["成交股數"]])
            out[code] = {
                "close": num(row[idx["收盤價"]]),
                "change": change,
                "bid": num(row[idx["最後揭示買價"]]),
                "ask": num(row[idx["最後揭示賣價"]]),
                "vol_lots": None if shares is None else int(round(shares / 1000)),
                "under_code": str(row[idx["標的代號"]] or "").strip() or None,
                "under_close": num(row[idx["標的收盤價/指數"]]),
            }
    return out


def fetch_twse_quotes(start: date) -> tuple[dict, date | None, str | None]:
    for back in range(8):
        day = start - timedelta(days=back)
        merged: dict = {}
        try:
            for t in ("0999", "0999P"):
                payload = fetch_json(
                    TWSE_MI.format(yyyymmdd=day.strftime("%Y%m%d"), type=t),
                    timeout=60, retries=2)
                merged.update(parse_twse_mi(payload))
        except Exception as err:  # noqa: BLE001
            return {}, None, f"TWSE MI_INDEX 抓取失敗: {err}"
        if len(merged) > 1000:
            log(f"TWSE MI_INDEX {day}: {len(merged)} 檔權證盤後報價")
            return merged, day, None
        log(f"TWSE MI_INDEX {day}: 無資料（{len(merged)} 檔），往前一天")
    return {}, None, "TWSE MI_INDEX 近 8 日皆無資料"


def parse_tpex_ww(payload: dict) -> dict:
    out = {}
    for table in payload.get("tables") or []:
        fields = [str(f).strip() for f in (table.get("fields") or [])]
        if "代號" not in fields or "收盤" not in fields:
            continue
        idx = {n: fields.index(n) for n in fields}
        for row in table.get("data") or []:
            code = str(row[idx["代號"]]).strip()
            shares = num(row[idx["成交股數"]])
            out[code] = {
                "close": num(row[idx["收盤"]]),
                "change": num(row[idx["漲跌"]]),
                "bid": num(row[idx["最後買價"]]),
                "ask": num(row[idx["最後賣價"]]),
                "vol_lots": None if shares is None else int(round(shares / 1000)),
                "under_code": None,
                "under_close": None,
            }
    return out


def fetch_tpex_quotes(start: date) -> tuple[dict, date | None, str | None]:
    for back in range(8):
        day = start - timedelta(days=back)
        roc = f"{day.year - 1911}/{day.month:02d}/{day.day:02d}"
        try:
            payload = fetch_json(TPEX_WW.format(roc=roc), timeout=90, retries=3)
        except Exception as err:  # noqa: BLE001
            return {}, None, f"TPEx otc_quotes se=WW 抓取失敗: {err}"
        quotes = parse_tpex_ww(payload)
        if len(quotes) > 1000:
            log(f"TPEx WW {day}: {len(quotes)} 檔權證盤後報價")
            return quotes, day, None
        log(f"TPEx WW {day}: 無資料（{len(quotes)} 檔），往前一天")
    return {}, None, "TPEx WW 近 8 日皆無資料"


def fetch_tpex_stock_closes(day: date | None) -> tuple[dict, str | None]:
    """上櫃個股同日收盤（se=EW），供上櫃權證隱波的標的收盤價口徑對齊。
    失敗回空 dict，呼叫端退用 history.json 並記 errors。"""
    if day is None:
        return {}, "TPEx 個股收盤：無權證報價日期可對齊"
    roc = f"{day.year - 1911}/{day.month:02d}/{day.day:02d}"
    try:
        payload = fetch_json(TPEX_EW.format(roc=roc), timeout=90, retries=3)
    except Exception as err:  # noqa: BLE001
        return {}, f"TPEx otc_quotes se=EW 抓取失敗（標的收盤退用 history.json）: {err}"
    out = {}
    for table in payload.get("tables") or []:
        fields = [str(f).strip() for f in (table.get("fields") or [])]
        if "代號" not in fields or "收盤" not in fields:
            continue
        idx = {n: fields.index(n) for n in fields}
        for row in table.get("data") or []:
            close = num(row[idx["收盤"]])
            if close:
                out[str(row[idx["代號"]]).strip()] = close
    if len(out) < 100:
        return {}, f"TPEx se=EW {day} 筆數異常（{len(out)}），標的收盤退用 history.json"
    log(f"TPEx EW {day}: {len(out)} 檔上櫃個股收盤")
    return out, None


# ------------------------------------------------------------------ 對照表

def load_master_name_map() -> dict[str, str]:
    path = ROOT / "data" / "master.json"
    try:
        stocks = json.loads(path.read_text(encoding="utf-8")).get("stocks") or []
    except Exception as err:  # noqa: BLE001
        log(f"master.json 讀不到（{err}），標的名稱無法對代碼")
        return {}
    out: dict[str, str] = {}
    for row in stocks:
        if len(row) >= 2 and row[1] and row[1] not in out:
            out[str(row[1]).strip()] = str(row[0]).strip()
    log(f"master 名稱→代碼 {len(out)} 筆")
    return out


def load_history_closes() -> tuple[dict[str, float], str | None]:
    path = ROOT / "data" / "history.json"
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except Exception as err:  # noqa: BLE001
        log(f"history.json 讀不到（{err}），上櫃標的收盤價不補")
        return {}, None
    dates = payload.get("dates") or []
    out = {}
    for code, series in (payload.get("data") or {}).items():
        closes = [c for c in (series.get("c") or []) if c is not None]
        if closes:
            out[code] = closes[-1]
    return out, (dates[-1] if dates else None)


# ------------------------------------------------------------------ 主流程

def main() -> int:
    today = datetime.now(TAIPEI).date()
    errors: list[str] = []

    log("抓上市權證基本資料 t187ap37_L（約 48MB）…")
    twse_basic_raw = fetch_json(TWSE_BASIC, timeout=120, retries=3)
    twse_basic, twse_stats, twse_basic_date = parse_basic(twse_basic_raw, "twse")
    log(f"上市基本 {twse_stats} 出表日 {twse_basic_date}")
    del twse_basic_raw

    log("抓上櫃權證基本資料 mopsfin_t187ap37_O（約 15MB）…")
    tpex_basic_raw = fetch_json(TPEX_BASIC, timeout=120, retries=3)
    tpex_basic, tpex_stats, tpex_basic_date = parse_basic(tpex_basic_raw, "tpex")
    log(f"上櫃基本 {tpex_stats} 出表日 {tpex_basic_date}")
    del tpex_basic_raw

    if len(twse_basic) < 1000 or len(tpex_basic) < 1000:
        log("基本資料筆數異常，中止且不覆寫舊檔")
        return 1

    quote_start = max(d for d in (twse_basic_date, tpex_basic_date, today) if d)
    # 基本資料出表日通常是最近交易日；盤後報價以該日為準往前找，
    # 避免盤中跑到「今日尚無盤後檔」誤判。quote_start 取出表日（不用 today）。
    quote_start = max(d for d in (twse_basic_date, tpex_basic_date) if d) \
        if (twse_basic_date or tpex_basic_date) else today

    twse_quotes, twse_quote_date, err = fetch_twse_quotes(quote_start)
    if err:
        errors.append(err)
    tpex_quotes, tpex_quote_date, err = fetch_tpex_quotes(quote_start)
    if err:
        errors.append(err)

    tpex_stock_closes, err = fetch_tpex_stock_closes(tpex_quote_date)
    if err:
        errors.append(err)

    name_map = load_master_name_map()
    history_closes, history_date = load_history_closes()

    rows: list[list] = []
    under_close: dict[str, float] = {}
    unmapped: Counter = Counter()
    expired = 0
    no_quote = 0
    for basic, quotes in ((twse_basic, twse_quotes), (tpex_basic, tpex_quotes)):
        for code, w in basic.items():
            if w["last_trade"] and w["last_trade"] < quote_start:
                expired += 1
                continue
            q = quotes.get(code) or {}
            if not q:
                no_quote += 1
            under_code = q.get("under_code") or name_map.get(w["under_name"])
            if not under_code:
                unmapped[w["under_name"]] += 1
            elif q.get("under_close"):
                under_close[under_code] = q["under_close"]
            rows.append([
                code, w["name"], under_code, w["type"],
                trim(w["strike"], 4), ymd_int(w["expiry"]),
                trim(w["ratio"], 6),
                trim(q.get("close"), 2), trim(q.get("change"), 2),
                trim(q.get("bid"), 2) or None, trim(q.get("ask"), 2) or None,
                q.get("vol_lots"),
            ])

    # 上櫃標的收盤價：優先同日 se=EW 個股收盤，缺的才用 history.json
    # 最新收盤補（兩者日期都入 meta，前端隱波口徑以此為準）
    for row in rows:
        under = row[2]
        if not under or under in under_close:
            continue
        if under in tpex_stock_closes:
            under_close[under] = tpex_stock_closes[under]
        elif under in history_closes:
            under_close[under] = history_closes[under]

    rows.sort(key=lambda r: (r[2] or "~~~~", r[5] or 0, r[4] or 0, r[0]))
    log(f"打包 {len(rows)} 檔（已到期剔除 {expired}、無盤後報價 {no_quote}、"
        f"標的對不到代碼 {sum(unmapped.values())} 檔/{len(unmapped)} 種名稱、"
        f"標的收盤價 {len(under_close)} 檔）")
    if unmapped:
        log(f"對不到代碼的標的（前 10）: {unmapped.most_common(10)}")
    if len(rows) < 1000:
        log("打包筆數異常，中止且不覆寫舊檔")
        return 1

    payload = {
        "meta": {
            "generated_at": datetime.now(TAIPEI).isoformat(timespec="seconds"),
            "basic_date_twse": str(twse_basic_date) if twse_basic_date else None,
            "basic_date_tpex": str(tpex_basic_date) if tpex_basic_date else None,
            "quote_date_twse": str(twse_quote_date) if twse_quote_date else None,
            "quote_date_tpex": str(tpex_quote_date) if tpex_quote_date else None,
            "under_close_tpex_date": str(tpex_quote_date)
                if tpex_stock_closes and tpex_quote_date else None,
            "under_close_history_date": history_date,
            "count": len(rows),
            "unmapped_underlying": sum(unmapped.values()),
            "fields": ["code", "name", "under_code", "type_C_P", "strike",
                       "expiry_yyyymmdd", "ratio", "close", "change",
                       "bid", "ask", "vol_lots"],
            "sources": [
                "證交所 t187ap37_L 上市權證基本資料",
                "櫃買 mopsfin_t187ap37_O 上櫃權證基本資料",
                "證交所 MI_INDEX 0999/0999P 上市權證盤後收盤",
                "櫃買 otc_quotes_no1430 se=WW 上櫃權證盤後收盤",
                "標的代碼對照 data/master.json；上櫃標的收盤補 data/history.json",
            ],
            "note": "權證收盤/買賣價為盤後資料（日期見 quote_date_*），非即時；"
                    "只含一般型（含重設型）且最後交易日未過者。",
            "errors": errors,
        },
        "under_close": under_close,
        "rows": rows,
    }

    OUT.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    fd, tmp = tempfile.mkstemp(dir=str(OUT.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.chmod(tmp, 0o644)
        os.replace(tmp, OUT)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    gz = len(gzip.compress(text.encode("utf-8")))
    log(f"寫出 {OUT}：{len(text.encode('utf-8')):,} bytes"
        f"（gzip 約 {gz:,} bytes），{len(rows)} 檔，errors={errors}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

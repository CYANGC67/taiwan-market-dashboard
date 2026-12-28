#!/usr/bin/env python3
"""Build data/master.json and data/history.json for the market dashboard.

Sources (server-side fetch; no API key required):
  - FinMind TaiwanStockInfo  : stock master (code / name / industry / market)
  - TWSE MI_INDEX            : listed (上市) daily OHLCV, one file per day
  - TPEx otc_quotes_no1430   : OTC (上櫃) daily OHLCV, one file per day

Output:
  data/master.json   {"date": ..., "stocks": [[code, name, industry, type], ...]}
  data/history.json  {"date": ..., "dates": [31 trading days, old -> new],
                      "data": {code: {"c": [...], "v": [...], "o": [...],
                                      "h": [...], "l": [...]}}}
                     Arrays align with "dates"; missing values are null.
                     "v" is volume in lots (張, shares / 1000).

Safety: results are written to temp files in data/ and atomically renamed
only after everything succeeded. If fewer than 31 complete trading days can
be collected, the script exits non-zero and leaves existing files untouched.

Standard library only, so GitHub Actions needs no pip install.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

TAIPEI = ZoneInfo("Asia/Taipei")
ROOT = Path(__file__).resolve().parent.parent

FINMIND_URL = "https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInfo"
TWSE_URL = (
    "https://www.twse.com.tw/exchangeReport/MI_INDEX"
    "?response=json&date={yyyymmdd}&type=ALLBUT0999"
)
TPEX_URL = (
    "https://www.tpex.org.tw/web/stock/aftertrading/otc_quotes_no1430/"
    "stk_wn1430_result.php?l=zh-tw&o=json&d={roc}&se=EW&s=0,asc,0"
)

TRADING_DAYS = 31          # history length
SCAN_CALENDAR_DAYS = 60    # how far back to look for trading days
MASTER_RECENCY_DAYS = 45   # drop FinMind rows stale vs dataset max date
MAX_LATEST_AGE_DAYS = 14   # latest trading day must be this fresh (LNY-safe)
HEADERS = {"User-Agent": "Mozilla/5.0 (market-dashboard seed builder)",
           "Accept": "application/json"}

CODE_RE = re.compile(r"^(?:\d{4}|00[0-9A-Z]{2,4})$")  # common stock or ETF
# FinMind duplicates a stock under a broad sector plus a specific one
# (e.g. 2330: 電子工業 + 半導體業). Prefer the specific label.
GENERIC_INDUSTRIES = {"電子工業", "所有證券", "Index", ""}
INDUSTRY_NORMALIZE = {
    "上櫃ETF": "ETF",
    "上櫃指數股票型基金(ETF)": "ETF",
    "其他電子類": "其他電子業",
    "觀光事業": "觀光餐旅",
    "數位雲端類": "數位雲端",
}


def log(msg: str) -> None:
    print(f"[build_seed] {msg}", flush=True)


def fetch_json(url: str, timeout: int = 40, retries: int = 4) -> dict:
    """GET JSON with retries/backoff. Raises RuntimeError after all retries."""
    last_err: Exception | None = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8", errors="replace"))
        except Exception as err:  # HTTPError, URLError, timeout, bad JSON
            last_err = err
            if attempt < retries - 1:
                wait = 2 ** attempt * 1.5
                log(f"retry {attempt + 1}/{retries - 1} in {wait:.0f}s "
                    f"({type(err).__name__}: {err}) {url[:90]}")
                time.sleep(wait)
    raise RuntimeError(f"fetch failed after {retries} tries: {url} ({last_err})")


def parse_number(raw) -> float | None:
    if raw is None:
        return None
    text = str(raw).replace(",", "").strip()
    if text in ("", "--", "---", "-", "除權息", "除息", "除權"):
        return None
    try:
        return float(text)
    except ValueError:
        return None


def round_price(value: float | None) -> float | None:
    return None if value is None else round(value, 2)


# ---------------------------------------------------------------- master ---

def build_master() -> tuple[str, list[list[str]]]:
    """Return (finmind_max_date, [[code, name, industry, type], ...])."""
    payload = fetch_json(FINMIND_URL, timeout=60)
    rows = payload.get("data") or []
    if len(rows) < 1000:
        raise RuntimeError(f"FinMind returned only {len(rows)} rows; aborting")

    # FinMind has some rows with date == "None" (string); require ISO format.
    dated = [r for r in rows
             if r.get("stock_id")
             and re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(r.get("date") or ""))]
    max_date = max(r["date"] for r in dated)
    cutoff = (date.fromisoformat(max_date)
              - timedelta(days=MASTER_RECENCY_DAYS)).isoformat()

    # Dedupe: keep only rows on each code's latest date.
    latest_date: dict[str, str] = {}
    for r in dated:
        code = str(r["stock_id"]).strip()
        if r["date"] > latest_date.get(code, ""):
            latest_date[code] = r["date"]

    chosen: dict[str, dict] = {}
    for r in dated:
        code = str(r["stock_id"]).strip()
        if r["date"] != latest_date[code] or r["date"] < cutoff:
            continue  # superseded, or delisted/stale residue in FinMind
        if r.get("type") not in ("twse", "tpex"):
            continue  # exclude emerging （興櫃） etc.
        if not CODE_RE.match(code):
            continue  # exclude warrants / ETN / preferred / index rows
        prev = chosen.get(code)
        if prev is None:
            chosen[code] = r
        else:
            # Same code+date duplicated under broad + specific industry:
            # keep the specific one.
            prev_ind = (prev.get("industry_category") or "").strip()
            new_ind = (r.get("industry_category") or "").strip()
            if prev_ind in GENERIC_INDUSTRIES and new_ind not in GENERIC_INDUSTRIES:
                chosen[code] = r

    stocks: list[list[str]] = []
    for code in sorted(chosen):
        r = chosen[code]
        industry = (r.get("industry_category") or "").strip()
        industry = INDUSTRY_NORMALIZE.get(industry, industry)
        if code.startswith("00"):
            industry = "ETF"
        stocks.append([code, str(r.get("stock_name") or "").strip(),
                       industry or "其他", r["type"]])

    if len(stocks) < 1500:
        raise RuntimeError(f"master has only {len(stocks)} stocks; aborting")
    log(f"master: {len(stocks)} stocks "
        f"(twse={sum(1 for s in stocks if s[3] == 'twse')}, "
        f"tpex={sum(1 for s in stocks if s[3] == 'tpex')}), "
        f"FinMind max date {max_date}, recency cutoff {cutoff}")
    return max_date, stocks


# ---------------------------------------------------------------- history ---

def parse_twse_day(payload: dict) -> dict[str, tuple] | None:
    """{code: (open, high, low, close, volume_lots)} or None if no data."""
    for table in payload.get("tables") or []:
        fields = [str(f).strip() for f in (table.get("fields") or [])]
        if "證券代號" not in fields or "收盤價" not in fields:
            continue
        idx = {name: fields.index(name) for name in
               ("證券代號", "成交股數", "開盤價", "最高價", "最低價", "收盤價")}
        out: dict[str, tuple] = {}
        for row in table.get("data") or []:
            code = str(row[idx["證券代號"]]).strip()
            shares = parse_number(row[idx["成交股數"]])
            out[code] = (
                round_price(parse_number(row[idx["開盤價"]])),
                round_price(parse_number(row[idx["最高價"]])),
                round_price(parse_number(row[idx["最低價"]])),
                round_price(parse_number(row[idx["收盤價"]])),
                None if shares is None else int(round(shares / 1000)),
            )
        return out if len(out) > 500 else None
    return None


def parse_tpex_day(payload: dict) -> dict[str, tuple] | None:
    for table in payload.get("tables") or []:
        fields = [str(f).strip() for f in (table.get("fields") or [])]
        if "代號" not in fields or "收盤" not in fields:
            continue
        idx = {name: fields.index(name) for name in
               ("代號", "成交股數", "開盤", "最高", "最低", "收盤")}
        out: dict[str, tuple] = {}
        for row in table.get("data") or []:
            code = str(row[idx["代號"]]).strip()
            shares = parse_number(row[idx["成交股數"]])
            out[code] = (
                round_price(parse_number(row[idx["開盤"]])),
                round_price(parse_number(row[idx["最高"]])),
                round_price(parse_number(row[idx["最低"]])),
                round_price(parse_number(row[idx["收盤"]])),
                None if shares is None else int(round(shares / 1000)),
            )
        return out if len(out) > 500 else None
    return None


def fetch_twse_day(day: date) -> dict[str, tuple] | None:
    payload = fetch_json(TWSE_URL.format(yyyymmdd=day.strftime("%Y%m%d")),
                         timeout=40, retries=4)
    return parse_twse_day(payload)


def fetch_tpex_day(day: date) -> dict[str, tuple] | None:
    roc = f"{day.year - 1911}/{day.month:02d}/{day.day:02d}"
    # TPEx is occasionally very slow (~14s observed); generous timeout.
    payload = fetch_json(TPEX_URL.format(roc=roc), timeout=60, retries=4)
    return parse_tpex_day(payload)


def collect_history(master_codes: set[str]) -> tuple[list[str], dict]:
    today = datetime.now(TAIPEI).date()
    candidates = [today - timedelta(days=i) for i in range(SCAN_CALENDAR_DAYS)]

    # Phase 1: probe TWSE (fast) in parallel to identify trading days.
    # A definitive "no data" reply means holiday / not yet published;
    # a transport failure after retries aborts rather than silently
    # skipping what might be a real trading day.
    twse: dict[date, dict[str, tuple]] = {}
    with ThreadPoolExecutor(max_workers=5) as pool:
        futures = {pool.submit(fetch_twse_day, d): d for d in candidates}
        for fut in as_completed(futures):
            day = futures[fut]
            result = fut.result()  # raises on transport failure
            if result:
                twse[day] = result
    trading_days = sorted(twse, reverse=True)  # newest first
    log(f"TWSE trading days found in last {SCAN_CALENDAR_DAYS} calendar "
        f"days: {len(trading_days)} "
        f"(newest {trading_days[0] if trading_days else '-'})")
    if len(trading_days) < TRADING_DAYS:
        raise RuntimeError(
            f"only {len(trading_days)} TWSE trading days found, "
            f"need {TRADING_DAYS}; aborting without touching existing files")
    if (today - trading_days[0]).days > MAX_LATEST_AGE_DAYS:
        raise RuntimeError(
            f"newest TWSE trading day {trading_days[0]} is more than "
            f"{MAX_LATEST_AGE_DAYS} days before {today}; aborting")

    # Phase 2: TPEx for the newest TRADING_DAYS+2 days (buffer lets the
    # newest day be skipped if TPEx has not published it yet).
    probe_days = trading_days[:TRADING_DAYS + 2]
    tpex: dict[date, dict[str, tuple]] = {}
    tpex_errors: dict[date, str] = {}
    with ThreadPoolExecutor(max_workers=5) as pool:
        futures = {pool.submit(fetch_tpex_day, d): d for d in probe_days}
        for fut in as_completed(futures):
            day = futures[fut]
            try:
                result = fut.result()
            except Exception as err:
                tpex_errors[day] = str(err)
                continue
            if result:
                tpex[day] = result
            else:
                tpex_errors[day] = "empty/no-data response"

    # Select 31 consecutive trading days. Only the newest day(s) may be
    # skipped (TPEx not yet published); a hole in the middle aborts.
    selected: list[date] = []
    skipped_newest = 0
    for day in trading_days:
        if len(selected) >= TRADING_DAYS:
            break
        if day in tpex:
            selected.append(day)
        elif not selected and skipped_newest < 2:
            skipped_newest += 1
            log(f"WARNING: skipping newest day {day}, TPEx incomplete "
                f"({tpex_errors.get(day, 'not probed')})")
        else:
            raise RuntimeError(
                f"TPEx data missing for trading day {day} "
                f"({tpex_errors.get(day, 'not probed')}); aborting without "
                f"touching existing files")
    if len(selected) < TRADING_DAYS:
        raise RuntimeError(
            f"only {len(selected)} complete TWSE+TPEx days, "
            f"need {TRADING_DAYS}; aborting")

    selected.sort()  # old -> new
    dates = [d.isoformat() for d in selected]
    log(f"history: {dates[0]} .. {dates[-1]} ({len(dates)} trading days)")

    data: dict[str, dict[str, list]] = {}
    for code in sorted(master_codes):
        series = {"c": [], "v": [], "o": [], "h": [], "l": []}
        for day in selected:
            row = twse[day].get(code) or tpex[day].get(code)
            if row is None:
                for key in series:
                    series[key].append(None)
            else:
                o, h, l, c, v = row
                series["o"].append(o)
                series["h"].append(h)
                series["l"].append(l)
                series["c"].append(c)
                series["v"].append(v)
        data[code] = series
    return dates, data


# ------------------------------------------------------------------ write ---

def atomic_write_json(path: Path, payload: dict) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    fd, tmp_name = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.chmod(tmp_name, 0o644)  # mkstemp defaults to 0600
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return len(text.encode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", default=str(ROOT / "data"))
    args = parser.parse_args()
    data_dir = Path(args.data_dir)

    master_date, stocks = build_master()
    dates, history = collect_history({s[0] for s in stocks})

    # Sanity: most master codes should have a close on the last day.
    last_close = sum(1 for s in history.values() if s["c"][-1] is not None)
    log(f"codes with close on {dates[-1]}: {last_close}/{len(history)}")
    if last_close < 0.8 * len(history):
        raise RuntimeError("too few closes on last day; aborting")

    size_m = atomic_write_json(
        data_dir / "master.json", {"date": master_date, "stocks": stocks})
    size_h = atomic_write_json(
        data_dir / "history.json",
        {"date": dates[-1], "dates": dates, "data": history})
    log(f"wrote master.json ({size_m / 1024:.0f} KiB), "
        f"history.json ({size_h / 1024 / 1024:.2f} MiB)")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as err:
        print(f"[build_seed] ERROR: {err}", file=sys.stderr, flush=True)
        sys.exit(1)

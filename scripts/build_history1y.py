#!/usr/bin/env python3
"""Build data/history1y/ (全市場約一年日線分片) for feat-backtest.js.

來源查證（2026-12-29 實測）:
  - 證交所 MI_INDEX (type=ALLBUT0999): 單日全上市約 1,400 列、~1 秒、~240KB。
    假日回 {"stat": "很抱歉，沒有符合條件的資料!"}，可據此判定交易日。
  - 櫃買 otc_quotes_no1430 (se=EW): 單日全上櫃約 1,000 列、~140KB，
    但速度不穩（實測 1.6–16 秒，偶有 HTTP 525 / 非 JSON），需重試退避。
  - FinMind TaiwanStockPrice: 不帶 data_id 回 HTTP 400（需逐檔抓，
    2,372 檔 × 一年遠重於逐日抓 ~250 天 × 2 市場 ≈ 510 次請求），不採用。
  - 東財日 K 逐檔同理（2,372 次請求）不採用。

作法: 掃描過去約 400 個日曆日的平日，先抓證交所判定交易日，
取最新 N 個交易日（預設 250 ≈ 一年），再抓同日櫃買。
宇宙 = data/master.json 現行清單（倖存者偏差見 index.json 說明與
feat-backtest.js 限制文字）。

輸出（欄位極精簡）:
  data/history1y/index.json
    {generated_at, source, dates[], codes, universe_codes,
     parts:[{file,codes,bytes}], fields{...}, missing{twse_days,tpex_days},
     coverage{...}}
  data/history1y/part-*.json   每片 < 2MB（未壓縮；GitHub Pages 另有 gzip）
    {"data": {代號: {"c": [收盤價×100 整數|null, ...],
                      "v": [成交量(張)|null, ...],
                      "hd": [(最高價-收盤價)×100 整數|null, ...]}}}
    陣列與 index.dates 對齊。只存 c+v+hd: hd 讓「突破 20 日高」能還原
    最高價（c+hd），比直接存最高價省約一半該欄空間。

快取: 每日解析結果存 --cache-dir（預設 /tmp 下，不進 repo），
重跑只補缺日；來源限流/失敗以退避重試，櫃買某日最終失敗則該日
上櫃股為 null 並記入 index.missing.tpex_days（不整批作廢）。
最新 1–2 日櫃買未公布時自動捨棄該日、往前補滿天數。

Standard library only, so GitHub Actions needs no pip install.
用法: python3 scripts/build_history1y.py [--days 250] [--end YYYY-MM-DD]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

TAIPEI = ZoneInfo("Asia/Taipei")
ROOT = Path(__file__).resolve().parent.parent

TWSE_URL = (
    "https://www.twse.com.tw/exchangeReport/MI_INDEX"
    "?response=json&date={yyyymmdd}&type=ALLBUT0999"
)
TPEX_URL = (
    "https://www.tpex.org.tw/web/stock/aftertrading/otc_quotes_no1430/"
    "stk_wn1430_result.php?l=zh-tw&o=json&d={roc}&se=EW&s=0,asc,0"
)
HEADERS = {"User-Agent": "Mozilla/5.0 (market-dashboard history1y builder)",
           "Accept": "application/json"}

MAX_PART_BYTES = 1_900_000          # 每片 < 2MB（未壓縮）
SCAN_CALENDAR_DAYS = 400            # 找 250 個交易日需約 365 日曆日，留餘裕
NEWEST_DROP_MAX = 2                 # 櫃買未公布時最多捨棄最新幾日


def log(msg: str) -> None:
    print(f"[history1y] {msg}", flush=True)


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


def cents(value: float | None) -> int | None:
    return None if value is None else int(round(value * 100))


# ------------------------------------------------------------------ fetch --

def fetch_json(url: str, timeout: int, retries: int) -> dict:
    """GET JSON with backoff. Raises RuntimeError after all retries."""
    last_err: Exception | None = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8", errors="replace"))
        except Exception as err:  # HTTPError, URLError, timeout, bad JSON
            last_err = err
            if attempt < retries - 1:
                wait = (2, 5, 12, 25)[min(attempt, 3)]
                time.sleep(wait)
    raise RuntimeError(f"fetch failed after {retries} tries: {url} ({last_err})")


def parse_day(payload: dict, code_field: str, close_field: str,
              high_field: str) -> dict[str, list] | None:
    """{code: [close_cents, high_minus_close_cents, volume_lots]} or None."""
    for table in payload.get("tables") or []:
        fields = [str(f).strip() for f in (table.get("fields") or [])]
        if code_field not in fields or close_field not in fields:
            continue
        idx = {name: fields.index(name) for name in
               (code_field, "成交股數", high_field, close_field)}
        out: dict[str, list] = {}
        for row in table.get("data") or []:
            code = str(row[idx[code_field]]).strip()
            close = cents(parse_number(row[idx[close_field]]))
            high = cents(parse_number(row[idx[high_field]]))
            shares = parse_number(row[idx["成交股數"]])
            out[code] = [
                close,
                None if (close is None or high is None) else high - close,
                None if shares is None else int(round(shares / 1000)),
            ]
        return out if len(out) > 500 else None
    return None


class DayCache:
    """Per-day parsed results on disk so reruns only fetch what's missing."""

    def __init__(self, cache_dir: Path):
        self.dir = cache_dir
        self.dir.mkdir(parents=True, exist_ok=True)

    def _path(self, market: str, day: date) -> Path:
        return self.dir / f"{market}-{day.strftime('%Y%m%d')}.json"

    def get(self, market: str, day: date):
        path = self._path(market, day)
        if path.exists():
            try:
                return json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                path.unlink(missing_ok=True)
        return None

    def put(self, market: str, day: date, value) -> None:
        path = self._path(market, day)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(value, ensure_ascii=False,
                                  separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, path)


def fetch_twse_day(day: date, cache: DayCache):
    """dict of rows, or None for a definitive non-trading day."""
    cached = cache.get("twse", day)
    if cached is not None:
        return cached or None
    payload = fetch_json(TWSE_URL.format(yyyymmdd=day.strftime("%Y%m%d")),
                         timeout=30, retries=4)
    rows = parse_day(payload, "證券代號", "收盤價", "最高價")
    # Only cache definitive answers: data, or TWSE's explicit no-data stat.
    if rows or "沒有符合條件" in str(payload.get("stat") or ""):
        cache.put("twse", day, rows or {})
    return rows


def fetch_tpex_day(day: date, cache: DayCache):
    cached = cache.get("tpex", day)
    if cached is not None:
        return cached or None
    roc = f"{day.year - 1911}/{day.month:02d}/{day.day:02d}"
    # TPEx is erratic (1-16s, occasional 525 / slow-drip timeouts):
    # shorter per-try timeout + backoff retries beats one long wait.
    payload = fetch_json(TPEX_URL.format(roc=roc), timeout=25, retries=4)
    rows = parse_day(payload, "代號", "收盤", "最高")
    if rows:
        cache.put("tpex", day, rows)
    # Never cache an empty TPEx answer: probed days are TWSE trading days,
    # so empty means unpublished-yet or a transient glitch, not a holiday.
    return rows


def fetch_many(days: list[date], market: str, cache: DayCache,
               workers: int) -> tuple[dict[date, dict], dict[date, str]]:
    fn = fetch_twse_day if market == "twse" else fetch_tpex_day
    got: dict[date, dict] = {}
    errors: dict[date, str] = {}
    done = 0
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(fn, d, cache): d for d in days}
        for fut in as_completed(futures):
            day = futures[fut]
            done += 1
            try:
                rows = fut.result()
                if rows:
                    got[day] = rows
                else:
                    errors[day] = "empty/no-data response"
            except Exception as err:
                errors[day] = str(err)
            if done % 50 == 0 or done == len(days):
                log(f"{market}: {done}/{len(days)} days probed, "
                    f"{len(got)} with data, {len(errors)} empty/failed")
    return got, errors


# ------------------------------------------------------------------ build --

def shard_parts(data: dict[str, dict]) -> list[dict[str, dict]]:
    """Split sorted codes into parts each < MAX_PART_BYTES serialized."""
    codes = sorted(data)
    parts: list[dict[str, dict]] = []
    current: dict[str, dict] = {}
    current_bytes = 12  # {"data":{}}
    for code in codes:
        entry = json.dumps({code: data[code]}, ensure_ascii=False,
                           separators=(",", ":"))
        entry_bytes = len(entry.encode("utf-8")) - 2 + 1  # strip {} + comma
        if current and current_bytes + entry_bytes > MAX_PART_BYTES:
            parts.append(current)
            current, current_bytes = {}, 12
        current[code] = data[code]
        current_bytes += entry_bytes
    if current:
        parts.append(current)
    return parts


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--days", type=int, default=250,
                    help="trading days to pack (default 250, about one year)")
    ap.add_argument("--end", default=None,
                    help="last calendar day to scan, YYYY-MM-DD (default today, Taipei)")
    ap.add_argument("--out", default=str(ROOT / "data" / "history1y"))
    ap.add_argument("--master", default=str(ROOT / "data" / "master.json"))
    ap.add_argument("--cache-dir", default="/tmp/market-dashboard-history1y-cache")
    ap.add_argument("--workers-twse", type=int, default=6)
    # TPEx latency is erratic; 10-12 parallel hides it (2026-12-29 measured
    # ~20 days/min at 12 workers vs ~11/min at 6, no extra failures).
    ap.add_argument("--workers-tpex", type=int, default=10)
    args = ap.parse_args()

    started = time.time()
    end = (date.fromisoformat(args.end) if args.end
           else datetime.now(TAIPEI).date())
    master = json.loads(Path(args.master).read_text(encoding="utf-8"))
    universe = [str(row[0]) for row in master.get("stocks") or []]
    if len(universe) < 1000:
        log(f"master has only {len(universe)} stocks; aborting")
        return 1
    log(f"universe {len(universe)} codes from {args.master} "
        f"(master date {master.get('date')}); target {args.days} trading days "
        f"ending on/before {end}")

    cache = DayCache(Path(args.cache_dir))

    # Phase 1: TWSE on every weekday in scan window -> trading days.
    candidates = [end - timedelta(days=i) for i in range(SCAN_CALENDAR_DAYS)]
    candidates = [d for d in candidates if d.weekday() < 5]
    twse, twse_errors = fetch_many(candidates, "twse", cache, args.workers_twse)
    trading = sorted(twse, reverse=True)  # newest first
    log(f"TWSE trading days found: {len(trading)} "
        f"(newest {trading[0] if trading else '-'}, "
        f"oldest scanned {candidates[-1]})")
    # Transport failures on weekdays inside the needed range are suspicious;
    # definitive no-data (holidays) is expected and already separated only
    # by message, so just report counts and rely on trading-day count.
    if len(trading) < args.days:
        log(f"only {len(trading)} trading days in scan window, "
            f"need {args.days}; aborting without writing")
        return 1

    # Phase 2: TPEx for newest days+buffer; drop newest unpublished days.
    probe = trading[:args.days + NEWEST_DROP_MAX]
    tpex, tpex_errors = fetch_many(probe, "tpex", cache, args.workers_tpex)

    selected: list[date] = []
    dropped_newest: list[date] = []
    for day in trading:
        if len(selected) >= args.days:
            break
        if day in tpex:
            selected.append(day)
        elif not selected and len(dropped_newest) < NEWEST_DROP_MAX:
            dropped_newest.append(day)
            log(f"WARNING: dropping newest day {day}, TPEx incomplete "
                f"({tpex_errors.get(day, 'not probed')})")
        else:
            # Middle hole: keep the day (TWSE present), TPEx codes null,
            # recorded in index.missing so coverage is explicit.
            selected.append(day)
            log(f"WARNING: TPEx missing for {day} "
                f"({tpex_errors.get(day, 'not probed')}); keeping day, "
                f"OTC codes will be null")
    if len(selected) < args.days:
        log(f"only {len(selected)} days selected, need {args.days}; aborting")
        return 1
    selected.sort()
    dates = [d.isoformat() for d in selected]
    missing_tpex = [d.isoformat() for d in selected if d not in tpex]
    log(f"selected {dates[0]} .. {dates[-1]} ({len(dates)} trading days); "
        f"TPEx missing days: {missing_tpex or 'none'}")

    # Phase 3: transpose day-major rows into per-code series.
    data: dict[str, dict[str, list]] = {}
    codes_with_close = 0
    total_cells = 0
    filled_cells = 0
    for code in universe:
        c: list = []
        v: list = []
        hd: list = []
        for day in selected:
            row = twse[day].get(code)
            if row is None and day in tpex:
                row = tpex[day].get(code)
            if row is None:
                c.append(None); v.append(None); hd.append(None)
            else:
                c.append(row[0]); hd.append(row[1]); v.append(row[2])
            total_cells += 1
            if c[-1] is not None:
                filled_cells += 1
        if any(x is not None for x in c):
            codes_with_close += 1
            data[code] = {"c": c, "v": v, "hd": hd}
    coverage = {
        "universe_codes": len(universe),
        "codes_with_data": codes_with_close,
        "close_fill_rate": round(filled_cells / total_cells, 4) if total_cells else 0,
        "note": "universe = data/master.json current list (survivorship bias: "
                "delisted stocks absent, newly listed have short series)",
    }
    log(f"coverage: {codes_with_close}/{len(universe)} codes with data, "
        f"close fill rate {coverage['close_fill_rate']:.1%}")

    # Phase 4: shard and write.
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    parts = shard_parts(data)
    part_meta = []
    written = set()
    for i, part in enumerate(parts):
        name = f"part-{i:02d}.json"
        blob = json.dumps({"data": part}, ensure_ascii=False,
                          separators=(",", ":")).encode("utf-8")
        if len(blob) >= 2_000_000:
            log(f"{name} is {len(blob)} bytes (>=2MB); aborting")
            return 1
        tmp = out_dir / (name + ".tmp")
        tmp.write_bytes(blob)
        os.replace(tmp, out_dir / name)
        written.add(name)
        part_meta.append({"file": name, "codes": len(part), "bytes": len(blob)})
        log(f"{name}: {len(part)} codes, {len(blob)/1048576:.2f} MB")
    for stale in out_dir.glob("part-*.json"):
        if stale.name not in written:
            stale.unlink()
            log(f"removed stale {stale.name}")

    index = {
        "generated_at": datetime.now(TAIPEI).isoformat(timespec="seconds"),
        "source": "證交所 MI_INDEX + 櫃買 otc_quotes_no1430 逐日行情",
        "dates": dates,
        "codes": codes_with_close,
        "universe_codes": len(universe),
        "master_date": master.get("date"),
        "parts": part_meta,
        "fields": {
            "c": "收盤價×100 整數（null=無資料/未上市/停牌）",
            "v": "成交量（張）",
            "hd": "(最高價-收盤價)×100 整數；最高價=(c+hd)/100",
        },
        "missing": {"tpex_days": missing_tpex,
                    "dropped_newest_days": [d.isoformat() for d in dropped_newest]},
        "coverage": coverage,
    }
    blob = json.dumps(index, ensure_ascii=False,
                      separators=(",", ":")).encode("utf-8")
    tmp = out_dir / "index.json.tmp"
    tmp.write_bytes(blob)
    os.replace(tmp, out_dir / "index.json")
    total = sum(p["bytes"] for p in part_meta) + len(blob)
    log(f"done in {time.time()-started:.0f}s: {len(parts)} parts + index, "
        f"total {total/1048576:.2f} MB uncompressed, "
        f"{dates[0]}..{dates[-1]}, {codes_with_close} codes")
    return 0


if __name__ == "__main__":
    sys.exit(main())

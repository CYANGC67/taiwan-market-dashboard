#!/usr/bin/env python3
"""Fetch index snapshots + intraday series into data/global.json.

Sources (server-side fetch; these endpoints have no CORS, which is why this
runs in GitHub Actions instead of the browser):
  - TWSE MIS getStockInfo : TAIEX （加權） and OTC （櫃買）, ~5s delay snapshot.
                            Each run also appends the snapshot price to
                            that index's "intraday" series (5-minute
                            snapshot intraday, same MIS source as the
                            price; TAIEX here is the backup for the
                            frontend's Eastmoney realtime feed).
  - Yahoo Finance chart   : ^SOX price + same-source intraday series
                            (interval=5m&range=1d, delayed ~15 min), plus
                            price/spark seeds for ES/NQ/YM/NKY/KOSPI/SSE/
                            SZSE/HSI and ^TWII spark for TAIEX. Yahoo is
                            delayed ~10-20 min; the frontend overwrites
                            the seeded indices (price and intraday) with
                            Eastmoney/Sina realtime when available, and
                            delay_note says so honestly. "spark" is only
                            a seed fallback, not the intraday series.

Failure policy: a single source failing never fails the whole file. The
affected index keeps its previous entry from the existing global.json and
gets "stale": true. With no previous entry it is emitted with null price
and "stale": true so the schema stays stable.

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

TAIPEI = ZoneInfo("Asia/Taipei")
ROOT = Path(__file__).resolve().parent.parent
HEADERS = {"User-Agent": "Mozilla/5.0 (market-dashboard global fetcher)",
           "Accept": "application/json"}

MIS_URL = ("https://mis.twse.com.tw/stock/api/getStockInfo.jsp"
           "?ex_ch=tse_t00.tw|otc_o00.tw&json=1&delay=0")
YAHOO_URL = ("https://query1.finance.yahoo.com/v8/finance/chart/"
             "{symbol}?interval=5m&range=1d")

MIS_SOURCE = "證交所基本市況 MIS（快照價格＋5分鐘快照分時）"
YAHOO_SOURCE = "Yahoo Finance"

# key -> (yahoo symbol, delay_note). TAIEX/OTC price come from MIS;
# TAIEX spark seed comes from Yahoo ^TWII, OTC has no Yahoo symbol.
YAHOO_INDICES = {
    "TAIEX": ("^TWII", None),               # spark only; price from MIS
    "SOX": ("^SOX", "延遲約15分鐘"),         # price + intraday, same source
    "ES": ("ES=F", "延遲約10-20分鐘"),
    "NQ": ("NQ=F", "延遲約10-20分鐘"),
    "YM": ("YM=F", "延遲約10-20分鐘"),
    "NKY": ("^N225", "延遲約10-20分鐘"),
    "KOSPI": ("^KS11", "延遲約10-20分鐘"),
    "SSE": ("000001.SS", "延遲約10-20分鐘"),
    "SZSE": ("399001.SZ", "延遲約10-20分鐘"),
    "HSI": ("^HSI", "延遲約10-20分鐘"),
}
ALL_KEYS = ["TAIEX", "OTC", "SOX", "ES", "NQ", "YM",
            "NKY", "KOSPI", "SSE", "SZSE", "HSI"]


def log(msg: str) -> None:
    print(f"[fetch_global] {msg}", flush=True)


def fetch_json(url: str, timeout: int = 30, retries: int = 3) -> dict:
    last_err: Exception | None = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8", errors="replace"))
        except Exception as err:
            last_err = err
            if attempt < retries - 1:
                time.sleep(2 ** attempt * 1.5)
    raise RuntimeError(f"fetch failed after {retries} tries: {url} ({last_err})")


def to_float(raw) -> float | None:
    try:
        if raw is None or str(raw).strip() in ("", "-", "--"):
            return None
        return float(str(raw).replace(",", ""))
    except ValueError:
        return None


def iso_taipei(dt: datetime) -> str:
    return dt.astimezone(TAIPEI).isoformat(timespec="seconds")


# ------------------------------------------------------------------ MIS ---

def fetch_mis() -> dict[str, dict]:
    """TAIEX / OTC entries (without spark) from TWSE MIS."""
    payload = fetch_json(MIS_URL)
    out: dict[str, dict] = {}
    key_by_code = {"t00": "TAIEX", "o00": "OTC"}
    for item in payload.get("msgArray") or []:
        key = key_by_code.get(str(item.get("c", "")).strip())
        if not key:
            continue
        price = to_float(item.get("z"))
        prev = to_float(item.get("y"))
        if price is None:
            raise RuntimeError(f"MIS {key}: no latest price (z={item.get('z')!r})")
        # d=YYYYMMDD, t=HH:MM:SS (Taipei)
        stamp = datetime.strptime(
            f"{item.get('d')} {item.get('t')}", "%Y%m%d %H:%M:%S"
        ).replace(tzinfo=TAIPEI)
        out[key] = {
            "price": round(price, 2),
            "prev": None if prev is None else round(prev, 2),
            "time": iso_taipei(stamp),
            "source": MIS_SOURCE,
            "delay_note": "延遲約5秒",
        }
    if set(out) != {"TAIEX", "OTC"}:
        raise RuntimeError(f"MIS returned only {sorted(out)}")
    return out


# ---------------------------------------------------------------- Yahoo ---

def fetch_yahoo(symbol: str) -> dict:
    url = YAHOO_URL.format(symbol=urllib.parse.quote(symbol, safe=""))
    payload = fetch_json(url)
    result = ((payload.get("chart") or {}).get("result") or [None])[0]
    if not result:
        raise RuntimeError(f"Yahoo {symbol}: empty chart result")
    meta = result.get("meta") or {}
    price = to_float(meta.get("regularMarketPrice"))
    prev = to_float(meta.get("chartPreviousClose"))
    if prev is None:
        prev = to_float(meta.get("previousClose"))
    if price is None:
        raise RuntimeError(f"Yahoo {symbol}: no regularMarketPrice")
    market_time = meta.get("regularMarketTime")
    stamp = (datetime.fromtimestamp(market_time, tz=timezone.utc)
             if market_time else datetime.now(timezone.utc))
    closes = (((result.get("indicators") or {}).get("quote") or [{}])[0]
              .get("close") or [])
    spark = [round(c, 2) for c in closes
             if isinstance(c, (int, float)) and not isinstance(c, bool)]
    # Intraday series from the same chart payload (used for SOX, so its
    # intraday shares the price's source and delay): Taipei HH:MM points,
    # null closes skipped, date = Taipei date of the last point (on a
    # holiday that is the most recent trading day, which the frontend
    # labels as such).
    points: list[list] = []
    last_date = None
    for ts, close in zip(result.get("timestamp") or [], closes):
        if (not isinstance(ts, (int, float)) or isinstance(ts, bool)
                or not isinstance(close, (int, float))
                or isinstance(close, bool)):
            continue
        local = datetime.fromtimestamp(ts, tz=timezone.utc).astimezone(TAIPEI)
        points.append([local.strftime("%H:%M"), round(close, 2)])
        last_date = local.strftime("%Y-%m-%d")
    intraday = {
        "date": last_date or stamp.astimezone(TAIPEI).strftime("%Y-%m-%d"),
        "points": points,
    }
    return {
        "price": round(price, 2),
        "prev": None if prev is None else round(prev, 2),
        "time": iso_taipei(stamp),
        "spark": spark[-120:],
        "intraday": intraday,
    }


def accumulate_intraday(existing_entry: dict | None,
                        time_iso: str, price: float) -> dict:
    """Append one MIS snapshot point to the accumulated intraday series.

    The series is keyed by the MIS trading date (Taipei): on a trading day
    that is today; on a holiday MIS still reports the most recent trading
    day, so the series keeps that date instead of being relabelled today.
    A different date starts a fresh series. Same-minute points are not
    duplicated (the newer price replaces the old one); points stay sorted
    by time. Only called on a fresh MIS fetch, so a failed fetch never
    appends a fabricated point.
    """
    stamp = datetime.fromisoformat(time_iso).astimezone(TAIPEI)
    date = stamp.strftime("%Y-%m-%d")
    hhmm = stamp.strftime("%H:%M")
    points: list[list] = []
    prev_intraday = (existing_entry or {}).get("intraday")
    if isinstance(prev_intraday, dict) and prev_intraday.get("date") == date:
        for pt in prev_intraday.get("points") or []:
            if (isinstance(pt, (list, tuple)) and len(pt) == 2
                    and isinstance(pt[0], str)
                    and isinstance(pt[1], (int, float))
                    and not isinstance(pt[1], bool)):
                points.append([pt[0], round(float(pt[1]), 2)])
    points = [p for p in points if p[0] != hhmm]
    points.append([hhmm, round(price, 2)])
    points.sort(key=lambda p: p[0])
    return {"date": date, "points": points}


# ------------------------------------------------------------------ main ---

def load_existing(path: Path) -> dict:
    try:
        with path.open(encoding="utf-8") as fh:
            return (json.load(fh).get("indices") or {})
    except Exception:
        return {}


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
    out_path = data_dir / "global.json"
    existing = load_existing(out_path)

    mis_fresh: dict[str, dict] = {}
    yahoo_fresh: dict[str, dict] = {}
    errors: dict[str, str] = {}

    # MIS (TAIEX/OTC price) and all Yahoo symbols in parallel.
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = {pool.submit(fetch_mis): "MIS"}
        for key, (symbol, _note) in YAHOO_INDICES.items():
            futures[pool.submit(fetch_yahoo, symbol)] = key
        for fut in as_completed(futures):
            tag = futures[fut]
            try:
                result = fut.result()
            except Exception as err:
                errors[tag] = str(err)
                log(f"WARNING: {tag} failed: {err}")
                continue
            if tag == "MIS":
                mis_fresh.update(result)
            else:
                yahoo_fresh[tag] = result

    indices: dict[str, dict] = {}
    for key in ALL_KEYS:
        delay_note = YAHOO_INDICES.get(key, (None, None))[1]
        if key in ("TAIEX", "OTC"):
            entry = mis_fresh.get(key)
            if entry is not None:
                entry = dict(entry)
                # Spark seed: TAIEX from Yahoo ^TWII, OTC has none.
                spark = (yahoo_fresh.get("TAIEX") or {}).get("spark") \
                    if key == "TAIEX" else []
                if spark:
                    entry["spark"] = spark
                elif key == "TAIEX" and (existing.get(key) or {}).get("spark"):
                    entry["spark"] = existing[key]["spark"]
                else:
                    entry["spark"] = []
                # 5-minute snapshot intraday accumulated from the same
                # MIS source as the price (OTC's only intraday; TAIEX
                # backup for the frontend's Eastmoney realtime feed).
                entry["intraday"] = accumulate_intraday(
                    existing.get(key), entry["time"], entry["price"])
                indices[key] = entry
                continue
        elif key in yahoo_fresh:
            entry = dict(yahoo_fresh[key])
            entry["source"] = YAHOO_SOURCE
            if delay_note:
                entry["delay_note"] = delay_note
            # Order keys price/prev/time/source/delay_note/spark/intraday.
            # Only SOX carries intraday from here (same Yahoo source and
            # delay as its price); the other indices are price/spark seeds
            # and the frontend draws their intraday from Eastmoney/Sina
            # realtime instead.
            out_entry = {
                "price": entry["price"], "prev": entry["prev"],
                "time": entry["time"], "source": entry["source"],
                **({"delay_note": delay_note} if delay_note else {}),
                "spark": entry.get("spark", []),
            }
            if key == "SOX":
                intraday = entry.get("intraday") or {}
                if not intraday.get("points") and \
                        (existing.get(key) or {}).get("intraday"):
                    intraday = existing[key]["intraday"]
                out_entry["intraday"] = intraday
            indices[key] = out_entry
            continue

        # Failure path: keep previous entry flagged stale, else null entry.
        if key in existing:
            stale = dict(existing[key])
            stale["stale"] = True
            indices[key] = stale
            log(f"WARNING: {key} keeping previous value "
                f"(price={stale.get('price')}, time={stale.get('time')})")
        else:
            indices[key] = {
                "price": None, "prev": None, "time": None,
                "source": MIS_SOURCE if key in ("TAIEX", "OTC") else YAHOO_SOURCE,
                **({"delay_note": delay_note} if delay_note else {}),
                "spark": [],
                **({"intraday": {"date": None, "points": []}}
                   if key in ("TAIEX", "OTC", "SOX") else {}),
                "stale": True,
            }
            log(f"WARNING: {key} has no previous value; emitting null stale")

    payload = {
        "generated_at": iso_taipei(datetime.now(TAIPEI)),
        "indices": indices,
    }
    size = atomic_write_json(out_path, payload)
    for key in ALL_KEYS:
        e = indices[key]
        intraday = e.get("intraday") or {}
        intra_note = (f" intraday={intraday.get('date')}"
                      f"({len(intraday.get('points') or [])}pts)"
                      if intraday else "")
        log(f"{key}: price={e.get('price')} prev={e.get('prev')} "
            f"time={e.get('time')} spark={len(e.get('spark') or [])}"
            f"{intra_note}{' STALE' if e.get('stale') else ''}")
    log(f"wrote global.json ({size / 1024:.0f} KiB), "
        f"errors={errors if errors else 'none'}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as err:
        print(f"[fetch_global] ERROR: {err}", file=sys.stderr, flush=True)
        sys.exit(1)

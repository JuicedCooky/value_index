"""
Traffic disruptions from Ontario 511: live events + "typical" patterns.

  python pipeline/traffic.py            # live poll (needs ONTARIO_511_KEY env var)
  python pipeline/traffic.py --sample   # synthetic 8-week history, no network/key

Ontario 511 publishes *events* - collisions/incidents, construction and
closures - not speeds or volumes, and keeps no history. So each run:

  1. polls /api/v2/get/event once (the API allows 10 calls/min; we use 1)
  2. keeps the events inside the GTA regions and tags each with its region
  3. records which events were active in a rolling history store:
       <store>/history/polls.json   every poll timestamp (unix seconds)
       <store>/history/events.json  one record per event with the intervals
                                    [first_seen, last_seen] it was observed
  4. publishes two files for the browser:
       traffic_live.json      events active right now
       traffic_patterns.json  average number of active events for every
                              day-of-week x hour (local time), per region,
                              per category, plus the busiest roads

"Typical" values are averages over the polls that fell in that day/hour slot
during the last TRAFFIC_WINDOW_DAYS, so they fill in as history accumulates.
In CI the store lives on the `traffic-data` branch (see .github/workflows/traffic.yml).

Data: Ontario 511 (https://511on.ca), Open Government Licence - Ontario,
provided "as is" without warranty.
"""
from __future__ import annotations

import argparse
import json
import logging
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import geopandas as gpd
import numpy as np
import requests
from shapely.geometry import LineString, Point
from shapely.ops import substring

sys.path.insert(0, str(Path(__file__).resolve().parent))
import config  # noqa: E402

log = logging.getLogger("traffic")
CATS = config.TRAFFIC_CATEGORIES
BUCKETS = 7 * 24  # Monday 00h = 0 ... Sunday 23h = 167


# --------------------------------------------------------------------------- #
# Geometry helpers
# --------------------------------------------------------------------------- #
def decode_polyline(encoded: str, precision: int = 5) -> list[list[float]]:
    """Decode a Google encoded polyline into [[lon, lat], ...]."""
    coords, index, lat, lon = [], 0, 0, 0
    factor = 10 ** precision
    while index < len(encoded):
        deltas = []
        for _ in range(2):
            shift = result = 0
            while True:
                b = ord(encoded[index]) - 63
                index += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            deltas.append(~(result >> 1) if result & 1 else result >> 1)
        lat += deltas[0]
        lon += deltas[1]
        coords.append([round(lon / factor, 5), round(lat / factor, 5)])
    return coords


def load_regions(path: Path) -> gpd.GeoDataFrame:
    """The published (simplified) region boundaries - available in CI without the pipeline's silver layer."""
    gdf = gpd.read_file(path)
    gdf = gdf.set_crs(4326, allow_override=True)
    gdf["region_id"] = gdf["region_id"].astype(str)
    return gdf[["region_id", "name", "geometry"]]


def assign_regions(lonlat: list[tuple[float, float]], regions: gpd.GeoDataFrame,
                   tolerance_deg: float = 0.01) -> list[str | None]:
    """Region each point falls in; points just outside a boundary (simplification, shoreline) snap within ~1 km."""
    if not lonlat:
        return []
    pts = gpd.GeoDataFrame(geometry=[Point(x, y) for x, y in lonlat], crs=4326)
    hit = gpd.sjoin(pts, regions, how="left", predicate="within")
    hit = hit[~hit.index.duplicated(keep="first")]
    out = hit["region_id"].tolist()
    for i, rid in enumerate(out):
        if not isinstance(rid, str):
            d = regions.distance(pts.geometry.iloc[i])  # degrees; fine for a ~1 km snap
            out[i] = regions["region_id"].iloc[int(d.argmin())] if d.min() <= tolerance_deg else None
    return out


# --------------------------------------------------------------------------- #
# Ontario 511
# --------------------------------------------------------------------------- #
def read_key() -> str:
    """The 511 key: environment variable (CI secret) or the gitignored local .env."""
    return config.read_secret(config.ONTARIO_511_KEY_ENV)


def fetch_events(key: str) -> list[dict]:
    """One call to the events endpoint. The key is redacted from any error text."""
    try:
        r = requests.get(
            config.ONTARIO_511_EVENTS_URL,
            params={"key": key, "format": "json", "lang": "en"},
            headers={"User-Agent": config.HTTP_USER_AGENT, "Accept": "application/json"},
            timeout=60,
        )
        r.raise_for_status()
        data = r.json()
    except (requests.RequestException, ValueError) as exc:
        raise RuntimeError(str(exc).replace(key, "***")) from None
    if not isinstance(data, list):
        raise RuntimeError(f"unexpected 511 response: {type(data).__name__}")
    log.info("511 returned %d events province-wide", len(data))
    return data


def _unix(v) -> int | None:
    try:
        v = int(v)
    except (TypeError, ValueError):
        return None
    return v // 1000 if v > 10**11 else v  # tolerate milliseconds


def normalize_events(raw: list[dict], regions: gpd.GeoDataFrame) -> list[dict]:
    """Keep GTA events with valid coordinates; map 511 fields to the dashboard's schema."""
    w, s, e, n = config.GTA_BBOX
    keep = []
    for ev in raw:
        try:
            lat, lon = float(ev.get("Latitude")), float(ev.get("Longitude"))
        except (TypeError, ValueError):
            continue
        if not (w <= lon <= e and s <= lat <= n) or ev.get("ID") is None:
            continue
        closure = bool(ev.get("IsFullClosure"))
        cat = config.TRAFFIC_EVENT_TYPES.get(ev.get("EventType")) or ("closures" if closure else "incidents")
        line = None
        if ev.get("EncodedPolyline"):
            try:
                line = decode_polyline(ev["EncodedPolyline"])
            except (IndexError, ValueError):
                line = None
        keep.append({
            "id": str(ev["ID"]),
            "cat": cat,
            "subtype": (ev.get("EventSubType") or "").strip() or None,
            "road": (ev.get("RoadwayName") or "").strip() or "Unnamed road",
            "dir": (ev.get("DirectionOfTravel") or "").strip() or None,
            "desc": (ev.get("Description") or "").strip()[:400] or None,
            "lanes": (ev.get("LanesAffected") or "").strip() or None,
            "closure": closure,
            "severity": (ev.get("Severity") or "").strip() or None,
            "lat": round(lat, 5),
            "lon": round(lon, 5),
            "start": _unix(ev.get("StartDate")),
            "updated": _unix(ev.get("LastUpdated")),
            "line": line if line and len(line) >= 2 else None,
        })
    rids = assign_regions([(k["lon"], k["lat"]) for k in keep], regions)
    out = []
    for k, rid in zip(keep, rids):
        if rid:
            k["region_id"] = rid
            out.append(k)
    log.info("%d events inside the GTA regions", len(out))
    return out


# --------------------------------------------------------------------------- #
# Rolling history store
# --------------------------------------------------------------------------- #
META_FIELDS = ("cat", "subtype", "road", "dir", "region_id", "closure", "severity")


class Store:
    def __init__(self, root: Path):
        self.dir = root / "history"
        self.polls: list[int] = []
        self.events: dict[str, dict] = {}

    def load(self) -> "Store":
        if (self.dir / "polls.json").exists():
            self.polls = json.loads((self.dir / "polls.json").read_text())
            self.events = json.loads((self.dir / "events.json").read_text())
        log.info("history: %d polls, %d events", len(self.polls), len(self.events))
        return self

    def save(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        (self.dir / "polls.json").write_text(json.dumps(self.polls, separators=(",", ":")))
        (self.dir / "events.json").write_text(json.dumps(self.events, separators=(",", ":")))

    def record(self, ts: int, events: list[dict]) -> None:
        """Mark `events` as active at poll `ts`, extending intervals seen in the previous poll."""
        if self.polls and ts <= self.polls[-1]:
            raise ValueError("poll timestamps must increase")
        prev = self.polls[-1] if self.polls else None
        for ev in events:
            rec = self.events.setdefault(ev["id"], {"intervals": []})
            rec.update({f: ev.get(f) for f in META_FIELDS})  # latest metadata wins
            iv = rec["intervals"]
            if iv and iv[-1][1] == prev:
                iv[-1][1] = ts
            else:
                iv.append([ts, ts])
        self.polls.append(ts)

    def prune(self, now: int) -> None:
        cutoff = now - config.TRAFFIC_WINDOW_DAYS * 86400
        self.polls = [p for p in self.polls if p >= cutoff]
        for eid in list(self.events):
            iv = [[max(a, cutoff), b] for a, b in self.events[eid]["intervals"] if b >= cutoff]
            if iv:
                self.events[eid]["intervals"] = iv
            else:
                del self.events[eid]


# --------------------------------------------------------------------------- #
# Aggregation -> typical day/hour patterns
# --------------------------------------------------------------------------- #
def aggregate(store: Store, region_ids: list[str]) -> dict:
    tz = ZoneInfo(config.TRAFFIC_TIMEZONE)
    polls = np.array(sorted(store.polls), dtype=np.int64)
    local = [datetime.fromtimestamp(int(p), tz) for p in polls]
    bucket = np.array([d.weekday() * 24 + d.hour for d in local], dtype=np.int64)
    n = np.bincount(bucket, minlength=BUCKETS) if len(bucket) else np.zeros(BUCKETS, dtype=np.int64)

    r_index = {rid: i for i, rid in enumerate(region_ids)}
    c_index = {c: i for i, c in enumerate(CATS)}
    region_sum = np.zeros((BUCKETS, len(region_ids), len(CATS)))
    road_sum: dict[str, np.ndarray] = {}

    for ev in store.events.values():
        ri, ci = r_index.get(ev.get("region_id")), c_index.get(ev.get("cat"))
        if ri is None or ci is None:
            continue
        road = road_sum.setdefault(ev.get("road") or "Unnamed road", np.zeros((BUCKETS, len(CATS))))
        for a, b in ev["intervals"]:
            i0, i1 = np.searchsorted(polls, a, "left"), np.searchsorted(polls, b, "right")
            if i1 <= i0:
                continue
            counts = np.bincount(bucket[i0:i1], minlength=BUCKETS)
            region_sum[:, ri, ci] += counts
            road[:, ci] += counts

    with np.errstate(invalid="ignore", divide="ignore"):
        denom = np.where(n > 0, n, 1)
        region_avg = region_sum / denom[:, None, None]
        road_avg = {k: v / denom[:, None] for k, v in road_sum.items()}

    buckets = []
    for b in range(BUCKETS):
        roads = sorted(((name, a[b]) for name, a in road_avg.items() if a[b].sum() > 0),
                       key=lambda t: -t[1].sum())[: config.TRAFFIC_TOP_ROADS]
        buckets.append({
            "n": int(n[b]),
            "regions": np.round(region_avg[b], 2).tolist(),
            "roads": [[name, *np.round(a, 2).tolist()] for name, a in roads],
        })
    iso = lambda p: datetime.fromtimestamp(int(p), timezone.utc).isoformat(timespec="seconds")  # noqa: E731
    return {
        "timezone": config.TRAFFIC_TIMEZONE,
        "window_days": config.TRAFFIC_WINDOW_DAYS,
        "poll_minutes": config.TRAFFIC_POLL_MINUTES,
        "polls": int(len(polls)),
        "first_poll": iso(polls[0]) if len(polls) else None,
        "last_poll": iso(polls[-1]) if len(polls) else None,
        "categories": list(CATS),
        "region_ids": region_ids,
        "bucket_index": "weekday*24 + hour, Monday = 0, local time",
        "buckets": buckets,
    }


# --------------------------------------------------------------------------- #
# Sample mode: 8 weeks of plausible synthetic history
# --------------------------------------------------------------------------- #
# Real carriageway geometry from OpenStreetMap (see fetch_sample_roads.py), so sample events sit on the road.
SAMPLE_ROADS_FILE = Path(__file__).resolve().parent / "sample_roads.geojson"
SAMPLE_ROADS = ["Highway 401", "QEW", "Gardiner Expressway", "Don Valley Parkway", "Highway 400",
                "Highway 404", "Highway 427", "Highway 407 ETR", "Highway 410", "Highway 403"]
SAMPLE_DIRS = ["Eastbound", "Westbound", "Northbound", "Southbound", "Both Directions"]
SAMPLE_SEGMENT_DEG = 0.012  # each event's line runs ~1 km either side of its point


def _load_sample_roads() -> dict[str, list[LineString]]:
    fc = json.loads(SAMPLE_ROADS_FILE.read_text(encoding="utf-8"))
    roads = {f["properties"]["road"]: [LineString(c) for c in f["geometry"]["coordinates"]]
             for f in fc["features"]}
    missing = [r for r in SAMPLE_ROADS if r not in roads]
    if missing:
        raise RuntimeError(f"{SAMPLE_ROADS_FILE.name} lacks {missing}; rerun fetch_sample_roads.py")
    return roads


def _point_on(lines: list[LineString], rng: np.random.Generator) -> tuple[float, float, list[list[float]]]:
    """Random point on a road (longer pieces more likely), plus the stretch of road around it."""
    lengths = np.array([ln.length for ln in lines])
    line = lines[int(rng.choice(len(lines), p=lengths / lengths.sum()))]
    d = rng.uniform(0, line.length)
    p = line.interpolate(d)
    seg = substring(line, max(0.0, d - SAMPLE_SEGMENT_DEG), min(line.length, d + SAMPLE_SEGMENT_DEG))
    coords = [[round(x, 5), round(y, 5)] for x, y in seg.coords] if seg.length > 0 else []
    return round(p.x, 5), round(p.y, 5), coords


def build_sample(regions: gpd.GeoDataFrame, seed: int) -> tuple[Store, list[dict]]:
    rng = np.random.default_rng(seed)
    tz = ZoneInfo(config.TRAFFIC_TIMEZONE)
    step = config.TRAFFIC_POLL_MINUTES * 60
    now = int(datetime.now(timezone.utc).timestamp()) // step * step
    start = now - config.TRAFFIC_WINDOW_DAYS * 86400
    polls = np.arange(start, now + 1, step)
    roads = SAMPLE_ROADS
    road_lines = _load_sample_roads()
    road_w = np.array([5, 3, 2, 2, 3, 2, 1.5, 1.5, 1, 1.5]); road_w /= road_w.sum()

    def rate(dt: datetime) -> float:  # incidents per hour across the GTA
        h, wd = dt.hour, dt.weekday()
        if wd < 5:
            return 0.4 + 3.2 * np.exp(-((h - 8) ** 2) / 2) + 3.8 * np.exp(-((h - 17) ** 2) / 3) + 0.8 * (10 <= h <= 15)
        return 0.4 + 1.6 * np.exp(-((h - 14) ** 2) / 8)

    specs = []  # (meta, [(start_ts, end_ts), ...])
    # Incidents: Poisson arrivals shaped by rush hours, 20-150 min each.
    for hour_ts in range(start, now, 3600):
        for _ in range(rng.poisson(rate(datetime.fromtimestamp(hour_ts, tz)))):
            t0 = hour_ts + int(rng.uniform(0, 3600))
            dur = int(np.clip(rng.lognormal(np.log(55 * 60), 0.5), 20 * 60, 150 * 60))
            sub = rng.choice(["Collision", "Collision", "Disabled vehicle", "Debris on road", "Police activity"])
            specs.append(({"cat": "incidents", "subtype": str(sub), "closure": False,
                           "severity": str(rng.choice(["Minor", "Minor", "Moderate", "Major"]))}, [(t0, t0 + dur)]))
    # Construction: long-running; half are overnight-only lane closures.
    for _ in range(38):
        a = start - int(rng.uniform(0, 60)) * 86400
        b = a + int(rng.uniform(20, 160)) * 86400
        nightly = rng.random() < 0.5
        meta = {"cat": "construction", "subtype": "Overnight lane closure" if nightly else "Roadwork",
                "closure": False, "severity": "Minor"}
        if nightly:
            spans = []
            for d in range(int((min(b, now) - max(a, start)) // 86400) + 1):
                day = datetime.fromtimestamp(max(a, start) + d * 86400, tz).replace(hour=22, minute=0, second=0)
                if day.weekday() in (6, 0, 1, 2, 3):  # Sunday-Thursday nights
                    spans.append((int(day.timestamp()), int((day + timedelta(hours=7)).timestamp())))
            specs.append((meta, spans))
        else:
            specs.append((meta, [(a, b)]))
    # Closures: weekend full closures (Fri 23:00 - Mon 05:00) plus short emergency closures.
    for _ in range(9):
        fri = datetime.fromtimestamp(start + int(rng.uniform(0, config.TRAFFIC_WINDOW_DAYS - 3)) * 86400, tz)
        fri = (fri + timedelta(days=(4 - fri.weekday()) % 7)).replace(hour=23, minute=0, second=0)
        specs.append(({"cat": "closures", "subtype": "Weekend full closure", "closure": True, "severity": "Major"},
                      [(int(fri.timestamp()), int((fri + timedelta(hours=54)).timestamp()))]))
    for hour_ts in range(start, now, 3600):
        if rng.random() < 0.06 * rate(datetime.fromtimestamp(hour_ts, tz)) / 2:
            t0 = hour_ts + int(rng.uniform(0, 3600))
            specs.append(({"cat": "closures", "subtype": "Emergency closure", "closure": True, "severity": "Major"},
                          [(t0, t0 + int(rng.uniform(1, 4) * 3600))]))

    # Place every event on a road, tag regions, snap intervals to the poll grid.
    placed = []
    for meta, spans in specs:
        road = str(rng.choice(roads, p=road_w))
        lon, lat, seg = _point_on(road_lines[road], rng)
        placed.append((meta, spans, road, lon, lat, seg))
    rids = assign_regions([(p[3], p[4]) for p in placed], regions)

    store, live = Store(Path(".")), []
    for i, ((meta, spans, road, lon, lat, seg), rid) in enumerate(zip(placed, rids)):
        if rid is None:
            continue
        eid = f"S{i:05d}"
        direction = "Both Directions" if meta["closure"] and rng.random() < 0.3 else str(rng.choice(SAMPLE_DIRS[:4]))
        ivs = []
        for a, b in spans:
            i0, i1 = np.searchsorted(polls, a, "left"), np.searchsorted(polls, b, "right")
            if i1 > i0:
                ivs.append([int(polls[i0]), int(polls[i1 - 1])])
        if not ivs:
            continue
        store.events[eid] = {**meta, "road": road, "dir": direction, "region_id": rid, "intervals": ivs}
        if ivs[-1][1] == now:  # active at the latest poll -> part of the live snapshot
            live.append({
                "id": eid, **meta, "road": road, "dir": direction, "region_id": rid,
                "desc": f"{meta['subtype']} on {road} {direction.lower()}.",
                "lanes": "All lanes closed" if meta["closure"] else str(rng.choice(["Right lane", "Left lane", "Two right lanes", "Shoulder"])) + " closed",
                "lat": round(lat, 5), "lon": round(lon, 5),
                "start": spans[-1][0], "updated": now,
                "line": seg if meta["cat"] != "incidents" and len(seg) >= 2 else None,
            })
    store.polls = [int(p) for p in polls]
    log.info("sample: %d events over %d polls, %d active now", len(store.events), len(store.polls), len(live))
    return store, live


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #
def write_outputs(out: Path, mode: str, live: list[dict], patterns: dict, fetched: int) -> None:
    out.mkdir(parents=True, exist_ok=True)
    stamp = datetime.fromtimestamp(fetched, timezone.utc).isoformat(timespec="seconds")
    counts = {c: sum(1 for e in live if e["cat"] == c) for c in CATS}
    attribution = "Ontario 511 (511on.ca), Open Government Licence - Ontario. Provided as is, without warranty."
    (out / "traffic_live.json").write_text(json.dumps(
        {"fetched_at": stamp, "mode": mode, "source": attribution, "counts": counts, "events": live},
        separators=(",", ":")), encoding="utf-8")
    (out / "traffic_patterns.json").write_text(json.dumps(
        {"generated_at": stamp, "mode": mode, "source": attribution, **patterns},
        separators=(",", ":")), encoding="utf-8")
    for f in ("traffic_live.json", "traffic_patterns.json"):
        size = (out / f).stat().st_size
        if size > config.MAX_ASSET_BYTES:
            raise SystemExit(f"{f} is {size / 1e6:.1f} MB, over the {config.MAX_ASSET_BYTES / 1e6:.0f} MB budget")
        log.info("wrote %s (%.0f KB)", f, size / 1024)


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)-7s %(name)s: %(message)s")
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--sample", action="store_true", help="synthetic history instead of calling 511")
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--store", type=Path, default=config.TRAFFIC_STORE_DIR, help="history directory")
    p.add_argument("--out", type=Path, default=config.GOLD_DIR, help="where to write traffic_*.json")
    p.add_argument("--regions", type=Path, default=config.GOLD_DIR / "regions.topojson")
    args = p.parse_args(argv)

    regions = load_regions(args.regions)
    region_ids = sorted(regions["region_id"])

    if args.sample:
        # Regenerated from the seed every run, and never saved: writing it into the store
        # would mix synthetic history into the real 511 history the next live poll extends.
        store, live = build_sample(regions, args.seed)
        mode, fetched = "sample", store.polls[-1]
    else:
        key = read_key()
        if not key:
            log.error("no Ontario 511 key: set the %s environment variable, or put %s=... in a .env file "
                      "in the repo root (gitignored)", config.ONTARIO_511_KEY_ENV, config.ONTARIO_511_KEY_ENV)
            return 2
        store = Store(args.store).load()
        try:
            live = normalize_events(fetch_events(key), regions)
        except RuntimeError as exc:
            log.error("511 request failed: %s", exc)
            return 1
        fetched = int(datetime.now(timezone.utc).timestamp())
        store.record(fetched, live)
        store.prune(fetched)
        store.save()
        mode = "live"

    write_outputs(args.out, mode, live, aggregate(store, region_ids), fetched)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

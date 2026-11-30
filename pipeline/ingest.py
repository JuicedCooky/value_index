"""
BRONZE layer: fetch raw public datasets into ``data/raw/`` (gitignored).

Two modes:

  python pipeline/ingest.py --sample   # synthetic GTA data, no network needed
  python pipeline/ingest.py            # live: StatCan 2021 Census + OpenStreetMap

Ingest never cleans or reshapes anything - it only downloads (or generates)
files and writes ``data/raw/manifest.json`` describing what it produced, so
``transform.py`` knows which reader to use. Downloads are cached; pass
``--force`` to re-download.
"""
from __future__ import annotations

import argparse
import json
import logging
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import requests

sys.path.insert(0, str(Path(__file__).resolve().parent))
import config  # noqa: E402

log = logging.getLogger("ingest")

# Approximate GTA bounding box (lon/lat) used for the OSM query and sample data.
GTA_BBOX = (-80.25, 43.25, -78.45, 44.50)  # west, south, east, north


# --------------------------------------------------------------------------- #
# HTTP helpers
# --------------------------------------------------------------------------- #
def _session() -> requests.Session:
    s = requests.Session()
    s.headers["User-Agent"] = config.HTTP_USER_AGENT
    return s


def download(url: str, dest: Path, force: bool = False, retries: int = 3, **kwargs) -> Path:
    """Stream ``url`` to ``dest`` with retries. Skips if the file exists."""
    if dest.exists() and dest.stat().st_size > 0 and not force:
        log.info("cached  %s (%.1f MB)", dest.name, dest.stat().st_size / 1e6)
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    method = kwargs.pop("method", "GET")
    for attempt in range(1, retries + 1):
        try:
            log.info("fetch   %s (attempt %d)", url, attempt)
            with _session().request(method, url, stream=True, timeout=(30, 600), **kwargs) as r:
                r.raise_for_status()
                with open(tmp, "wb") as fh:
                    for chunk in r.iter_content(chunk_size=1 << 20):
                        fh.write(chunk)
            tmp.replace(dest)
            log.info("saved   %s (%.1f MB)", dest.name, dest.stat().st_size / 1e6)
            return dest
        except requests.RequestException as exc:
            log.warning("download failed: %s", exc)
            if attempt == retries:
                raise
            time.sleep(5 * attempt)
    return dest  # unreachable


# --------------------------------------------------------------------------- #
# Live sources
# --------------------------------------------------------------------------- #
def ingest_live(args: argparse.Namespace) -> dict:
    raw = config.RAW_DIR
    boundary = download(args.boundary_url, raw / "statcan_csd_boundaries_2021.zip", args.force)

    if args.profile_file:
        profile = Path(args.profile_file).resolve()
        if not profile.exists():
            raise FileNotFoundError(profile)
        log.info("using local Census Profile file %s", profile)
    else:
        profile = download(args.profile_url, raw / "statcan_census_profile_csd_2021.zip", args.force)

    manual_green = config.MANUAL_DIR / "green_space.csv"
    parks = None
    if manual_green.exists():
        log.info("green space: using curated %s", manual_green.relative_to(config.ROOT))
    elif args.skip_osm:
        log.warning("green space: --skip-osm and no manual CSV; livability will be neutral (50)")
    else:
        parks = fetch_osm_parks(raw / "osm_green_space.json", args.force)

    return {
        "mode": "live",
        "boundaries": {"path": str(boundary), "format": "statcan_shapefile_zip",
                       "source": args.boundary_url},
        "profile": {"path": str(profile), "format": "statcan_profile_csv",
                    "source": args.profile_url if not args.profile_file else "local file"},
        "green_space": (
            {"path": str(manual_green), "format": "manual_csv", "source": "pipeline/manual/green_space.csv"}
            if manual_green.exists() else
            {"path": str(parks), "format": "overpass_json", "source": config.OVERPASS_URL}
            if parks else None
        ),
    }


def fetch_osm_parks(dest: Path, force: bool) -> Path:
    """Download park / nature polygons for the GTA from the Overpass API."""
    w, s, e, n = GTA_BBOX
    bbox = f"{s},{w},{n},{e}"
    query = f"""
    [out:json][timeout:600][maxsize:1073741824];
    (
      way["leisure"~"^(park|nature_reserve|garden|golf_course)$"]({bbox});
      way["landuse"~"^(forest|recreation_ground|meadow)$"]({bbox});
      way["natural"~"^(wood)$"]({bbox});
      relation["leisure"~"^(park|nature_reserve)$"]["type"="multipolygon"]({bbox});
      relation["landuse"="forest"]["type"="multipolygon"]({bbox});
    );
    out geom qt;
    """
    return download(config.OVERPASS_URL, dest, force, method="POST", data={"data": query})


# --------------------------------------------------------------------------- #
# Sample data generator
# --------------------------------------------------------------------------- #
# GTA census subdivisions with approximate centroids (lon, lat). Boundaries in
# sample mode are Voronoi cells around these points clipped to a rough land
# outline, so the map *looks* like the GTA without downloading anything.
SAMPLE_PLACES = [
    ("3520005", "Toronto", -79.39, 43.71, 2_794_356),
    ("3521005", "Mississauga", -79.65, 43.59, 717_961),
    ("3521010", "Brampton", -79.76, 43.73, 656_480),
    ("3521024", "Caledon", -79.87, 43.87, 76_581),
    ("3524001", "Oakville", -79.71, 43.46, 213_759),
    ("3524002", "Burlington", -79.82, 43.36, 186_948),
    ("3524009", "Milton", -79.90, 43.51, 132_979),
    ("3524015", "Halton Hills", -79.95, 43.63, 62_951),
    ("3518001", "Pickering", -79.11, 43.86, 99_186),
    ("3518005", "Ajax", -79.03, 43.86, 126_666),
    ("3518009", "Whitby", -78.94, 43.90, 138_501),
    ("3518013", "Oshawa", -78.86, 43.92, 175_383),
    ("3518017", "Clarington", -78.68, 43.95, 101_427),
    ("3518020", "Scugog", -78.90, 44.10, 21_581),
    ("3518029", "Uxbridge", -79.12, 44.10, 21_556),
    ("3518039", "Brock", -79.08, 44.36, 12_567),
    ("3519028", "Vaughan", -79.53, 43.83, 323_103),
    ("3519036", "Markham", -79.30, 43.88, 338_503),
    ("3519038", "Richmond Hill", -79.43, 43.89, 202_022),
    ("3519044", "Whitchurch-Stouffville", -79.25, 44.00, 49_864),
    ("3519046", "Aurora", -79.46, 44.00, 62_057),
    ("3519048", "Newmarket", -79.46, 44.06, 87_942),
    ("3519049", "King", -79.62, 43.97, 27_333),
    ("3519054", "East Gwillimbury", -79.42, 44.13, 34_637),
    ("3519070", "Georgina", -79.40, 44.29, 47_642),
]

# Rough GTA land outline (lon, lat): Lake Ontario shoreline to the south,
# straight edges elsewhere. Good enough for a demo map.
SAMPLE_OUTLINE = [
    (-79.98, 43.27), (-79.80, 43.31), (-79.69, 43.42), (-79.59, 43.53),
    (-79.48, 43.60), (-79.38, 43.63), (-79.28, 43.67), (-79.17, 43.75),
    (-79.08, 43.81), (-78.98, 43.83), (-78.89, 43.86), (-78.75, 43.88),
    (-78.60, 43.89), (-78.50, 43.90), (-78.50, 44.40), (-79.20, 44.46),
    (-79.45, 44.37), (-79.68, 44.30), (-79.80, 44.05), (-80.05, 43.80),
    (-80.15, 43.55), (-80.05, 43.35),
]


def ingest_sample(seed: int) -> dict:
    """Generate synthetic but plausible boundaries + census-like metrics."""
    import geopandas as gpd
    from shapely.geometry import MultiPoint, Point, Polygon
    from shapely.ops import voronoi_diagram

    rng = np.random.default_rng(seed)
    raw = config.RAW_DIR
    raw.mkdir(parents=True, exist_ok=True)

    # --- geometry: Voronoi cells clipped to the outline --------------------- #
    outline = Polygon(SAMPLE_OUTLINE)
    pts = MultiPoint([(lon, lat) for _, _, lon, lat, _ in SAMPLE_PLACES])
    cells = voronoi_diagram(pts, envelope=outline.buffer(1.0))
    geoms = []
    for _, _, lon, lat, _ in SAMPLE_PLACES:
        p = Point(lon, lat)
        cell = next(c for c in cells.geoms if c.contains(p))
        # Densify edges a little so topojson simplification has work to do.
        geoms.append(cell.intersection(outline).segmentize(0.01))
    regions = gpd.GeoDataFrame(
        {"CSDUID": [p[0] for p in SAMPLE_PLACES], "CSDNAME": [p[1] for p in SAMPLE_PLACES]},
        geometry=geoms, crs="EPSG:4326",
    )
    boundary_path = raw / "sample_regions.geojson"
    regions.to_file(boundary_path, driver="GeoJSON")

    # --- metrics: driven by distance from downtown Toronto + noise ---------- #
    core = np.array([-79.38, 43.65])
    rows = []
    for csduid, name, lon, lat, pop in SAMPLE_PLACES:
        d = float(np.hypot(*(np.array([lon, lat]) - core)))  # ~0 .. 0.9 degrees
        rural = min(1.0, d / 0.8)
        income = 72_000 + 55_000 * np.sin(min(d, 0.6) / 0.6 * np.pi / 2) - 18_000 * rural ** 3
        income *= rng.normal(1.0, 0.08)
        owner = 2_250 - 500 * rural + rng.normal(0, 140)
        renter = 1_750 - 380 * rural + rng.normal(0, 110)
        workers = int(pop * rng.uniform(0.42, 0.50))
        share_60 = np.clip(0.06 + 0.17 * np.sin(rural * np.pi * 0.85) + rng.normal(0, 0.02), 0.02, 0.35)
        green = np.clip(8 + 38 * rural ** 1.3 + rng.normal(0, 4), 1, 80)
        rows.append({
            "CSDUID": csduid, "CSDNAME": name, "population": pop,
            "median_household_after_tax_income": round(income, -2),
            "shelter_owner": round(owner), "shelter_renter": round(renter),
            "commute_total": workers, "commute_60plus": int(workers * share_60),
            "green_space_pct": round(float(green), 1),
        })
    metrics_path = raw / "sample_metrics.csv"
    pd.DataFrame(rows).to_csv(metrics_path, index=False)
    log.info("generated %d synthetic regions -> %s, %s", len(rows), boundary_path.name, metrics_path.name)

    return {
        "mode": "sample",
        "seed": seed,
        "boundaries": {"path": str(boundary_path), "format": "geojson", "source": "synthetic (Voronoi)"},
        "profile": {"path": str(metrics_path), "format": "sample_csv", "source": "synthetic"},
        "green_space": {"path": str(metrics_path), "format": "sample_csv", "source": "synthetic"},
    }


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--sample", action="store_true", help="generate synthetic data instead of downloading")
    p.add_argument("--seed", type=int, default=42, help="random seed for --sample")
    p.add_argument("--force", action="store_true", help="re-download even if cached")
    p.add_argument("--boundary-url", default=config.STATCAN_CSD_BOUNDARY_URL)
    p.add_argument("--profile-url", default=config.STATCAN_PROFILE_CSD_URL)
    p.add_argument("--profile-file", help="use an already-downloaded Census Profile CSV or ZIP")
    p.add_argument("--skip-osm", action="store_true", help="do not query OpenStreetMap for parks")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)-7s %(name)s: %(message)s")
    args = parse_args(argv)
    manifest = ingest_sample(args.seed) if args.sample else ingest_live(args)
    manifest["ingested_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    config.MANIFEST.parent.mkdir(parents=True, exist_ok=True)
    config.MANIFEST.write_text(json.dumps(manifest, indent=2))
    log.info("manifest written -> %s", config.MANIFEST.relative_to(config.ROOT))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

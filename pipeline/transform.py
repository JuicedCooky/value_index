"""
SILVER + GOLD layers: clean, join, validate, normalise and publish.

  python pipeline/transform.py [--allow-drop]

Reads ``data/raw/manifest.json`` (written by ingest.py), then:

  1. loads boundaries + tabular metrics with the reader the manifest names
  2. derives indicators (shelter-cost-to-income %, % commuting 60+ min, green %)
  3. SILVER: validates the joined table + geometry, writes data/silver/*.parquet
  4. scales each indicator to a 0-100 sub-score (inverse metrics flipped)
  5. GOLD: validates again and writes size-budgeted assets to public/data/:
       regions.topojson   simplified boundaries (id + name only)
       metrics.parquet    one row per region: raw values + sub-scores
       metrics.json       same table, compact columnar JSON (browser fallback)
       meta.json          indicator definitions, scaling bounds, provenance
"""
from __future__ import annotations

import argparse
import io
import json
import logging
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import topojson as tp
from shapely.geometry import LineString, Polygon
from shapely.ops import polygonize, unary_union
from shapely.validation import make_valid

sys.path.insert(0, str(Path(__file__).resolve().parent))
import config  # noqa: E402
from schemas import SchemaError, validate_asset_sizes, validate_gold, validate_silver  # noqa: E402

log = logging.getLogger("transform")

EQUAL_AREA_CRS = "EPSG:3347"  # Statistics Canada Lambert - area calculations
RAW_COLUMNS = [
    "population",
    "median_household_after_tax_income",
    "median_monthly_shelter_cost",
    "shelter_cost_to_income_pct",
    "pct_commute_60plus",
    "green_space_pct",
]


def _norm(text: str) -> str:
    """Collapse whitespace so ' Median  income ' == 'Median income'."""
    return " ".join(str(text).split())


def _in_gta(codes: pd.Series) -> pd.Series:
    return codes.str.len().eq(7) & codes.str[:4].isin(config.GTA_CENSUS_DIVISIONS)


# --------------------------------------------------------------------------- #
# Readers: bronze -> tidy frames
# --------------------------------------------------------------------------- #
def load_boundaries(spec: dict) -> gpd.GeoDataFrame:
    path = Path(spec["path"])
    src = f"zip://{path}" if path.suffix == ".zip" else str(path)
    log.info("reading boundaries %s", path.name)
    gdf = gpd.read_file(src)
    gdf = gdf.rename(columns={"CSDUID": "region_id", "CSDNAME": "name"})
    gdf["region_id"] = gdf["region_id"].astype(str).str.strip()
    gdf = gdf[_in_gta(gdf["region_id"])]
    # Multi-row CSDs (islands) -> one MultiPolygon per region.
    gdf = gdf.dissolve(by="region_id", as_index=False, aggfunc={"name": "first"})
    gdf = gdf.to_crs(4326)
    gdf["geometry"] = gdf.geometry.apply(lambda g: make_valid(g) if g is not None and not g.is_valid else g)
    # make_valid can emit GeometryCollections; keep only polygonal parts.
    gdf["geometry"] = gdf.geometry.apply(_polygonal)
    log.info("  %d GTA regions", len(gdf))
    return gdf[["region_id", "name", "geometry"]]


def _polygonal(g):
    if g is None or g.geom_type in ("Polygon", "MultiPolygon"):
        return g
    parts = [p for p in getattr(g, "geoms", []) if p.geom_type in ("Polygon", "MultiPolygon")]
    return unary_union(parts) if parts else None


def load_sample_metrics(spec: dict) -> pd.DataFrame:
    df = pd.read_csv(spec["path"], dtype={"CSDUID": str})
    return df.rename(columns={"CSDUID": "region_id", "CSDNAME": "name"})


def _open_profile_csv(path: Path) -> io.TextIOBase:
    """Return a text stream for the Census Profile data CSV (plain or zipped)."""
    if path.suffix.lower() == ".csv":
        return open(path, encoding="latin-1", newline="")
    zf = zipfile.ZipFile(path)
    csvs = [i for i in zf.infolist() if i.filename.lower().endswith(".csv")]
    data = [i for i in csvs if "data" in i.filename.lower()] or csvs
    if not data:
        raise FileNotFoundError(f"no CSV inside {path}")
    member = max(data, key=lambda i: i.file_size)
    log.info("  reading %s from zip (%.0f MB uncompressed)", member.filename, member.file_size / 1e6)
    return io.TextIOWrapper(zf.open(member), encoding="latin-1", newline="")


def parse_profile(spec: dict) -> pd.DataFrame:
    """
    Turn the long-format 2021 Census Profile CSV into one wide row per GTA CSD.

    The file has ~2,600 characteristic rows per geography and is far too big to
    load whole, so it is streamed in chunks and filtered to GTA CSDs first.
    """
    path = Path(spec["path"])
    log.info("parsing Census Profile %s", path.name)
    wanted = {"DGUID", "ALT_GEO_CODE", "GEO_NAME", "CHARACTERISTIC_ID", "CHARACTERISTIC_NAME", "C1_COUNT_TOTAL"}
    parts = []
    with _open_profile_csv(path) as fh:
        reader = pd.read_csv(fh, usecols=lambda c: c in wanted, dtype=str, chunksize=250_000)
        for chunk in reader:
            code = chunk["ALT_GEO_CODE"] if "ALT_GEO_CODE" in chunk else chunk["DGUID"].str[-7:]
            parts.append(chunk[_in_gta(code.fillna("").str.strip())].assign(region_id=code.str.strip()))
    long = pd.concat(parts, ignore_index=True)
    if long.empty:
        raise SchemaError("profile", ["no GTA census subdivisions found in the Census Profile file"])
    long["name_norm"] = long["CHARACTERISTIC_NAME"].map(_norm)
    long["value"] = pd.to_numeric(long["C1_COUNT_TOTAL"], errors="coerce")  # 'x', '..' -> NaN
    long["cid"] = pd.to_numeric(long["CHARACTERISTIC_ID"], errors="coerce")

    ch = {k: _norm(v) for k, v in config.PROFILE_CHARACTERISTICS.items()}
    rows = []
    for rid, g in long.sort_values("cid").groupby("region_id", sort=False):
        first = lambda label: g.loc[g["name_norm"] == label, "value"].head(1)  # noqa: E731
        total = g[g["name_norm"].str.startswith(ch["commute_total_prefix"])].head(1)
        sixty = g[(g["cid"] > total["cid"].iloc[0]) & (g["name_norm"] == ch["commute_60plus"])].head(1) \
            if not total.empty else total
        val = lambda s: float(s.iloc[0]) if len(s) else np.nan  # noqa: E731
        rows.append({
            "region_id": rid,
            "name": g["GEO_NAME"].iloc[0],
            "population": val(first(ch["population"])),
            "median_household_after_tax_income": val(first(ch["median_household_after_tax_income"])),
            "shelter_owner": val(first(ch["shelter_owner"])),
            "shelter_renter": val(first(ch["shelter_renter"])),
            "commute_total": val(total["value"]),
            "commute_60plus": val(sixty["value"]),
        })
    df = pd.DataFrame(rows)
    log.info("  %d GTA regions in profile", len(df))
    return df


def load_green_space(spec: dict | None, regions: gpd.GeoDataFrame) -> pd.Series | None:
    """Return % of each region's land area covered by green space, indexed by region_id."""
    if spec is None:
        return None
    if spec["format"] == "sample_csv":
        return None  # already a column in the sample metrics
    if spec["format"] == "manual_csv":
        df = pd.read_csv(spec["path"], dtype={"region_id": str})
        return df.set_index("region_id")["green_space_pct"]
    if spec["format"] == "overpass_json":
        return _green_from_overpass(Path(spec["path"]), regions)
    raise ValueError(f"unknown green space format {spec['format']}")


def _green_from_overpass(path: Path, regions: gpd.GeoDataFrame) -> pd.Series:
    log.info("computing green-space share from %s", path.name)
    elements = json.loads(path.read_text(encoding="utf-8")).get("elements", [])
    polys = []
    for el in elements:
        if el["type"] == "way" and len(el.get("geometry", [])) >= 4:
            ring = [(p["lon"], p["lat"]) for p in el["geometry"]]
            if ring[0] == ring[-1]:
                polys.append(Polygon(ring))
        elif el["type"] == "relation":
            lines = {"outer": [], "inner": []}
            for m in el.get("members", []):
                if m.get("type") == "way" and m.get("role") in lines and len(m.get("geometry", [])) >= 2:
                    lines[m["role"]].append(LineString([(p["lon"], p["lat"]) for p in m["geometry"]]))
            outer = unary_union(list(polygonize(lines["outer"])))
            inner = unary_union(list(polygonize(lines["inner"])))
            if not outer.is_empty:
                polys.append(outer.difference(inner))
    if not polys:
        raise SchemaError("green_space", ["Overpass response contained no polygons"])
    parks = gpd.GeoDataFrame(geometry=[make_valid(p) for p in polys], crs=4326).to_crs(EQUAL_AREA_CRS)
    parks = parks[parks.geometry.area > 0]
    areas = regions.to_crs(EQUAL_AREA_CRS)
    out = {}
    for rid, geom in zip(areas["region_id"], areas.geometry):
        hits = parks.iloc[parks.sindex.query(geom, predicate="intersects")]
        green = unary_union(list(hits.geometry)).intersection(geom).area if len(hits) else 0.0
        out[rid] = 100.0 * green / geom.area
    log.info("  green space computed for %d regions from %d polygons", len(out), len(parks))
    return pd.Series(out, name="green_space_pct")


# --------------------------------------------------------------------------- #
# Derivation, scaling
# --------------------------------------------------------------------------- #
def derive_indicators(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    # Owner and renter medians averaged (whichever are reported).
    df["median_monthly_shelter_cost"] = df[["shelter_owner", "shelter_renter"]].mean(axis=1, skipna=True)
    df["shelter_cost_to_income_pct"] = (
        df["median_monthly_shelter_cost"] * 12 / df["median_household_after_tax_income"] * 100
    )
    df["pct_commute_60plus"] = df["commute_60plus"] / df["commute_total"] * 100
    df["population"] = df["population"].round().astype("Int64")
    return df[["region_id", "name", *RAW_COLUMNS]]


def scale_0_100(x: pd.Series, higher_is_better: bool) -> tuple[pd.Series, dict]:
    """
    Winsorised min-max scaling to 0-100.

    Values are clipped to the [p5, p95] range (if there are enough regions),
    then mapped linearly so the best region scores 100 and the worst 0. For
    inverse metrics (lower is better) the scale is flipped. A constant column
    scores 50 everywhere so it neither helps nor hurts any region.
    """
    x = x.astype(float)
    if len(x) >= config.WINSOR_MIN_REGIONS:
        lo, hi = np.nanpercentile(x, [config.WINSOR_LOWER_PCT, config.WINSOR_UPPER_PCT])
        method = f"winsorized min-max (p{config.WINSOR_LOWER_PCT}-p{config.WINSOR_UPPER_PCT})"
    else:
        lo, hi = float(x.min()), float(x.max())
        method = "min-max"
    if hi - lo < 1e-12:
        return pd.Series(50.0, index=x.index), {"lo": lo, "hi": hi, "method": "constant -> 50"}
    s = (x.clip(lo, hi) - lo) / (hi - lo) * 100
    if not higher_is_better:
        s = 100 - s
    return s, {"lo": round(float(lo), 4), "hi": round(float(hi), 4), "method": method}


def build_gold(silver: pd.DataFrame) -> tuple[pd.DataFrame, list[dict]]:
    gold = silver.copy()
    indicator_meta = []
    for ind in config.INDICATORS:
        gold[ind.key], bounds = scale_0_100(gold[ind.source_column], ind.higher_is_better)
        indicator_meta.append({
            "key": ind.key, "label": ind.label, "source_column": ind.source_column,
            "higher_is_better": ind.higher_is_better, "unit": ind.unit, "scaling": bounds,
        })
    keys = [i.key for i in config.INDICATORS]
    gold["default_score"] = gold[keys].mean(axis=1)  # equal weights
    gold["default_rank"] = gold["default_score"].rank(ascending=False, method="min").astype(int)
    gold = gold.sort_values("default_rank").reset_index(drop=True)
    float_cols = [c for c in gold.columns if gold[c].dtype.kind == "f"]
    gold[float_cols] = gold[float_cols].round(2)
    return gold, indicator_meta


# --------------------------------------------------------------------------- #
# Writers
# --------------------------------------------------------------------------- #
def write_topojson(regions: gpd.GeoDataFrame, dest: Path) -> dict:
    """Simplify with shared-arc topology so neighbours never gap or overlap."""
    gdf = regions[["region_id", "name", "geometry"]]
    text, used = None, None
    for tol in config.SIMPLIFY_TOLERANCES_DEG:
        topo = tp.Topology(gdf, object_name="regions", prequantize=config.QUANTIZATION,
                           toposimplify=tol, prevent_oversimplify=True)
        text, used = topo.to_json(), tol
        if len(text.encode()) <= config.TARGET_TOPOJSON_BYTES:
            break
    dest.write_text(text, encoding="utf-8")
    log.info("wrote %s (%.0f KB, tolerance %.4f deg)", dest.name, dest.stat().st_size / 1024, used)
    return {"simplify_tolerance_deg": used, "quantization": config.QUANTIZATION}


def write_tables(gold: pd.DataFrame, out: Path) -> None:
    table = pa.Table.from_pandas(gold.astype({"population": "int32", "default_rank": "int32"}),
                                 preserve_index=False)
    # Snappy is readable by every browser Parquet reader (incl. hyparquet).
    pq.write_table(table, out / "metrics.parquet", compression="snappy")
    compact = {"columns": list(gold.columns),
               "rows": json.loads(gold.to_json(orient="values"))}
    (out / "metrics.json").write_text(json.dumps(compact, separators=(",", ":")), encoding="utf-8")
    log.info("wrote metrics.parquet (%.0f KB), metrics.json (%.0f KB)",
             (out / "metrics.parquet").stat().st_size / 1024, (out / "metrics.json").stat().st_size / 1024)


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #
def run(allow_drop: bool) -> None:
    if not config.MANIFEST.exists():
        raise SystemExit("data/raw/manifest.json not found - run `python pipeline/ingest.py --sample` first")
    manifest = json.loads(config.MANIFEST.read_text())
    log.info("mode=%s ingested_at=%s", manifest["mode"], manifest.get("ingested_at"))

    # ---- bronze -> tidy ---------------------------------------------------- #
    regions = load_boundaries(manifest["boundaries"])
    fmt = manifest["profile"]["format"]
    metrics = load_sample_metrics(manifest["profile"]) if fmt == "sample_csv" else parse_profile(manifest["profile"])
    metrics["region_id"] = metrics["region_id"].astype(str).str.strip()

    green = load_green_space(manifest.get("green_space"), regions)
    warnings: list[str] = []
    if green is not None:
        metrics["green_space_pct"] = metrics["region_id"].map(green)
    elif "green_space_pct" not in metrics:
        warnings.append("no green-space source: livability is a constant placeholder (every region scores 50)")
        metrics["green_space_pct"] = np.nan
    if metrics["green_space_pct"].isna().all():
        metrics["green_space_pct"] = 10.0  # neutral constant -> scores 50 everywhere

    # Prefer the boundary file's name (clean English) over the profile's.
    metrics = metrics.drop(columns="name").merge(regions[["region_id", "name"]], on="region_id", how="left")
    metrics["name"] = metrics["name"].fillna(metrics["region_id"])
    silver = derive_indicators(metrics)

    # ---- SILVER gate ------------------------------------------------------- #
    silver, regions, w = validate_silver(silver, regions, allow_drop=allow_drop)
    warnings += w
    for msg in warnings:
        log.warning(msg)
    config.SILVER_DIR.mkdir(parents=True, exist_ok=True)
    silver.to_parquet(config.SILVER_DIR / "metrics.parquet", index=False)
    regions.to_parquet(config.SILVER_DIR / "regions.parquet", index=False)

    # ---- GOLD -------------------------------------------------------------- #
    gold, indicator_meta = build_gold(silver)
    validate_gold(gold)

    out = config.GOLD_DIR
    out.mkdir(parents=True, exist_ok=True)
    topo_meta = write_topojson(regions, out / "regions.topojson")
    write_tables(gold, out)

    meta = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "mode": manifest["mode"],
        "region_count": int(len(gold)),
        "region_level": "Census Subdivision (CSD), Greater Toronto Area",
        "indicators": indicator_meta,
        "raw_columns": RAW_COLUMNS,
        "sources": {k: manifest[k]["source"] for k in ("boundaries", "profile", "green_space")
                    if manifest.get(k)},
        "geometry": topo_meta,
        "warnings": warnings,
    }
    (out / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    validate_asset_sizes([out / f for f in ("regions.topojson", "metrics.parquet", "metrics.json", "meta.json")],
                         config.MAX_ASSET_BYTES)
    log.info("published %d regions to %s", len(gold), out.relative_to(config.ROOT))


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)-7s %(name)s: %(message)s")
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--allow-drop", action="store_true",
                   help="drop invalid rows (e.g. StatCan-suppressed small reserves) instead of failing")
    args = p.parse_args(argv)
    try:
        run(args.allow_drop)
    except SchemaError as exc:
        log.error("%s", exc)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""One-off: fetch real GTA highway centrelines from OpenStreetMap for --sample traffic.

Sample events are placed on these lines so they sit on the actual road. The result is
committed (pipeline/sample_roads.geojson) so sample mode needs no network access.

    python pipeline/fetch_sample_roads.py

Road geometry © OpenStreetMap contributors, ODbL.
"""
from __future__ import annotations

import json
import re
import sys
import time
from pathlib import Path

import requests
from shapely.geometry import LineString, MultiLineString, mapping
from shapely.ops import linemerge

sys.path.insert(0, str(Path(__file__).resolve().parent))
import config  # noqa: E402

OUT = Path(__file__).resolve().parent / "sample_roads.geojson"
MIRRORS = ["https://overpass.kumi.systems/api/interpreter", "https://overpass.private.coffee/api/interpreter"]
SIMPLIFY_DEG = 0.0001  # ~10 m: keeps curves on the road at street zoom

BY_REF = {"401": "Highway 401", "QEW": "QEW", "400": "Highway 400", "404": "Highway 404",
          "427": "Highway 427", "407": "Highway 407 ETR", "410": "Highway 410", "403": "Highway 403"}
BY_NAME = {"Gardiner Expressway": "Gardiner Expressway", "Don Valley Parkway": "Don Valley Parkway"}


def road_for(tags: dict) -> str | None:
    if tags.get("name") in BY_NAME:
        return BY_NAME[tags["name"]]
    for ref in re.split(r"[;,]", tags.get("ref", "")):
        ref = ref.strip().removeprefix("ON ").removeprefix("Highway ").strip()
        if ref in BY_REF:
            return BY_REF[ref]
    return None


def main() -> None:
    w, s, e, n = config.GTA_BBOX
    bbox = f"{s},{w},{n},{e}"
    refs = "|".join(BY_REF)
    names = "|".join(BY_NAME)
    query = f"""[out:json][timeout:180];
(
  way["highway"~"^(motorway|trunk)$"]["ref"~"(^|[;, ])({refs})($|[;,])"]({bbox});
  way["highway"~"^(motorway|trunk)$"]["name"~"^({names})$"]({bbox});
);
out geom;"""
    data = None
    for url in [config.OVERPASS_URL, *MIRRORS] * 2:
        try:
            r = requests.post(url, data={"data": query},
                              headers={"User-Agent": config.HTTP_USER_AGENT}, timeout=240)
            r.raise_for_status()
            data = r.json()
            break
        except (requests.RequestException, ValueError) as exc:
            print(f"{url}: {exc}; trying next server")
            time.sleep(5)
    if data is None:
        sys.exit("all Overpass servers failed")
    parts: dict[str, list[LineString]] = {}
    for el in data.get("elements", []):
        road = road_for(el.get("tags", {}))
        geom = el.get("geometry") or []
        if road and len(geom) >= 2:
            parts.setdefault(road, []).append(LineString([(p["lon"], p["lat"]) for p in geom]))

    features = []
    for road, lines in sorted(parts.items()):
        merged = linemerge(MultiLineString(lines)).simplify(SIMPLIFY_DEG, preserve_topology=False)
        geoms = list(merged.geoms) if hasattr(merged, "geoms") else [merged]
        geoms = [g for g in geoms if g.length > 0.002]  # drop stubs shorter than ~200 m
        if not geoms:
            continue
        geom = MultiLineString(geoms)
        coords = mapping(geom)["coordinates"]
        coords = [[[round(x, 5), round(y, 5)] for x, y in line] for line in coords]
        features.append({"type": "Feature", "properties": {"road": road},
                         "geometry": {"type": "MultiLineString", "coordinates": coords}})
        print(f"{road}: {len(lines)} ways -> {len(geoms)} lines, {sum(len(c) for c in coords)} points")

    missing = set(BY_REF.values()) | set(BY_NAME.values())
    missing -= {f["properties"]["road"] for f in features}
    if missing:
        sys.exit(f"no OSM geometry for: {', '.join(sorted(missing))}")
    OUT.write_text(json.dumps({"type": "FeatureCollection", "features": features}, separators=(",", ":")),
                   encoding="utf-8")
    print(f"wrote {OUT} ({OUT.stat().st_size / 1024:.0f} KB)")


if __name__ == "__main__":
    main()

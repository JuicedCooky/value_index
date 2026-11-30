"""
Shared configuration for the data pipeline.

Everything that is "a decision" rather than "logic" lives here: paths, source
URLs, the study area, metric definitions and size budgets. Change values here
instead of editing ingest/transform.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

# --------------------------------------------------------------------------- #
# Paths (medallion layers)
# --------------------------------------------------------------------------- #
ROOT = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT / "data" / "raw"          # BRONZE: untouched downloads (gitignored)
SILVER_DIR = ROOT / "data" / "silver"    # SILVER: cleaned, typed, joined (gitignored)
GOLD_DIR = ROOT / "public" / "data"      # GOLD: published, size-budgeted artifacts
MANUAL_DIR = ROOT / "pipeline" / "manual"  # hand-curated inputs committed to git

MANIFEST = RAW_DIR / "manifest.json"     # written by ingest, read by transform


def read_secret(name: str) -> str:
    """
    A key from the environment (GitHub Actions secret in CI) or, for local
    testing, from a `.env` file in the repo root - gitignored, never committed:

        ONTARIO_511_KEY=...
        TOMTOM_API_KEY=...
    """
    import os

    value = os.environ.get(name, "").strip()
    env_file = ROOT / ".env"
    if not value and env_file.exists():
        # utf-8-sig: tolerate the byte-order mark Windows editors/PowerShell often add
        for line in env_file.read_text(encoding="utf-8-sig").splitlines():
            k, sep, v = line.strip().partition("=")
            if sep and k.strip() == name:
                value = v.strip().strip("'\"")
                break
    return value

# --------------------------------------------------------------------------- #
# Study area: Greater Toronto Area = 5 Census Divisions (Ontario)
# A CSDUID is PR(2) + CD(2) + CSD(3); the first four digits identify the CD.
# --------------------------------------------------------------------------- #
GTA_CENSUS_DIVISIONS = {
    "3518": "Durham",
    "3519": "York",
    "3520": "Toronto",
    "3521": "Peel",
    "3524": "Halton",
}

# Approximate GTA bounding box (lon/lat): west, south, east, north.
GTA_BBOX = (-80.25, 43.25, -78.45, 44.50)

# --------------------------------------------------------------------------- #
# Ontario 511 traffic events (pipeline/traffic.py)
# The API key is NEVER stored in the repo: it is read from this environment
# variable (a GitHub Actions secret in CI).
# --------------------------------------------------------------------------- #
ONTARIO_511_EVENTS_URL = "https://511on.ca/api/v2/get/event"
ONTARIO_511_KEY_ENV = "ONTARIO_511_KEY"
TRAFFIC_STORE_DIR = ROOT / "data" / "traffic"  # rolling history (gitignored locally;
                                               # the `traffic-data` branch in CI)
TRAFFIC_WINDOW_DAYS = 56                       # "recent" = the last 8 weeks
TRAFFIC_TIMEZONE = "America/Toronto"           # day/hour buckets use local time
TRAFFIC_POLL_MINUTES = 15                      # matches the workflow cron
TRAFFIC_TOP_ROADS = 15                         # roads listed per day/hour bucket
# 511 EventType -> dashboard category
TRAFFIC_CATEGORIES = ("incidents", "construction", "closures")
TRAFFIC_EVENT_TYPES = {
    "accidentsAndIncidents": "incidents",
    "roadwork": "construction",
    "closures": "closures",
}

# --------------------------------------------------------------------------- #
# Live sources (Statistics Canada, 2021 Census). Verify these URLs if a run
# fails: StatCan occasionally reorganises its download pages. Every URL can be
# overridden from the CLI (see `python pipeline/ingest.py --help`).
# --------------------------------------------------------------------------- #
STATCAN_CSD_BOUNDARY_URL = (
    "https://www12.statcan.gc.ca/census-recensement/2021/geo/sip-pis/"
    "boundary-limites/files-fichiers/lcsd000b21a_e.zip"
)
# 2021 Census Profile, comprehensive download for Census Subdivisions (CSV zip).
# The file is large (several hundred MB zipped). If the URL changes, find it on
# https://www12.statcan.gc.ca/census-recensement/2021/dp-pd/prof/details/download-telecharger.cfm
STATCAN_PROFILE_CSD_URL = (
    "https://www12.statcan.gc.ca/census-recensement/2021/dp-pd/prof/details/"
    "download-telecharger/comp/GetFile.cfm?Lang=E&FILETYPE=CSV&GEONO=005"
)
# Overpass API (OpenStreetMap) - used for park/green-space coverage in live mode.
OVERPASS_URL = "https://overpass-api.de/api/interpreter"
HTTP_USER_AGENT = "regional-livability-dashboard/1.0 (open-data pipeline)"

# Census Profile characteristic names (2021). Matching is whitespace-insensitive.
PROFILE_CHARACTERISTICS = {
    "population": "Population, 2021",
    "median_household_after_tax_income": "Median after-tax income of household in 2020 ($)",
    "shelter_owner": "Median monthly shelter costs for owned dwellings ($)",
    "shelter_renter": "Median monthly shelter costs for rented dwellings ($)",
    # Commute: the 60+ row is located as the first "60 minutes and over" that
    # follows the commuting-duration total row (see transform.parse_profile).
    "commute_total_prefix": "Total - Commuting duration",
    "commute_60plus": "60 minutes and over",
}


# --------------------------------------------------------------------------- #
# Metric definitions -> 0-100 sub-scores
# --------------------------------------------------------------------------- #
@dataclass(frozen=True)
class Indicator:
    key: str               # sub-score column name in the gold table
    label: str             # human label shown in the UI
    source_column: str     # raw column the score is computed from
    higher_is_better: bool  # False => inverse metric (score = 100 - normalized)
    unit: str


INDICATORS: tuple[Indicator, ...] = (
    Indicator("housing_score", "Housing Affordability",
              "shelter_cost_to_income_pct", higher_is_better=False, unit="%"),
    Indicator("wages_score", "Local Wages",
              "median_household_after_tax_income", higher_is_better=True, unit="CAD"),
    Indicator("commute_score", "Short Commute",
              "pct_commute_60plus", higher_is_better=False, unit="%"),
    Indicator("livability_score", "Parks & Livability",
              "green_space_pct", higher_is_better=True, unit="%"),
)

# Winsorize at these percentiles before min-max scaling so a single outlier
# (e.g. one very rich township) does not squash everyone else into 0-10.
WINSOR_LOWER_PCT = 5
WINSOR_UPPER_PCT = 95
WINSOR_MIN_REGIONS = 20  # below this, plain min-max is used

# --------------------------------------------------------------------------- #
# Publishing budgets
# --------------------------------------------------------------------------- #
MAX_ASSET_BYTES = 5 * 1024 * 1024        # hard limit per published file
TARGET_TOPOJSON_BYTES = 2 * 1024 * 1024  # simplification keeps going until under this
SIMPLIFY_TOLERANCES_DEG = (0.0002, 0.0005, 0.001, 0.002, 0.004, 0.008)
QUANTIZATION = 1e5

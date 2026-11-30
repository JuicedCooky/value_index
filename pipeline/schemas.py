"""
Schema validation for the pipeline.

Two gates protect what gets published:

* ``validate_silver``  - after cleaning/joining: every region has an ID, a name,
  plausible raw values and a valid polygon; IDs match 1:1 between the metric
  table and the boundary layer.
* ``validate_gold``    - before writing ``public/data``: every sub-score is a
  finite number in [0, 100] and nothing is null.

Row-level rules are expressed as Pydantic models so they read like a data
contract. Table-level rules (uniqueness, joins, geometry) are explicit checks.
Any violation raises ``SchemaError`` with a readable list of problems; the
pipeline never publishes partially-valid data unless ``--allow-drop`` is used.
"""
from __future__ import annotations

import math
from typing import Iterable

import geopandas as gpd
import pandas as pd
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

REGION_ID_PATTERN = r"^\d{7}$"  # StatCan CSDUID: 7 digits


class SchemaError(ValueError):
    """Raised when data fails validation. ``problems`` holds one line per issue."""

    def __init__(self, stage: str, problems: list[str]):
        self.problems = problems
        preview = "\n  - ".join(problems[:25])
        more = f"\n  ... and {len(problems) - 25} more" if len(problems) > 25 else ""
        super().__init__(f"[{stage}] {len(problems)} validation problem(s):\n  - {preview}{more}")


# --------------------------------------------------------------------------- #
# Row contracts
# --------------------------------------------------------------------------- #
class _Finite(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    @field_validator("*", mode="before")
    @classmethod
    def _reject_nan(cls, v):
        # pandas hands us NaN for missing numbers; Pydantic would accept NaN as a
        # float, so normalise it to None to make "required" fields actually fail.
        if isinstance(v, float) and math.isnan(v):
            return None
        return v


class SilverRow(_Finite):
    region_id: str = Field(pattern=REGION_ID_PATTERN)
    name: str = Field(min_length=1)
    population: int = Field(ge=0, le=10_000_000)
    median_household_after_tax_income: float = Field(gt=0, le=1_000_000)
    median_monthly_shelter_cost: float = Field(gt=0, le=20_000)
    shelter_cost_to_income_pct: float = Field(gt=0, le=200)
    pct_commute_60plus: float = Field(ge=0, le=100)
    green_space_pct: float = Field(ge=0, le=100)


class GoldRow(SilverRow):
    housing_score: float = Field(ge=0, le=100)
    wages_score: float = Field(ge=0, le=100)
    commute_score: float = Field(ge=0, le=100)
    livability_score: float = Field(ge=0, le=100)
    default_score: float = Field(ge=0, le=100)
    default_rank: int = Field(ge=1)


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #
def _validate_rows(df: pd.DataFrame, model: type[BaseModel]) -> tuple[list[int], list[str]]:
    """Validate each row; return (bad_row_indices, problem_messages)."""
    bad, problems = [], []
    for idx, record in zip(df.index, df.to_dict(orient="records")):
        try:
            model.model_validate(record)
        except ValidationError as exc:
            bad.append(idx)
            rid = record.get("region_id", "<missing id>")
            for err in exc.errors():
                field = ".".join(str(p) for p in err["loc"])
                problems.append(f"region {rid}: {field} -> {err['msg']} (got {err.get('input')!r})")
    return bad, problems


def _duplicates(values: Iterable) -> list:
    s = pd.Series(list(values))
    return sorted(s[s.duplicated()].unique().tolist())


# --------------------------------------------------------------------------- #
# Gates
# --------------------------------------------------------------------------- #
def validate_silver(
    metrics: pd.DataFrame,
    regions: gpd.GeoDataFrame,
    allow_drop: bool = False,
) -> tuple[pd.DataFrame, gpd.GeoDataFrame, list[str]]:
    """
    Validate the cleaned metric table and boundary layer together.

    Returns (metrics, regions, warnings). With ``allow_drop`` invalid rows are
    removed (and reported as warnings) instead of failing the run; structural
    problems (duplicate IDs, CRS, empty output) always fail.
    """
    fatal: list[str] = []
    warnings: list[str] = []

    # --- structural checks -------------------------------------------------- #
    if metrics["region_id"].isna().any():
        fatal.append(f"{int(metrics['region_id'].isna().sum())} metric row(s) have no region_id")
    if dup := _duplicates(metrics["region_id"].dropna()):
        fatal.append(f"duplicate region_id in metrics: {dup}")
    if dup := _duplicates(regions["region_id"].dropna()):
        fatal.append(f"duplicate region_id in boundaries: {dup}")
    if regions.crs is None or regions.crs.to_epsg() != 4326:
        fatal.append(f"boundaries must be EPSG:4326, got {regions.crs}")
    if fatal:
        raise SchemaError("silver", fatal)

    # --- malformed IDs are corruption, not a join mismatch ------------------ #
    problems: list[str] = []
    for frame, label in ((metrics, "metrics"), (regions, "boundaries")):
        bad_fmt = frame.loc[~frame["region_id"].astype(str).str.fullmatch(REGION_ID_PATTERN[1:-1]), "region_id"]
        problems.extend(f"{label}: malformed region_id {rid!r}" for rid in bad_fmt)

    # --- join completeness -------------------------------------------------- #
    m_ids, g_ids = set(metrics["region_id"]), set(regions["region_id"])
    if only_m := sorted(m_ids - g_ids):
        warnings.append(f"{len(only_m)} region(s) have metrics but no boundary: {only_m[:10]}")
    if only_g := sorted(g_ids - m_ids):
        warnings.append(f"{len(only_g)} region(s) have a boundary but no metrics: {only_g[:10]}")
    shared = m_ids & g_ids
    metrics = metrics[metrics["region_id"].isin(shared)]
    regions = regions[regions["region_id"].isin(shared)]

    # --- row contracts ------------------------------------------------------ #
    bad_rows, row_problems = _validate_rows(metrics, SilverRow)
    problems.extend(row_problems)

    # --- geometry ----------------------------------------------------------- #
    geom_bad = regions[
        regions.geometry.isna()
        | regions.geometry.is_empty
        | ~regions.geometry.is_valid
        | ~regions.geometry.geom_type.isin(["Polygon", "MultiPolygon"])
    ]
    for rid, geom in zip(geom_bad["region_id"], geom_bad.geometry):
        kind = "missing" if geom is None else ("empty" if geom.is_empty else
                                               ("invalid" if not geom.is_valid else geom.geom_type))
        problems.append(f"region {rid}: geometry is {kind}")
    bad_ids = set(metrics.loc[bad_rows, "region_id"]) | set(geom_bad["region_id"])

    if problems and not allow_drop:
        raise SchemaError("silver", problems)
    if problems:
        warnings.extend(f"dropped: {p}" for p in problems)
        metrics = metrics[~metrics["region_id"].isin(bad_ids)]
        regions = regions[~regions["region_id"].isin(bad_ids)]

    if metrics.empty:
        raise SchemaError("silver", ["no valid regions left after validation"])
    return metrics.reset_index(drop=True), regions.reset_index(drop=True), warnings


def validate_gold(gold: pd.DataFrame) -> None:
    """The final gate: scores must be complete and inside [0, 100]."""
    problems: list[str] = []
    if dup := _duplicates(gold["region_id"]):
        problems.append(f"duplicate region_id: {dup}")
    _, row_problems = _validate_rows(gold, GoldRow)
    problems.extend(row_problems)
    if problems:
        raise SchemaError("gold", problems)


def validate_asset_sizes(paths: Iterable, max_bytes: int) -> None:
    """Fail if any published file is over the per-file budget."""
    over = [f"{p.name}: {p.stat().st_size / 1e6:.2f} MB" for p in paths if p.stat().st_size > max_bytes]
    if over:
        raise SchemaError("publish", [f"asset over {max_bytes / 1e6:.0f} MB budget -> {o}" for o in over])

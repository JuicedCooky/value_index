/**
 * GTA Livability Index - zero-backend frontend.
 *
 * Loads three static files from ./data/, joins them in the browser and
 * recomputes a weighted composite score whenever a slider moves:
 *
 *   regions.topojson  simplified boundaries (region_id, name)
 *   metrics.parquet   raw indicators + 0-100 sub-scores (read with hyparquet;
 *                     falls back to metrics.json if Parquet can't be read)
 *   meta.json         indicator labels, scaling bounds, provenance
 *
 * Scores are pushed to the map with feature-state, so moving a slider never
 * re-uploads geometry - only one number per region changes.
 */

import { createTraffic } from "./traffic.js?v=dev";
import { createLocator } from "./locate.js?v=dev";
import { createCompare } from "./compare.js?v=dev";
import { METRIC_INFO, initInfoTips, syncSelectInfo } from "./info.js?v=dev";

const BASEMAP_STYLE = "https://tiles.openfreemap.org/styles/positron";
const HYPARQUET_URL = "https://cdn.jsdelivr.net/npm/hyparquet@1/+esm";
const SOURCE_ID = "regions";

// How far past the regions the map may pan / zoom out, as a fraction of the
// regions' width and height added on every side. 0 = locked tight to the
// regions, 0.15 = a small margin, 1 = an extra full GTA-width on each side.
const MAX_BOUNDS_PADDING = 0.75;

// Sequential blue ramp, steps 100 -> 700 (validated reference palette).
const RAMP = ["#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"];
const NO_DATA = "#d9d9d9";

const DESCRIPTIONS = {
  housing_score: "Lower shelter cost as a share of after-tax income",
  wages_score: "Higher median after-tax household income",
  commute_score: "Fewer workers commuting 60+ minutes",
  livability_score: "More of the land area is parks or green space",
};

const SHORT_LABELS = {
  housing_score: "Housing",
  wages_score: "Wages",
  commute_score: "Commute",
  livability_score: "Parks",
};

// Raw metrics: [label, value formatter, short column header, compact legend formatter]
const pct = (v) => `${v.toFixed(1)}%`;
const RAW_LABELS = {
  population: ["Population", (v) => fmtInt(v), "Pop.", (v) => fmtCompact(v)],
  median_household_after_tax_income: ["Median after-tax household income", (v) => fmtMoney(v), "Income", (v) => `$${fmtCompact(v)}`],
  median_monthly_shelter_cost: ["Median monthly shelter cost", (v) => fmtMoney(v), "Shelter", (v) => fmtMoney(v)],
  shelter_cost_to_income_pct: ["Shelter cost / income", pct, "Cost/inc.", (v) => `${v.toFixed(0)}%`],
  pct_commute_60plus: ["Commuting 60+ minutes", pct, "60+ min", (v) => `${v.toFixed(0)}%`],
  green_space_pct: ["Green space coverage", pct, "Green", (v) => `${v.toFixed(0)}%`],
};
// Metrics with a long tail are coloured on a log scale so one giant (Toronto)
// doesn't wash every other region out to the lightest shade.
const LOG_SCALE = new Set(["population"]);

const state = {
  tab: "livability", // "livability" | "traffic" | "compare"
  meta: null,
  indicators: [], // [{key,label,...}]
  rows: new Map(), // region_id -> row object
  features: null, // GeoJSON FeatureCollection
  weights: {}, // key -> 0..10 (kept while "only" mode is on, restored on "All")
  solo: null, // null = blend all factors, or an indicator key to score by that factor alone
  scores: new Map(), // region_id -> {score, rank}
  metric: null, // null = map/sort by score, or a RAW_LABELS key to map/sort by that raw metric
  sortDesc: true, // ranking order: highest first (true) or lowest first
  view: new Map(), // region_id -> {color: 0-100 | null, rank, text} - what the map + ranking show
  scale: null, // {lo, hi, log} of the current raw metric, for the legend
  selected: null,
  hovered: null,
};

const $ = (id) => document.getElementById(id);
const fmtInt = (v) => Math.round(v).toLocaleString("en-CA");
const fmtMoney = (v) => `$${Math.round(v).toLocaleString("en-CA")}`;
const fmtCompact = (v) => new Intl.NumberFormat("en-CA", { notation: "compact", maximumFractionDigits: 1 }).format(v);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// --------------------------------------------------------------------------
// Data loading
// --------------------------------------------------------------------------
async function fetchJSON(url) {
  const r = await fetch(url, { cache: "no-cache" });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

async function loadMetricsParquet() {
  const { parquetReadObjects } = await import(HYPARQUET_URL);
  const r = await fetch("data/metrics.parquet", { cache: "no-cache" });
  if (!r.ok) throw new Error(`metrics.parquet: HTTP ${r.status}`);
  const rows = await parquetReadObjects({ file: await r.arrayBuffer() });
  // Parquet INT64 arrives as BigInt; normalise every value to Number/String.
  return rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v])));
}

async function loadMetricsJSON() {
  const { columns, rows } = await fetchJSON("data/metrics.json");
  return rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])));
}

async function loadData() {
  const [meta, topo] = await Promise.all([fetchJSON("data/meta.json"), fetchJSON("data/regions.topojson")]);
  let rows;
  try {
    rows = await loadMetricsParquet();
  } catch (err) {
    console.warn("Parquet load failed, using metrics.json fallback:", err);
    rows = await loadMetricsJSON();
  }
  state.meta = meta;
  state.indicators = meta.indicators;
  state.rows = new Map(rows.map((r) => [String(r.region_id), r]));

  const objectName = Object.keys(topo.objects)[0];
  const fc = topojson.feature(topo, topo.objects[objectName]);
  // Keep only regions that have metrics (client-side join).
  fc.features = fc.features.filter((f) => state.rows.has(String(f.properties.region_id)));
  fc.features.forEach((f) => (f.properties.region_id = String(f.properties.region_id)));
  state.features = fc;

  // Outline of all shown regions merged into one shape (shared borders removed),
  // used to fade everything outside the study area.
  const shown = topo.objects[objectName].geometries.filter((g) => state.rows.has(String(g.properties.region_id)));
  state.mask = buildMask(topojson.merge(topo, shown));
}

/** Signed area (shoelace); > 0 means counter-clockwise in lon/lat. */
function ringArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j][0] - ring[i][0]) * (ring[j][1] + ring[i][1]);
  return a / 2;
}

/** A world-sized polygon with the study area cut out as holes. */
function buildMask(merged) {
  const world = [[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]]; // counter-clockwise
  const polys = merged.type === "Polygon" ? [merged.coordinates] : merged.coordinates;
  const holes = polys.map((p) => (ringArea(p[0]) > 0 ? [...p[0]].reverse() : p[0])); // holes clockwise
  return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [world, ...holes] } };
}

/** Bounding box grown by `frac` of its size on every side. */
function padBounds([[w, s], [e, n]], frac) {
  const dx = (e - w) * frac, dy = (n - s) * frac;
  return [[w - dx, s - dy], [e + dx, n + dy]];
}

// --------------------------------------------------------------------------
// Scoring
// --------------------------------------------------------------------------
/** Weight actually used for scoring: in "only" mode the chosen factor gets all of it. */
function weightOf(key) {
  return state.solo ? (key === state.solo ? 1 : 0) : state.weights[key];
}

function totalWeight() {
  return state.indicators.reduce((a, ind) => a + weightOf(ind.key), 0);
}

const soloLabel = () => state.indicators.find((i) => i.key === state.solo)?.label;

/** Weighted mean of sub-scores, then standard competition ranking (1,2,2,4). */
function computeScores() {
  const total = totalWeight();
  const list = [];
  for (const [id, row] of state.rows) {
    let s = null;
    if (total > 0) {
      s = 0;
      for (const ind of state.indicators) s += (weightOf(ind.key) * row[ind.key]) / total;
    }
    list.push({ id, score: s });
  }
  list.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  state.scores.clear();
  list.forEach((item, i) => {
    const prev = list[i - 1];
    const rank = prev && prev.score !== null && Math.abs(prev.score - item.score) < 1e-9 ? state.scores.get(prev.id).rank : i + 1;
    state.scores.set(item.id, { score: item.score, rank });
  });
  return list;
}

/**
 * Build what the map and ranking display: either the composite score, or the
 * selected raw metric scaled to 0-100 for colour. Rank 1 is always the highest
 * value; `sortDesc` only changes the order the ranking lists them in.
 */
function computeView() {
  state.view.clear();
  state.scale = null;
  if (!state.metric) {
    for (const [id, { score, rank }] of state.scores) {
      state.view.set(id, { color: score, rank, text: score === null ? "–" : score.toFixed(1) });
    }
    return;
  }
  const key = state.metric;
  const log = LOG_SCALE.has(key);
  const f = (v) => (log ? Math.log10(Math.max(1, v)) : v);
  const vals = [...state.rows].map(([id, r]) => [id, Number(r[key])]);
  const ok = vals.filter(([, v]) => Number.isFinite(v)).sort((a, b) => b[1] - a[1]);
  const lo = Math.min(...ok.map(([, v]) => f(v)));
  const hi = Math.max(...ok.map(([, v]) => f(v)));
  state.scale = { lo, hi, log };
  ok.forEach(([id, v], i) => {
    const prev = ok[i - 1];
    const rank = prev && prev[1] === v ? state.view.get(prev[0]).rank : i + 1;
    state.view.set(id, { color: hi > lo ? ((f(v) - lo) / (hi - lo)) * 100 : 50, rank, text: RAW_LABELS[key][1](v) });
  });
  for (const [id, v] of vals) if (!Number.isFinite(v)) state.view.set(id, { color: null, rank: null, text: "–" });
}

/** Same linear interpolation as the map's fill-color expression. */
function colorFor(score) {
  if (score === null || score === undefined) return NO_DATA;
  const t = (Math.max(0, Math.min(100, score)) / 100) * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(t));
  const f = t - i;
  const [a, b] = [RAMP[i], RAMP[i + 1]].map((h) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16)));
  return `rgb(${a.map((v, j) => Math.round(v + (b[j] - v) * f)).join(",")})`;
}

// --------------------------------------------------------------------------
// Map
// --------------------------------------------------------------------------
let map;
let traffic; // Traffic tab controller (traffic.js), created once data is loaded
let locator; // "You're in …" + Recenter (locate.js)
let compare; // Compare tab scatter plot (compare.js)

/** Everything the Compare tab can put on an axis: the composite, the four sub-scores, the raw metrics. */
function compareMetrics() {
  const score1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : "–");
  const score0 = (v) => v.toFixed(0);
  return [
    { key: "score", label: state.solo ? `${soloLabel()} score (single factor)` : "Composite score (your weights)",
      short: "Score", fmt: score1, tick: score0, get: (id) => state.scores.get(id)?.score,
      info: state.solo ? METRIC_INFO[state.solo] : METRIC_INFO.score },
    ...state.indicators.map((ind) => ({
      key: ind.key, label: `${ind.label} score`, short: SHORT_LABELS[ind.key] ?? ind.label,
      fmt: score1, tick: score0, get: (id, row) => row[ind.key], info: METRIC_INFO[ind.key],
    })),
    ...Object.entries(RAW_LABELS).map(([k, [label, fmt, short, tick]]) => ({
      key: k, label, short, fmt, tick, logDefault: LOG_SCALE.has(k), get: (id, row) => row[k], info: METRIC_INFO[k],
    })),
  ];
}

// Plain background style: used with ?basemap=none, or if OpenFreeMap is unreachable.
const BLANK_STYLE = { version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": "#f2f2f0" } }] };

function initMap() {
  const noBasemap = new URLSearchParams(location.search).get("basemap") === "none";
  map = new maplibregl.Map({
    container: "map",
    style: noBasemap ? BLANK_STYLE : BASEMAP_STYLE,
    bounds: bboxOf(state.features),
    fitBoundsOptions: { padding: 40 },
    // Keep the camera on the study area: no panning or zooming out past it.
    maxBounds: padBounds(bboxOf(state.features), MAX_BOUNDS_PADDING),
    attributionControl: { compact: true },
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
  map.on("error", (e) => {
    // If the basemap style itself can't be fetched, keep the choropleth usable.
    if (!map.isStyleLoaded() && !noBasemap && /style/i.test(String(e.error?.message))) {
      console.warn("Basemap unavailable, using plain background:", e.error);
      map.setStyle(BLANK_STYLE);
    }
  });
  $("loading").hidden = true; // data is ready; MapLibre draws progressively from here
  map.once("load", () => {
    map.addSource(SOURCE_ID, { type: "geojson", data: state.features, promoteId: "region_id" });

    // Insert under the basemap's labels so street/place names stay readable.
    const firstSymbol = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
    const stops = RAMP.flatMap((c, i) => [(i / (RAMP.length - 1)) * 100, c]);
    map.addLayer(
      {
        id: "regions-fill",
        type: "fill",
        source: SOURCE_ID,
        paint: {
          // Score -1 (unset / all weights zero) renders as "no data" grey.
          "fill-color": ["case", ["<", ["coalesce", ["feature-state", "score"], -1], 0], NO_DATA,
            ["interpolate", ["linear"], ["coalesce", ["feature-state", "score"], 0], ...stops]],
          "fill-opacity": ["case", ["boolean", ["feature-state", "hover"], false], 0.88, 0.72],
        },
      },
      firstSymbol,
    );
    map.addLayer(
      {
        id: "regions-line",
        type: "line",
        source: SOURCE_ID,
        paint: {
          "line-color": ["case", ["boolean", ["feature-state", "selected"], false], "#191919", "#ffffff"],
          "line-width": ["case", ["boolean", ["feature-state", "selected"], false], 2.5,
            ["boolean", ["feature-state", "hover"], false], 2, 1],
        },
      },
      firstSymbol,
    );

    // Fade the basemap outside the regions. Drawn under the labels so names on the
    // edge aren't cut in half.
    map.addSource("outside", { type: "geojson", data: state.mask });
    map.addLayer({ id: "outside-mask", type: "fill", source: "outside", paint: { "fill-color": "#f9f9f9", "fill-opacity": 0.85 } }, firstSymbol);

    // Traffic tab: region choropleth under the labels, event markers on top.
    traffic.addLayers(firstSymbol);
    // "Your municipality" outline: above the fills, below traffic event lines.
    locator.addLayers(map.getLayer("traffic-lines") ? "traffic-lines" : undefined);

    map.on("mousemove", onHover);
    map.getCanvas().addEventListener("mouseleave", clearHover);
    map.on("click", onClick);

    refresh();
    applyTab();
    traffic.onMapReady();
    if (state.selected && state.tab === "livability") select(state.selected, { fly: true });
  });
}

function onClick(e) {
  if (state.tab === "traffic") return traffic.click(e);
  const f = map.queryRenderedFeatures(e.point, { layers: ["regions-fill"] })[0];
  if (f) select(f.properties.region_id);
}

function bboxOf(fc) {
  let [w, s, e, n] = [180, 90, -180, -90];
  const walk = (c) => {
    if (typeof c[0] === "number") {
      w = Math.min(w, c[0]); e = Math.max(e, c[0]); s = Math.min(s, c[1]); n = Math.max(n, c[1]);
    } else c.forEach(walk);
  };
  fc.features.forEach((f) => walk(f.geometry.coordinates));
  return [[w, s], [e, n]];
}

function pushFeatureState() {
  for (const [id, { color }] of state.view) {
    map.setFeatureState({ source: SOURCE_ID, id }, { score: color ?? -1 });
  }
}

function livabilityTip(id) {
  const row = state.rows.get(id);
  const sc = state.scores.get(id);
  const scoreLine = sc.score === null ? '<span class="muted">No score - all weights are 0</span>'
    : `Score <b>${sc.score.toFixed(1)}</b> <span class="muted">· rank ${sc.rank} of ${state.rows.size}</span>`;
  if (!state.metric) return `<strong>${esc(row.name)}</strong>${scoreLine}`;
  const v = state.view.get(id);
  return `<strong>${esc(row.name)}</strong>${esc(RAW_LABELS[state.metric][0])} <b>${esc(v.text)}</b>
    <span class="muted">· #${v.rank ?? "–"} highest</span><br/><span class="muted">${scoreLine}</span>`;
}

function setRegionHover(id) {
  if (id === state.hovered) return;
  if (state.hovered) map.setFeatureState({ source: SOURCE_ID, id: state.hovered }, { hover: false });
  state.hovered = id;
  if (id) map.setFeatureState({ source: SOURCE_ID, id }, { hover: true });
}

/** One hover handler for both tabs: each tab says what (if anything) is under the cursor. */
function onHover(e) {
  let hit = null;
  if (state.tab === "traffic") hit = traffic.hover(e);
  else {
    const f = map.queryRenderedFeatures(e.point, { layers: ["regions-fill"] })[0];
    if (f) hit = { kind: "region", id: f.properties.region_id, html: livabilityTip(f.properties.region_id) };
  }
  if (!hit) return clearHover();
  map.getCanvas().style.cursor = "pointer";
  setRegionHover(hit.kind === "region" ? hit.id : null);
  const tip = $("tooltip");
  tip.innerHTML = hit.html;
  tip.hidden = false;
  // Keep the tooltip inside the map container.
  const { width, height } = map.getContainer().getBoundingClientRect();
  const x = e.point.x + 14, y = e.point.y + 14;
  tip.style.left = `${Math.min(x, width - tip.offsetWidth - 8)}px`;
  tip.style.top = `${Math.min(y, height - tip.offsetHeight - 8)}px`;
}

function clearHover() {
  if (!map) return;
  map.getCanvas().style.cursor = "";
  setRegionHover(null);
  $("tooltip").hidden = true;
}

// --------------------------------------------------------------------------
// Tabs
// --------------------------------------------------------------------------
const LEDES = {
  livability: "Set what matters to you. Every municipality's score is recalculated in your browser.",
  traffic: "Where the roads are disrupted right now, and what a typical day and hour looks like.",
  compare: "Plot any two measures against each other to see how they move together across the GTA.",
};

/** Show the active tab's sidebar pane and map layers. */
function applyTab() {
  const traf = state.tab === "traffic";
  const cmp = state.tab === "compare";
  for (const b of document.querySelectorAll("[role=tab]")) {
    const on = b.dataset.tab === state.tab;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  }
  $("pane-livability").hidden = state.tab !== "livability";
  $("pane-traffic").hidden = !traf;
  $("pane-compare").hidden = !cmp;
  $("chart").hidden = !cmp; // the scatter plot covers the map
  document.querySelector(".map-wrap").dataset.tab = state.tab;
  $("lede").textContent = LEDES[state.tab];
  $("map").setAttribute("aria-label", traf ? "Map of traffic disruptions" : "Map of livability scores");
  clearHover();
  $("detail").hidden = true;
  if (map?.getLayer("regions-fill")) {
    map.setLayoutProperty("regions-fill", "visibility", traf ? "none" : "visible");
    // The selected-region outline belongs to the livability tab.
    if (state.selected) map.setFeatureState({ source: SOURCE_ID, id: state.selected }, { selected: !traf });
  }
  if (traf) traffic.activate();
  else {
    traffic.deactivate();
    renderDetail();
  }
  if (cmp) compare.render();
  locator?.refresh();
}

function setTab(tab) {
  if (tab === state.tab) return;
  state.tab = tab;
  applyTab();
  writeHash();
}

function select(id, { fly = false } = {}) {
  if (state.selected && map?.getSource(SOURCE_ID)) map.setFeatureState({ source: SOURCE_ID, id: state.selected }, { selected: false });
  state.selected = id;
  if (id && map?.getSource(SOURCE_ID)) {
    map.setFeatureState({ source: SOURCE_ID, id }, { selected: true });
    if (fly) {
      const f = state.features.features.find((x) => x.properties.region_id === id);
      // Leave room on the right for the detail card on wide screens.
      const wide = map.getContainer().clientWidth > 800;
      const padding = wide ? { top: 60, bottom: 60, left: 60, right: 400 } : 40;
      if (f) map.fitBounds(bboxOf({ features: [f] }), { padding, maxZoom: 11, duration: 700 });
    }
  }
  renderDetail();
  renderRanking();
  compare?.render();
  writeHash();
}

// --------------------------------------------------------------------------
// UI rendering
// --------------------------------------------------------------------------
function renderWeights() {
  const box = $("weights");
  box.innerHTML = "";
  for (const ind of state.indicators) {
    const id = `w-${ind.key}`;
    const el = document.createElement("div");
    el.className = "weight";
    el.innerHTML = `
      <label for="${id}" data-info="${esc(METRIC_INFO[ind.key] ?? "")}"><span>${esc(ind.label)}</span><span class="share" id="${id}-share"></span></label>
      <div class="desc">${esc(DESCRIPTIONS[ind.key] ?? "")}</div>
      <input type="range" id="${id}" min="0" max="10" step="1" value="${state.weights[ind.key]}"
             aria-describedby="${id}-share" />`;
    el.querySelector("input").addEventListener("input", (e) => {
      state.weights[ind.key] = Number(e.target.value);
      refresh();
    });
    box.appendChild(el);
  }
}

function renderSoloControl() {
  const options = [{ key: null, label: "All" }, ...state.indicators.map((i) => ({ key: i.key, label: SHORT_LABELS[i.key] ?? i.label }))];
  $("solo").innerHTML = options
    .map((o) => `<button type="button" role="radio" data-key="${o.key ?? ""}" aria-checked="false"
      data-info="${esc(o.key ? `Score by ${state.indicators.find((i) => i.key === o.key).label} only. ${METRIC_INFO[o.key] ?? ""}`
        : `Blend all four factors using the sliders. ${METRIC_INFO.score}`)}">${esc(o.label)}</button>`)
    .join("");
}

function renderWeightShares() {
  const total = totalWeight();
  for (const ind of state.indicators) {
    const pct = total ? Math.round((weightOf(ind.key) / total) * 100) : 0;
    $(`w-${ind.key}-share`).textContent = `${pct}%`;
    const input = $(`w-${ind.key}`);
    input.value = state.weights[ind.key];
    // In "only" mode the sliders don't apply; dim the factors that are switched off.
    input.disabled = Boolean(state.solo);
    const row = input.closest(".weight");
    row.classList.toggle("off", Boolean(state.solo) && ind.key !== state.solo);
    row.classList.toggle("solo", ind.key === state.solo);
  }
  for (const b of $("solo").querySelectorAll("button")) {
    b.setAttribute("aria-checked", String((b.dataset.key || null) === state.solo));
  }
  const hint = $("solo-hint");
  hint.hidden = !state.solo;
  if (state.solo) hint.textContent = `Showing ${soloLabel()} only. Choose "All" to blend again; your slider settings are kept.`;
  $("weights-warning").hidden = total > 0;
}

function renderLegend() {
  const ticks = $("legend-ticks");
  if (!state.metric) {
    $("legend-h").textContent = state.solo ? `${soloLabel()} score` : "Composite score";
    ticks.innerHTML = [0, 25, 50, 75, 100].map((t) => `<span>${t}</span>`).join("");
    $("legend-hint").textContent = "Darker blue is a better fit for your weights. 100 means best in the region on every weighted factor.";
    return;
  }
  const [label, , , compact] = RAW_LABELS[state.metric];
  const { lo, hi, log } = state.scale;
  $("legend-h").textContent = label;
  ticks.innerHTML = [0, 0.25, 0.5, 0.75, 1]
    .map((t) => { const x = lo + t * (hi - lo); return `<span>${esc(compact(log ? 10 ** x : x))}</span>`; })
    .join("");
  $("legend-hint").textContent = `Darker blue is a higher value${log ? " (log scale)" : ""}. This is the raw figure, not a score: higher isn't always better.`;
}

function renderSortControls() {
  $("sort-by").value = state.metric ?? "";
  const dir = $("sort-dir");
  dir.textContent = state.sortDesc ? "↓ High" : "↑ Low";
  dir.title = state.sortDesc ? "Highest first - click for lowest first" : "Lowest first - click for highest first";
  $("rank-col").textContent = state.metric ? RAW_LABELS[state.metric][2] : "Score";
  const info = METRIC_INFO[state.metric ?? "score"];
  $("rank-col").dataset.info = info;
  $("legend-h").dataset.info = info;
  syncSelectInfo($("sort-by"), (v) => METRIC_INFO[v || "score"]);
}

function renderRanking() {
  const body = $("rank-body");
  const byName = (a, b) => state.rows.get(a[0]).name.localeCompare(state.rows.get(b[0]).name);
  const list = [...state.view.entries()].sort((a, b) => {
    const ra = a[1].rank ?? Infinity, rb = b[1].rank ?? Infinity; // missing values always last
    if (ra === Infinity || rb === Infinity) return ra - rb || byName(a, b);
    return (state.sortDesc ? ra - rb : rb - ra) || byName(a, b);
  });
  body.innerHTML = list
    .map(([id, { color, rank, text }]) => {
      const row = state.rows.get(id);
      const sel = id === state.selected ? ' class="selected"' : "";
      return `<tr${sel}><td colspan="3"><button type="button" data-id="${esc(id)}">
        <span style="display:grid;grid-template-columns:28px 1fr auto;gap:6px;align-items:center">
          <span>${rank ?? "–"}</span>
          <span><span class="swatch" style="background:${colorFor(color)}"></span>${esc(row.name)}</span>
          <span class="num">${esc(text)}</span>
        </span></button></td></tr>`;
    })
    .join("");
  renderSortControls();
}

function renderDetail() {
  if (state.tab === "traffic") return; // the traffic tab owns the card while it's open
  const card = $("detail");
  const id = state.selected;
  if (!id || !state.rows.has(id)) {
    card.hidden = true;
    return;
  }
  const row = state.rows.get(id);
  const { score, rank } = state.scores.get(id);
  const total = totalWeight();
  const bars = state.indicators
    .map((ind) => {
      const v = row[ind.key];
      const w = total ? Math.round((weightOf(ind.key) / total) * 100) : 0;
      return `<div class="bar-row">
        <div class="lbl"><span data-info="${esc(METRIC_INFO[ind.key] ?? "")}">${esc(ind.label)}</span><span class="w">weight ${w}%</span></div>
        <div class="bar-track" role="img" aria-label="${esc(ind.label)} sub-score ${v.toFixed(0)} of 100">
          <div class="bar-fill" style="width:${Math.max(0, Math.min(100, v))}%"></div></div>
        <span class="v">${v.toFixed(0)}</span></div>`;
    })
    .join("");
  // Each raw metric is a toggle: click to colour the map + sort the ranking by it.
  // On the Compare tab the same buttons put that metric on the chart's Y axis instead.
  const cmp = state.tab === "compare";
  const raw = Object.entries(RAW_LABELS)
    .filter(([k]) => row[k] !== null && row[k] !== undefined)
    .map(([k, [label, fmt]]) => {
      const on = cmp ? compare.yKey() === k : state.metric === k;
      const r = state.view.get(id);
      const action = cmp ? `Click to plot it on the Y axis.` : on ? "Click to go back to the score." : `Click to map and sort all regions by it.`;
      return `<tr${on ? ' class="active"' : ""}><td colspan="2"><button type="button" class="metric-btn" data-metric="${k}"
        aria-pressed="${on}" data-info="${esc(`${METRIC_INFO[k] ?? label} ${action}`)}">
        <span>${esc(label)}${on && !cmp && r?.rank ? ` <span class="rank-pill" title="Rank from highest value">#${r.rank} of ${state.rows.size}</span>` : ""}</span>
        <span class="num">${fmt(Number(row[k]))}</span></button></td></tr>`;
    })
    .join("");

  $("detail-body").innerHTML = `
    <h3>${esc(row.name)}</h3>
    <p class="sub">Census subdivision ${esc(id)}</p>
    <div class="hero" data-info="${esc(state.solo ? METRIC_INFO[state.solo] : METRIC_INFO.score)}">
      <span class="value">${score === null ? "–" : score.toFixed(1)}</span>
      <span class="unit">${state.solo ? `${esc(soloLabel())} only` : "composite score"} / 100<br/>${score === null ? "" : `rank <b>${rank}</b> of ${state.rows.size}`}</span>
    </div>
    <h4>Sub-scores (0–100, higher is better)</h4>
    <div class="bars">${bars}</div>
    <h4>Raw metrics <span class="h4-hint">${cmp ? "click one to plot it on the Y axis" : "click one to map and sort by it"}</span></h4>
    <table class="raw"><tbody>${raw}</tbody></table>
    ${state.metric && !cmp ? '<button type="button" class="link-btn" data-metric="">← Back to the score</button>' : ""}`;
  card.hidden = false;
}

function renderMeta() {
  const m = state.meta;
  const when = new Date(m.generated_at).toLocaleDateString("en-CA", { year: "numeric", month: "short", day: "numeric" });
  $("data-stamp").textContent = `${m.region_count} regions · data built ${when}`;
  const banner = $("data-banner");
  if (m.mode === "sample") {
    banner.textContent = "Sample data: boundaries and values are synthetic, for testing only. Run the live pipeline for real Census figures.";
    banner.hidden = false;
  } else if (m.warnings?.length) {
    banner.textContent = m.warnings.join(" ");
    banner.hidden = false;
  }
}

/** Recompute everything that depends on the weights. */
function refresh() {
  computeScores();
  computeView();
  renderLegend();
  renderWeightShares();
  renderRanking();
  renderDetail();
  if (map?.getSource(SOURCE_ID)) pushFeatureState();
  locator?.refresh();
  compare?.render(); // the composite-score axis follows the weights
  writeHash();
}

/** Short line for the "You're in …" pill: your municipality's score or the mapped metric. */
function regionSummary(id) {
  if (state.tab !== "livability" || !state.scores.has(id)) return null;
  if (state.metric) {
    const v = state.view.get(id);
    return v ? `${esc(RAW_LABELS[state.metric][2] ?? RAW_LABELS[state.metric][0])} ${esc(v.text)}, #${v.rank ?? "–"} of ${state.rows.size}` : null;
  }
  const { score, rank } = state.scores.get(id);
  return score === null ? null : `score ${score.toFixed(0)}, #${rank} of ${state.rows.size}`;
}

// --------------------------------------------------------------------------
// Shareable URL: #w=5,5,5,5&r=3520005
// --------------------------------------------------------------------------
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const w = (p.get("w") || "").split(",").map(Number);
  state.indicators.forEach((ind, i) => {
    state.weights[ind.key] = Number.isFinite(w[i]) && w[i] >= 0 && w[i] <= 10 && p.has("w") ? w[i] : 5;
  });
  const r = p.get("r");
  state.selected = r && state.rows.has(r) ? r : null;
  const s = p.get("only");
  state.solo = state.indicators.some((i) => i.key === s) ? s : null;
  const m = p.get("m");
  state.metric = m in RAW_LABELS ? m : null;
  state.sortDesc = p.get("asc") !== "1";
  state.tab = ["traffic", "compare"].includes(p.get("tab")) ? p.get("tab") : "livability";
  traffic.readHash(p);
  compare.readHash(p);
}

function writeHash() {
  const p = new URLSearchParams();
  p.set("w", state.indicators.map((i) => state.weights[i.key]).join(","));
  if (state.solo) p.set("only", state.solo);
  if (state.metric) p.set("m", state.metric);
  if (!state.sortDesc) p.set("asc", "1");
  if (state.tab === "traffic") {
    p.set("tab", "traffic");
    traffic?.writeHash(p);
  } else if (state.tab === "compare") {
    p.set("tab", "compare");
    compare?.writeHash(p);
  }
  if (state.selected) p.set("r", state.selected);
  history.replaceState(null, "", `#${p.toString().replace(/%2C/g, ",")}`);
}

// --------------------------------------------------------------------------
// Boot
// --------------------------------------------------------------------------
async function main() {
  try {
    await loadData();
  } catch (err) {
    console.error(err);
    const l = $("loading");
    l.textContent = "Could not load data files. If you opened index.html directly, serve the folder instead (see README).";
    l.classList.add("error");
    return;
  }
  traffic = createTraffic({
    $, esc, RAMP, NO_DATA, SOURCE_ID, fetchJSON,
    getMap: () => map,
    fitAll: () => map?.fitBounds(bboxOf(state.features), { padding: 40, duration: 700 }),
    // [w, s, e, n] of the pannable area - TomTom tiles are never requested outside it.
    flowBounds: () => padBounds(bboxOf(state.features), MAX_BOUNDS_PADDING).flat(),
    rows: state.rows,
    isActive: () => state.tab === "traffic",
    writeHash,
    showDetail: (html) => {
      $("detail-body").innerHTML = html;
      $("detail").hidden = false;
    },
    hideDetail: () => ($("detail").hidden = true),
  });
  traffic.bind();
  initInfoTips();
  locator = createLocator({
    $, esc,
    getMap: () => map,
    features: state.features,
    fitAll: () => map?.fitBounds(bboxOf(state.features), { padding: 40, duration: 700 }),
    regionSummary,
    // A shared link that opens a region (#r=…) keeps its view; otherwise jump to the visitor.
    autoCentre: () => !state.selected,
    onRegionClick: (id) => {
      if (state.tab === "livability") return select(id, { fly: true });
      const f = state.features.features.find((x) => x.properties.region_id === id);
      if (f && map) map.fitBounds(bboxOf({ features: [f] }), { padding: 60, maxZoom: 11, duration: 700 });
    },
  });
  compare = createCompare({
    $, esc,
    rows: state.rows,
    metrics: compareMetrics,
    select: (id) => select(id),
    selected: () => state.selected,
    home: () => locator?.regionId(),
    detailOpen: () => !$("detail").hidden,
    isActive: () => state.tab === "compare",
    changed: () => renderDetail(), // keep the detail card's "on the Y axis" highlight in step
    writeHash,
  });
  compare.bind();
  readHash();
  renderMeta();
  renderSoloControl();
  renderWeights();
  $("sort-by").innerHTML = `<option value="">Score</option>` +
    Object.entries(RAW_LABELS).map(([k, [label]]) => `<option value="${k}">${esc(label)}</option>`).join("");
  computeScores();
  computeView();
  renderLegend();
  renderWeightShares();
  renderRanking();

  const setMetric = (m) => {
    state.metric = m || null;
    refresh();
  };
  $("sort-by").addEventListener("change", (e) => setMetric(e.target.value));
  $("sort-dir").addEventListener("click", () => {
    state.sortDesc = !state.sortDesc;
    renderRanking();
    writeHash();
  });
  $("detail-body").addEventListener("click", (e) => {
    const b = e.target.closest("[data-metric]");
    if (!b) return;
    if (state.tab === "compare") {
      if (b.dataset.metric) {
        compare.setY(b.dataset.metric);
        renderDetail(); // move the "pressed" state to the new Y metric
      }
      return;
    }
    setMetric(b.dataset.metric === state.metric ? null : b.dataset.metric); // click again = back to score
  });

  $("reset-weights").addEventListener("click", () => {
    state.indicators.forEach((i) => (state.weights[i.key] = 5));
    state.solo = null;
    refresh();
  });
  $("solo").addEventListener("click", (e) => {
    const b = e.target.closest("button[role=radio]");
    if (!b) return;
    state.solo = b.dataset.key || null;
    refresh();
  });
  $("rank-body").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-id]");
    if (b) select(b.dataset.id, { fly: true });
  });
  const closeDetail = () => (state.tab === "traffic" ? traffic.clearSelection() : select(null));
  $("detail-close").addEventListener("click", closeDetail);
  document.addEventListener("keydown", (e) => e.key === "Escape" && closeDetail());

  // Tabs: click, or arrow keys while a tab has focus.
  const tabs = [...document.querySelectorAll("[role=tab]")];
  for (const b of tabs) {
    b.addEventListener("click", () => setTab(b.dataset.tab));
    b.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      const next = tabs[(tabs.indexOf(b) + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
      next.focus();
      setTab(next.dataset.tab);
    });
  }

  applyTab();
  initMap();
  locator.bind();
}

// app.js is a module (deferred), but the UMD libraries load with `defer` too;
// wait for both so `maplibregl` and `topojson` exist.
if (document.readyState === "complete") main();
else window.addEventListener("load", main);

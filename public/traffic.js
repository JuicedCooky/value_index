/**
 * Traffic tab: Ontario 511 disruptions.
 *
 *   Right now  - events active at the latest poll (points/lines on the map,
 *                list in the sidebar), refreshed every few minutes.
 *   Typical    - average number of active events for a chosen day of week and
 *                hour, per region (choropleth) and per road (list), built from
 *                the rolling history in traffic_patterns.json.
 *
 * Ontario 511 publishes events (collisions, construction, closures), not speeds
 * or volumes, so "traffic" here means disruptions on the road network.
 */

import { TRAFFIC_INFO } from "./info.js?v=dev";

const CATS = [
  { key: "incidents", label: "Incidents", color: "#257de0" }, // categorical slot 1
  { key: "construction", label: "Construction", color: "#f47230" }, // slot 2
  { key: "closures", label: "Closures", color: "#00b894" }, // slot 3
];
const CAT = Object.fromEntries(CATS.map((c) => [c.key, c]));
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]; // bucket order (Monday = 0)
const TZ = "America/Toronto";
const LIVE_REFRESH_MS = 5 * 60 * 1000;

// TomTom live speeds: raster flow tiles fetched directly by the visitor's
// browser (Orbis Traffic API v2). Nothing is stored or proxied. 512px tiles
// need ~4x fewer requests than 256px for the same area.
const FLOW_SOURCE = "tomtom-flow";
const FLOW_TILES = "https://api.tomtom.com/maps/orbis/traffic/flow/raster/tile/{z}/{x}/{y}?apiVersion=2&style=light&tileSize=512&key=";
// TomTom's documented "light" style colours (speed as a share of free-flow speed).
const FLOW_LEVELS = [
  { label: "Free flowing (75%+ of usual speed)", color: "#2ae57b" },
  { label: "Slow (35–75%)", color: "#ffc105" },
  { label: "Heavy (15–35%)", color: "#fb2d09" },
  { label: "Stop and go (under 15%)", color: "#ad0000" },
  { label: "Closed", color: "#eff4f6", outline: "#ff0505" },
];
const FLOW_ERRORS = {
  // TomTom answers an invalid key with 401 in practice (docs list 403); treat both alike.
  401: "TomTom rejected the API key, so live speeds are off.",
  403: "TomTom rejected the API key, so live speeds are off.",
  429: "TomTom's free request limit has been reached, so live speeds are off for now.",
};
const STALE_AFTER_MS = 2 * 60 * 60 * 1000;

const fmtHour = (h) => `${((h + 11) % 12) + 1} ${h < 12 ? "AM" : "PM"}`;
const fmtWhen = (unix) =>
  unix ? new Date(unix * 1000).toLocaleString("en-CA", { timeZone: TZ, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "–";

function ago(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

/** Current day-of-week (Mon = 0) and hour in Toronto, whatever the viewer's time zone. */
function torontoNow() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", hour: "numeric", hourCycle: "h23" })
      .formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return { day: Math.max(0, DAYS.indexOf(parts.weekday)), hour: Number(parts.hour) % 24 };
}

export function createTraffic(ctx) {
  const { $, esc, RAMP, NO_DATA, SOURCE_ID } = ctx;
  const now = torontoNow();
  const t = {
    loaded: false,
    loading: null,
    live: null, // traffic_live.json
    patterns: null, // traffic_patterns.json
    mode: "now", // "now" | "typical"
    day: now.day,
    hour: now.hour,
    cats: new Set(CATS.map((c) => c.key)),
    selectedEvent: null,
    regionIndex: new Map(), // region_id -> index into patterns.region_ids
    max: 1, // colour-scale maximum for the typical choropleth
    timer: null,
    beforeId: undefined, // first basemap label layer (raster overlay goes under it)
    flow: { key: null, on: true, error: null, loadedAt: null, failures: 0 },
  };
  const map = () => ctx.getMap();
  const layersReady = () => Boolean(map()?.getLayer("traffic-fill"));

  // ------------------------------------------------------------------ data
  async function load() {
    if (t.loaded) return;
    t.loading ??= (async () => {
      const [live, patterns] = await Promise.all([ctx.fetchJSON("data/traffic_live.json"), ctx.fetchJSON("data/traffic_patterns.json")]);
      t.live = live;
      t.patterns = patterns;
      t.regionIndex = new Map(patterns.region_ids.map((id, i) => [String(id), i]));
      // Browser-side TomTom key, written at deploy time. Missing file = overlay off.
      try {
        t.flow.key = (await ctx.fetchJSON("runtime-config.json")).tomtomKey || null;
      } catch {
        t.flow.key = null;
      }
      t.loaded = true;
    })();
    await t.loading;
  }

  async function refreshLive() {
    try {
      t.live = await ctx.fetchJSON("data/traffic_live.json");
      pushEvents();
      render();
    } catch (err) {
      console.warn("Traffic refresh failed:", err);
    }
  }

  // ------------------------------------------------------------------ map layers
  /** Add the TomTom raster layer once we know the key and the map is ready. */
  function ensureFlowLayer() {
    const m = map();
    if (!t.flow.key || !layersReady() || m.getSource(FLOW_SOURCE)) return;
    m.addSource(FLOW_SOURCE, {
      type: "raster",
      tiles: [FLOW_TILES + encodeURIComponent(t.flow.key)],
      tileSize: 512,
      bounds: ctx.flowBounds(), // never request tiles outside the GTA view
      maxzoom: 16, // deeper zooms reuse z16 tiles instead of fetching more
      attribution: '© <a href="https://www.tomtom.com" target="_blank" rel="noopener">TomTom</a>',
    });
    m.addLayer(
      { id: FLOW_SOURCE, type: "raster", source: FLOW_SOURCE, layout: { visibility: "none" },
        paint: { "raster-opacity": 0.9, "raster-fade-duration": 0 } },
      t.beforeId,
    );
    t.flow.loadedAt = new Date();
    m.on("error", (e) => {
      if (e.sourceId !== FLOW_SOURCE) return;
      const status = e.error?.status;
      // Key or quota problems won't fix themselves: switch off instead of retrying every tile.
      if (FLOW_ERRORS[status] || ++t.flow.failures >= 8) {
        t.flow.error = FLOW_ERRORS[status] ?? "TomTom live speeds couldn't be loaded.";
        setVisible(ctx.isActive());
        render();
      }
    });
  }

  function refreshFlow() {
    const src = map()?.getSource(FLOW_SOURCE);
    if (!src) return;
    t.flow.failures = 0;
    src.setTiles([FLOW_TILES + encodeURIComponent(t.flow.key)]); // re-requests the visible tiles
    t.flow.loadedAt = new Date();
    render();
  }

  function addLayers(beforeId) {
    t.beforeId = beforeId;
    const m = map();
    const stops = RAMP.flatMap((c, i) => [(i / (RAMP.length - 1)) * 100, c]);
    // Region choropleth for "typical" (transparent but still hoverable in "now").
    m.addLayer(
      {
        id: "traffic-fill",
        type: "fill",
        source: SOURCE_ID,
        layout: { visibility: "none" },
        paint: {
          "fill-color": ["case", ["<", ["coalesce", ["feature-state", "traffic"], -1], 0], NO_DATA,
            ["interpolate", ["linear"], ["coalesce", ["feature-state", "traffic"], 0], ...stops]],
          "fill-opacity": 0,
        },
      },
      beforeId,
    );
    m.addSource("traffic-events", { type: "geojson", data: { type: "FeatureCollection", features: [] }, promoteId: "id" });
    const color = ["match", ["get", "cat"], ...CATS.flatMap((c) => [c.key, c.color]), "#666666"];
    m.addLayer({
      id: "traffic-lines",
      type: "line",
      source: "traffic-events",
      filter: ["==", ["geometry-type"], "LineString"],
      layout: { visibility: "none", "line-cap": "round", "line-join": "round" },
      paint: { "line-color": color, "line-width": ["case", ["boolean", ["feature-state", "selected"], false], 7, 5], "line-opacity": 0.75 },
    });
    m.addLayer({
      id: "traffic-points",
      type: "circle",
      source: "traffic-events",
      filter: ["==", ["geometry-type"], "Point"],
      layout: { visibility: "none", "circle-sort-key": ["case", ["get", "closure"], 2, 1] },
      paint: {
        "circle-color": color,
        "circle-radius": ["case", ["boolean", ["feature-state", "selected"], false], 9, ["get", "closure"], 7.5, 6],
        // 2px surface ring keeps overlapping markers distinct; full closures get a dark ring.
        "circle-stroke-color": ["case", ["boolean", ["feature-state", "selected"], false], "#191919", ["get", "closure"], "#191919", "#ffffff"],
        "circle-stroke-width": 2,
      },
    });
  }

  function setVisible(on) {
    if (!layersReady()) return;
    const m = map();
    const vis = (id, v) => m.setLayoutProperty(id, "visibility", v ? "visible" : "none");
    vis("traffic-fill", on);
    vis("traffic-points", on && t.mode === "now");
    vis("traffic-lines", on && t.mode === "now");
    if (m.getLayer(FLOW_SOURCE)) vis(FLOW_SOURCE, on && t.mode === "now" && t.flow.on && !t.flow.error);
    m.setPaintProperty("traffic-fill", "fill-opacity",
      t.mode === "typical" ? ["case", ["boolean", ["feature-state", "hover"], false], 0.88, 0.72] : 0);
  }

  function visibleEvents() {
    return (t.live?.events ?? []).filter((e) => t.cats.has(e.cat));
  }

  function pushEvents() {
    if (!layersReady() || !t.live) return;
    const features = [];
    for (const e of t.live.events) {
      const props = { id: e.id, cat: e.cat, closure: Boolean(e.closure) };
      features.push({ type: "Feature", id: e.id, properties: props, geometry: { type: "Point", coordinates: [e.lon, e.lat] } });
      if (e.line) features.push({ type: "Feature", properties: { ...props, id: `${e.id}-line` }, geometry: { type: "LineString", coordinates: e.line } });
    }
    map().getSource("traffic-events").setData({ type: "FeatureCollection", features });
    const filt = ["in", ["get", "cat"], ["literal", [...t.cats]]];
    map().setFilter("traffic-points", ["all", ["==", ["geometry-type"], "Point"], filt]);
    map().setFilter("traffic-lines", ["all", ["==", ["geometry-type"], "LineString"], filt]);
    if (t.selectedEvent) map().setFeatureState({ source: "traffic-events", id: t.selectedEvent }, { selected: true });
  }

  /** Sum of the selected categories' average for one region in one bucket. */
  function typicalValue(bucket, regionId) {
    const i = t.regionIndex.get(regionId);
    if (i === undefined || !bucket || bucket.n === 0) return null;
    const r = bucket.regions[i];
    return CATS.reduce((a, c, ci) => a + (t.cats.has(c.key) ? r[ci] : 0), 0);
  }

  function computeMax() {
    // One colour scale for every day/hour, so scrubbing the slider compares like with like.
    let max = 0;
    for (const b of t.patterns.buckets) {
      if (!b.n) continue;
      for (const r of b.regions) max = Math.max(max, CATS.reduce((a, c, ci) => a + (t.cats.has(c.key) ? r[ci] : 0), 0));
    }
    t.max = max || 1;
  }

  function pushChoropleth() {
    if (!layersReady() || !t.patterns) return;
    const bucket = t.patterns.buckets[t.day * 24 + t.hour];
    for (const id of ctx.rows.keys()) {
      const v = t.mode === "typical" ? typicalValue(bucket, id) : null;
      map().setFeatureState({ source: SOURCE_ID, id }, { traffic: v === null ? -1 : (v / t.max) * 100 });
    }
  }

  // ------------------------------------------------------------------ sidebar
  function renderControls() {
    for (const b of $("traffic-mode").querySelectorAll("button")) b.setAttribute("aria-checked", String(b.dataset.mode === t.mode));
    for (const b of $("traffic-day").querySelectorAll("button")) b.setAttribute("aria-checked", String(Number(b.dataset.day) === t.day));
    $("typical-controls").hidden = t.mode !== "typical";
    $("traffic-hour").value = t.hour;
    $("traffic-hour-label").textContent = `${DAYS[t.day]} ${fmtHour(t.hour)} – ${fmtHour((t.hour + 1) % 24)}`;
  }

  function renderCats() {
    const bucket = t.patterns?.buckets[t.day * 24 + t.hour];
    const totals = CATS.map((c, ci) => {
      if (t.mode === "now") return String(t.live?.counts?.[c.key] ?? 0);
      if (!bucket?.n) return "–";
      return bucket.regions.reduce((a, r) => a + r[ci], 0).toFixed(1);
    });
    $("traffic-cats").innerHTML = CATS.map((c, i) => `
      <label class="cat-chip" data-info="${TRAFFIC_INFO[c.key]} ${t.mode === "now"
        ? "The number is how many are active right now."
        : "The number is the average active at this day and hour over the recent weeks."}">
        <input type="checkbox" value="${c.key}" ${t.cats.has(c.key) ? "checked" : ""} />
        <span class="dot" style="background:${c.color}"></span>
        <span class="cat-name">${c.label}</span>
        <span class="cat-count">${totals[i]}</span>
      </label>`).join("");
  }

  function renderStatus() {
    const banner = $("traffic-banner");
    const notes = [];
    if (t.live?.mode === "sample") notes.push("Sample traffic: synthetic events for testing. Add the ONTARIO_511_KEY secret to show real Ontario 511 data.");
    const fetched = t.live ? Date.parse(t.live.fetched_at) : NaN;
    if (t.live?.mode === "live" && Date.now() - fetched > STALE_AFTER_MS) notes.push(`The live feed hasn't updated since ${ago(Date.now() - fetched)}.`);
    banner.textContent = notes.join(" ");
    banner.hidden = notes.length === 0;
    $("traffic-updated").textContent = t.live ? `Ontario 511 · updated ${ago(Date.now() - fetched)}` : "";
  }

  function renderLegend() {
    const typical = t.mode === "typical";
    $("traffic-ramp").hidden = !typical;
    if (!typical) {
      $("traffic-legend-h").textContent = "Event types";
      $("traffic-legend-hint").textContent = "Dots mark where each event is reported; lines show the affected stretch where 511 provides one. A dark ring marks a full closure.";
      return;
    }
    $("traffic-legend-h").textContent = "Typical active events";
    $("traffic-ticks").innerHTML = [0, 0.25, 0.5, 0.75, 1].map((f) => `<span>${(t.max * f).toFixed(1)}</span>`).join("");
    $("traffic-legend-hint").textContent = "Average number of the selected event types active at this day and time, per municipality. The scale is fixed across all days and hours.";
  }

  function renderCoverage() {
    if (t.mode !== "typical" || !t.patterns) return;
    const p = t.patterns;
    const b = p.buckets[t.day * 24 + t.hour];
    const since = p.first_poll ? new Date(p.first_poll).toLocaleDateString("en-CA", { timeZone: TZ, month: "short", day: "numeric" }) : null;
    let text;
    if (!p.polls) text = "No history yet. Averages appear once the 511 poller has run for a while.";
    else if (!b.n) text = `No snapshots for ${DAYS[t.day]} ${fmtHour(t.hour)} yet (history since ${since}).`;
    else {
      text = `Average of ${b.n} snapshot${b.n === 1 ? "" : "s"} at this day and hour, from the last ${Math.round(p.window_days / 7)} weeks (history since ${since}).`;
      if (b.n < 8) text += " Few snapshots so far, so expect these numbers to shift as history builds.";
    }
    $("typical-coverage").textContent = text;
  }

  function renderList() {
    const head = $("traffic-list-h");
    const body = $("traffic-body");
    const col = $("traffic-col");
    if (t.mode === "now") {
      const evs = visibleEvents().sort((a, b) => CATS.findIndex((c) => c.key === a.cat) - CATS.findIndex((c) => c.key === b.cat) || a.road.localeCompare(b.road));
      head.textContent = `Active now (${evs.length})`;
      col.textContent = "Municipality";
      body.innerHTML = evs.length
        ? evs.map((e) => `<tr${e.id === t.selectedEvent ? ' class="selected"' : ""}><td colspan="2"><button type="button" data-event="${esc(e.id)}">
            <span class="ev-row"><span class="dot" style="background:${CAT[e.cat].color}"></span>
            <span><b>${esc(e.road)}</b>${e.dir ? ` <span class="muted">${esc(e.dir)}</span>` : ""}<br/>
            <span class="muted">${esc(e.subtype ?? CAT[e.cat].label)}${e.closure ? " · full closure" : ""}</span></span>
            <span class="num muted">${esc(ctx.rows.get(e.region_id)?.name ?? "")}</span></span></button></td></tr>`).join("")
        : `<tr><td colspan="2" class="empty">No active events of the selected types.</td></tr>`;
      return;
    }
    const b = t.patterns?.buckets[t.day * 24 + t.hour];
    head.textContent = `Busiest roads · ${DAYS[t.day]} ${fmtHour(t.hour)}`;
    col.textContent = "Avg. active";
    const roads = (b?.roads ?? [])
      .map(([name, ...v]) => [name, CATS.reduce((a, c, ci) => a + (t.cats.has(c.key) ? v[ci] : 0), 0)])
      .filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12);
    const top = roads[0]?.[1] || 1;
    body.innerHTML = roads.length
      ? roads.map(([name, v]) => `<tr><td colspan="2"><div class="road-row">
          <span>${esc(name)}</span><span class="num">${v.toFixed(2)}</span>
          <span class="road-bar"><span style="width:${(v / top) * 100}%"></span></span></div></td></tr>`).join("")
      : `<tr><td colspan="2" class="empty">${b?.n ? "No events of the selected types at this time." : "No history for this time yet."}</td></tr>`;
  }

  function renderFlow() {
    const usable = Boolean(t.flow.key) && !t.flow.error;
    $("flow-box").hidden = t.mode !== "now";
    const toggle = $("flow-toggle");
    toggle.disabled = !usable;
    toggle.checked = usable && t.flow.on;
    $("flow-refresh").hidden = !(usable && t.flow.on);
    const when = t.flow.loadedAt?.toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit" });
    $("flow-status").textContent = !t.flow.key
      ? "Not configured. Add the TOMTOM_API_KEY secret to show live speeds."
      : t.flow.error ?? (t.flow.on ? `Loaded ${when}, straight from TomTom by your browser; nothing is saved.` : "Off.");
    const legend = $("flow-legend");
    legend.hidden = !(t.mode === "now" && usable && t.flow.on);
    legend.innerHTML = '<span class="flow-title">Live speeds (TomTom): road colour vs its usual speed</span>' + FLOW_LEVELS.map((l) =>
      `<span class="flow-item"><span class="flow-line" style="background:${l.color};${l.outline ? `box-shadow:0 0 0 1.5px ${l.outline}` : ""}"></span>${l.label}</span>`).join("");
  }

  function render() {
    if (!t.loaded) return;
    renderFlow();
    renderControls();
    renderCats();
    renderStatus();
    renderLegend();
    renderCoverage();
    renderList();
  }

  // ------------------------------------------------------------------ detail card
  function renderDetail() {
    const e = t.live?.events.find((x) => x.id === t.selectedEvent);
    if (!e) return ctx.hideDetail();
    const c = CAT[e.cat];
    const rows = [
      ["Municipality", ctx.rows.get(e.region_id)?.name],
      ["Direction", e.dir],
      ["Lanes", e.lanes],
      ["Severity", e.severity],
      ["Started", e.start ? fmtWhen(e.start) : null],
      ["Last updated", e.updated ? fmtWhen(e.updated) : null],
    ].filter(([, v]) => v);
    ctx.showDetail(`
      <h3>${esc(e.road)}</h3>
      <p class="sub"><span class="dot" style="background:${c.color}"></span> ${esc(e.subtype ?? c.label)} · ${c.label}${e.closure ? " · <b>full closure</b>" : ""}</p>
      ${e.desc ? `<p class="ev-desc">${esc(e.desc)}</p>` : ""}
      <table class="raw info"><tbody>${rows.map(([k, v]) => `<tr><td>${k}</td><td>${esc(v)}</td></tr>`).join("")}</tbody></table>
      <p class="hint">Source: Ontario 511 (511on.ca), provided as is.</p>`);
  }

  function selectEvent(id, { fly = false } = {}) {
    const m = map();
    if (t.selectedEvent && layersReady()) m.setFeatureState({ source: "traffic-events", id: t.selectedEvent }, { selected: false });
    t.selectedEvent = id;
    const e = t.live?.events.find((x) => x.id === id);
    if (e && layersReady()) {
      m.setFeatureState({ source: "traffic-events", id }, { selected: true });
      if (fly) {
        const wide = m.getContainer().clientWidth > 800;
        m.flyTo({ center: [e.lon, e.lat], zoom: Math.max(m.getZoom(), 11.5), offset: wide ? [-180, 0] : [0, -80], duration: 700 });
      }
    }
    renderDetail();
    renderList();
  }

  // ------------------------------------------------------------------ hover / click
  function eventAt(point) {
    if (t.mode !== "now" || !layersReady()) return null;
    const pad = 6;
    const hits = map().queryRenderedFeatures([[point.x - pad, point.y - pad], [point.x + pad, point.y + pad]], { layers: ["traffic-points", "traffic-lines"] });
    const id = hits[0] && String(hits[0].properties.id).replace(/-line$/, "");
    return id ? t.live.events.find((e) => e.id === id) : null;
  }

  /** Tooltip HTML for whatever is under the cursor, or null. */
  function hover(e) {
    const ev = eventAt(e.point);
    if (ev) {
      const c = CAT[ev.cat];
      return { kind: "event", html: `<strong>${esc(ev.road)}${ev.dir ? ` · ${esc(ev.dir)}` : ""}</strong>
        <span class="dot" style="background:${c.color}"></span> ${esc(ev.subtype ?? c.label)}${ev.closure ? " · full closure" : ""}
        ${ev.lanes ? `<br/><span class="muted">${esc(ev.lanes)}</span>` : ""}` };
    }
    const f = map().queryRenderedFeatures(e.point, { layers: ["traffic-fill"] })[0];
    if (!f) return null;
    const id = f.properties.region_id;
    const name = esc(ctx.rows.get(id)?.name ?? id);
    if (t.mode === "now") {
      const evs = visibleEvents().filter((x) => x.region_id === id);
      const parts = CATS.filter((c) => t.cats.has(c.key)).map((c) => `${evs.filter((x) => x.cat === c.key).length} ${c.label.toLowerCase()}`);
      return { kind: "region", id, html: `<strong>${name}</strong>${parts.join(" · ")} <span class="muted">right now</span>` };
    }
    const b = t.patterns.buckets[t.day * 24 + t.hour];
    const i = t.regionIndex.get(id);
    if (!b?.n || i === undefined) return { kind: "region", id, html: `<strong>${name}</strong><span class="muted">No history for this time yet</span>` };
    const parts = CATS.map((c, ci) => (t.cats.has(c.key) ? `${b.regions[i][ci].toFixed(1)} ${c.label.toLowerCase()}` : null)).filter(Boolean);
    return { kind: "region", id, html: `<strong>${name}</strong>Typical ${DAYS[t.day]} ${fmtHour(t.hour)}: ${parts.join(" · ")}
      <br/><span class="muted">average active events</span>` };
  }

  function click(e) {
    const ev = eventAt(e.point);
    if (ev) selectEvent(ev.id);
    else if (t.selectedEvent) selectEvent(null);
  }

  // ------------------------------------------------------------------ wiring
  function update({ map: mapToo = true } = {}) {
    if (mapToo) {
      ensureFlowLayer();
      pushEvents();
      pushChoropleth();
      setVisible(ctx.isActive());
    }
    render();
    ctx.writeHash();
  }

  function bind() {
    $("traffic-day").innerHTML = DAYS.map((d, i) => `<button type="button" role="radio" data-day="${i}" aria-checked="false">${d}</button>`).join("");
    $("traffic-mode").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-mode]");
      if (!b) return;
      if (b.dataset.mode === t.mode) return;
      t.mode = b.dataset.mode;
      if (t.mode !== "now") {
        selectEvent(null);
        ctx.fitAll(); // patterns are region-wide; don't leave the view parked on one event
      }
      update();
    });
    $("traffic-day").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-day]");
      if (!b) return;
      t.day = Number(b.dataset.day);
      update();
    });
    $("traffic-hour").addEventListener("input", (e) => {
      t.hour = Number(e.target.value);
      update();
    });
    $("traffic-jump-now").addEventListener("click", () => {
      Object.assign(t, torontoNow());
      update();
    });
    $("traffic-cats").addEventListener("change", (e) => {
      if (e.target.checked) t.cats.add(e.target.value);
      else t.cats.delete(e.target.value);
      computeMax();
      update();
    });
    $("flow-toggle").addEventListener("change", (e) => {
      t.flow.on = e.target.checked;
      update();
    });
    $("flow-refresh").addEventListener("click", refreshFlow);
    $("traffic-body").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-event]");
      if (b) selectEvent(b.dataset.event, { fly: true });
    });
  }

  async function activate() {
    $("traffic-status").hidden = false;
    $("traffic-status").textContent = "Loading traffic data…";
    try {
      await load();
    } catch (err) {
      console.error(err);
      $("traffic-status").textContent = "Traffic data isn't available yet. Run `python pipeline/traffic.py --sample` locally, or wait for the Traffic workflow to publish it.";
      return;
    }
    $("traffic-status").hidden = true;
    computeMax();
    update();
    if (t.selectedEvent) renderDetail();
    clearInterval(t.timer);
    t.timer = setInterval(() => t.mode === "now" && refreshLive(), LIVE_REFRESH_MS);
  }

  function deactivate() {
    clearInterval(t.timer);
    setVisible(false);
  }

  function readHash(p) {
    if (p.get("tv") === "typical") t.mode = "typical";
    const d = Number(p.get("d")), h = Number(p.get("h"));
    if (p.has("d") && d >= 0 && d <= 6) t.day = d;
    if (p.has("h") && h >= 0 && h <= 23) t.hour = h;
    if (p.has("tc")) t.cats = new Set(p.get("tc").split(",").filter((k) => CAT[k]));
    if (p.get("tt") === "0") t.flow.on = false;
  }

  function writeHash(p) {
    p.set("tv", t.mode);
    if (t.mode === "typical") {
      p.set("d", t.day);
      p.set("h", t.hour);
    }
    if (t.cats.size !== CATS.length) p.set("tc", [...t.cats].join(","));
    if (!t.flow.on) p.set("tt", "0");
  }

  return {
    addLayers,
    activate,
    deactivate,
    bind,
    hover,
    click,
    readHash,
    writeHash,
    onMapReady: () => t.loaded && update(),
    clearSelection: () => selectEvent(null),
    hasSelection: () => Boolean(t.selectedEvent),
  };
}

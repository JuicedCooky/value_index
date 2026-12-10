// "Where am I?" - asks for the visitor's location, marks it on the map, names the GTA
// municipality it falls in, and drives the Recenter button.
//
// The position never leaves the browser: it is only compared against the region
// boundaries already loaded on the page.

const DISMISS_KEY = "gta-locate-dismissed";
const HOME_SOURCE = "home-region";

/** Ray-casting point-in-polygon on GeoJSON Polygon / MultiPolygon coordinates. */
function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inPolygon(pt, rings) {
  return inRing(pt, rings[0]) && !rings.slice(1).some((hole) => inRing(pt, hole));
}
function inFeature(pt, f) {
  const g = f.geometry;
  if (g.type === "Polygon") return inPolygon(pt, g.coordinates);
  if (g.type === "MultiPolygon") return g.coordinates.some((p) => inPolygon(pt, p));
  return false;
}

/**
 * ctx: { $, esc, getMap, features, fitAll, regionSummary(id) -> html|null, autoCentre() -> bool, onRegionClick(id) }
 */
export function createLocator(ctx) {
  const { $, esc } = ctx;
  const s = {
    pos: null,        // [lon, lat]
    accuracy: null,   // metres
    regionId: null,
    status: "idle",   // idle | asking | on | denied | blocked (denied before this visit) | unavailable
    watchId: null,
    marker: null,
    centredOnce: false,
  };

  const geoOK = "geolocation" in navigator && window.isSecureContext;

  // ------------------------------------------------------------------ map bits
  function addLayers(beforeId) {
    const map = ctx.getMap();
    if (map.getSource(HOME_SOURCE)) return;
    map.addSource(HOME_SOURCE, { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    // Dashed outline of "your" municipality, above the choropleths on both tabs.
    map.addLayer({
      id: "home-line", type: "line", source: HOME_SOURCE,
      paint: { "line-color": "#191919", "line-width": 2, "line-dasharray": [2, 1.5], "line-opacity": 0.85 },
    }, beforeId);
    pushMap();
    centreFirstTime();
  }

  function pushMap() {
    const map = ctx.getMap();
    if (!map?.getSource(HOME_SOURCE)) return;
    const f = s.regionId && ctx.features.features.find((x) => x.properties.region_id === s.regionId);
    map.getSource(HOME_SOURCE).setData({ type: "FeatureCollection", features: f ? [f] : [] });
    if (!s.pos) return;
    if (!s.marker) {
      const el = document.createElement("div");
      el.className = "you-dot";
      el.setAttribute("role", "img");
      el.setAttribute("aria-label", "Your location");
      s.marker = new maplibregl.Marker({ element: el }).setLngLat(s.pos).addTo(map);
    } else s.marker.setLngLat(s.pos);
  }

  function centreOnYou() {
    const map = ctx.getMap();
    if (!map || !s.pos) return;
    if (!s.regionId) return ctx.fitAll(); // outside the study area: the camera can't go there anyway
    map.flyTo({ center: s.pos, zoom: Math.max(map.getZoom(), 12), duration: 900 });
  }

  // ------------------------------------------------------------------ geolocation
  function start() {
    if (!geoOK) {
      s.status = "unavailable";
      return render();
    }
    if (s.watchId !== null) return centreOnYou();
    s.status = "asking";
    render();
    s.watchId = navigator.geolocation.watchPosition(onPosition, onError,
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 20_000 });
  }

  function onPosition(p) {
    s.pos = [p.coords.longitude, p.coords.latitude];
    s.accuracy = p.coords.accuracy;
    const hit = ctx.features.features.find((f) => inFeature(s.pos, f));
    s.regionId = hit ? hit.properties.region_id : null;
    s.status = "on";
    pushMap();
    centreFirstTime();
    render();
  }

  /** Fly to the visitor once, the first time both their position and the map are ready. */
  function centreFirstTime() {
    if (s.centredOnce || !s.pos || !ctx.getMap()?.getSource(HOME_SOURCE)) return;
    s.centredOnce = true;
    if (ctx.autoCentre()) centreOnYou();
  }

  function onError(err) {
    if (err.code === err.PERMISSION_DENIED) {
      if (s.watchId !== null) navigator.geolocation.clearWatch(s.watchId);
      s.watchId = null;
      s.status = "denied";
    } else if (!s.pos) {
      s.status = "unavailable"; // timeout / no fix yet: keep watching, a later fix replaces this
    }
    render();
  }

  // ------------------------------------------------------------------ UI
  function render() {
    const prompt = $("locate-prompt");
    const where = $("where-pill");
    const btn = $("recenter");
    const dismissed = localStorage.getItem(DISMISS_KEY) === "1";

    prompt.hidden = !(s.status === "idle" && geoOK && !dismissed);
    btn.title = s.pos && s.regionId ? "Centre the map on your location"
      : s.status === "idle" && geoOK ? "Show your location (asks your browser) and centre on it"
        : "Show the whole GTA";

    let html = "";
    if (s.status === "asking") html = '<span class="muted">Finding you…</span>';
    else if (s.status === "denied") html = '<span class="muted">Location is blocked. Allow it in your browser’s site settings to see your municipality.</span>';
    else if (s.status === "unavailable") html = `<span class="muted">${geoOK ? "Couldn’t get your location." : "Location isn’t available in this browser."}</span>`;
    else if (s.status === "on" && !s.regionId) html = "You’re <b>outside the GTA</b> area covered here";
    else if (s.status === "on") {
      const name = ctx.features.features.find((f) => f.properties.region_id === s.regionId)?.properties.name ?? "";
      const extra = ctx.regionSummary(s.regionId);
      html = `<span class="you-swatch" aria-hidden="true"></span><span>You’re in <b>${esc(name)}</b>${extra ? ` <span class="muted">· ${extra}</span>` : ""}</span>`;
    }
    where.innerHTML = html;
    where.hidden = !html;
    where.disabled = !(s.status === "on" && s.regionId);
  }

  function bind() {
    $("locate-yes").addEventListener("click", start);
    $("locate-no").addEventListener("click", () => {
      localStorage.setItem(DISMISS_KEY, "1");
      render();
    });
    $("recenter").addEventListener("click", () => {
      if (s.pos && s.regionId) centreOnYou();
      else if (s.status === "idle" && geoOK) start();
      else {
        if (s.status === "blocked") {
          s.status = "denied"; // now explain why it can't centre on them
          render();
        }
        ctx.fitAll();
      }
    });
    $("where-pill").addEventListener("click", () => {
      if (s.regionId) ctx.onRegionClick(s.regionId);
    });
    render();
    // If the visitor already allowed location for this site, use it without asking again.
    navigator.permissions?.query({ name: "geolocation" }).then((p) => {
      if (p.state === "granted") start();
      else if (p.state === "denied") {
        s.status = "blocked"; // blocked earlier: stay quiet until they press Recenter
        render();
      }
    }).catch(() => {});
  }

  return {
    bind,
    addLayers,
    /** Re-render the pill (e.g. when the tab or weights change the summary). */
    refresh: render,
    regionId: () => s.regionId,
  };
}

// Compare tab: plot any two metrics against each other, one dot per municipality.
//
// Plain SVG, no chart library. Linear or log axes, an optional least-squares trend
// line, Pearson r in plain words, hover tooltips, click-to-select (shares the
// detail card with the Livability tab) and a data table as the accessible view.

import { syncSelectInfo } from "./info.js?v=dev";

const DOT = "#2370cd";       // single series: the accent blue
const DOT_SEL = "#0e3d7e";   // selected municipality
const INK = "#191919";
const SURFACE = "#ffffff";

const R_INFO = "Pearson correlation, from −1 to +1. Near +1: both go up together. Near −1: one goes up " +
  "as the other goes down. Near 0: no straight-line relationship. It measures how tightly the dots " +
  "follow the trend line, not how steep the line is.";

/** "Nice" linear ticks covering [lo, hi]. */
function niceTicks(lo, hi, count = 5) {
  if (!(hi > lo)) [lo, hi] = [lo - 1, hi + 1];
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const e = raw / mag;
  const step = (e >= 7.5 ? 10 : e >= 3.5 ? 5 : e >= 1.5 ? 2 : 1) * mag;
  const a = Math.floor(lo / step) * step, b = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = a; v <= b + step / 2; v += step) ticks.push(Math.abs(v) < step / 1e6 ? 0 : v);
  return { lo: a, hi: b, ticks };
}

/** Log ticks at 1-2-5 × 10^k (or just 10^k when that would be crowded). Values are raw, not logged. */
function logTicks(lo, hi) {
  const a = Math.floor(Math.log10(lo)), b = Math.ceil(Math.log10(hi));
  const pick = (mults) => {
    const t = [];
    for (let k = a; k <= b; k++) for (const m of mults) t.push(m * 10 ** k);
    return t.filter((v) => v >= 10 ** a && v <= 10 ** b);
  };
  let ticks = pick([1, 2, 5]);
  if (ticks.length > 9) ticks = pick([1]);
  return { lo: Math.log10(10 ** a), hi: Math.log10(10 ** b), ticks };
}

function pearson(pts) {
  const n = pts.length;
  if (n < 3) return null;
  const mx = pts.reduce((s, p) => s + p.u, 0) / n, my = pts.reduce((s, p) => s + p.v, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (const p of pts) {
    sxy += (p.u - mx) * (p.v - my);
    sxx += (p.u - mx) ** 2;
    syy += (p.v - my) ** 2;
  }
  if (!sxx || !syy) return null;
  return { r: sxy / Math.sqrt(sxx * syy), slope: sxy / sxx, icept: my - (sxy / sxx) * mx };
}

function strength(r) {
  const a = Math.abs(r);
  return a < 0.1 ? "No clear" : a < 0.3 ? "Weak" : a < 0.5 ? "Moderate" : a < 0.7 ? "Strong" : "Very strong";
}

/**
 * ctx: { $, esc, rows (Map), metrics() -> [{key,label,short,fmt,tick,get(id,row),logDefault}],
 *        select(id), selected(), home(), detailOpen(), isActive(), changed(), writeHash() }
 */
export function createCompare(ctx) {
  const { $, esc } = ctx;
  const c = { x: "median_household_after_tax_income", y: "pct_commute_60plus", logX: null, logY: null, trend: true, hovered: null };

  const metric = (key) => ctx.metrics().find((m) => m.key === key);
  const isLog = (axis) => {
    const m = metric(c[axis]);
    const flag = axis === "x" ? c.logX : c.logY;
    return flag ?? Boolean(m?.logDefault);
  };

  function points() {
    const X = metric(c.x), Y = metric(c.y);
    const lx = isLog("x"), ly = isLog("y");
    const out = [];
    for (const [id, row] of ctx.rows) {
      const x = Number(X.get(id, row)), y = Number(Y.get(id, row));
      if (!Number.isFinite(x) || !Number.isFinite(y) || (lx && x <= 0) || (ly && y <= 0)) continue;
      out.push({ id, name: row.name, x, y, u: lx ? Math.log10(x) : x, v: ly ? Math.log10(y) : y });
    }
    return out;
  }

  // ------------------------------------------------------------------ sidebar
  function renderControls() {
    const opts = (sel) => ctx.metrics().map((m) =>
      `<option value="${m.key}"${m.key === sel ? " selected" : ""}>${esc(m.label)}</option>`).join("");
    $("cmp-x").innerHTML = opts(c.x);
    $("cmp-y").innerHTML = opts(c.y);
    const info = (k) => metric(k)?.info;
    syncSelectInfo($("cmp-x"), info);
    syncSelectInfo($("cmp-y"), info);
    $("cmp-logx").checked = isLog("x");
    $("cmp-logy").checked = isLog("y");
    $("cmp-trend").checked = c.trend;
  }

  function renderStats(pts) {
    const X = metric(c.x), Y = metric(c.y);
    const fit = pearson(pts);
    const box = $("cmp-stats");
    if (c.x === c.y) {
      box.innerHTML = '<p class="hint">Both axes show the same metric. Pick a different one for X or Y.</p>';
      return;
    }
    if (!fit) {
      box.innerHTML = `<p class="hint">Not enough data to measure a relationship (${pts.length} municipalities).</p>`;
      return;
    }
    const dir = fit.r > 0 ? "positive" : "negative";
    const words = Math.abs(fit.r) < 0.1 ? "No clear relationship"
      : `${strength(fit.r)} ${dir} relationship`;
    const sentence = Math.abs(fit.r) < 0.3 ? "Knowing one tells you little about the other."
      : `Municipalities with a higher ${esc(X.label.toLowerCase())} tend to have a ${fit.r > 0 ? "higher" : "lower"} ${esc(Y.label.toLowerCase())}.`;
    const logNote = isLog("x") || isLog("y") ? " Measured on the log scale shown." : "";
    box.innerHTML = `
      <div class="cmp-r"><span class="cmp-r-val" data-info="${esc(R_INFO)}">r = ${fit.r.toFixed(2).replace("-", "−")}</span>
        <span class="cmp-r-words">${words}</span></div>
      <p class="hint">${sentence} Based on ${pts.length} municipalities.${logNote} A correlation doesn't show that one causes the other.</p>`;
  }

  function renderTable(pts) {
    const X = metric(c.x), Y = metric(c.y);
    $("cmp-col-x").textContent = X.short;
    $("cmp-col-y").textContent = Y.short;
    $("cmp-col-x").dataset.info = `${X.label}. ${X.info ?? ""}`;
    $("cmp-col-y").dataset.info = `${Y.label}. ${Y.info ?? ""}`;
    const sel = ctx.selected();
    $("cmp-body").innerHTML = [...pts].sort((a, b) => b.x - a.x).map((p) =>
      `<tr${p.id === sel ? ' class="selected"' : ""}><td><button type="button" data-id="${p.id}">${esc(p.name)}</button></td>
        <td class="num">${esc(X.fmt(p.x))}</td><td class="num">${esc(Y.fmt(p.y))}</td></tr>`).join("");
  }

  // ------------------------------------------------------------------ chart
  function draw(pts) {
    const host = $("chart");
    const W = host.clientWidth, H = host.clientHeight;
    if (!W || !H) return;
    const X = metric(c.x), Y = metric(c.y);
    const lx = isLog("x"), ly = isLog("y");
    const wide = W > 800;
    const m = { l: 78, r: ctx.detailOpen() && wide ? 384 : 32, t: 70, b: 64 };
    const pw = Math.max(120, W - m.l - m.r), ph = Math.max(120, H - m.t - m.b);

    if (!pts.length) {
      host.innerHTML = `<p class="chart-empty">No municipality has values for both metrics${lx || ly ? " (log scales skip zero and negative values)" : ""}.</p>`;
      return;
    }
    const ext = (k) => [Math.min(...pts.map((p) => p[k])), Math.max(...pts.map((p) => p[k]))];
    const [x0, x1] = ext("x"), [y0, y1] = ext("y");
    const xs = lx ? logTicks(x0, x1) : niceTicks(x0, x1, Math.max(3, Math.round(pw / 110)));
    const ys = ly ? logTicks(y0, y1) : niceTicks(y0, y1, Math.max(3, Math.round(ph / 70)));
    const tx = (u) => m.l + ((u - xs.lo) / (xs.hi - xs.lo)) * pw;
    const ty = (v) => m.t + ph - ((v - ys.lo) / (ys.hi - ys.lo)) * ph;
    const fx = (raw) => tx(lx ? Math.log10(raw) : raw);
    const fy = (raw) => ty(ly ? Math.log10(raw) : raw);

    const parts = [];
    // Title + subtitle name the single series, so no legend box is needed.
    parts.push(`<text x="${m.l}" y="30" class="c-title">${esc(Y.label)} vs ${esc(X.label)}</text>`);
    parts.push(`<text x="${m.l}" y="50" class="c-sub">${W < 600 ? "Each dot is a municipality. Tap one for details."
      : "Each dot is a municipality. Hover for values, click to open its details."}</text>`);

    // Grid + ticks (recessive).
    for (const t of xs.ticks) {
      const x = fx(t);
      parts.push(`<line x1="${x}" x2="${x}" y1="${m.t}" y2="${m.t + ph}" class="c-grid"/>`);
      parts.push(`<text x="${x}" y="${m.t + ph + 18}" text-anchor="middle" class="c-tick">${esc(X.tick(t))}</text>`);
    }
    for (const t of ys.ticks) {
      const y = fy(t);
      parts.push(`<line x1="${m.l}" x2="${m.l + pw}" y1="${y}" y2="${y}" class="c-grid"/>`);
      parts.push(`<text x="${m.l - 8}" y="${y + 4}" text-anchor="end" class="c-tick">${esc(Y.tick(t))}</text>`);
    }
    parts.push(`<line x1="${m.l}" x2="${m.l + pw}" y1="${m.t + ph}" y2="${m.t + ph}" class="c-axis"/>`);
    parts.push(`<text x="${m.l + pw / 2}" y="${m.t + ph + 46}" text-anchor="middle" class="c-axis-title" data-info="${esc(X.info ?? "")}">${esc(X.label)}${lx ? " (log scale)" : ""}</text>`);
    parts.push(`<text transform="translate(18 ${m.t + ph / 2}) rotate(-90)" text-anchor="middle" class="c-axis-title" data-info="${esc(Y.info ?? "")}">${esc(Y.label)}${ly ? " (log scale)" : ""}</text>`);

    // Trend line (least squares in the plotted space), clipped to the plot.
    const fit = c.x !== c.y ? pearson(pts) : null;
    if (c.trend && fit) {
      const ua = xs.lo, ub = xs.hi;
      parts.push(`<clipPath id="c-clip"><rect x="${m.l}" y="${m.t}" width="${pw}" height="${ph}"/></clipPath>`);
      parts.push(`<line x1="${tx(ua)}" y1="${ty(fit.slope * ua + fit.icept)}" x2="${tx(ub)}" y2="${ty(fit.slope * ub + fit.icept)}" class="c-trend" clip-path="url(#c-clip)"/>`);
    }

    // Dots: plain ones first, then home, then selected on top.
    const sel = ctx.selected(), home = ctx.home();
    const order = [...pts].sort((a, b) => (a.id === sel) - (b.id === sel) || (a.id === home) - (b.id === home));
    for (const p of order) {
      const x = fx(p.x), y = fy(p.y);
      const isSel = p.id === sel, isHome = p.id === home, isHov = p.id === c.hovered;
      if (isHome) parts.push(`<circle cx="${x}" cy="${y}" r="12" class="c-home"/>`);
      parts.push(`<circle cx="${x}" cy="${y}" r="${isSel || isHov ? 8 : 6}" fill="${isSel ? DOT_SEL : DOT}"
        fill-opacity="${isSel || isHov ? 1 : 0.85}" stroke="${isSel ? INK : SURFACE}" stroke-width="2"/>`);
    }

    // Selective direct labels: selected, your municipality, and the extremes on each axis.
    const want = [];
    const add = (id, tag) => id && !want.some((w) => w.id === id) && want.push({ id, tag });
    add(sel, "");
    add(home, " (you)");
    const by = (k, dir) => pts.reduce((best, p) => ((dir > 0 ? p[k] > best[k] : p[k] < best[k]) ? p : best)).id;
    add(by("x", 1), ""); add(by("x", -1), ""); add(by("y", 1), ""); add(by("y", -1), "");
    const placed = [];
    for (const { id, tag } of want) {
      const p = pts.find((q) => q.id === id);
      if (!p) continue;
      const text = `${p.name}${tag}`;
      const w = text.length * 6.6 + 4, h = 14;
      let x = fx(p.x) + 11, y = fy(p.y) + 4, anchor = "start";
      if (x + w > m.l + pw) { x = fx(p.x) - 11; anchor = "end"; }
      const box = { a: anchor === "start" ? x : x - w, b: y - 11, w, h };
      if (placed.some((q) => box.a < q.a + q.w && q.a < box.a + box.w && box.b < q.b + q.h && q.b < box.b + box.h)) continue;
      placed.push(box);
      parts.push(`<text x="${x}" y="${y}" text-anchor="${anchor}" class="c-label${id === sel ? " sel" : ""}">${esc(text)}</text>`);
    }

    // Hit targets: bigger than the marks, on top of everything.
    for (const p of pts) parts.push(`<circle cx="${fx(p.x)}" cy="${fy(p.y)}" r="14" class="c-hit" data-id="${p.id}"/>`);

    const summary = `Scatter plot of ${Y.label} against ${X.label} for ${pts.length} municipalities` +
      (fit ? `, correlation r = ${fit.r.toFixed(2)}` : "") + ". The table in the sidebar lists the same values.";
    host.innerHTML = `<svg width="${W}" height="${H}" role="img" aria-label="${esc(summary)}">${parts.join("")}</svg>`;
  }

  function render() {
    if (!ctx.isActive()) return;
    $("tooltip").hidden = true; // values under the cursor may have just changed
    renderControls();
    const pts = points();
    renderStats(pts);
    renderTable(pts);
    draw(pts);
  }

  // ------------------------------------------------------------------ hover / click
  function tip(e, id) {
    const X = metric(c.x), Y = metric(c.y);
    const row = ctx.rows.get(id);
    const p = points().find((q) => q.id === id);
    if (!row || !p) return;
    const t = $("tooltip");
    t.innerHTML = `<strong>${esc(row.name)}${id === ctx.home() ? ' <span class="muted">(you)</span>' : ""}</strong>
      ${esc(X.label)} <b>${esc(X.fmt(p.x))}</b><br/>${esc(Y.label)} <b>${esc(Y.fmt(p.y))}</b>`;
    t.hidden = false;
    const host = $("chart").getBoundingClientRect();
    const x = e.clientX - host.left + 14, y = e.clientY - host.top + 14;
    t.style.left = `${Math.min(x, host.width - t.offsetWidth - 8)}px`;
    t.style.top = `${Math.min(y, host.height - t.offsetHeight - 8)}px`;
  }

  function bind() {
    const chart = $("chart");
    chart.addEventListener("mousemove", (e) => {
      const hit = e.target.closest?.("[data-id]");
      const id = hit?.dataset.id ?? null;
      if (id !== c.hovered) {
        c.hovered = id;
        draw(points());
      }
      if (id) {
        chart.style.cursor = "pointer";
        tip(e, id);
      } else {
        chart.style.cursor = "";
        $("tooltip").hidden = true;
      }
    });
    chart.addEventListener("mouseleave", () => {
      c.hovered = null;
      $("tooltip").hidden = true;
      draw(points());
    });
    chart.addEventListener("click", (e) => {
      const id = e.target.closest?.("[data-id]")?.dataset.id;
      ctx.select(id && id !== ctx.selected() ? id : null);
    });
    $("cmp-body").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-id]");
      if (b) ctx.select(b.dataset.id);
    });
    const change = (fn) => () => { fn(); render(); ctx.changed(); ctx.writeHash(); };
    $("cmp-x").addEventListener("change", change(() => { c.x = $("cmp-x").value; c.logX = null; }));
    $("cmp-y").addEventListener("change", change(() => { c.y = $("cmp-y").value; c.logY = null; }));
    $("cmp-logx").addEventListener("change", change(() => (c.logX = $("cmp-logx").checked)));
    $("cmp-logy").addEventListener("change", change(() => (c.logY = $("cmp-logy").checked)));
    $("cmp-trend").addEventListener("change", change(() => (c.trend = $("cmp-trend").checked)));
    $("cmp-swap").addEventListener("click", change(() => {
      [c.x, c.y] = [c.y, c.x];
      [c.logX, c.logY] = [c.logY, c.logX];
    }));
    new ResizeObserver(() => ctx.isActive() && draw(points())).observe(chart);
  }

  // ------------------------------------------------------------------ URL hash
  function readHash(p) {
    const keys = new Set(ctx.metrics().map((m) => m.key));
    if (keys.has(p.get("cx"))) c.x = p.get("cx");
    if (keys.has(p.get("cy"))) c.y = p.get("cy");
    const lg = (p.get("clog") || "").split(",");
    if (p.has("clog")) {
      c.logX = lg.includes("x");
      c.logY = lg.includes("y");
    }
    c.trend = p.get("ctr") !== "0";
  }

  function writeHash(p) {
    p.set("cx", c.x);
    p.set("cy", c.y);
    if (c.logX !== null || c.logY !== null) p.set("clog", [isLog("x") && "x", isLog("y") && "y"].filter(Boolean).join(","));
    if (!c.trend) p.set("ctr", "0");
  }

  /** Put a metric on the Y axis (used by the detail card's raw-metric buttons). */
  function setY(key) {
    if (!metric(key)) return;
    c.y = key;
    c.logY = null;
    render();
    ctx.writeHash();
  }

  return { bind, render, readHash, writeHash, setY, yKey: () => c.y };
}

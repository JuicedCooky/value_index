// Plain-language explanations of every metric, and a small hover/focus tooltip that shows
// them. Any element with a data-info="…" attribute gets the tooltip, including SVG text.

export const METRIC_INFO = {
  score:
    "Composite score: the weighted average of the four sub-scores, using your slider weights " +
    "(or just one factor in single-factor mode). 0 to 100, higher is a better fit for what you said " +
    "matters. It's relative to the other GTA municipalities, not an absolute grade.",
  housing_score:
    "Housing affordability sub-score, 0 to 100. Built from shelter cost as a share of after-tax " +
    "household income: the smaller the share, the higher the score. 100 is the most affordable " +
    "municipality in the GTA, 0 the least.",
  wages_score:
    "Local wages sub-score, 0 to 100. Built from median after-tax household income: higher income " +
    "scores higher. 100 is the highest-earning municipality in the GTA, 0 the lowest.",
  commute_score:
    "Short commute sub-score, 0 to 100. Built from the share of commuters whose one-way trip takes " +
    "60 minutes or more: the fewer long commutes, the higher the score.",
  livability_score:
    "Parks & livability sub-score, 0 to 100. Built from the share of land that is parks or green " +
    "space: more green space scores higher.",
  population:
    "Number of people living in the municipality, from the 2021 Census.",
  median_household_after_tax_income:
    "The middle household income after income tax: half of households earn more, half earn less. " +
    "From the 2021 Census, which reports 2020 incomes.",
  median_monthly_shelter_cost:
    "What a typical household pays per month for housing: rent or mortgage, plus utilities, property " +
    "taxes and condo fees. The average of the owner and renter medians, from the 2021 Census.",
  shelter_cost_to_income_pct:
    "A year of the median shelter cost as a percentage of median after-tax household income. Lower is " +
    "more affordable. It compares two area-wide medians, so it's an estimate for the area, not any one " +
    "household's actual burden.",
  pct_commute_60plus:
    "Share of commuters whose usual one-way trip to work takes 60 minutes or more (2021 Census). The " +
    "2021 Census was taken during the pandemic, when many people were working from home.",
  green_space_pct:
    "Share of the municipality's land covered by parks, nature reserves, gardens, golf courses, forests, " +
    "woods, meadows and recreation grounds, as mapped in OpenStreetMap. Mapping completeness varies " +
    "from place to place.",
};

/** Sub-scores share a note on how they're scaled. */
const SCALING_NOTE = " Extreme values are capped at the 5th and 95th percentiles before scaling, so one " +
  "outlier can't squash everyone else.";
for (const k of ["housing_score", "wages_score", "commute_score", "livability_score"]) METRIC_INFO[k] += SCALING_NOTE;

export const TRAFFIC_INFO = {
  incidents: "Unplanned events reported to Ontario 511: collisions, disabled vehicles, debris, police activity and similar.",
  construction: "Planned roadwork, including lane closures (often overnight) and long-running construction zones.",
  closures: "Roads fully closed in at least one direction, planned (such as weekend closures) or emergency.",
};

/** Show the data-info text of whatever the pointer or keyboard focus is on. */
export function initInfoTips() {
  const tip = document.createElement("div");
  tip.className = "info-tip";
  tip.setAttribute("role", "tooltip");
  tip.hidden = true;
  document.body.appendChild(tip);

  let current = null, timer = null, last = { x: 0, y: 0 };

  const place = (x, y) => {
    const pad = 12, w = tip.offsetWidth, h = tip.offsetHeight;
    let left = x + 14, top = y + 18;
    if (left + w > innerWidth - pad) left = Math.max(pad, x - w - 14);
    if (top + h > innerHeight - pad) top = Math.max(pad, y - h - 12);
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  };
  const show = (el, x, y) => {
    const text = el.dataset.info;
    if (!text) return;
    tip.textContent = text;
    tip.hidden = false;
    place(x, y);
  };
  const hide = () => {
    clearTimeout(timer);
    current = null;
    tip.hidden = true;
  };
  const target = (e) => e.target.closest?.("[data-info]");

  document.addEventListener("mouseover", (e) => {
    const el = target(e);
    if (el === current) return;
    hide();
    if (!el) return;
    current = el;
    last = { x: e.clientX, y: e.clientY };
    timer = setTimeout(() => current === el && show(el, last.x, last.y), 250);
  });
  document.addEventListener("mousemove", (e) => {
    last = { x: e.clientX, y: e.clientY };
    if (!tip.hidden) place(last.x, last.y);
  });
  document.addEventListener("mouseout", (e) => {
    if (current && !current.contains(e.relatedTarget)) hide();
  });
  // Keyboard users: show it under the focused control.
  document.addEventListener("focusin", (e) => {
    const el = target(e);
    if (!el) return hide();
    current = el;
    const r = el.getBoundingClientRect();
    show(el, r.left, r.bottom - 8);
  });
  document.addEventListener("focusout", hide);
  document.addEventListener("keydown", (e) => e.key === "Escape" && hide());
  // A <select>'s text changes with its value: callers keep data-info in sync, so refresh if open.
  document.addEventListener("change", (e) => {
    if (e.target === current && !tip.hidden) show(current, last.x, last.y);
  });
}

/** Keep a <select>'s tooltip on the chosen option, and give each option a native title too. */
export function syncSelectInfo(select, infoFor) {
  for (const o of select.options) {
    const t = infoFor(o.value);
    if (t) o.title = t;
  }
  select.dataset.info = infoFor(select.value) ?? "";
}

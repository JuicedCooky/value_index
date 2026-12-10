https://juicedcooky.github.io/value_index/

# GTA Affordability & Livability Index

A zero-backend dashboard that scores every municipality (Census Subdivision) in the Greater Toronto Area on four factors: **housing affordability**, **local wages**, **short commutes** and **parks & livability**. Visitors set their own weights and the composite 0–100 score, the choropleth and the ranking update instantly in the browser.

A second **Traffic** tab shows road disruptions from Ontario 511: collisions, construction and closures active right now, and the typical number active for any day of the week and hour.

- **Hosting:** static files on GitHub Pages (free, no server, no API keys)
- **Map:** MapLibre GL JS with the OpenFreeMap Positron basemap
- **Data refresh:** a weekly GitHub Actions run of a Python pipeline that commits new files to `public/data/`

---

## Repository layout

```
.
├── pipeline/
│   ├── requirements.txt      Python dependencies
│   ├── config.py             paths, source URLs, study area, indicator definitions, size budgets
│   ├── ingest.py             BRONZE: download raw data (or generate --sample data) into data/raw/
│   ├── transform.py          SILVER + GOLD: clean, join, validate, scale to 0-100, publish
│   ├── schemas.py            Pydantic row contracts + table/geometry checks
│   ├── traffic.py            Ontario 511 poller: live events + rolling day/hour history
│   └── manual/               optional hand-curated inputs (e.g. green_space.csv)
├── public/                   the website, deployed as-is to GitHub Pages
│   ├── index.html
│   ├── app.js                Livability tab, map, tabs
│   ├── traffic.js            Traffic tab
│   ├── styles.css
│   └── data/
│       ├── regions.topojson  simplified boundaries (id + name only)
│       ├── metrics.parquet   one row per region: raw values + sub-scores
│       ├── metrics.json      same table as compact JSON (browser fallback)
│       ├── meta.json         indicator labels, scaling bounds, provenance, warnings
│       ├── traffic_live.json      511 events active at the latest poll
│       └── traffic_patterns.json  average active events per day-of-week x hour
├── data/                     gitignored: raw/ (bronze), silver/, traffic/ (local history)
└── .github/workflows/
    ├── update-data.yml       weekly cron + manual run: pipeline -> commit public/data
    ├── traffic.yml           every 15 min: poll 511 -> traffic-data branch -> redeploy
    └── deploy-pages.yml      publishes public/ (+ latest traffic files) to GitHub Pages
```

## Data architecture (medallion)

```
           ingest.py                     transform.py                        transform.py
 sources ───────────────▶  BRONZE  ─────────────────────▶  SILVER  ──────────────────────▶  GOLD
 StatCan, OSM              data/raw/        parse, derive,      data/silver/   scale 0-100,      public/data/
 (or --sample)             untouched files  join, validate      typed parquet  validate, simplify committed + served
                           + manifest.json  (gate 1)                           (gate 2, size check)
```

| Layer | Location | In git? | Contents |
|---|---|---|---|
| Bronze | `data/raw/` | no | Downloads exactly as received, plus `manifest.json` saying what was ingested and in which format |
| Silver | `data/silver/` | no | One clean row per region with typed raw indicators; boundaries in EPSG:4326 |
| Gold | `public/data/` | **yes** | Size-budgeted artifacts the browser reads |

`ingest.py` never reshapes data, and `transform.py` never touches the network. A failed download therefore can't corrupt the published files, and you can re-run the transform offline as often as you like.

### Validation gates (`schemas.py`)

The pipeline refuses to publish if any of these fail:

- **Structure:** duplicate region IDs, missing IDs, malformed IDs (a CSDUID must be 7 digits), boundaries not in EPSG:4326
- **Rows (Pydantic `SilverRow`):** every indicator present and within plausible bounds. For example, income must be between 0 and $1M, commute share and green share between 0 and 100%, and shelter-to-income at most 200%. `NaN` counts as missing.
- **Geometry:** each region must have a non-empty, valid Polygon or MultiPolygon
- **Join:** regions with metrics but no boundary (or a boundary but no metrics) are reported in `meta.json` and shown as a banner in the UI
- **Gold (`GoldRow`):** every sub-score is finite and in [0, 100]; ranks are at least 1
- **Publish:** each file in `public/data/` is under 5 MB

By default any bad row fails the run. `--allow-drop` drops bad rows with a warning instead. The scheduled workflow uses it because StatCan suppresses figures for some very small CSDs, such as reserves.

## Data sources

| Indicator | Live source | Field(s) |
|---|---|---|
| Boundaries | StatCan 2021 Census Subdivision cartographic boundary file (`lcsd000b21a_e.zip`) | `CSDUID`, `CSDNAME`, filtered to CDs 3518 Durham, 3519 York, 3520 Toronto, 3521 Peel, 3524 Halton |
| Housing affordability | 2021 Census Profile (CSD) | Median monthly shelter costs for owned and for rented dwellings, averaged, ×12 ÷ median after-tax household income |
| Local wages | 2021 Census Profile (CSD) | Median after-tax income of household in 2020 |
| Commute stress | 2021 Census Profile (CSD) | "60 minutes and over" ÷ total commuting-duration count |
| Parks & livability | OpenStreetMap via the Overpass API, or your own `pipeline/manual/green_space.csv` | % of land area that is parks, nature reserves, gardens, golf courses, forest, woods or recreation grounds |

All URLs live in [pipeline/config.py](pipeline/config.py) and can be overridden from the command line. StatCan reorganises its download pages from time to time. If a live run 404s, find the current link on the [Census Profile download page](https://www12.statcan.gc.ca/census-recensement/2021/dp-pd/prof/details/download-telecharger.cfm) and pass `--profile-url`, or download the file yourself and pass `--profile-file`.

## Normalisation methodology

1. **Derive** the raw indicators per region, as in the table above.
2. **Winsorise:** clip each indicator to its 5th–95th percentile range across the regions. This only applies with at least 20 regions; smaller sets use plain min–max. Clipping stops one extreme municipality from squashing everyone else into a narrow band.
3. **Min–max scale** to 0–100.
4. **Flip inverse metrics.** For metrics where lower is better (shelter-cost-to-income and % commuting 60+ min), the score is `100 − scaled`. Every sub-score therefore means "higher is better".
5. **A constant column scores 50 everywhere**, so it can't change anyone's rank.
6. **Composite (in the browser):** `score = Σ(wᵢ · subscoreᵢ) / Σwᵢ` with slider weights from 0 to 10. Ranks use standard competition ranking (1, 2, 2, 4).

The scaling bounds used are written to `meta.json`, so every score can be traced back to its raw value. Scores are **relative to the GTA**: a 0 means the worst in this region, not unaffordable in absolute terms.

## Run it locally

Requires Python 3.10+ (tested on 3.12).

```bash
python -m venv .venv
# Windows: .venv\Scripts\activate    macOS/Linux: source .venv/bin/activate
pip install -r pipeline/requirements.txt

# 1. End-to-end test with synthetic data (no network needed)
python pipeline/ingest.py --sample
python pipeline/transform.py

# 2. Serve the site (fetch() does not work from file://)
python pipeline/serve.py   # serves public/ at http://localhost:8000 with caching off
# open http://localhost:8000
```

### Live data

```bash
python pipeline/ingest.py                 # StatCan boundaries + Census Profile + OSM parks
python pipeline/transform.py --allow-drop
```

Useful flags:

| Command | Flag | Purpose |
|---|---|---|
| `ingest.py` | `--force` | re-download cached files |
| `ingest.py` | `--profile-file PATH` | use a Census Profile CSV/ZIP you downloaded by hand |
| `ingest.py` | `--skip-osm` | skip the Overpass query; livability becomes a neutral 50 unless `manual/green_space.csv` exists |
| `ingest.py` | `--sample --seed N` | a different synthetic dataset |
| `transform.py` | `--allow-drop` | drop invalid rows instead of failing |

To use your own green-space figures, copy `pipeline/manual/green_space.example.csv` to `pipeline/manual/green_space.csv` and fill in one row per CSDUID. That file takes priority over OSM.

The Census Profile CSD file is large (hundreds of MB). `transform.py` streams it in chunks and keeps only GTA rows, so memory use stays modest.

## Deploy to GitHub Pages

1. Create a GitHub repo and push this project to the `main` branch:
   ```bash
   git init -b main && git add . && git commit -m "Initial commit"
   git remote add origin https://github.com/<you>/<repo>.git && git push -u origin main
   ```
2. In the repo, go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions**.
3. Go to **Settings → Actions → General → Workflow permissions** and choose **Read and write permissions**, so the data workflow can commit.
4. Go to **Actions → Deploy to GitHub Pages → Run workflow**, or push any change under `public/`. The site appears at `https://<you>.github.io/<repo>/`.
5. For the Traffic tab, add the `ONTARIO_511_KEY` secret and run the **Traffic** workflow once (see [Traffic tab → Setup](#setup)).
6. *(Optional)* Once a manual live run succeeds (**Actions → Update data → Run workflow → mode: live**), add the repository variable `DATA_MODE=live` under **Settings → Secrets and variables → Actions → Variables**. Scheduled runs use `sample` until you do.

**How the two workflows fit together:** `update-data.yml` runs every Monday at 06:17 UTC and on demand. It runs the pipeline and commits `public/data/` only when something changed. Commits made with `GITHUB_TOKEN` don't trigger `push` workflows, so `deploy-pages.yml` also listens for `workflow_run` on "Update data" and redeploys after each successful run.

## Traffic tab (Ontario 511)

### What it shows

Ontario 511 publishes **events**: collisions and other incidents, construction, and closures. It does **not** publish traffic speeds, volumes or travel times, and it keeps no history. So the tab shows disruptions, not congestion:

- **Right now:** every event active at the latest poll. Each event is a dot, plus a line for the affected stretch when 511 provides one. A dark ring marks a full closure. The sidebar lists the events; click one for its details. While the tab is open, the page re-fetches the live file every 5 minutes.
- **Typical by day & time:** pick a weekday and an hour (Toronto time). Each municipality is shaded by the average number of active events at that time, and the sidebar lists the busiest roads. These are averages over every 15-minute poll that fell in that slot during the last 8 weeks. The colour scale is fixed across all days and hours, so moving the slider compares like with like.
- The **Incidents / Construction / Closures** checkboxes filter both views.

### Live speeds (TomTom)

The "Right now" view can also colour the roads by current speed compared with their usual free-flow speed, using TomTom's Orbis traffic-flow raster tiles. On the speed overlay:

- **Loaded by the visitor's browser, on visit only.** Nothing is polled, proxied, saved or published by the pipeline, and there is no TomTom history.
- **Requests only happen while it's on screen:** the Traffic tab is open, the view is "Right now", and "Live speeds" is ticked. Typical mode and the Livability tab never call TomTom. Tiles are 512 px, about 4× fewer requests than the default size. They're limited to the GTA view area, and very deep zooms reuse zoom-16 tiles.
- **Refreshes only when asked:** visitors click **Refresh**; there's no automatic re-polling.
- **Switches itself off** if TomTom rejects the key (401/403) or the free allowance is used up (429), instead of retrying every tile.

**Setup:**
1. Create a key at developer.tomtom.com and stay on the free plan. On that plan, requests are blocked, not billed, once the monthly allowance is used up.
2. Add it as the repository secret `TOMTOM_API_KEY`.
3. Redeploy (**Actions → Deploy to GitHub Pages → Run workflow**). The deploy writes `public/runtime-config.json` into the published site only; it's gitignored and never committed. Without the secret, the toggle shows "Not configured".

**The key is public.** A key that browsers use directly can always be read by anyone who opens the site, and TomTom offers no way to lock it to your domain that I could find. The worst case is someone using up your free allowance, after which the overlay switches off until the next month. Use a dedicated key for this site.

**Test locally:** add `TOMTOM_API_KEY=...` to your `.env`, then:
```bash
python pipeline/runtime_config.py               # writes public/runtime-config.json (gitignored)
python pipeline/serve.py   # serves public/ at http://localhost:8000 with caching off
```

**Terms:** TomTom's API terms page couldn't be read when this was built, so whether its tiles may be shown over a non-TomTom basemap (OpenFreeMap here) wasn't confirmed. The map credits "© TomTom" whenever the overlay is on. Check TomTom's terms before relying on it publicly.

### How the history is built

`.github/workflows/traffic.yml` runs every 15 minutes:

1. Restores the rolling history from the `traffic-data` branch.
2. Runs `pipeline/traffic.py`, which makes one call to `https://511on.ca/api/v2/get/event` (the API allows 10 calls a minute).
3. Keeps events inside the GTA regions, tags each with its municipality, and records which events were active. Each event is stored once, with the time intervals it was observed. History older than 8 weeks is pruned.
4. Writes `traffic_live.json` and `traffic_patterns.json`.
5. Force-pushes everything to `traffic-data` as a **single commit**, so neither `main` nor the repository grows with each poll.
6. Starts `deploy-pages.yml`, which copies the two traffic files over the sample copies in `public/data/` before publishing.

The "Typical" view starts with very little data and fills in over the first few weeks. The sidebar shows how many snapshots each average is based on.

### Setup

1. Add your key as a repository secret: **Settings → Secrets and variables → Actions → New repository secret**, named `ONTARIO_511_KEY`. The key never appears in the code or the published site. Error messages from failed requests print it as `***`.
2. Under **Actions → Traffic → Run workflow**, start the first poll by hand. After that it runs every 15 minutes on its own.
3. Without the secret, the workflow skips with a warning, and the site keeps showing the sample traffic files committed in `public/data/`.

### Run it locally

```bash
python pipeline/traffic.py --sample          # 8 weeks of synthetic history, no key needed

python pipeline/traffic.py                   # live poll; history accumulates in data/traffic/ (gitignored)
```

For a live poll, give it your key in either of these ways. Neither one can end up in the repo:

- **A `.env` file** in the repo root (listed in `.gitignore`, so git never sees it):
  ```
  ONTARIO_511_KEY=your-key-here
  ```
- **An environment variable** for the current terminal only: `$env:ONTARIO_511_KEY="your-key-here"` in PowerShell, or `export ONTARIO_511_KEY=your-key-here` on macOS/Linux.

An environment variable wins over `.env` if both are set. In GitHub Actions the key comes only from the repository secret.

Running the live poll locally overwrites `public/data/traffic_*.json`. Don't commit those files from a local live run; the deploy workflow publishes the real ones.

### Limits

- Scheduled workflows can start several minutes late, and GitHub may skip runs when it's busy. Averages use whichever polls actually ran.
- GitHub disables scheduled workflows in a public repository after 60 days without repository activity. If the Traffic workflow stops, re-enable it on the Actions tab.
- Each poll triggers a Pages deploy, so about 4 per hour. That's within GitHub's guidance for Pages, but it's the main reason not to poll more often.
- Sample mode's events are synthetic, but they sit on real highway geometry from OpenStreetMap (`pipeline/sample_roads.geojson`, regenerate with `python pipeline/fetch_sample_roads.py`). Live events use the road shape 511 itself provides. The tab shows a banner while sample data is loaded.
- Data: Ontario 511, under the Open Government Licence – Ontario, provided "as is" without warranty. The footer carries this attribution, as the 511 developer agreement asks.

## Frontend notes

- **No build step.** Plain ES modules; MapLibre, topojson-client and hyparquet load from CDNs.
- **Parquet in the browser** uses [hyparquet](https://github.com/hyparam/hyparquet), about 10 KB. DuckDB-Wasm would be a 30+ MB download just to read one small table. If Parquet can't be decoded, the app falls back to `metrics.json` automatically.
- **Fast slider updates:** geometry is uploaded to MapLibre once. Slider moves only update each region's `feature-state` score, so recoloring takes milliseconds.
- **Single-factor view:** the "Score using" selector above the sliders (All / Housing / Wages / Commute / Parks) scores regions by one factor alone and turns the other sliders off. Your slider settings are kept and come back when you choose All.
- **Map and sort by any raw metric:** click a raw metric in a region's detail card, or choose it from the **Sort by** menu above the ranking. The map recolours by that raw value (darker = higher; population uses a log scale) and the ranking sorts by it. The ↓ High / ↑ Low button flips the order. Click the metric again, or choose "Score", to return to the composite score.
- **Shareable links:** weights, the single-factor choice, the mapped metric, the sort order and the selected region are kept in the URL hash, e.g. `#w=8,3,6,5&only=wages_score&m=population&asc=1&r=3520005`. The Traffic tab adds its view, day, hour and event-type filter, e.g. `#tab=traffic&tv=typical&d=1&h=17&tc=incidents`. Days run Monday = 0 to Sunday = 6.
- **Metric explanations:** hovering over, or tabbing to, any metric shows a short plain-language description of what it measures and where it comes from. That covers the weight labels, the single-factor buttons, the sort and axis dropdowns, table headers, the detail card, chart axis titles, the correlation value and the traffic categories. All the text lives in `public/info.js`. In an open dropdown list, each option also has a native tooltip, which Firefox shows but Chrome and Edge don't.
- **Compare tab:** a scatter plot of any two measures (composite score, the four sub-scores, or any raw metric), one dot per municipality (`public/compare.js`, plain SVG). It shows the Pearson correlation in plain words and an optional least-squares trend line. Each axis can be switched to a log scale, and population starts on one. It labels the extremes, your municipality and the selected one. A data table in the sidebar lists every value. Clicking a dot opens the same detail card as the map, where clicking a raw metric puts it on the Y axis. The link keeps the axes: `#tab=compare&cx=population&cy=score&clog=x`.
- **Your location:** a card at the bottom of the map offers to show which municipality you're in (`public/locate.js`). Your position stays in the browser: it's matched against the boundaries already on the page and never sent anywhere or saved. "Not now" is remembered in localStorage. If you allowed location before, it's used without asking. The **Recenter** button centres on you, or shows the whole GTA if you haven't shared your location or are outside it. A shared link that opens a region (`#r=…`) keeps its view instead of jumping to you.
- **`?basemap=none`** draws the choropleth on a plain background. The app also switches to that background automatically if OpenFreeMap can't be reached.
- **Accessibility:** the ranking table is a full text alternative to the map and supports keyboard selection. Escape closes the detail card.

## Limitations

- Census Subdivisions are municipalities, so the City of Toronto is a single region. For finer detail, switch the boundary file to Census Tracts (`lct_000b21a_e.zip`) and the profile to the CT-level download, and change `REGION_ID_PATTERN` in `schemas.py` to match CT codes.
- 2021 Census values change only once every five years. In live mode, the weekly run mainly refreshes OSM green space.
- OSM park coverage depends on how completely volunteers have mapped each area.
- Sample mode boundaries are Voronoi cells around approximate town centres, and its values are synthetic. The UI shows a banner whenever sample data is loaded.

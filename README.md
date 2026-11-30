# GTA Affordability & Livability Index

A zero-backend dashboard that scores every municipality (Census Subdivision) in the Greater Toronto Area on four factors: **housing affordability**, **local wages**, **short commutes** and **parks & livability**. Visitors set their own weights and the composite 0–100 score, the choropleth and the ranking update instantly in the browser.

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
│   └── manual/               optional hand-curated inputs (e.g. green_space.csv)
├── public/                   the website, deployed as-is to GitHub Pages
│   ├── index.html
│   ├── app.js
│   ├── styles.css
│   └── data/
│       ├── regions.topojson  simplified boundaries (id + name only)
│       ├── metrics.parquet   one row per region: raw values + sub-scores
│       ├── metrics.json      same table as compact JSON (browser fallback)
│       └── meta.json         indicator labels, scaling bounds, provenance, warnings
├── data/                     gitignored: raw/ (bronze) and silver/ layers
└── .github/workflows/
    ├── update-data.yml       weekly cron + manual run: pipeline -> commit public/data
    └── deploy-pages.yml      publishes public/ to GitHub Pages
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
python -m http.server 8000 --directory public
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
5. *(Optional)* Once a manual live run succeeds (**Actions → Update data → Run workflow → mode: live**), add the repository variable `DATA_MODE=live` under **Settings → Secrets and variables → Actions → Variables**. Scheduled runs use `sample` until you do.

**How the two workflows fit together:** `update-data.yml` runs every Monday at 06:17 UTC and on demand. It runs the pipeline and commits `public/data/` only when something changed. Commits made with `GITHUB_TOKEN` don't trigger `push` workflows, so `deploy-pages.yml` also listens for `workflow_run` on "Update data" and redeploys after each successful run.

## Frontend notes

- **No build step.** Plain ES modules; MapLibre, topojson-client and hyparquet load from CDNs.
- **Parquet in the browser** uses [hyparquet](https://github.com/hyparam/hyparquet), about 10 KB. DuckDB-Wasm would be a 30+ MB download just to read one small table. If Parquet can't be decoded, the app falls back to `metrics.json` automatically.
- **Fast slider updates:** geometry is uploaded to MapLibre once. Slider moves only update each region's `feature-state` score, so recoloring takes milliseconds.
- **Single-factor view:** the "Score using" selector above the sliders (All / Housing / Wages / Commute / Parks) scores regions by one factor alone and turns the other sliders off. Your slider settings are kept and come back when you choose All.
- **Map and sort by any raw metric:** click a raw metric in a region's detail card, or choose it from the **Sort by** menu above the ranking. The map recolours by that raw value (darker = higher; population uses a log scale) and the ranking sorts by it. The ↓ High / ↑ Low button flips the order. Click the metric again, or choose "Score", to return to the composite score.
- **Shareable links:** weights, the single-factor choice, the mapped metric, the sort order and the selected region are kept in the URL hash, e.g. `#w=8,3,6,5&only=wages_score&m=population&asc=1&r=3520005`.
- **`?basemap=none`** draws the choropleth on a plain background. The app also switches to that background automatically if OpenFreeMap can't be reached.
- **Accessibility:** the ranking table is a full text alternative to the map and supports keyboard selection. Escape closes the detail card.

## Limitations

- Census Subdivisions are municipalities, so the City of Toronto is a single region. For finer detail, switch the boundary file to Census Tracts (`lct_000b21a_e.zip`) and the profile to the CT-level download, and change `REGION_ID_PATTERN` in `schemas.py` to match CT codes.
- 2021 Census values change only once every five years. In live mode, the weekly run mainly refreshes OSM green space.
- OSM park coverage depends on how completely volunteers have mapped each area.
- Sample mode boundaries are Voronoi cells around approximate town centres, and its values are synthetic. The UI shows a banner whenever sample data is loaded.

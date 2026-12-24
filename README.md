# System Status Hub

Static, zero-build dashboard for monitoring web apps and background workers from the browser. It runs entirely client-side (HTML/CSS/JS only) and works on GitHub Pages and Cloudflare Pages with no build step.

The file `pulseboard_web_worker_status_dashboard.html` is the untouched design reference used for layout, spacing, Tailwind classes, dark theme, and components. It has not been modified.

## Features

- KPI cards: Total Services (web/worker breakdown), Operational, Degraded / Down, Avg Latency, 30d Uptime
- Overall status badge: All Systems Operational / Partial Degraded Performance / Major Outage (N Down)
- Filter tabs: All / Web / Worker / Issues / Paused
- All view groups services by type (Web, Worker, then custom types alphabetically) with per-group headers showing live count, status summary, and average latency; other tabs stay flat
- Search by name, URL, or tag; Grid and Table views
- 30-day uptime bar charts with hover tooltips per service
- Service detail slide-over drawer with SVG response-time chart and recent health-check logs
- Recent Activity & Incident Feed
- Add / Edit / Delete services, Pause / Resume monitoring
- Persists services (including status, latency, uptime history, and recent checks) and activity in browser `localStorage`
- 30-second auto-refresh sweep with Ping All Now and manual single-service ping
- Light/Dark theme toggle (persisted; not reset by Reset to services.json)
- Live browser health checks with graceful fallbacks
- Reset to services.json to discard local edits and reload the defaults

## File structure

| File | Purpose |
|------|---------|
| `index.html` | Markup: header, KPIs, controls, services grid/table, feed, drawer, modal, toasts |
| `styles.css` | Custom scrollbars, `status-pulse` animation, uptime-bar tooltips, drawer transition, small additions |
| `app.js` | All application logic: storage, real health checks, rendering, UI interactions |
| `services.json` | Default service definitions (6 services: 3 web, 3 worker) |
| `README.md` | This documentation |
| `LICENSE` | MIT license |
| `pulseboard_web_worker_status_dashboard.html` | Untouched design reference (read-only) |

## Configuring services.json

`services.json` is a top-level JSON array of service objects (a `{ "services": [...] }` wrapper is also accepted). It is loaded when there is no saved `localStorage` data. After editing it, use the footer **Reset to services.json** button (or clear site data) to reload. Reset asks for confirmation, re-fetches `services.json`, clears the activity feed, and keeps your theme preference.

### Schema

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique id (`^[A-Za-z0-9_-]{1,64}$`), auto-generated if invalid |
| `name` | string | Service display name |
| `type` | `"web" \| "worker" \| string` | Service category. `"web"` and `"worker"` are the built-in categories; custom values (for example `"edge-api"`) are preserved and grouped dynamically in the All view. Add-service UI offers Web/Worker only. |
| `url` | string | http/https endpoint URL |
| `expectedStatus` | number | Expected HTTP status (100–599, default 200) |
| `interval` | number | Configured interval in seconds (10–3600, default 30); stored and shown in the detail drawer. The auto-refresh sweep itself runs every 30 seconds for all active services. |
| `timeout` | number | Per-attempt request timeout in ms (500–30000, default 5000) |
| `tags` | string[] | Tag labels for search and display (`#` prefix optional, duplicates removed) |
| `notes` | string | Optional notes / runbook info |
| `paused` | boolean | Start paused (default false) |
| `slowThreshold` | number | Latency above this is degraded in ms (default 1500; set in `services.json`, new services added in the UI use 1500) |

### Example

```json
[
  {
    "id": "svc-1",
    "name": "My Newsboard",
    "type": "web",
    "url": "https://my-newsboard.pages.dev/",
    "expectedStatus": 200,
    "interval": 30,
    "timeout": 5000,
    "tags": ["web", "news", "pages"],
    "notes": "Newsboard frontend hosted on Cloudflare Pages.",
    "slowThreshold": 1500
  }
]
```

The default entries are the project's real web and Cloudflare Pages endpoints (3 web, 3 worker), and all six return `200` with `Access-Control-Allow-Origin: *`:

- **My Newsboard** — `https://my-newsboard.pages.dev/` (web)
- **PDF Reader** — `https://hwe-pdf-reader.pages.dev/` (web)
- **Interview Prep** — `https://kyowanghwe.github.io/interview-prep/` (web)
- **Hanoi Events Worker** — `https://hanoi-events.huycan19991999.workers.dev/events/hanoi` (worker)
- **Essential Commodities — Gold** — `https://essential-commodities.huycan19991999.workers.dev/gold` (worker)
- **Essential Commodities — Gas** — `https://essential-commodities.huycan19991999.workers.dev/gas` (worker)

The `essential-commodities` worker's root path only returns a `404` route index, so the defaults point directly at its `/gold` and `/gas` JSON routes. Auth-gated or origin-restricted endpoints (for example Cloudflare Access login redirects, workers requiring an `X-User-Id` header, or CORS allowlisted to a single site) are intentionally left out: from an arbitrary dashboard origin they can only report Degraded. Add them only if they expose a public `200` health route with CORS enabled for your dashboard's origin.

## How live health checks work (and limitations)

Checks run from the visitor's browser using `fetch`. Because this is a static page, results are subject to browser CORS policy:

| Outcome | Classification | Details |
|---------|---------------|---------|
| Operational | `operational` | HTTP status matches expected, latency under threshold |
| Slow | `degraded` | Status matches expected but latency exceeds `slowThreshold` |
| 4xx | `degraded` | Client error (`client-error`) |
| 5xx | `down` | Server error (`server-error`) |
| Unexpected status | `degraded` | HTTP status not matching expected |
| CORS blocked | `degraded` | Opaque `no-cors` fallback response (`cors`) |
| Timeout | `timeout` | Request aborted after `timeout` ms |
| Network error | `down` | DNS failure, offline, or blocked (`network`) |

A check starts with one CORS-mode `fetch`. If that fails at the network layer, it retries once in opaque `no-cors` mode to distinguish a CORS block from an unreachable endpoint; each attempt is bounded by `timeout`, so the worst case (both attempts timing out) takes up to twice `timeout` ms. A timeout is shown separately from Down, counts as an issue, and is included in the header's "(N Down)" total.

Mixed content limitation: an HTTPS page cannot probe `http://` endpoints. Non-CORS endpoints produce CORS errors in the browser DevTools network log by design; the app catches them and falls back to the opaque `no-cors` request.

Paused services are skipped by live checks and excluded from header health. Issues = degraded + down + timeout. Only status transitions are appended to the activity feed; manual pings and Ping All add a summary entry. The global sweep runs every 30 seconds (Pause/Resume in the header toggles it); `interval` in each service's config is display metadata and does not schedule separate timers.

Persistence keys: `system_status_hub_services_v1`, `system_status_hub_activity_v1`, `system_status_hub_theme`. An empty service list or a cleared activity feed is saved as `[]` and stays empty across reloads; use Reset to services.json to get the defaults back.

## Local preview

```bash
python3 -m http.server 8080
```

Then open http://localhost:8080. Do not open `index.html` directly via `file://` because fetching `services.json` is blocked. In that case the app shows "Could not load services.json — using built-in defaults. Serve over HTTP (see README)." and runs with two built-in fallback services.

## Deployment

### GitHub Pages

1. Push this repo to GitHub.
2. Settings → Pages → Build and deployment → Deploy from a branch → `main` / root (`/`).
3. No build step required.

### Cloudflare Pages

1. Connect the repository.
2. Framework preset: None.
3. Build command: empty.
4. Output directory: `/`.

All paths are relative, so both platforms work as-is. A `.nojekyll` file is not required for this file set.

## Validation

```bash
node --check app.js
python3 -m json.tool services.json > /dev/null
git diff --check
```

License: MIT. See `LICENSE`.

# Treefinder — Architecture & Subsystem Boundaries

This document maps **what each subsystem owns and why it exists** so contributors and agents can navigate ownership boundaries without relying on volatile internal symbol names.

## System Topology

```mermaid
flowchart LR
    subgraph Browser["Browser / PWA (React + TypeScript + Vite)"]
        UI["Single-Screen UI (Interactive Compass Logo)"]
        Sensors["Geolocation & Compass Permission / Sensor Hooks"]
        Geo["Pure Geodesic & Circular Heading Engine (src/geo/)"]
        Cache["Local Spatial Cell Cache (Memory / IndexedDB)"]
        SW["Service Worker (Offline App Shell)"]
    end

    subgraph Edge["Cloudflare Worker (worker/index.ts)"]
        Assets["Hashed /assets/* (404 on miss, immutable cache)"]
        SPA["SPA index.html Fallback & Security Headers"]
        TreeAPI["Grid-Quantized Tree Lookup & Edge Cache (/api/trees)"]
    end

    subgraph Data["Open Geospatial Data"]
        COG["Meta/WRI Canopy Height COGs (HTTP Range Requests)"]
        Fallback["Optional Fallback (e.g., OSM Overpass)"]
    end

    UI <--> Sensors
    UI <--> Geo
    Sensors --> Geo
    Geo <--> Cache
    Cache <--> TreeAPI
    Browser <--> Edge
    TreeAPI <--> COG
    TreeAPI -.->|Tile gap / outage| Fallback
```

## Subsystem Ownership

### 1. Single-Screen View Shell (`src/App.tsx`, `src/components/`)
- **Why**: Deliver one focused interaction with zero chrome — tap the compass logo, watch the center morph through a single expanding radar ring into the botanical directional arrow, read the distance above the compass, and see controls and GPS accuracy below.
- **Ownership**: Idle logo prompt state, single-ring radar search state, live compass (or static North-up degraded view with `No compass sensor` pill), distance/GPS accuracy readout, boxless retry/error states, and a responsive short-landscape split layout where the idle compass starts centered and slides left on activation alongside the right-hand readout and controls.

### 2. Sensors & Permission Lifecycle (`src/sensors/`)
- **Why**: Geolocation and DeviceOrientation behave differently across iOS Safari, Android Chrome, and desktop browsers, and drain battery if left running in background tabs.
- **Ownership**: Synchronous iOS compass permission (with stalled-prompt fallback timeout) on compass logo or retry tap, `watchPosition` lifecycle with sequence-guarded callbacks, transient GPS dropout resilience once active, and accuracy spike rejection across retries and `visibilitychange` pause/resume (via the testable `SensorController` state machine), platform heading normalization (`webkitCompassHeading` vs. tilt-compensated 3D `deviceorientationabsolute` + `screen.orientation.angle`), time-constant circular smoothing, degraded-mode detection, and debounced iOS compass calibration warnings.

### 3. Pure Geodesic & Heading Engine (`src/geo/`)
- **Why**: Bearing, distance, Web Mercator scaling, and compass wrap-around math are correctness-critical and must behave identically across latitudes and devices.
- **Ownership**: Coordinate validation, Haversine distance, forward azimuth, Mercator-to-WGS84 conversion with `cos(lat)` scaling, nearest-candidate selection, time-constant circular low-pass smoothing, and shortest-arc arrow rotation.

### 4. Local Spatial Cache & Fetch Orchestrator (`src/data/`)
- **Why**: Keep compass/walking updates instant and offline-resilient without hitting the network on every GPS update.
- **Ownership**: Snapping coordinates to a coarse privacy-preserving grid cell, requesting `/api/trees`, caching returned candidate trees in memory/IndexedDB, aborting stale in-flight fetches, bypassing both IndexedDB and browser HTTP cache (`cache: 'no-store'`) on explicit manual re-search (`forceRefresh`), and triggering refreshes only when nearing the cached coverage boundary.

### 5. Edge Worker, COG Reader & Security (`worker/`, `wrangler.json`, `public/_headers`)
- **Why**: Keep upstream reads bounded, fast, and shared across users via edge caching; avoid exposing exact user GPS upstream; protect stale PWA clients from chunk-load crashes.
- **Ownership**:
  - Serves `/assets/*` and missing static-extension paths (e.g., `/favicon.svg`, `*.png`, `*.json`) strictly from static assets with HTTP `404` (`no-store`) on misses, returns JSON `404` (`no-store`) for unknown `/api/*` paths, and serves SPA `index.html` for extensionless `GET`/`HEAD` routes (injecting the cookie-less Cloudflare Web Analytics beacon on production `GET` HTML responses only when `CF_WEB_ANALYTICS_TOKEN` is configured).
  - Serves `/api/trees` for validated, grid-quantized cells snapped to canonical `600 m` / `1200 m` tiers with full API security headers (`CORP: same-origin`), `Sec-Fetch-Site: cross-site` rejection, and per-IP `TREES_RATE_LIMITER` throttling on Edge Cache misses only. Emits one privacy-safe structured `trees_lookup` JSON log per cache miss (quantized `cellKey` only — zero raw GPS or client IP).
  - Stitches up to 4 overlapping zoom-10 CHMv2 quadkeys across tile seams and the antimeridian under a shared 12-tile cap, parses overview pyramids (skipping mask IFDs), fetches bounded coalesced HTTP `Range` blocks with edge-cached headers (including 24 h negative caching of `404` headers), extracts/merges candidates with bounded-box cluster filtering and adaptive uniform thinning, computes exact union inscribed-circle `effectiveRadiusMeters`, and falls back gracefully on missing tiles via an antimeridian-safe Overpass `around:` query (prioritizing tree nodes + compact forest/tree-row boundary vertices, detecting `remark` runtime/timeout errors, and honoring an isolate cooldown circuit breaker on `429`/`503`/`504`).
  - Enforces CSP, `Permissions-Policy` (`geolocation=(self)`), HSTS, and cache headers via `public/_headers`.

## Deployment Topology

| Trigger | Target | Workflow |
| :--- | :--- | :--- |
| Pull Request | None (verify only) | `.github/workflows/ci.yml` |
| Push to non-`main` branch | Dev Worker (`treefinder-dev.namlos.studio`) | `.github/workflows/deploy-dev.yml` |
| Push to `main` | **Production** (`treefinder.namlos.studio`) | `.github/workflows/deploy-prod.yml` |

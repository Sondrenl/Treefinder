# Treefinder — Domain Invariants

These invariants describe **what must remain true and why** across Treefinder's subsystems.

## Geospatial & Compass Math (`src/geo/`)

- **Explicit Coordinate Types (No Raw Tuples Internally)**: Represent WGS84 coordinates internally as `{ lat: number; lon: number }` with finite range checks (`-90..90`, `-180..180`). Convert to/from `[lon, lat]` or Web Mercator (`EPSG:3857`) strictly at external dataset boundaries so axis swaps cannot silently occur.
- **True Geodesic & High-Latitude Accuracy**: Compute distance in SI meters (Haversine or WGS84) and initial forward bearing in clockwise degrees (`0° = North`, `[0, 360)`). When reading Web Mercator rasters (such as CHMv2 COGs), account for `cos(lat)` ground-scale distortion (`groundMetersPerPixel = mercatorPixelSize * cos(lat)`) when computing search radii and pixel-to-coordinate mappings — never treat Web Mercator meters as ground meters.
- **Wrap-Around-Safe Angular Math**: All relative bearing deltas, compass arrow rotations, and heading smoothing must use circular math (shortest-arc delta in `(-180, 180]` and `atan2(sin, cos)` smoothing). Never linearly average or interpolate raw degrees across the `359° / 0°` seam.
- **Pure, Deterministic Core**: Keep `src/geo/` pure TypeScript with zero DOM, sensor, or network dependencies so high latitudes (`60°–70° N`), antimeridian (`±180°`), zero-distance, and `359°/0°` wrap cases are directly unit-testable.

## Sensors, Permissions & Single-Screen Flow (`src/sensors/`, `src/App.tsx`)

- **Tap-Gated Permission Synergy**: Tapping the compass logo (or retry control) is the single user-gesture entry point. Any iOS `DeviceOrientationEvent.requestPermission()` call must happen synchronously inside that click handler before awaiting unrelated async work, or Safari will reject it.
- **Cross-Platform Heading Integrity**:
  - iOS Safari: use clockwise `webkitCompassHeading` (checking `webkitCompassAccuracy` when present).
  - Android / Chromium: use `deviceorientationabsolute` with `(360 - alpha + screenOrientationAngle) % 360`.
  - Relative-only `deviceorientation` (`absolute !== true` without `webkitCompassHeading`) must **never** drive a North-referenced compass arrow.
- **Honest Degraded Compass & GPS Recovery**: If compass orientation is unavailable, unsupported (desktop), or denied, never display a frozen arrow pretending to rotate live — switch cleanly to a North-up static bearing dial + cardinal text (e.g., `"48 m NE"`) and label live compass as unavailable. If GPS is denied, unavailable, or times out, surface an actionable error and allow retrying without reloading the page.
- **Battery & Listener Hygiene**: Pause or tear down `watchPosition` and orientation listeners when `document.visibilityState === 'hidden'` or on unmount/reset. Never accumulate duplicate listeners across retries.

## Canopy / Tree Detection & Spatial Caching (`src/data/`, `worker/`)

- **Bounded Radial Search & Noise Filtering**: Canopy-height raster searches (e.g., Meta/WRI CHMv2 COGs) must enforce a minimum canopy height threshold (e.g., `>= 3 m`) and minimum cluster filter to avoid single-pixel noise/hedges, cap maximum search radius and byte/tile reads per request, and handle "no tree found within max radius" cleanly without infinite expansion.
- **Honest Uncertainty**: Satellite-derived canopy maps and map datasets are snapshots with multi-meter positional uncertainty. Present distance with appropriate precision (rounded meters, never false centimeter precision) and reflect GPS accuracy (`±Xm`) honestly.
- **Local Nearest-Tree Recomputation**: Once candidate tree coordinates for the user's spatial cell are cached locally, recompute nearest tree, distance, and bearing **entirely on-device** as the user walks or turns. Never trigger a network request on every `watchPosition` or compass tick; refetch only when the user approaches the edge of the cached search radius or explicitly refreshes.
- **Provider Isolation & Resilience**: Keep upstream dataset decoding (COG `Range` reader, optional OSM fallback) behind a narrow typed interface returning normalized tree candidates. Enforce upstream timeouts and handle `429`/`5xx`/missing tiles gracefully with stale-cache fallback.

## Privacy, Edge Worker & Environments (`worker/`, `public/`, `wrangler.json`)

- **Location Privacy by Default**: Exact user GPS coordinates stay on-device. Queries sent to the Worker and upstream data sources must snap to a coarse spatial grid cell so raw user coordinates are never transmitted upstream or written to Worker logs.
- **Strict Upstream Allowlist & Input Bounds**: The Worker API route must validate and clamp all parameters (grid cell / bounds / radius) and fetch only from an explicit HTTPS allowlist of configured dataset hosts (e.g., the specific AWS Open Data bucket / fallback host) to prevent SSRF and open-proxy abuse.
- **Stale-Chunk Resilience**: Missing `/assets/*` requests must return HTTP `404` (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`) — never the SPA `index.html` fallback — so stale PWA clients detect missing hashed chunks and recover.
- **Strict Security Headers & `Permissions-Policy`**: Preserve strict CSP, `X-Frame-Options: DENY`, HSTS, immutable `/assets/*` caching, and `no-store` on `/sw.js` in `public/_headers`. Explicitly allow `geolocation=(self)` (and orientation sensors where applicable) in `Permissions-Policy` while denying unused browser capabilities.
- **Prod vs. Dev Isolation**: Keep production (`treefinder.namlos.studio` / `treefinder`) strictly isolated from dev/local (`treefinder-dev.namlos.studio` / `treefinder-dev` / `localhost`).

## Frontend UX & Accessibility (`src/`)

- **Single-Screen Simplicity & Instant Startup**: Keep the initial screen minimal (interactive compass logo -> radar search -> live directional arrow) with zero heavy map-SDK bundles on the critical path.
- **Outdoor Legibility & Reduced Motion**: Maintain high contrast for bright-sunlight readability, respect `prefers-reduced-motion` on compass rotation animations, and throttle `aria-live` updates so live degree ticks do not flood screen readers.

## Testing (`tests/`)

- **Real Behavior & Failure Modes**: Prefer pure-logic and integration tests over brittle mocks. Cover geodesic math (high latitudes, antimeridian), circular heading smoothing/wraparound, iOS vs. Android heading normalization, Web Mercator `cos(lat)` scaling, canopy radial search & noise filtering, malformed/empty upstream payloads, Worker input validation/SSRF rejection, and `/assets/*` 404 routing.
- **No Test-Only Production Hacks**: Never add test-only exports or production runtime guards solely to make tests pass.

# Treefinder

Single-screen, privacy-first Progressive Web App that points directly to the nearest detected tree.

Tap the compass logo once to grant device geolocation and compass orientation. The center tree transforms into a radar search animation and then into a live arrow pointing toward the nearest detected tree (falling back honestly to a North-up bearing dial when a live compass is unavailable). Exact GPS coordinates remain on your device — only a coarse ~450 m grid cell center is queried through the Cloudflare Worker edge proxy.

## Environments

| Environment | URL | Worker |
| :--- | :--- | :--- |
| Development | `https://treefinder-dev.namlos.studio` | `treefinder-dev` |
| Production | `https://treefinder.namlos.studio` | `treefinder` |

GitHub Actions deploys non-`main` branches to dev and `main` to production via Cloudflare Workers with Static Assets (configure `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets before enabling automated CI deploys).

## Local Development & Verification

```bash
npm install
npm run dev          # Vite frontend dev server (proxies /api -> localhost:8787)
npm run dev:worker   # Local Cloudflare Worker runtime (wrangler dev --env dev)
npm run check        # Full offline gate: typecheck, lint, deadcode, tests, build
```

All automated checks run completely offline with zero cloud or upstream credentials.

## Architecture & Design

- [Architecture & Subsystem Boundaries](docs/ARCHITECTURE.md)
- [Design System](docs/DESIGN_SYSTEM.md) — adapted from `Sondrenl/Focus-timer`
- [Domain Invariants](.agents/rules/domain-invariants.md)

## Data Attribution & Uncertainty

- **Primary canopy data**: Meta & WRI High Resolution Canopy Height Maps v2 (CHMv2, `dataforgood-fb-data` on AWS Open Data, read via bounded HTTP `Range` requests).
- **Fallback vector data**: OpenStreetMap contributors via Overpass API (ODbL).

Satellite-derived canopy maps are historical snapshots with multi-meter positional uncertainty. Distances are shown in rounded meters alongside device GPS accuracy (`±Xm`).

## AI Declaration

This project uses AI coding agents at the `copilot` level under human direction and review. See [AI-DECLARATION.md](AI-DECLARATION.md) for process-level details, verification standards, and contributor expectations.

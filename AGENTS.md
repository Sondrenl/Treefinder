# Treefinder — Agent Guide

Treefinder is a single-screen, local-first Progressive Web App that shows the direction and distance to the nearest tree. Tapping the compass logo activates device geolocation and compass orientation, morphing the center tree into a radar search animation and then into a live directional arrow using cached canopy/map data served through a Cloudflare Worker edge proxy.

- **Domain invariants**: Read [`.agents/rules/domain-invariants.md`](.agents/rules/domain-invariants.md) for non-negotiable geospatial, sensor, canopy-data, privacy, edge, and testing guarantees.
- **Subsystem map**: Read [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) when you need ownership boundaries across the UI shell, sensors, geospatial engine, local cache, and Cloudflare Worker.

## Engineering Rules

These rules define **what must hold and why**. Keep them lean and prune any rule a future model follows unprompted.

1. **Replace Obstructing Patterns (Outcome Over Legacy)**: When an existing internal pattern blocks a cleaner fix, replace it to satisfy the product guarantee rather than layering compatibility adapters onto legacy mechanics.
2. **YAGNI & Lean Scope**: Build only what the current requirement demands. Treefinder is intentionally a single-screen utility — do not add accounts, databases, map-tile renderers, multi-page navigation, or speculative abstractions unless explicitly requested. Keep diffs surgical and proportional to the task.
3. **Deletion & Simplification First**: Dead code, superseded paths, and legacy shims cause regressions. When fixing or replacing behavior, investigate whether obsolete code is the root cause and **delete it across the full vertical slice** (code, types, helpers, Worker routes, storage keys, styles, and obsolete tests) rather than patching around it. Never keep commented-out code or test-only production escape hatches.
4. **Root-Cause Fixes Over Symptom Suppression**: Fix underlying defects rather than masking symptoms with broad `try/catch` swallowing, type escapes (`as any`, `@ts-ignore`), or weakened assertions. Catch only specific, expected failure modes with deliberate recovery.
5. **Keep Docs & Instructions in Sync**: Whenever a change alters invariants, verification commands, deployment boundaries, or subsystem ownership referenced in `AGENTS.md`, `.agents/`, `docs/ARCHITECTURE.md`, or `README.md`, update or remove the affected references in the same change.

## Verification Gates

Run `npm run check` before claiming any change is complete. **It runs completely offline with zero live upstream or cloud credentials** (COG/map fetches and browser sensors are stubbed at their boundaries in tests).

| Command | What It Verifies |
| :--- | :--- |
| `npm run check` | Full gate: all TypeScript projects, Biome lint, Knip dead-code check, Vitest suite, and Vite production build |
| `npm run typecheck` | Typechecks frontend/worker (`tsconfig.json`) and tests (`tsconfig.test.json`) |
| `npm run lint` | Biome error-level static analysis (`npm run lint:all` for hook-dependency and a11y warnings) |
| `npm run deadcode` | Knip check for unused files, exports, types, and dependencies |
| `npm test` | Full Vitest suite (`npx vitest run tests/<file>.test.ts` for targeted runs) |
| `npm run build` | Production TypeScript + Vite bundle |
| `npm run format:check` | Opt-in Biome formatting check (`npm run format` to apply) |

Automated checks do **not** cover real GPS drift, mobile magnetometers (iOS Safari `webkitCompassHeading` vs. Android `deviceorientationabsolute`), iOS tap-gated permission prompts, outdoor sunlight legibility, or live upstream COG/map latency. On sensor, UI, or data-provider changes, state clearly what was and was not verified on a real device.

For high-risk changes (geodesic/heading math, canopy/radial search, sensor permission/lifecycle state machines, Worker proxy/caching/privacy, or CSP/`Permissions-Policy`), also run the `clean-room-audit` skill before claiming completion; skip it for low-risk edits.

## Ask First (Escalation Boundaries)

Pause and confirm with the user before:
- Changing canopy/map data providers, licensing terms, or adding new npm dependencies.
- Relaxing CSP, `Permissions-Policy`, CORS, or Worker upstream fetch allowlists.
- Transmitting or logging unquantized/precise user GPS coordinates outside the device.
- Performing any Cloudflare write action (Worker, DNS, KV/R2, or route changes — treat Cloudflare tools as read-only by default, and let GitHub Actions handle deploys).
- Pushing a branch to GitHub (any non-`main` push triggers live dev deploys).

## Git, Secrets & Deployment Boundaries

Deployment workflows trigger directly on git pushes (`.github/workflows/deploy-dev.yml`, `.github/workflows/deploy-prod.yml`) and run full verification before deploying; always run `npm run check` locally before pushing:

- **Never push directly to `main`**: Pushes to `main` automatically deploy to **production** (`treefinder.namlos.studio` / `treefinder`).
- **Non-`main` pushes auto-deploy to dev**: Pushing any feature/fix branch deploys to the **dev** Cloudflare Worker (`treefinder-dev.namlos.studio` / `treefinder-dev`).
- **Never run manual production deploy commands or mutate production infrastructure**: Never modify `treefinder` or `treefinder.namlos.studio` via CLI or Cloudflare/MCP tools (read-only inspection of `treefinder-dev` / `treefinder-dev.namlos.studio` is fine).
- **Never print, commit, or hardcode secrets** (`.env.local`, API keys, or deploy tokens).
- Use topic branches (`feat/...`, `fix/...`, `perf/...`, `chore/...`) and Conventional Commits (`feat(scope):`, `fix(scope):`, `perf(scope):`, `refactor(scope):`, `test:`, `chore(scope):`).

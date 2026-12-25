---
name: clean-room-audit
description: >-
  Run after implementing high-risk changes (geodesic/heading math, canopy radial
  search, sensor permission/lifecycle state machines, Worker proxy/caching/privacy,
  or CSP/Permissions-Policy) before claiming done, using a fresh read-only
  subagent. Skip for small, low-risk edits.
---

# Clean-Room Audit

A clean-room audit counters author confirmation bias by having an independent, read-only subagent inspect a change cold — with **no** authoring conversation history.

## When to Use vs. Skip

- **Run a clean-room audit** when changes affect:
  - Geodesic math, Web Mercator `cos(lat)` scaling, heading normalization, or circular angle smoothing (`src/geo/`)
  - Tap-gated iOS permission flow, geolocation/compass hooks, or `visibilitychange` cleanup (`src/sensors/`)
  - Worker `/api/trees` proxy, COG `Range` parsing, radial search bounds, coordinate quantization, caching, or upstream allowlists (`worker/`)
  - Edge routing, `/assets/*` 404 behavior, Service Worker caching, CSP, or `Permissions-Policy`
  - Race conditions between rapid GPS updates and in-flight tree lookups
- **Skip** for low-risk edits (copy/docs, isolated styling, straightforward unit tests).

## What the Audit Must Evaluate

Provide the fresh read-only subagent with **only** the raw target diff (or branch comparison against `main`) and pointers to `AGENTS.md` and `.agents/rules/domain-invariants.md`. **Never** pass the authoring agent's summary, plan, or rationale — instruct the auditor to verify claims directly against source code. Inspect cold for:

1. **Geospatial & Sensor Correctness**: Lat/lon swaps, uncompensated Web Mercator `cos(lat)` distortion, `359° -> 0°` needle wraparound bugs, missing `screen.orientation.angle` adjustment, async calls breaking iOS `requestPermission()` user-gesture binding, or relative `deviceorientation` masquerading as North.
2. **Privacy & Edge Security**: Unquantized user coordinates sent upstream or logged, unbounded COG byte/radius reads, SSRF/open-proxy gaps, or CSP/`Permissions-Policy` regressions.
3. **Request Races & Resource Leaks**: Stale async tree lookups clobbering newer positions, per-tick refetch loops, or leaked sensor listeners when backgrounded/unmounted.
4. **Dead Code & YAGNI**: Speculative features, unused options, or workarounds layered on broken code that should be deleted.
5. **Missing Negative Tests**: Uncovered high-latitude/antimeridian cases, empty/noisy canopy blocks, upstream `429`/`504` timeouts, or denied GPS/compass permissions.

## Exit Criteria

- Triage every concrete finding by severity; fix real bugs at their root cause and add regression tests for confirmed failure modes.
- Re-run `npm run check` after addressing findings.

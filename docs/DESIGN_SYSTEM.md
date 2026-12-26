# Treefinder — Design System

Treefinder inherits the **Luminous Cotton** Material Design 3 design language from `Sondrenl/Focus-timer`, adapted from purple focus chrome to a high-contrast **Botanical Forest Green** palette tuned for outdoor daylight readability.

## Light-Only Palette (`src/index.css`)

| Role | Token | Hex | Usage |
| :--- | :--- | :--- | :--- |
| Primary | `--color-md-primary` | `#285C45` | Compass rose linework, idle prompt, expanding radar ring, primary recovery actions |
| Primary Hover | `--color-md-primary-hover` | `#1E4735` | Hover fill for primary actions |
| Primary Container | `--color-md-primary-container` | `#D8F3DC` | Soft botanical container tint (defined token) |
| On Primary Container | `--color-md-on-primary-container` | `#081C15` | High-contrast label ink on primary container (defined token) |
| Secondary Container | `--color-md-secondary-container` / `-hover` | `#E6F2EB` / `#D5E8DD` | Secondary tonal action (`Search again`), ink `#132A20` |
| Canvas / Background | `--color-md-background` | `#FFFFFF` | Pure light canvas (zero gradients or glassmorphism) |
| Cotton Ladder | `--color-md-surface-container-high` / `-highest` | `#EEEFF3` / `#E2E5EA` | Circular icon buttons (`New search`, `Stop compass`) |
| Primary Ink | `--color-md-on-surface` | `#1E1B16` | Distance numerals, titles, icon buttons |
| Secondary Ink | `--color-md-on-surface-variant` | `#4B5563` | Distance unit, plain-text GPS accuracy, supporting empty/error copy |
| Outline / Hairline | `--color-md-outline` / `outline-variant` | `#71717A` / `#E5E7EB` | Subtle neutral palette tokens |

## Typography

Self-hosted in `src/assets/fonts/` (preloaded via Vite):

- **Sans**: `Roboto Flex` (`300–900` variable)
- **Mono**: `Droid Sans Mono` (`400`), always paired with `tabular-nums` on live distance and GPS accuracy readouts.

## Shape, Elevation & Hero Workspace

- **Cardless, Rounded Controls**: No boxed or outlined cards for empty/error states — messages render as clean centered text directly on `#FFFFFF`. Interactive buttons and status pills use `rounded-full`.
- **Whisper Elevation**: `shadow-xs` on circular icon buttons and primary expand button, `shadow-elevation-1` on GPS retry button.
- **Logo-First Centerpiece**: The interactive `CompassDial` (`min(18rem, 82vw, 44dvh)` / `sm:` `min(20rem, 82vw, 44dvh)`) sits anchored in the center row of a locked, non-scrollable 3-row viewport grid (`h-full overflow-hidden`, `grid-rows-[minmax(0,1fr)_auto_minmax(min-content,1fr)]`) with no header, footer, or surrounding button:
  - **Top slot**: `"Tap to find a tree"` (`text-xl sm:text-2xl`) when idle, or the live distance readout (`text-5xl sm:text-6xl`) when a tree is located.
  - **Center slot**: Separate GPU-composited HTML layers (`will-change`, `translateZ(0)`) for the rotating vector compass rose, counter-rotating upright `N`/`E`/`S`/`W` serif labels, tree logo artwork (`src/assets/logo-tree.webp`), expanding radar ring, and botanical tree arrow (`src/assets/logo-arrow.webp`). Rotation is driven by a critically damped `requestAnimationFrame` spring (`SPRING_OMEGA = 10.0`) and stays locked North-up until a tree is located.
  - **Bottom slot**: Circular **New search** (static icon, fresh lookup) and **Stop compass** buttons, plain-text `GPS ±Xm` accuracy below them, and stacked `Paused` / `No compass sensor` / conditional `Calibrate compass` pills below that. Boxless empty (`No trees found within {radius} m.`) and error (`Lookup unavailable` / GPS errors) states omit technical jargon and HTTP status codes.
- **Radar Ring Animation (`src/index.css`)**: Single expanding ring (`2.55 s` cycle, `85%` dissolve, `0.09 → 1.0` scale, `0.79` peak opacity, `1.5 px` stroke) using split `treefinder-radar-scale` (`cubic-bezier(0.25, 1, 0.5, 1)`) and `treefinder-radar-opacity` keyframes for smooth continuous expansion. Reduced motion (`prefers-reduced-motion: reduce`) shows static faded concentric rings and snaps rotations without animation.
- **Honest Degraded Mode & Calibration Hint**: When device heading is confirmed denied, unsupported, or absent (`static-north`), the rose locks `N` at top, `logo-arrow.webp` tints warm bark via CSS filter showing true bearing, and a subtle pill reads `No compass sensor` (no cardinal direction text below the compass). In live compass mode, no mode pill or degree readout is shown; when iOS `webkitCompassAccuracy` reports sustained uncalibrated or poor accuracy (`< 0` or `>= 30°`, clearing at `<= 20°`), a debounced amber pill reads `Calibrate compass`.
- **Brand & PWA Icons**: Derived from the compass-tree logo into `public/favicon.ico` (16/32/48), `favicon-16x16.png`, `favicon-32x32.png` (circular white medallion on transparent corners), `apple-touch-icon.png` (180×180), `icon-192.png`, `icon-512.png`, and `icon-maskable-512.png`, referenced with `?v=2` cache-busting query strings in `index.html` and `public/manifest.json` (`id: "/"`, `scope: "/"`). The build emits `sw.js` (`vite.config.ts`, content-hashed `treefinder-shell-<hash>` cache, registered with `updateViaCache: 'none'`), precaching `/`, icons, and all emitted `/assets/*` files; it serves `/assets/*` cache-first (passing `404`s through untouched and caching only `200` `basic` non-`no-store` non-HTML responses) and uses network-first with cache fallback for HTML and shell assets.

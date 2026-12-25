# Treefinder — Design System

Treefinder inherits the **Luminous Cotton** Material Design 3 design language from `Sondrenl/Focus-timer`, adapted from purple focus chrome to a high-contrast **Botanical Forest Green** palette tuned for outdoor daylight readability.

## Light-Only Palette (`src/index.css`)

| Role | Token | Hex | Usage |
| :--- | :--- | :--- | :--- |
| Primary | `--color-md-primary` | `#285C45` | Compass rose linework, expanding radar rings, live arrow dark facet, primary recovery actions |
| Primary Hover | `--color-md-primary-hover` | `#1E4735` | Hover fill for primary actions |
| Logo Leaf | `--color-logo-leaf` | `#689976` | Live arrow light facet |
| Primary Container | `--color-md-primary-container` | `#D8F3DC` | Soft botanical container tint |
| On Primary Container | `--color-md-on-primary-container` | `#081C15` | High-contrast label ink on primary container |
| Secondary Container | `--color-md-secondary-container` | `#E6F2EB` | Secondary tonal action |
| Tertiary | `--color-md-tertiary` | `#7A5C3E` | Warm bark accent for static North-up arrow |
| Error | `--color-md-error` | `#B3261E` | GPS error state and tinted recovery card |
| Canvas / Background | `--color-md-background` | `#FFFFFF` | Pure light canvas (zero gradients or glassmorphism) |
| Cotton Ladder | `--color-md-surface-container` .. `highest` | `#F5F6F8` / `#EEEFF3` / `#E2E5EA` | Chips, circular icon buttons, subtle surfaces |
| Primary Ink | `--color-md-on-surface` | `#1E1B16` | Distance numerals, titles, primary labels |
| Secondary Ink | `--color-md-on-surface-variant` | `#4B5563` | Supporting copy, chip labels |
| Outline / Hairline | `--color-md-outline` / `outline-variant` | `#71717A` / `#E5E7EB` | Captions, subtle dividers |

## Typography

Self-hosted in `src/assets/fonts/` (preloaded via Vite):

- **Sans**: `Roboto Flex` (`300–900` variable)
- **Mono**: `Droid Sans Mono` (`400`), always paired with `tabular-nums` on live distance and GPS accuracy readouts.

## Shape, Elevation & Hero Workspace

- **Concentric M3 Radii**: Cards `rounded-3xl` (28px), buttons/pills/chips `rounded-full`.
- **Whisper Elevation**: `shadow-xs` on resting pills and circular icon buttons, `shadow-elevation-1` on recovery buttons.
- **Logo-First Centerpiece**: The interactive `CompassDial` (`w-72 h-72 sm:w-80 sm:h-80`) floats directly at the center of `#FFFFFF` in a symmetric 3-row viewport grid with no header, footer, or surrounding button. On the idle splash screen, `"Click to locate tree"` appears above it; in active navigation, the distance readout sits above it. Tapping it transitions the center tree artwork into expanding concentric radar rings (keeping the compass rose locked North-up until a tree is located) and then into a two-tone faceted directional arrow while the logo's vector compass rose rotates with upright `N`/`E`/`S`/`W` letters. Reduced motion (`prefers-reduced-motion: reduce`) shows static faded concentric rings and disables rotation transitions.
- **Honest Degraded Mode**: When device heading is confirmed denied, unsupported, or absent (`static-north`), the rose locks `N` at top, the arrow switches to warm bark tones showing true bearing, and a subtle pill reads `Compass not available` (no cardinal direction text below the compass). Live compass mode displays no mode pill or degree readout.

# Treefinder — Design System

Treefinder inherits the **Luminous Cotton** Material Design 3 design language from `Sondrenl/Focus-timer`, adapted from purple focus chrome to a high-contrast **Botanical Forest Green** palette tuned for outdoor daylight readability.

## Light-Only Palette (`src/index.css`)

| Role | Token | Hex | Usage |
| :--- | :--- | :--- | :--- |
| Primary | `--color-md-primary` | `#2D6A4F` | Primary CTA, active compass ring, live direction pointer |
| Primary Hover | `--color-md-primary-hover` | `#23533D` | Hover fill for primary actions |
| Primary Container | `--color-md-primary-container` | `#D8F3DC` | Active status pill, soft brand tile tint |
| On Primary Container | `--color-md-on-primary-container` | `#081C15` | High-contrast label ink on primary container |
| Secondary Container | `--color-md-secondary-container` | `#E6F2EB` | Canopy height chip, secondary tonal action |
| Tertiary | `--color-md-tertiary` | `#7A5C3E` | Warm bark accent for static North-up bearing ray |
| Error | `--color-md-error` | `#B3261E` | GPS error state ring and tinted recovery card |
| Canvas / Background | `--color-md-background` | `#FFFFFF` | Pure light canvas (zero gradients or glassmorphism) |
| Cotton Ladder | `--color-md-surface-container` .. `highest` | `#F5F6F8` / `#EEEFF3` / `#E2E5EA` | Chips, circular icon buttons, inner dial wash, skeletons |
| Primary Ink | `--color-md-on-surface` | `#1E1B16` | Distance numerals, titles, primary labels |
| Secondary Ink | `--color-md-on-surface-variant` | `#4B5563` | Supporting copy, chip labels |
| Outline / Hairline | `--color-md-outline` / `outline-variant` | `#71717A` / `#E5E7EB` | Captions, subtle dividers, idle ring |

## Typography

Self-hosted in `src/assets/fonts/` (preloaded via Vite):

- **Sans**: `Roboto Flex` (`300–900` variable)
- **Mono**: `Droid Sans Mono` (`400`), always paired with `tabular-nums` on live distance, bearing, GPS accuracy, and canopy height readouts.

## Shape, Elevation & Hero Workspace

- **Concentric M3 Radii**: Cards `rounded-3xl` (28px), brand icon tiles `rounded-2xl` (24px), buttons/pills/chips `rounded-full`.
- **Whisper Elevation**: `shadow-xs` on resting pills/buttons, `shadow-elevation-1..3` on the primary **Locate tree** CTA.
- **Cardless Centerpiece**: The `CompassDial` (`w-72 h-72 sm:w-80 sm:h-80`) floats directly on `#FFFFFF` using Focus-timer's odd-harmonic (3 + 5 wave) living SVG ring while locating/tracking, settling to a crisp exact circle when idle or under `prefers-reduced-motion: reduce`.
- **Honest Degraded Mode**: When device heading is denied, unsupported, or absent, the dial locks `N` at top, renders a dashed warm-bark true-bearing ray, and labels the badge `North-up · No compass` / `North-up · Compass denied`.

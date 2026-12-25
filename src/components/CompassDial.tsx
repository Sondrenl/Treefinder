import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import logoTreeUrl from '../assets/logo-tree.webp';
import { advanceContinuousRotation, computeRelativeArrowAngle } from '../geo/angles.ts';
import { formatDistanceMeters } from '../geo/geodesic.ts';
import type { NearestTreeResult } from '../geo/types.ts';
import type { CompassMode, SensorPhase } from '../sensors/useTreefinderSensors.ts';

interface CompassDialProps {
  phase: SensorPhase;
  isLoadingTrees: boolean;
  hasDataError: boolean;
  noTreesFound: boolean;
  compassMode: CompassMode;
  headingDegrees: number | null;
  nearest: NearestTreeResult | null;
  onActivate?: () => void;
}

const VIEWBOX_SIZE = 360;
const CENTER = 180;
const INNER_BOLD_RADIUS = 101.5;
const INNER_THIN_RADIUS = 107.2;
const TICK_BASE_RADIUS = 127.0;
const OUTER_BOLD_RADIUS = 135.6;
const CARDINAL_LABEL_RADIUS = 164;

const CARDINAL_ANGLES = [0, 90, 180, 270] as const;
const INTERCARDINAL_ANGLES = [45, 135, 225, 315] as const;
const CARDINAL_LABELS = [
  { label: 'N', x: CENTER, y: CENTER - CARDINAL_LABEL_RADIUS },
  { label: 'E', x: CENTER + CARDINAL_LABEL_RADIUS, y: CENTER },
  { label: 'S', x: CENTER, y: CENTER + CARDINAL_LABEL_RADIUS },
  { label: 'W', x: CENTER - CARDINAL_LABEL_RADIUS, y: CENTER },
] as const;

const FOREST_DARK = 'var(--color-md-primary)';
const FOREST_LEAF = 'var(--color-logo-leaf)';
const BARK_DARK = 'var(--color-md-tertiary)';
const BARK_LIGHT = '#B08D6A';

type CenterMode = 'tree' | 'radar' | 'arrow' | 'empty';

interface TickSegment {
  key: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  major: boolean;
}

function buildCompassTicks(): TickSegment[] {
  const ticks: TickSegment[] = [];
  for (let i = 0; i < 96; i += 1) {
    const angleDeg = i * 3.75;
    // Skip cardinal axes covered by the four faceted arrowheads
    if (i % 24 === 0) continue;
    const major = i % 4 === 0;
    const innerR = major ? 113.5 : 119.5;
    const rad = ((angleDeg - 90) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    ticks.push({
      key: i,
      x1: CENTER + innerR * cos,
      y1: CENTER + innerR * sin,
      x2: CENTER + TICK_BASE_RADIUS * cos,
      y2: CENTER + TICK_BASE_RADIUS * sin,
      major,
    });
  }
  return ticks;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  return reduced;
}

export const CompassDial: React.FC<CompassDialProps> = ({
  phase,
  isLoadingTrees,
  hasDataError,
  noTreesFound,
  compassMode,
  headingDegrees,
  nearest,
  onActivate,
}) => {
  const prefersReducedMotion = usePrefersReducedMotion();
  const ticks = useMemo(buildCompassTicks, []);

  const hasLiveHeading = compassMode === 'live' && headingDegrees !== null;
  const isTreeLocated = phase === 'active' && Boolean(nearest);
  const targetDialDeg = isTreeLocated && hasLiveHeading ? -headingDegrees : 0;
  const targetArrowDeg = nearest
    ? hasLiveHeading
      ? computeRelativeArrowAngle(nearest.bearingDegrees, headingDegrees)
      : nearest.bearingDegrees
    : 0;

  const [arrowRotation, setArrowRotation] = useState(targetArrowDeg);
  const [dialRotation, setDialRotation] = useState(targetDialDeg);

  useEffect(() => {
    setArrowRotation((prev) =>
      prefersReducedMotion ? targetArrowDeg : advanceContinuousRotation(prev, targetArrowDeg)
    );
  }, [prefersReducedMotion, targetArrowDeg]);

  useEffect(() => {
    setDialRotation((prev) =>
      prefersReducedMotion ? targetDialDeg : advanceContinuousRotation(prev, targetDialDeg)
    );
  }, [prefersReducedMotion, targetDialDeg]);

  let centerMode: CenterMode = 'tree';
  if (phase === 'locating' || (phase === 'active' && isLoadingTrees && !nearest)) {
    centerMode = 'radar';
  } else if (phase === 'active' && nearest) {
    centerMode = 'arrow';
  } else if (phase === 'active' && !isLoadingTrees && (noTreesFound || (hasDataError && !nearest))) {
    centerMode = 'empty';
  }

  // Only render the live green arrow when a true/absolute heading is driving it
  const arrowLeftFill = hasLiveHeading ? FOREST_LEAF : BARK_LIGHT;
  const arrowRightFill = hasLiveHeading ? FOREST_DARK : BARK_DARK;
  const arrowStroke = hasLiveHeading ? FOREST_DARK : BARK_DARK;

  const isInteractive = phase === 'idle' || phase === 'error';
  const distanceDisplay = nearest ? formatDistanceMeters(nearest.distanceMeters) : null;
  const svgTitle =
    centerMode === 'radar'
      ? 'Searching for nearest tree'
      : centerMode === 'arrow' && nearest && distanceDisplay
        ? `Nearest tree ${distanceDisplay.spoken} ${nearest.cardinal}`
        : centerMode === 'empty'
          ? hasDataError
            ? 'Tree lookup unavailable'
            : 'No trees detected nearby'
          : 'Treefinder compass logo';

  const morphTransition = prefersReducedMotion
    ? 'none'
    : 'opacity 320ms ease, transform 400ms cubic-bezier(0.22, 1, 0.36, 1)';
  const arrowColorTransition = prefersReducedMotion
    ? 'none'
    : 'fill 240ms ease, stroke 240ms ease';

  const svgContent = (
    <svg
      width="100%"
      height="100%"
      viewBox={`0 0 ${String(VIEWBOX_SIZE)} ${String(VIEWBOX_SIZE)}`}
      className="block select-none overflow-visible"
      role={isInteractive ? undefined : 'img'}
      aria-label={isInteractive ? undefined : svgTitle}
      aria-hidden={isInteractive ? true : undefined}
    >
      <title>{svgTitle}</title>
      <defs>
        <clipPath id="compass-inner-clip">
          <circle cx={CENTER} cy={CENTER} r="99" />
        </clipPath>
        <linearGradient
          id="radar-sweep-grad"
          gradientUnits="userSpaceOnUse"
          x1="93"
          y1="139"
          x2="180"
          y2="84"
        >
          <stop offset="0%" stopColor={FOREST_DARK} stopOpacity="0" />
          <stop offset="100%" stopColor={FOREST_DARK} stopOpacity="0.34" />
        </linearGradient>
      </defs>

      {/* Rotating compass rose matching the logo geometry */}
      <g
        style={{
          transformBox: 'view-box',
          transform: `rotate(${String(dialRotation)}deg)`,
          transformOrigin: `${String(CENTER)}px ${String(CENTER)}px`,
          transition: prefersReducedMotion ? 'none' : 'transform 120ms ease-out',
        }}
      >
        <circle
          cx={CENTER}
          cy={CENTER}
          r={INNER_BOLD_RADIUS}
          fill="#FFFFFF"
          stroke={FOREST_DARK}
          strokeWidth="3"
        />
        <circle
          cx={CENTER}
          cy={CENTER}
          r={INNER_THIN_RADIUS}
          fill="none"
          stroke={FOREST_DARK}
          strokeWidth="1.5"
        />

        {ticks.map((tick) => (
          <line
            key={tick.key}
            x1={tick.x1}
            y1={tick.y1}
            x2={tick.x2}
            y2={tick.y2}
            stroke={FOREST_DARK}
            strokeWidth={tick.major ? '1.9' : '1.3'}
            strokeLinecap="round"
          />
        ))}

        <circle
          cx={CENTER}
          cy={CENTER}
          r={TICK_BASE_RADIUS}
          fill="none"
          stroke={FOREST_DARK}
          strokeWidth="2"
        />
        <circle
          cx={CENTER}
          cy={CENTER}
          r={OUTER_BOLD_RADIUS}
          fill="none"
          stroke={FOREST_DARK}
          strokeWidth="4.6"
        />

        {INTERCARDINAL_ANGLES.map((angle) => (
          <path
            key={angle}
            d={`M ${String(CENTER - 5.5)} ${String(CENTER - OUTER_BOLD_RADIUS)} L ${String(CENTER)} ${String(CENTER - 149.5)} L ${String(CENTER + 5.5)} ${String(CENTER - OUTER_BOLD_RADIUS)} Z`}
            fill={FOREST_DARK}
            transform={`rotate(${String(angle)} ${String(CENTER)} ${String(CENTER)})`}
          />
        ))}

        {CARDINAL_ANGLES.map((angle) => (
          <g key={angle} transform={`rotate(${String(angle)} ${String(CENTER)} ${String(CENTER)})`}>
            <path
              d={`M ${String(CENTER - 10.5)} ${String(CENTER - INNER_BOLD_RADIUS)} L ${String(CENTER)} ${String(CENTER - 146.5)} L ${String(CENTER)} ${String(CENTER - INNER_BOLD_RADIUS)} Z`}
              fill="#FFFFFF"
              stroke={FOREST_DARK}
              strokeWidth="2.2"
              strokeLinejoin="round"
            />
            <path
              d={`M ${String(CENTER)} ${String(CENTER - 146.5)} L ${String(CENTER + 10.5)} ${String(CENTER - INNER_BOLD_RADIUS)} L ${String(CENTER)} ${String(CENTER - INNER_BOLD_RADIUS)} Z`}
              fill={FOREST_DARK}
              stroke={FOREST_DARK}
              strokeWidth="2.2"
              strokeLinejoin="round"
            />
          </g>
        ))}

        {CARDINAL_LABELS.map(({ label, x, y }) => (
          <g
            key={label}
            style={{
              transformBox: 'view-box',
              transform: `rotate(${String(-dialRotation)}deg)`,
              transformOrigin: `${String(x)}px ${String(y)}px`,
              transition: prefersReducedMotion ? 'none' : 'transform 120ms ease-out',
            }}
          >
            <text
              x={x}
              y={y}
              textAnchor="middle"
              dominantBaseline="central"
              fontFamily="Georgia, 'Times New Roman', serif"
              fontSize="24"
              fontWeight="700"
              fill={FOREST_DARK}
            >
              {label}
            </text>
          </g>
        ))}
      </g>

      {/* Center circle morph layers: tree -> radar -> arrow */}
      <g clipPath="url(#compass-inner-clip)">
        {/* Layer 1: Botanical tree logo artwork */}
        <g
          style={{
            opacity: centerMode === 'tree' ? 1 : centerMode === 'empty' ? 0.32 : 0,
            transform:
              centerMode === 'tree'
                ? 'scale(1)'
                : centerMode === 'empty'
                  ? 'scale(0.92)'
                  : 'scale(0.7)',
            transformOrigin: `${String(CENTER)}px ${String(CENTER)}px`,
            transition: morphTransition,
            pointerEvents: 'none',
          }}
        >
          <image
            href={logoTreeUrl}
            x="82.4"
            y="82.4"
            width="195.2"
            height="195.2"
            preserveAspectRatio="xMidYMid meet"
          />
        </g>

        {/* Layer 2: Radar blip search animation */}
        <g
          style={{
            opacity: centerMode === 'radar' ? 1 : 0,
            transform: centerMode === 'radar' ? 'scale(1)' : 'scale(0.75)',
            transformOrigin: `${String(CENTER)}px ${String(CENTER)}px`,
            transition: morphTransition,
            pointerEvents: 'none',
          }}
        >
          <circle
            cx={CENTER}
            cy={CENTER}
            r="30"
            fill="none"
            stroke={FOREST_DARK}
            strokeWidth="1.2"
            opacity="0.16"
          />
          <circle
            cx={CENTER}
            cy={CENTER}
            r="58"
            fill="none"
            stroke={FOREST_DARK}
            strokeWidth="1.2"
            opacity="0.16"
          />
          <circle
            cx={CENTER}
            cy={CENTER}
            r="84"
            fill="none"
            stroke={FOREST_DARK}
            strokeWidth="1.2"
            opacity="0.16"
          />
          <line
            x1={CENTER - 92}
            y1={CENTER}
            x2={CENTER + 92}
            y2={CENTER}
            stroke={FOREST_DARK}
            strokeWidth="1"
            opacity="0.12"
          />
          <line
            x1={CENTER}
            y1={CENTER - 92}
            x2={CENTER}
            y2={CENTER + 92}
            stroke={FOREST_DARK}
            strokeWidth="1"
            opacity="0.12"
          />

          {centerMode === 'radar' && !prefersReducedMotion && (
            <>
              <circle
                cx={CENTER}
                cy={CENTER}
                r="88"
                fill="none"
                stroke={FOREST_DARK}
                strokeWidth="2"
                className="radar-pulse"
              />
              <circle
                cx={CENTER}
                cy={CENTER}
                r="88"
                fill="none"
                stroke={FOREST_DARK}
                strokeWidth="2"
                className="radar-pulse-delayed"
              />
              <g className="radar-sweep">
                <path
                  d={`M ${String(CENTER)} ${String(CENTER)} L 93 139.4 A 96 96 0 0 1 ${String(CENTER)} 84 Z`}
                  fill="url(#radar-sweep-grad)"
                />
                <line
                  x1={CENTER}
                  y1={CENTER}
                  x2={CENTER}
                  y2="84"
                  stroke={FOREST_DARK}
                  strokeWidth="1.8"
                  opacity="0.72"
                />
              </g>
            </>
          )}

          <circle
            cx="218"
            cy="132"
            r="4.2"
            fill={FOREST_LEAF}
            className={centerMode === 'radar' && !prefersReducedMotion ? 'radar-blip-a' : undefined}
            opacity={prefersReducedMotion ? 0.65 : undefined}
          />
          <circle
            cx="142"
            cy="154"
            r="3.4"
            fill={FOREST_DARK}
            className={centerMode === 'radar' && !prefersReducedMotion ? 'radar-blip-b' : undefined}
            opacity={prefersReducedMotion ? 0.5 : undefined}
          />
          <circle
            cx="204"
            cy="226"
            r="3.8"
            fill={FOREST_LEAF}
            className={centerMode === 'radar' && !prefersReducedMotion ? 'radar-blip-c' : undefined}
            opacity={prefersReducedMotion ? 0.55 : undefined}
          />

          <circle
            cx={CENTER}
            cy={CENTER}
            r="6"
            fill={FOREST_DARK}
            stroke="#FFFFFF"
            strokeWidth="2.5"
          />
        </g>

        {/* Layer 3: Two-tone faceted direction arrow pointing toward the nearest tree */}
        <g
          style={{
            opacity: centerMode === 'arrow' ? 1 : 0,
            transform: centerMode === 'arrow' ? 'scale(1)' : 'scale(0.65)',
            transformOrigin: `${String(CENTER)}px ${String(CENTER)}px`,
            transition: morphTransition,
            pointerEvents: 'none',
          }}
        >
          <g
            style={{
              transformBox: 'view-box',
              transform: `rotate(${String(arrowRotation)}deg)`,
              transformOrigin: `${String(CENTER)}px ${String(CENTER)}px`,
              transition: prefersReducedMotion ? 'none' : 'transform 120ms ease-out',
            }}
          >
            <path
              d="M 180 96 L 154 236 L 180 222 Z"
              fill={arrowLeftFill}
              stroke={arrowStroke}
              strokeWidth="2.4"
              strokeLinejoin="round"
              style={{ transition: arrowColorTransition }}
            />
            <path
              d="M 180 96 L 206 236 L 180 222 Z"
              fill={arrowRightFill}
              stroke={arrowStroke}
              strokeWidth="2.4"
              strokeLinejoin="round"
              style={{ transition: arrowColorTransition }}
            />
            <circle
              cx={CENTER}
              cy={CENTER}
              r="5.5"
              fill="#FFFFFF"
              stroke={arrowStroke}
              strokeWidth="2.5"
              style={{ transition: arrowColorTransition }}
            />
          </g>
        </g>
      </g>
    </svg>
  );

  if (isInteractive) {
    return (
      <button
        type="button"
        onClick={onActivate}
        aria-label="Locate nearest tree"
        className="relative w-72 h-72 sm:w-80 sm:h-80 flex items-center justify-center rounded-full hover:scale-[1.02] active:scale-[0.97] transition-transform duration-200 motion-reduce:transition-none motion-reduce:hover:scale-100 motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-md-primary/30"
      >
        {svgContent}
      </button>
    );
  }

  return (
    <div className="relative w-72 h-72 sm:w-80 sm:h-80 flex items-center justify-center">
      {svgContent}
    </div>
  );
};

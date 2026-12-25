import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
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

const CARDINAL_ANGLES = [0, 90, 180, 270] as const;
const INTERCARDINAL_ANGLES = [45, 135, 225, 315] as const;
const CARDINAL_LABELS = [
  { label: 'N', left: '50%', top: '4.444%' },
  { label: 'E', left: '95.556%', top: '50%' },
  { label: 'S', left: '50%', top: '95.556%' },
  { label: 'W', left: '4.444%', top: '50%' },
] as const;

const FOREST_DARK = 'var(--color-md-primary)';
const FOREST_LEAF = 'var(--color-logo-leaf)';
const BARK_DARK = 'var(--color-md-tertiary)';
const BARK_LIGHT = '#B08D6A';

const RADAR_RING_DELAYS = ['0s', '0.28s', '0.56s'] as const;
const STATIC_RADAR_RINGS = [
  { size: '17%', opacity: 0.55 },
  { size: '33%', opacity: 0.34 },
  { size: '49%', opacity: 0.14 },
] as const;

// Critically damped spring angular frequency (rad/s): calm ~0.6s ease-in-out
// settle with zero overshoot and seamless retargeting during live sensor ticks.
const SPRING_OMEGA = 6.5;
const SETTLE_EPSILON = 0.05;

interface SpringState {
  value: number;
  velocity: number;
  target: number;
}

function stepCriticallyDampedSpring(state: SpringState, dt: number): boolean {
  const error = state.value - state.target;
  const exp = Math.exp(-SPRING_OMEGA * dt);
  const temp = (state.velocity + SPRING_OMEGA * error) * dt;
  state.value = state.target + (error + temp) * exp;
  state.velocity = (state.velocity - SPRING_OMEGA * temp) * exp;

  if (Math.abs(state.value - state.target) < SETTLE_EPSILON && Math.abs(state.velocity) < SETTLE_EPSILON) {
    state.value = state.target;
    state.velocity = 0;
    return false;
  }
  return true;
}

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

  const roseLayerRef = useRef<HTMLDivElement | null>(null);
  const arrowLayerRef = useRef<HTMLDivElement | null>(null);
  const labelRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const dialSpringRef = useRef<SpringState>({ value: targetDialDeg, velocity: 0, target: targetDialDeg });
  const arrowSpringRef = useRef<SpringState>({
    value: targetArrowDeg,
    velocity: 0,
    target: targetArrowDeg,
  });
  const rafIdRef = useRef<number | null>(null);

  useEffect(() => {
    const applyTransforms = (dialDeg: number, arrowDeg: number) => {
      if (roseLayerRef.current) {
        roseLayerRef.current.style.transform = `rotate(${dialDeg.toFixed(3)}deg) translateZ(0)`;
      }
      if (arrowLayerRef.current) {
        arrowLayerRef.current.style.transform = `rotate(${arrowDeg.toFixed(3)}deg) translateZ(0)`;
      }
      const counter = `rotate(${(-dialDeg).toFixed(3)}deg) translateZ(0)`;
      for (const el of labelRefs.current) {
        if (el) {
          el.style.transform = counter;
        }
      }
    };

    const dialSpring = dialSpringRef.current;
    const arrowSpring = arrowSpringRef.current;

    dialSpring.target = advanceContinuousRotation(dialSpring.target, targetDialDeg);
    arrowSpring.target = advanceContinuousRotation(arrowSpring.target, targetArrowDeg);

    if (prefersReducedMotion) {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      dialSpring.value = dialSpring.target;
      dialSpring.velocity = 0;
      arrowSpring.value = arrowSpring.target;
      arrowSpring.velocity = 0;
      applyTransforms(dialSpring.value, arrowSpring.value);
      return;
    }

    if (rafIdRef.current !== null) {
      return;
    }

    let lastTime = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      const dialActive = stepCriticallyDampedSpring(dialSpring, dt);
      const arrowActive = stepCriticallyDampedSpring(arrowSpring, dt);
      applyTransforms(dialSpring.value, arrowSpring.value);

      if (dialActive || arrowActive) {
        rafIdRef.current = requestAnimationFrame(tick);
      } else {
        rafIdRef.current = null;
      }
    };

    rafIdRef.current = requestAnimationFrame(tick);
  }, [prefersReducedMotion, targetArrowDeg, targetDialDeg]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  let centerMode: CenterMode = 'tree';
  if (phase === 'locating') {
    centerMode = 'radar';
  } else if (phase === 'active') {
    if (nearest) {
      centerMode = 'arrow';
    } else if (!isLoadingTrees && (noTreesFound || hasDataError)) {
      centerMode = 'empty';
    } else {
      centerMode = 'radar';
    }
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

  const dialContent = (
    <div className="relative w-full h-full select-none" aria-hidden="true">
      {/* Layer 0: GPU-composited rotating compass rose */}
      <div
        ref={roseLayerRef}
        className="absolute inset-0 will-change-transform"
        style={{ transform: 'rotate(0deg) translateZ(0)' }}
      >
        <svg
          width="100%"
          height="100%"
          viewBox={`0 0 ${String(VIEWBOX_SIZE)} ${String(VIEWBOX_SIZE)}`}
          className="block overflow-visible"
          aria-hidden="true"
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
        </svg>

        {CARDINAL_LABELS.map(({ label, left, top }, index) => (
          <div
            key={label}
            className="absolute -translate-x-1/2 -translate-y-1/2 pointer-events-none"
            style={{ left, top }}
          >
            <span
              ref={(el) => {
                labelRefs.current[index] = el;
              }}
              className="block will-change-transform font-serif text-[19px] sm:text-[21px] font-bold leading-none text-md-primary"
              style={{
                fontFamily: "Georgia, 'Times New Roman', serif",
                transform: 'rotate(0deg) translateZ(0)',
              }}
            >
              {label}
            </span>
          </div>
        ))}
      </div>

      {/* Layer 1: Botanical tree logo artwork */}
      <div
        className="absolute inset-0 flex items-center justify-center pointer-events-none will-change-[transform,opacity]"
        style={{
          opacity: centerMode === 'tree' ? 1 : centerMode === 'empty' ? 0.32 : 0,
          transform:
            centerMode === 'tree'
              ? 'scale(1) translateZ(0)'
              : centerMode === 'empty'
                ? 'scale(0.92) translateZ(0)'
                : 'scale(0.7) translateZ(0)',
          transition: morphTransition,
        }}
      >
        <img
          src={logoTreeUrl}
          alt=""
          draggable={false}
          className="w-[54.2%] h-[54.2%] object-contain"
        />
      </div>

      {/* Layer 2: GPU-composited radar search rings */}
      <div
        className="absolute inset-0 flex items-center justify-center pointer-events-none will-change-[transform,opacity]"
        style={{
          opacity: centerMode === 'radar' ? 1 : 0,
          transform: centerMode === 'radar' ? 'scale(1) translateZ(0)' : 'scale(0.75) translateZ(0)',
          transition: morphTransition,
        }}
      >
        {prefersReducedMotion
          ? STATIC_RADAR_RINGS.map((ring) => (
              <div
                key={ring.size}
                className="absolute rounded-full border-[1.5px] border-md-primary"
                style={{ width: ring.size, height: ring.size, opacity: ring.opacity }}
              />
            ))
          : centerMode === 'radar' &&
            RADAR_RING_DELAYS.map((delay) => (
              <div
                key={delay}
                className="radar-ring absolute w-[51.1%] h-[51.1%] rounded-full border-[2px] border-md-primary"
                style={{ animationDelay: delay }}
              />
            ))}
      </div>

      {/* Layer 3: GPU-composited direction arrow pointing toward the nearest tree */}
      <div
        className="absolute inset-0 pointer-events-none will-change-[transform,opacity]"
        style={{
          opacity: centerMode === 'arrow' ? 1 : 0,
          transform: centerMode === 'arrow' ? 'scale(1) translateZ(0)' : 'scale(0.65) translateZ(0)',
          transition: morphTransition,
        }}
      >
        <div
          ref={arrowLayerRef}
          className="w-full h-full will-change-transform"
          style={{ transform: 'rotate(0deg) translateZ(0)' }}
        >
          <svg
            width="100%"
            height="100%"
            viewBox={`0 0 ${String(VIEWBOX_SIZE)} ${String(VIEWBOX_SIZE)}`}
            className="block overflow-visible"
            aria-hidden="true"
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
          </svg>
        </div>
      </div>
    </div>
  );

  if (isInteractive) {
    return (
      <button
        type="button"
        onClick={onActivate}
        aria-label="Locate nearest tree"
        className="relative w-72 h-72 sm:w-80 sm:h-80 flex items-center justify-center rounded-full hover:scale-[1.02] active:scale-[0.97] transition-transform duration-200 motion-reduce:transition-none motion-reduce:hover:scale-100 motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-md-primary/30"
      >
        {dialContent}
      </button>
    );
  }

  return (
    <div
      className="relative w-72 h-72 sm:w-80 sm:h-80 flex items-center justify-center"
      role="img"
      aria-label={svgTitle}
    >
      {dialContent}
    </div>
  );
};

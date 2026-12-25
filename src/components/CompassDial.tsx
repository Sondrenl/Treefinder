import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { advanceContinuousRotation, computeRelativeArrowAngle } from '../geo/angles.ts';
import { formatDistanceMeters } from '../geo/geodesic.ts';
import type { NearestTreeResult } from '../geo/types.ts';
import type { CompassMode, CompassUnavailableReason, SensorPhase } from '../sensors/useTreefinderSensors.ts';
import { TreeMark } from './TreeMark.tsx';

interface CompassDialProps {
  phase: SensorPhase;
  isLoadingTrees: boolean;
  hasDataError: boolean;
  noTreesFound: boolean;
  compassMode: CompassMode;
  compassReason: CompassUnavailableReason | null;
  headingDegrees: number | null;
  nearest: NearestTreeResult | null;
}

const VIEWBOX_SIZE = 280;
const CENTER = VIEWBOX_SIZE / 2;
const BASE_RADIUS = 118;
const STROKE_WIDTH = 9;
const RING_SEGMENTS = 144;

/**
 * Generates Focus-timer's signature odd-harmonic living ring (3-wave + 5-wave + gentle breath)
 * morphing cleanly between a mathematically exact circle (morph=0) and organic canopy wave (morph=1).
 */
function buildWavyRingPath(phase: number, morph: number): string {
  let path = '';
  const breath = Math.sin(phase * 1.4) * 1.3 * morph;

  for (let i = 0; i <= RING_SEGMENTS; i += 1) {
    const theta = (i / RING_SEGMENTS) * Math.PI * 2 - Math.PI / 2;
    const wave =
      (Math.sin(theta * 3 + phase * 1.6) * 2.1 + Math.sin(theta * 5 - phase * 2.1) * 1.15) * morph;
    const radius = BASE_RADIUS + breath + wave;
    const x = CENTER + radius * Math.cos(theta);
    const y = CENTER + radius * Math.sin(theta);
    path += i === 0 ? `M ${x.toFixed(2)} ${y.toFixed(2)}` : ` L ${x.toFixed(2)} ${y.toFixed(2)}`;
  }

  return `${path} Z`;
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

function getStatusBadge(params: {
  phase: SensorPhase;
  isLoadingTrees: boolean;
  noTreesFound: boolean;
  hasDataError: boolean;
  compassMode: CompassMode;
  compassReason: CompassUnavailableReason | null;
}): { label: string; tone: 'primary' | 'neutral' | 'amber' | 'error' } {
  const { phase, isLoadingTrees, noTreesFound, hasDataError, compassMode, compassReason } = params;

  if (phase === 'error') {
    return { label: 'Location needed', tone: 'error' };
  }
  if (phase === 'idle') {
    return { label: 'Ready', tone: 'neutral' };
  }
  if (phase === 'locating') {
    return { label: 'Finding GPS', tone: 'primary' };
  }
  if (isLoadingTrees) {
    return { label: 'Scanning canopy', tone: 'primary' };
  }
  if (hasDataError) {
    return { label: 'Lookup paused', tone: 'error' };
  }
  if (noTreesFound) {
    return { label: 'None nearby', tone: 'amber' };
  }
  if (compassMode === 'static-north') {
    if (compassReason === 'ios-denied') {
      return { label: 'North-up · Compass denied', tone: 'amber' };
    }
    return { label: 'North-up · No compass', tone: 'amber' };
  }
  if (compassMode === 'pending') {
    return { label: 'Calibrating compass', tone: 'neutral' };
  }
  return { label: 'Live compass', tone: 'primary' };
}

const BADGE_CLASSES: Record<'primary' | 'neutral' | 'amber' | 'error', string> = {
  primary: 'bg-md-primary-container text-md-on-primary-container',
  neutral: 'bg-md-surface-container-high text-md-on-surface-variant',
  amber: 'bg-amber-500/12 text-amber-900 border border-amber-500/25',
  error: 'bg-md-error-container text-md-on-error-container',
};

export const CompassDial: React.FC<CompassDialProps> = ({
  phase,
  isLoadingTrees,
  hasDataError,
  noTreesFound,
  compassMode,
  compassReason,
  headingDegrees,
  nearest,
}) => {
  const prefersReducedMotion = usePrefersReducedMotion();
  const ringPathRef = useRef<SVGPathElement | null>(null);
  const morphRef = useRef(0);
  const wavePhaseRef = useRef(0);

  const isAnimating =
    !prefersReducedMotion && (phase === 'locating' || isLoadingTrees || (phase === 'active' && Boolean(nearest)));

  const initialPath = useMemo(() => buildWavyRingPath(0, 0), []);

  useEffect(() => {
    const setRingPath = (path: string) => {
      if (ringPathRef.current) {
        ringPathRef.current.setAttribute('d', path);
      }
    };

    if (prefersReducedMotion) {
      morphRef.current = 0;
      setRingPath(initialPath);
      return;
    }

    let frameId = 0;
    let lastTime = performance.now();
    const waveSpeed = phase === 'locating' || isLoadingTrees ? 1.1 : 0.45;

    const tick = (now: number) => {
      const delta = Math.min(0.1, (now - lastTime) / 1000);
      lastTime = now;

      const targetMorph = isAnimating ? 1 : 0;
      morphRef.current += (targetMorph - morphRef.current) * Math.min(1, 2.2 * delta);

      if (isAnimating || morphRef.current > 0.005) {
        wavePhaseRef.current = (wavePhaseRef.current + waveSpeed * delta) % (Math.PI * 20);
      }

      if (!isAnimating && Math.abs(morphRef.current) < 0.004) {
        morphRef.current = 0;
      }

      setRingPath(buildWavyRingPath(wavePhaseRef.current, morphRef.current));

      if (isAnimating || morphRef.current > 0.001) {
        frameId = requestAnimationFrame(tick);
      }
    };

    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [initialPath, isAnimating, isLoadingTrees, phase, prefersReducedMotion]);

  const badge = getStatusBadge({
    phase,
    isLoadingTrees,
    noTreesFound,
    hasDataError,
    compassMode,
    compassReason,
  });

  const isLiveCompass = compassMode === 'live' && headingDegrees !== null;
  const targetArrowDeg = nearest
    ? isLiveCompass
      ? computeRelativeArrowAngle(nearest.bearingDegrees, headingDegrees)
      : nearest.bearingDegrees
    : 0;
  const targetDialDeg = isLiveCompass ? -headingDegrees : 0;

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

  const distanceDisplay = nearest ? formatDistanceMeters(nearest.distanceMeters) : null;
  const roundedBearing = nearest ? Math.round(nearest.bearingDegrees) % 360 : null;
  const showDirectionPointer = Boolean(nearest) && phase === 'active';

  const ringStrokeColor =
    phase === 'error'
      ? 'var(--color-md-error)'
      : noTreesFound
        ? '#D97706'
        : phase === 'idle'
          ? 'var(--color-md-outline-variant)'
          : 'var(--color-md-primary)';

  const ringTrackColor =
    phase === 'error'
      ? 'var(--color-md-error-container)'
      : noTreesFound
        ? '#FEF3C7'
        : phase === 'idle'
          ? 'var(--color-md-surface-container-high)'
          : 'var(--color-md-primary-container)';

  return (
    <div className="relative flex flex-col items-center justify-center select-none my-4">
      <div className="relative w-72 h-72 sm:w-80 sm:h-80 flex items-center justify-center">
        <svg
          width="100%"
          height="100%"
          viewBox={`0 0 ${String(VIEWBOX_SIZE)} ${String(VIEWBOX_SIZE)}`}
          className="overflow-visible"
          role="img"
          aria-label={
            nearest && distanceDisplay
              ? `Nearest tree ${distanceDisplay.spoken} ${nearest.cardinal}`
              : badge.label
          }
        >
          {/* Soft recessed inner cotton circle */}
          <circle
            cx={CENTER}
            cy={CENTER}
            r={BASE_RADIUS - 14}
            fill="var(--color-md-surface-container)"
            opacity="0.55"
          />

          {/* Living wavy outer ring (track + crisp active stroke) */}
          <path
            ref={ringPathRef}
            d={initialPath}
            fill="transparent"
            stroke={phase === 'idle' ? ringTrackColor : ringStrokeColor}
            strokeWidth={STROKE_WIDTH}
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity={phase === 'idle' ? 0.9 : 0.92}
          />

          {/* Subtle cardinal ticks rotating with heading in live mode, fixed North-up otherwise */}
          <g
            style={{
              transform: `rotate(${String(dialRotation)}deg)`,
              transformOrigin: `${String(CENTER)}px ${String(CENTER)}px`,
              transition: prefersReducedMotion ? 'none' : 'transform 120ms ease-out',
            }}
          >
            {/* North tick */}
            <line
              x1={CENTER}
              y1={CENTER - BASE_RADIUS + 14}
              x2={CENTER}
              y2={CENTER - BASE_RADIUS + 24}
              stroke="var(--color-md-on-surface)"
              strokeWidth="2.5"
              strokeLinecap="round"
            />
            <text
              x={CENTER}
              y={CENTER - BASE_RADIUS + 40}
              textAnchor="middle"
              fill="var(--color-md-on-surface)"
              fontSize="12"
              fontWeight="700"
              letterSpacing="0.08em"
            >
              N
            </text>

            {/* E / S / W subtle ticks */}
            <line
              x1={CENTER + BASE_RADIUS - 14}
              y1={CENTER}
              x2={CENTER + BASE_RADIUS - 22}
              y2={CENTER}
              stroke="var(--color-md-outline)"
              strokeWidth="1.5"
              strokeLinecap="round"
              opacity="0.5"
            />
            <line
              x1={CENTER}
              y1={CENTER + BASE_RADIUS - 14}
              x2={CENTER}
              y2={CENTER + BASE_RADIUS - 22}
              stroke="var(--color-md-outline)"
              strokeWidth="1.5"
              strokeLinecap="round"
              opacity="0.5"
            />
            <line
              x1={CENTER - BASE_RADIUS + 14}
              y1={CENTER}
              x2={CENTER - BASE_RADIUS + 22}
              y2={CENTER}
              stroke="var(--color-md-outline)"
              strokeWidth="1.5"
              strokeLinecap="round"
              opacity="0.5"
            />
          </g>

          {/* Direction pointer toward nearest tree */}
          {showDirectionPointer && (
            <g
              style={{
                transform: `rotate(${String(arrowRotation)}deg)`,
                transformOrigin: `${String(CENTER)}px ${String(CENTER)}px`,
                transition: prefersReducedMotion ? 'none' : 'transform 140ms ease-out',
              }}
            >
              {isLiveCompass ? (
                <path
                  d={`M ${String(CENTER)} ${String(CENTER - BASE_RADIUS - 14)} L ${String(CENTER + 15)} ${String(CENTER - BASE_RADIUS + 12)} L ${String(CENTER)} ${String(CENTER - BASE_RADIUS + 5)} L ${String(CENTER - 15)} ${String(CENTER - BASE_RADIUS + 12)} Z`}
                  fill="var(--color-md-primary)"
                  stroke="#FFFFFF"
                  strokeWidth="2.5"
                  strokeLinejoin="round"
                />
              ) : (
                <>
                  <line
                    x1={CENTER}
                    y1={CENTER - BASE_RADIUS + 46}
                    x2={CENTER}
                    y2={CENTER - BASE_RADIUS - 4}
                    stroke="var(--color-md-tertiary)"
                    strokeWidth="3"
                    strokeDasharray="4 4"
                    strokeLinecap="round"
                  />
                  <circle
                    cx={CENTER}
                    cy={CENTER - BASE_RADIUS - 4}
                    r="8"
                    fill="var(--color-md-tertiary)"
                    stroke="#FFFFFF"
                    strokeWidth="2.5"
                  />
                </>
              )}
            </g>
          )}
        </svg>

        {/* Center Readout Stack */}
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none px-8">
          <div
            className={`mb-3 px-3 py-1 rounded-full text-[11px] font-semibold tracking-wide whitespace-nowrap shadow-xs ${BADGE_CLASSES[badge.tone]}`}
          >
            {badge.label}
          </div>

          {phase === 'idle' && (
            <div className="flex flex-col items-center gap-2 text-md-primary">
              <div className="w-16 h-16 rounded-2xl bg-md-primary-container/70 flex items-center justify-center shadow-xs">
                <TreeMark className="w-9 h-9 text-md-primary" />
              </div>
              <span className="text-xs font-medium text-md-on-surface-variant">
                Point to your nearest tree
              </span>
            </div>
          )}

          {(phase === 'locating' || (phase === 'active' && isLoadingTrees && !distanceDisplay)) && (
            <div className="flex flex-col items-center gap-2">
              <div className="h-12 w-32 rounded-2xl bg-md-surface-container-highest animate-pulse" />
              <div className="h-4 w-20 rounded-full bg-md-surface-container-high animate-pulse" />
            </div>
          )}

          {phase === 'active' && distanceDisplay && nearest && (
            <div
              className={`flex flex-col items-center transition-opacity duration-200 ${isLoadingTrees ? 'opacity-60' : 'opacity-100'}`}
            >
              <div className="flex items-baseline gap-1.5 text-md-on-surface leading-none">
                <span className="text-5xl sm:text-6xl font-mono font-extrabold tracking-tighter tabular-nums">
                  {distanceDisplay.value}
                </span>
                <span className="text-xl sm:text-2xl font-bold text-md-on-surface-variant">
                  {distanceDisplay.unit}
                </span>
              </div>
              <div className="mt-2.5 flex items-center gap-1.5 text-sm font-semibold text-md-primary font-mono tabular-nums">
                <span>{nearest.cardinal}</span>
                <span aria-hidden="true" className="text-md-outline">
                  ·
                </span>
                <span>{String(roundedBearing)}°</span>
              </div>
            </div>
          )}

          {phase === 'active' && !isLoadingTrees && noTreesFound && (
            <div className="text-base font-bold text-md-on-surface leading-snug">
              No trees detected
            </div>
          )}

          {phase === 'active' && !isLoadingTrees && hasDataError && !distanceDisplay && (
            <div className="text-base font-bold text-md-on-surface leading-snug">
              Try again shortly
            </div>
          )}

          {phase === 'error' && (
            <div className="text-base font-bold text-md-on-surface leading-snug">
              GPS unavailable
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

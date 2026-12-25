import { describe, expect, it } from 'vitest';
import {
  advanceContinuousRotation,
  computeRelativeArrowAngle,
  normalizeDegrees,
  shortestAngleDelta,
  smoothHeadingDegrees,
} from '../src/geo/angles.ts';
import { normalizeOrientationEvent } from '../src/sensors/heading.ts';

describe('circular angles and compass wraparound', () => {
  it('normalizes negative and overflow degrees into [0, 360)', () => {
    expect(normalizeDegrees(0)).toBe(0);
    expect(normalizeDegrees(360)).toBe(0);
    expect(normalizeDegrees(-10)).toBe(350);
    expect(normalizeDegrees(725)).toBe(5);
  });

  it('computes shortest signed angular delta across 359° / 0° seam', () => {
    expect(shortestAngleDelta(355, 5)).toBe(10);
    expect(shortestAngleDelta(5, 355)).toBe(-10);
    expect(shortestAngleDelta(0, 180)).toBe(180);
    expect(shortestAngleDelta(180, 0)).toBe(180);
  });

  it('smooths headings circularly across North without swinging through 180°', () => {
    const smoothed = smoothHeadingDegrees(358, 2, 0.5);
    expect(smoothed).toBeCloseTo(0, 1);

    const biased = smoothHeadingDegrees(350, 10, 0.25);
    expect(biased).toBeGreaterThan(350);
    expect(biased).toBeLessThan(360);
  });

  it('advances continuous visual rotation without 359° unwinding', () => {
    expect(advanceContinuousRotation(355, 5)).toBe(365);
    expect(advanceContinuousRotation(5, 355)).toBe(-5);
    expect(computeRelativeArrowAngle(10, 350)).toBe(20);
  });
});

describe('cross-platform heading normalization', () => {
  it('uses iOS webkitCompassHeading clockwise and rejects negative accuracy', () => {
    expect(
      normalizeOrientationEvent(
        {
          alpha: null,
          absolute: false,
          webkitCompassHeading: 127.5,
          webkitCompassAccuracy: 12,
        },
        90
      )
    ).toEqual({
      headingDegrees: 127.5,
      accuracyDegrees: 12,
      source: 'ios-webkit',
    });

    expect(
      normalizeOrientationEvent(
        {
          alpha: null,
          absolute: false,
          webkitCompassHeading: 45,
          webkitCompassAccuracy: -1,
        },
        0
      )
    ).toBeNull();
  });

  it('uses Android deviceorientationabsolute with screen.orientation.angle compensation', () => {
    expect(
      normalizeOrientationEvent({ alpha: 90, absolute: true }, 0)?.headingDegrees
    ).toBe(270);
    expect(
      normalizeOrientationEvent({ alpha: 90, absolute: true }, 90)?.headingDegrees
    ).toBe(0);
    expect(
      normalizeOrientationEvent({ alpha: 180, absolute: true }, 180)?.headingDegrees
    ).toBe(0);
    expect(
      normalizeOrientationEvent({ alpha: 0, absolute: true }, 270)?.headingDegrees
    ).toBe(270);
  });

  it('rejects relative-only deviceorientation events so they never masquerade as North', () => {
    expect(
      normalizeOrientationEvent({ alpha: 140, absolute: false }, 0)
    ).toBeNull();
    expect(
      normalizeOrientationEvent({ alpha: null, absolute: true }, 0)
    ).toBeNull();
  });

  it('compensates Android heading for upright tilt and wrist twist without gimbal-lock drift', () => {
    const D2R = Math.PI / 180;
    const R2D = 180 / Math.PI;
    const eulerFromPhysicalPose = (trueHeading: number, pitchUp: number, sideRoll: number) => {
      const H = -trueHeading * D2R;
      const P = pitchUp * D2R;
      const Rl = sideRoll * D2R;
      const Rz = (t: number) => [
        [Math.cos(t), -Math.sin(t), 0],
        [Math.sin(t), Math.cos(t), 0],
        [0, 0, 1],
      ];
      const Rx = (t: number) => [
        [1, 0, 0],
        [0, Math.cos(t), -Math.sin(t)],
        [0, Math.sin(t), Math.cos(t)],
      ];
      const mm = (A: number[][], B: number[][]) =>
        [0, 1, 2].map((i) =>
          [0, 1, 2].map(
            (j) =>
              (A[i]?.[0] ?? 0) * (B[0]?.[j] ?? 0) +
              (A[i]?.[1] ?? 0) * (B[1]?.[j] ?? 0) +
              (A[i]?.[2] ?? 0) * (B[2]?.[j] ?? 0)
          )
        );
      const R = mm(mm(Rz(H), Rx(P)), Rz(Rl));
      const beta = Math.asin(Math.max(-1, Math.min(1, R[2]?.[1] ?? 0))) * R2D;
      const alpha = normalizeDegrees(Math.atan2(-(R[0]?.[1] ?? 0), R[1]?.[1] ?? 1) * R2D);
      const gamma = Math.atan2(-(R[2]?.[0] ?? 0), R[2]?.[2] ?? 1) * R2D;
      return { alpha, beta, gamma };
    };

    const uprightPoses = [
      { trueHeading: 90, pitchUp: 60, twist: 15, screen: 0 },
      { trueHeading: 90, pitchUp: 80, twist: 15, screen: 0 },
      { trueHeading: 90, pitchUp: 89, twist: 20, screen: 0 },
      { trueHeading: 90, pitchUp: 100, twist: 10, screen: 0 },
      { trueHeading: 215, pitchUp: 75, twist: -20, screen: 0 },
      // Landscape-primary (screen=90°): rotated 90° CCW so device +X points up (+15° wrist twist)
      { trueHeading: 45, pitchUp: 75, twist: 90 + 15, screen: 90 },
      // Upside-down portrait (screen=180°): rotated 180° so device -Y points up
      { trueHeading: 120, pitchUp: 75, twist: 180 + 12, screen: 180 },
      // Landscape-secondary (screen=270°): rotated 90° CW so device -X points up
      { trueHeading: 310, pitchUp: 75, twist: 270 - 15, screen: 270 },
    ];

    for (const pose of uprightPoses) {
      const e = eulerFromPhysicalPose(pose.trueHeading, pose.pitchUp, pose.twist);
      const sample = normalizeOrientationEvent(
        { alpha: e.alpha, beta: e.beta, gamma: e.gamma, absolute: true },
        pose.screen
      );
      expect(sample).not.toBeNull();
      expect(Math.abs(shortestAngleDelta(pose.trueHeading, sample?.headingDegrees ?? 0))).toBeLessThan(
        1
      );
    }

    // Intermediate blend zone (0.35 < topZ < 0.65, pitchUp=30° -> topZ=0.5) across the 359° / 0° seam
    for (const seamHeading of [359, 0, 1]) {
      const e = eulerFromPhysicalPose(seamHeading, 30, 0);
      const sample = normalizeOrientationEvent(
        { alpha: e.alpha, beta: e.beta, gamma: e.gamma, absolute: true },
        0
      );
      expect(sample).not.toBeNull();
      expect(Math.abs(shortestAngleDelta(seamHeading, sample?.headingDegrees ?? 0))).toBeLessThan(1);
    }

    // Tilted away from user (beta = -30°): must NOT flip 180° onto back vector
    const tiltedAway = normalizeOrientationEvent(
      { alpha: 270, beta: -30, gamma: 0, absolute: true },
      0
    );
    expect(tiltedAway?.headingDegrees).toBeCloseTo(90, 1);
  });

  it('computes monotonic, bounded time-constant smoothing alpha', async () => {
    const { computeSmoothingAlpha } = await import('../src/geo/angles.ts');
    const aFast = computeSmoothingAlpha(16, 120);
    const aMed = computeSmoothingAlpha(50, 120);
    const aSlow = computeSmoothingAlpha(100, 120);
    expect(aFast).toBeGreaterThan(0);
    expect(aFast).toBeLessThan(aMed);
    expect(aMed).toBeLessThan(aSlow);
    expect(aSlow).toBeLessThan(1);
    expect(computeSmoothingAlpha(0, 120)).toBe(0.28);
  });
});

describe('GPS accuracy spike filter', () => {
  it('rejects transient coarse spikes within 12s while allowing initial, expired, and out-of-order fixes', async () => {
    const { isGpsAccuracySpike, updateLastGoodGpsFix } = await import('../src/sensors/gpsFilter.ts');
    const t0 = 100_000;

    // Initial coarse fix with no baseline must be accepted
    expect(isGpsAccuracySpike(null, 150, t0)).toBe(false);

    // Non-finite or 0m accuracy must never be saved as a baseline good fix
    expect(updateLastGoodGpsFix(null, Number.NaN, 0, t0)).toBeNull();
    expect(updateLastGoodGpsFix(null, 0, 0, t0)).toBeNull();

    // Valid accurate fix establishes baseline
    const good = updateLastGoodGpsFix(null, 12, 12, t0);
    expect(good).toEqual({ accuracyMeters: 12, timestamp: t0 });

    // Spike (> 80m AND > 3x 12m) within 12s window is rejected
    expect(isGpsAccuracySpike(good, 120, t0 + 5_000)).toBe(true);

    // Slightly worse reading (<= 80m) is accepted
    expect(isGpsAccuracySpike(good, 60, t0 + 5_000)).toBe(false);

    // After 12s window expires, coarse fix is accepted so indoors never hangs
    expect(isGpsAccuracySpike(good, 150, t0 + 12_001)).toBe(false);

    // Out-of-order negative age does not trigger spike rejection
    expect(isGpsAccuracySpike(good, 150, t0 - 1_000)).toBe(false);
  });
});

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
});

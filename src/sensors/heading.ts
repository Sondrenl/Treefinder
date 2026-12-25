import { normalizeDegrees } from '../geo/angles.ts';

export interface OrientationReading {
  alpha: number | null;
  absolute: boolean;
  webkitCompassHeading?: number;
  webkitCompassAccuracy?: number;
}

export interface HeadingSample {
  headingDegrees: number;
  accuracyDegrees: number | null;
  source: 'ios-webkit' | 'android-absolute';
}

/**
 * Normalizes platform orientation events into clockwise degrees from true/magnetic North [0, 360).
 * Never treats relative-only `deviceorientation` (`absolute !== true`) as North-referenced.
 */
export function normalizeOrientationEvent(
  reading: OrientationReading,
  screenOrientationAngle: number
): HeadingSample | null {
  const safeScreenAngle = Number.isFinite(screenOrientationAngle) ? screenOrientationAngle : 0;

  if (
    typeof reading.webkitCompassHeading === 'number' &&
    Number.isFinite(reading.webkitCompassHeading) &&
    reading.webkitCompassHeading >= 0
  ) {
    if (
      typeof reading.webkitCompassAccuracy === 'number' &&
      Number.isFinite(reading.webkitCompassAccuracy) &&
      reading.webkitCompassAccuracy < 0
    ) {
      return null;
    }

    return {
      headingDegrees: normalizeDegrees(reading.webkitCompassHeading),
      accuracyDegrees:
        typeof reading.webkitCompassAccuracy === 'number' &&
        Number.isFinite(reading.webkitCompassAccuracy)
          ? reading.webkitCompassAccuracy
          : null,
      source: 'ios-webkit',
    };
  }

  if (reading.absolute === true && typeof reading.alpha === 'number' && Number.isFinite(reading.alpha)) {
    return {
      headingDegrees: normalizeDegrees(360 - reading.alpha + safeScreenAngle),
      accuracyDegrees: null,
      source: 'android-absolute',
    };
  }

  return null;
}

export function getScreenOrientationAngle(): number {
  if (typeof window === 'undefined') return 0;
  const screenAngle = window.screen?.orientation?.angle;
  if (typeof screenAngle === 'number' && Number.isFinite(screenAngle)) {
    return screenAngle;
  }
  const legacyOrientation = (window as Window & { orientation?: unknown }).orientation;
  if (typeof legacyOrientation === 'number' && Number.isFinite(legacyOrientation)) {
    return legacyOrientation;
  }
  return 0;
}

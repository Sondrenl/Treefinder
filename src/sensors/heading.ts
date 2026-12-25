import { normalizeDegrees, smoothHeadingDegrees } from '../geo/angles.ts';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const TILT_BLEND_START_Z = 0.35;
const TILT_BLEND_END_Z = 0.65;
const MIN_HORIZONTAL_PROJ = 0.35;

export interface OrientationReading {
  alpha: number | null;
  beta?: number | null;
  gamma?: number | null;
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
 * Computes tilt-compensated clockwise heading [0, 360) from W3C intrinsic
 * Z(alpha) * X(beta) * Y(gamma) Euler angles (device -> ENU frame).
 *
 * When flat (topEnu.z <= 0.35) or tilted away, projects the screen-top vector
 * onto the horizontal plane. When held upright toward the user (topEnu.z >= 0.65),
 * projects the back-of-phone vector (-Z) onto the horizontal plane, eliminating
 * gimbal-lock and wrist-twist errors in portrait or landscape. Smoothly blends
 * circularly between 0.35 and 0.65.
 */
function computeTiltCompensatedAndroidHeading(
  alphaDeg: number,
  betaDeg: number,
  gammaDeg: number,
  screenAngleDeg: number
): number {
  const a = alphaDeg * DEG_TO_RAD;
  const b = betaDeg * DEG_TO_RAD;
  const g = gammaDeg * DEG_TO_RAD;
  const s = screenAngleDeg * DEG_TO_RAD;

  const cA = Math.cos(a);
  const sA = Math.sin(a);
  const cB = Math.cos(b);
  const sB = Math.sin(b);
  const cG = Math.cos(g);
  const sG = Math.sin(g);

  // Columns of R = Rz(alpha) * Rx(beta) * Ry(gamma) needed for screen-top and back vectors:
  const r00 = cA * cG - sA * sB * sG;
  const r01 = -sA * cB;
  const r02 = cA * sG + sA * sB * cG;

  const r10 = sA * cG + cA * sB * sG;
  const r11 = cA * cB;
  const r12 = sA * sG - cA * sB * cG;

  const r20 = -cB * sG;
  const r21 = sB;

  const sinS = Math.sin(s);
  const cosS = Math.cos(s);

  // Screen-top unit vector in device frame: [sin(screenAngle), cos(screenAngle), 0]
  const topE = r00 * sinS + r01 * cosS;
  const topN = r10 * sinS + r11 * cosS;
  const topZ = r20 * sinS + r21 * cosS;

  // Back-of-phone unit vector in device frame: [0, 0, -1]
  const backE = -r02;
  const backN = -r12;
  const backHoriz = Math.hypot(backE, backN);
  const topHoriz = Math.hypot(topE, topN);

  const fallbackHeading = normalizeDegrees(360 - alphaDeg + screenAngleDeg);
  const hTop =
    topHoriz > 1e-4 ? normalizeDegrees(Math.atan2(topE, topN) * RAD_TO_DEG) : fallbackHeading;

  if (topZ <= TILT_BLEND_START_Z || backHoriz <= MIN_HORIZONTAL_PROJ) {
    return hTop;
  }

  const hBack = normalizeDegrees(Math.atan2(backE, backN) * RAD_TO_DEG);
  if (topZ >= TILT_BLEND_END_Z) {
    return hBack;
  }

  const blend = (topZ - TILT_BLEND_START_Z) / (TILT_BLEND_END_Z - TILT_BLEND_START_Z);
  return smoothHeadingDegrees(hTop, hBack, blend);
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

  if (
    reading.absolute === true &&
    typeof reading.alpha === 'number' &&
    Number.isFinite(reading.alpha)
  ) {
    const hasTilt =
      typeof reading.beta === 'number' &&
      Number.isFinite(reading.beta) &&
      typeof reading.gamma === 'number' &&
      Number.isFinite(reading.gamma);

    const headingDegrees = hasTilt
      ? computeTiltCompensatedAndroidHeading(
          reading.alpha,
          reading.beta as number,
          reading.gamma as number,
          safeScreenAngle
        )
      : normalizeDegrees(360 - reading.alpha + safeScreenAngle);

    return {
      headingDegrees,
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

export interface CalibrationState {
  needsCalibration: boolean;
  pendingState: boolean | null;
  pendingSinceMs: number | null;
}

const CALIBRATION_POOR_ACCURACY_DEG = 30;
const CALIBRATION_GOOD_ACCURACY_DEG = 20;
export const CALIBRATION_DEBOUNCE_MS = 1_500;

export function initialCalibrationState(): CalibrationState {
  return {
    needsCalibration: false,
    pendingState: null,
    pendingSinceMs: null,
  };
}

/**
 * Updates compass calibration warning state using hysteresis and time-based
 * debouncing so brief magnetic interference never flickers the UI hint.
 */
export function updateCalibrationState(
  state: CalibrationState,
  rawAccuracyDegrees: number | null | undefined,
  nowMs: number,
  debounceMs = CALIBRATION_DEBOUNCE_MS
): CalibrationState {
  if (typeof rawAccuracyDegrees !== 'number' || !Number.isFinite(rawAccuracyDegrees)) {
    return state;
  }

  let desired: boolean | null = null;
  if (rawAccuracyDegrees < 0 || rawAccuracyDegrees >= CALIBRATION_POOR_ACCURACY_DEG) {
    desired = true;
  } else if (rawAccuracyDegrees <= CALIBRATION_GOOD_ACCURACY_DEG) {
    desired = false;
  }

  if (desired === null || desired === state.needsCalibration) {
    if (state.pendingState === null && state.pendingSinceMs === null) {
      return state;
    }
    return {
      needsCalibration: state.needsCalibration,
      pendingState: null,
      pendingSinceMs: null,
    };
  }

  if (state.pendingState !== desired || state.pendingSinceMs === null) {
    return {
      needsCalibration: state.needsCalibration,
      pendingState: desired,
      pendingSinceMs: nowMs,
    };
  }

  if (nowMs - state.pendingSinceMs >= debounceMs) {
    return {
      needsCalibration: desired,
      pendingState: null,
      pendingSinceMs: null,
    };
  }

  return state;
}

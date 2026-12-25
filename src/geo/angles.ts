const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function normalizeDegrees(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const wrapped = deg % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/**
 * Signed shortest angular delta from `fromDeg` to `toDeg` in (-180, 180].
 */
export function shortestAngleDelta(fromDeg: number, toDeg: number): number {
  const diff = normalizeDegrees(toDeg) - normalizeDegrees(fromDeg);
  if (diff > 180) return diff - 360;
  if (diff <= -180) return diff + 360;
  return diff;
}

/**
 * Circular exponential smoothing using atan2(sin, cos) so averaging across
 * the 359° / 0° seam never swings through 180°.
 */
export function smoothHeadingDegrees(
  currentDeg: number | null,
  nextDeg: number,
  alpha = 0.28
): number {
  const target = normalizeDegrees(nextDeg);
  if (currentDeg === null || !Number.isFinite(currentDeg)) {
    return target;
  }

  const clampedAlpha = Math.max(0, Math.min(1, alpha));
  const currentRad = normalizeDegrees(currentDeg) * DEG_TO_RAD;
  const targetRad = target * DEG_TO_RAD;

  const sinBlend =
    (1 - clampedAlpha) * Math.sin(currentRad) + clampedAlpha * Math.sin(targetRad);
  const cosBlend =
    (1 - clampedAlpha) * Math.cos(currentRad) + clampedAlpha * Math.cos(targetRad);

  if (sinBlend === 0 && cosBlend === 0) {
    return target;
  }

  return normalizeDegrees(Math.atan2(sinBlend, cosBlend) * RAD_TO_DEG);
}

export function computeRelativeArrowAngle(bearingDeg: number, headingDeg: number): number {
  return normalizeDegrees(bearingDeg - headingDeg);
}

/**
 * Accumulates shortest-arc delta onto the displayed CSS/SVG rotation value
 * so transitions never unwind 359° across North.
 */
export function advanceContinuousRotation(currentVisualDeg: number, targetDeg: number): number {
  const base = Number.isFinite(currentVisualDeg) ? currentVisualDeg : 0;
  return base + shortestAngleDelta(base, targetDeg);
}

/**
 * Computes an exponential low-pass smoothing factor for an elapsed sample
 * interval so compass responsiveness stays consistent across 10 Hz–60 Hz sensors.
 */
export function computeSmoothingAlpha(dtMs: number, timeConstantMs = 120): number {
  if (!Number.isFinite(dtMs) || dtMs <= 0) {
    return 0.28;
  }
  const safeTau = Math.max(1, Number.isFinite(timeConstantMs) ? timeConstantMs : 120);
  const clampedDt = Math.max(1, Math.min(1000, dtMs));
  return 1 - Math.exp(-clampedDt / safeTau);
}

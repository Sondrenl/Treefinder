export interface GoodGpsFix {
  accuracyMeters: number;
  timestamp: number;
}

const GPS_GOOD_FIX_MAX_ACCURACY_METERS = 35;
const GPS_GOOD_FIX_WINDOW_MS = 12_000;
const GPS_SPIKE_MIN_ACCURACY_METERS = 80;
const GPS_SPIKE_RATIO = 3;

/**
 * Returns true when a coarse GPS reading is likely a transient multipath spike
 * relative to a recent accurate fix (within 12 seconds).
 */
export function isGpsAccuracySpike(
  prevGood: GoodGpsFix | null,
  accuracyMeters: number,
  fixTimestamp: number
): boolean {
  if (prevGood === null) return false;
  const ageMs = fixTimestamp - prevGood.timestamp;
  return (
    ageMs >= 0 &&
    ageMs <= GPS_GOOD_FIX_WINDOW_MS &&
    accuracyMeters > GPS_SPIKE_MIN_ACCURACY_METERS &&
    accuracyMeters > prevGood.accuracyMeters * GPS_SPIKE_RATIO
  );
}

/**
 * Updates the baseline good GPS fix when the incoming reading reports a finite,
 * positive accuracy within the high-confidence threshold (<= 35 m).
 */
export function updateLastGoodGpsFix(
  prevGood: GoodGpsFix | null,
  rawAccuracy: number,
  accuracyMeters: number,
  fixTimestamp: number
): GoodGpsFix | null {
  if (
    Number.isFinite(rawAccuracy) &&
    accuracyMeters > 0 &&
    accuracyMeters <= GPS_GOOD_FIX_MAX_ACCURACY_METERS
  ) {
    return { accuracyMeters, timestamp: fixTimestamp };
  }
  return prevGood;
}

import { describe, expect, it, vi } from 'vitest';
import {
  CALIBRATION_DEBOUNCE_MS,
  initialCalibrationState,
  updateCalibrationState,
} from '../src/sensors/heading.ts';
import {
  COMPASS_SIGNAL_TIMEOUT_MS,
  PERMISSION_PROMPT_TIMEOUT_MS,
  SensorController,
  type SensorEnvironment,
  type SensorSnapshot,
} from '../src/sensors/sensorController.ts';

interface FakeTimer {
  id: number;
  cb: () => void;
  at: number;
  cleared: boolean;
}

function createSensorHarness(options: {
  hasGeolocation?: boolean;
  hasDeviceOrientation?: boolean;
  requestPermission?: () => Promise<'granted' | 'denied'>;
  syncErrorCode?: number;
} = {}) {
  let nowMs = 0;
  let nextTimerId = 1;
  let nextWatchId = 1;
  let visibility: DocumentVisibilityState = 'visible';
  const timers = new Map<number, FakeTimer>();
  const orientationListeners = new Map<string, Set<(event: Event) => void>>();
  const clearedWatchIds: number[] = [];
  let activeSuccess: PositionCallback | null = null;
  let activeError: PositionErrorCallback | null = null;
  let onChangeCalls: SensorSnapshot[] = [];

  let hasGeolocation = options.hasGeolocation !== false;
  let syncErrorCode = options.syncErrorCode;

  const env: SensorEnvironment = {
    getGeolocation: () =>
      !hasGeolocation
        ? null
        : {
            watchPosition: (success, error) => {
              const id = nextWatchId++;
              activeSuccess = success;
              activeError = error ?? null;
              if (syncErrorCode !== undefined && error) {
                error({ code: syncErrorCode } as GeolocationPositionError);
              }
              return id;
            },
            clearWatch: (id) => {
              clearedWatchIds.push(id);
            },
          },
    hasDeviceOrientation: () => options.hasDeviceOrientation !== false,
    getOrientationConstructor: () =>
      options.requestPermission ? { requestPermission: options.requestPermission } : {},
    addOrientationListener: (type, handler) => {
      let set = orientationListeners.get(type);
      if (!set) {
        set = new Set();
        orientationListeners.set(type, set);
      }
      set.add(handler);
    },
    removeOrientationListener: (type, handler) => {
      orientationListeners.get(type)?.delete(handler);
    },
    getVisibilityState: () => visibility,
    getScreenOrientationAngle: () => 0,
    now: () => nowMs,
    setTimeout: (cb, ms) => {
      const id = nextTimerId++;
      timers.set(id, { id, cb, at: nowMs + ms, cleared: false });
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: (id) => {
      const timer = timers.get(id as unknown as number);
      if (timer) {
        timer.cleared = true;
        timers.delete(id as unknown as number);
      }
    },
  };

  const controller = new SensorController(env, (snap) => {
    onChangeCalls.push(snap);
  });

  const advanceMs = (ms: number) => {
    const target = nowMs + ms;
    while (true) {
      let earliest: FakeTimer | null = null;
      for (const timer of timers.values()) {
        if (!timer.cleared && timer.at <= target && (!earliest || timer.at < earliest.at)) {
          earliest = timer;
        }
      }
      if (!earliest) break;
      nowMs = earliest.at;
      timers.delete(earliest.id);
      earliest.cb();
    }
    nowMs = target;
  };

  const emitGpsFix = (lat: number, lon: number, accuracy = 8, timestamp = nowMs + 1) => {
    activeSuccess?.({
      coords: { latitude: lat, longitude: lon, accuracy } as GeolocationCoordinates,
      timestamp,
      toJSON: () => ({}),
    } as GeolocationPosition);
  };

  const emitGpsError = (code: number) => {
    activeError?.({ code } as GeolocationPositionError);
  };

  const emitOrientation = (
    type: 'deviceorientationabsolute' | 'deviceorientation',
    payload: {
      alpha?: number | null;
      beta?: number | null;
      gamma?: number | null;
      absolute?: boolean;
      webkitCompassHeading?: number;
      webkitCompassAccuracy?: number;
    }
  ) => {
    const event = {
      type,
      alpha: payload.alpha ?? null,
      beta: payload.beta ?? null,
      gamma: payload.gamma ?? null,
      absolute: payload.absolute ?? false,
      webkitCompassHeading: payload.webkitCompassHeading,
      webkitCompassAccuracy: payload.webkitCompassAccuracy,
    } as unknown as Event;
    for (const handler of orientationListeners.get(type) ?? []) {
      handler(event);
    }
  };

  const setVisibility = (next: DocumentVisibilityState) => {
    visibility = next;
    controller.handleVisibilityChange(next);
  };

  const listenerCount = () => {
    let total = 0;
    for (const set of orientationListeners.values()) total += set.size;
    return total;
  };

  return {
    controller,
    advanceMs,
    emitGpsFix,
    emitGpsError,
    emitOrientation,
    setVisibility,
    setHasGeolocation: (next: boolean) => {
      hasGeolocation = next;
    },
    setSyncErrorCode: (code: number | undefined) => {
      syncErrorCode = code;
    },
    clearedWatchIds,
    listenerCount,
    onChangeCalls,
  };
}

describe('compass calibration hysteresis', () => {
  it('debounces poor/uncalibrated warnings with hysteresis deadband', () => {
    let state = initialCalibrationState();
    expect(state.needsCalibration).toBe(false);

    // Non-finite or null accuracy leaves state untouched
    expect(updateCalibrationState(state, null, 0)).toBe(state);
    expect(updateCalibrationState(state, Number.NaN, 0)).toBe(state);

    // Poor accuracy starts pending timer but does not flip immediately
    state = updateCalibrationState(state, 35, 1_000);
    expect(state.needsCalibration).toBe(false);
    state = updateCalibrationState(state, 35, 1_000 + CALIBRATION_DEBOUNCE_MS - 1);
    expect(state.needsCalibration).toBe(false);
    state = updateCalibrationState(state, 35, 1_000 + CALIBRATION_DEBOUNCE_MS);
    expect(state.needsCalibration).toBe(true);

    // Deadband (20 < acc < 30) holds warning ON without clearing
    state = updateCalibrationState(state, 25, 5_000);
    expect(state.needsCalibration).toBe(true);
    state = updateCalibrationState(state, 25, 5_000 + CALIBRATION_DEBOUNCE_MS * 2);
    expect(state.needsCalibration).toBe(true);

    // Good accuracy (<= 20) clears only after sustained debounce
    state = updateCalibrationState(state, 15, 10_000);
    expect(state.needsCalibration).toBe(true);
    state = updateCalibrationState(state, 15, 10_000 + CALIBRATION_DEBOUNCE_MS);
    expect(state.needsCalibration).toBe(false);

    // Negative accuracy (uncalibrated iOS) triggers warning after debounce
    state = updateCalibrationState(state, -1, 20_000);
    state = updateCalibrationState(state, -1, 20_000 + CALIBRATION_DEBOUNCE_MS);
    expect(state.needsCalibration).toBe(true);
  });
});

describe('SensorController lifecycle', () => {
  it('degrades unconfirmed compass to static-north after timeout, but preserves confirmed live compass on stationary resume', () => {
    const unconfirmed = createSensorHarness();
    unconfirmed.controller.activate();
    unconfirmed.emitGpsFix(59.91, 10.75);
    unconfirmed.advanceMs(COMPASS_SIGNAL_TIMEOUT_MS);
    expect(unconfirmed.controller.getSnapshot().compassMode).toBe('static-north');
    expect(unconfirmed.controller.getSnapshot().headingDegrees).toBeNull();

    const confirmed = createSensorHarness();
    confirmed.controller.activate();
    confirmed.emitGpsFix(59.91, 10.75);
    confirmed.emitOrientation('deviceorientation', {
      webkitCompassHeading: 90,
      webkitCompassAccuracy: 10,
    });
    expect(confirmed.controller.getSnapshot().compassMode).toBe('live');
    expect(confirmed.controller.getSnapshot().headingDegrees).toBe(90);

    // Backgrounding pauses sensors and resets heading smoothing
    confirmed.setVisibility('hidden');
    expect(confirmed.controller.getSnapshot().isPaused).toBe(true);
    expect(confirmed.listenerCount()).toBe(0);

    // Resuming on a stationary phone must NOT falsely degrade to static-north
    confirmed.setVisibility('visible');
    confirmed.advanceMs(COMPASS_SIGNAL_TIMEOUT_MS + 1_000);
    expect(confirmed.controller.getSnapshot().compassMode).toBe('live');

    // First post-resume sample snaps cleanly without blending from pre-hide 90°
    confirmed.emitOrientation('deviceorientation', {
      webkitCompassHeading: 210,
      webkitCompassAccuracy: 10,
    });
    expect(confirmed.controller.getSnapshot().headingDegrees).toBe(210);
  });

  it('keeps active session running across transient GPS timeout/unavailable, but fails on denied or initial timeout', () => {
    const h = createSensorHarness();
    h.controller.activate();
    h.emitGpsFix(59.91, 10.75);
    expect(h.controller.getSnapshot().phase).toBe('active');

    // Transient canopy/tunnel errors while active must not tear down session
    h.emitGpsError(3); // TIMEOUT
    expect(h.controller.getSnapshot().phase).toBe('active');
    h.emitGpsError(2); // POSITION_UNAVAILABLE
    expect(h.controller.getSnapshot().phase).toBe('active');

    // Permission denied must still transition to error and clean up
    h.emitGpsError(1); // PERMISSION_DENIED
    expect(h.controller.getSnapshot().phase).toBe('error');
    expect(h.controller.getSnapshot().gpsError).toBe('denied');
    expect(h.listenerCount()).toBe(0);

    // Initial locating timeout must still fail cleanly
    const initialTimeout = createSensorHarness();
    initialTimeout.controller.activate();
    initialTimeout.emitGpsError(3);
    expect(initialTimeout.controller.getSnapshot().phase).toBe('error');
    expect(initialTimeout.controller.getSnapshot().gpsError).toBe('timeout');
  });

  it('cleans up orientation listeners when geolocation is unsupported', () => {
    const h = createSensorHarness({ hasGeolocation: false });
    h.controller.activate();
    expect(h.controller.getSnapshot().phase).toBe('error');
    expect(h.controller.getSnapshot().gpsError).toBe('unsupported');
    expect(h.listenerCount()).toBe(0);
  });

  it('falls back to static-north on stalled iOS permission prompt and recovers on late grant', async () => {
    let resolvePermission!: (value: 'granted' | 'denied') => void;
    const requestPermission = vi.fn(
      () =>
        new Promise<'granted' | 'denied'>((resolve) => {
          resolvePermission = resolve;
        })
    );

    const h = createSensorHarness({ requestPermission });
    h.controller.activate();
    h.emitGpsFix(59.91, 10.75);
    expect(h.controller.getSnapshot().compassMode).toBe('pending');

    h.advanceMs(PERMISSION_PROMPT_TIMEOUT_MS);
    expect(h.controller.getSnapshot().compassMode).toBe('static-north');

    // Late grant for the same activation still attaches listeners and restores live compass
    resolvePermission('granted');
    await Promise.resolve();
    expect(h.listenerCount()).toBeGreaterThan(0);

    h.emitOrientation('deviceorientation', {
      webkitCompassHeading: 45,
      webkitCompassAccuracy: 8,
    });
    expect(h.controller.getSnapshot().compassMode).toBe('live');
    expect(h.controller.getSnapshot().headingDegrees).toBe(45);
  });

  it('clears watchId immediately if watchPosition invokes error callback synchronously', () => {
    const h = createSensorHarness({ syncErrorCode: 1 });
    h.controller.activate();
    expect(h.controller.getSnapshot().phase).toBe('error');
    expect(h.clearedWatchIds).toEqual([1]);
  });

  it('raises debounced needsCalibration on mid-session webkitCompassAccuracy < 0 without 60Hz churn', () => {
    const h = createSensorHarness();
    h.controller.activate();
    h.emitGpsFix(59.91, 10.75);
    h.emitOrientation('deviceorientation', {
      webkitCompassHeading: 120,
      webkitCompassAccuracy: 10,
    });
    const baselineEmissions = h.onChangeCalls.length;

    // Repeated negative accuracy reports trigger warning once after debounce
    h.emitOrientation('deviceorientation', {
      webkitCompassHeading: 120,
      webkitCompassAccuracy: -1,
    });
    h.advanceMs(CALIBRATION_DEBOUNCE_MS);
    h.emitOrientation('deviceorientation', {
      webkitCompassHeading: 120,
      webkitCompassAccuracy: -1,
    });
    expect(h.controller.getSnapshot().needsCalibration).toBe(true);
    expect(h.onChangeCalls.length).toBe(baselineEmissions + 1);

    // Additional identical negative samples emit zero extra React updates
    h.emitOrientation('deviceorientation', {
      webkitCompassHeading: 120,
      webkitCompassAccuracy: -1,
    });
    expect(h.onChangeCalls.length).toBe(baselineEmissions + 1);
  });

  it('does not leak orientation listeners or emit live heading when resume fails synchronously', () => {
    const h = createSensorHarness();
    h.controller.activate();
    h.emitGpsFix(59.91, 10.75);
    h.emitOrientation('deviceorientation', {
      webkitCompassHeading: 90,
      webkitCompassAccuracy: 10,
    });

    h.setVisibility('hidden');
    h.setSyncErrorCode(1); // PERMISSION_DENIED revoked while backgrounded
    h.setVisibility('visible');

    expect(h.controller.getSnapshot().phase).toBe('error');
    expect(h.controller.getSnapshot().gpsError).toBe('denied');
    expect(h.listenerCount()).toBe(0);

    const callsBefore = h.onChangeCalls.length;
    h.emitOrientation('deviceorientation', {
      webkitCompassHeading: 180,
      webkitCompassAccuracy: 10,
    });
    expect(h.onChangeCalls.length).toBe(callsBefore);

    // Same invariant when geolocation disappears before visibility resume
    const h2 = createSensorHarness();
    h2.controller.activate();
    h2.emitGpsFix(59.91, 10.75);
    h2.setVisibility('hidden');
    h2.setHasGeolocation(false);
    h2.setVisibility('visible');
    expect(h2.controller.getSnapshot().phase).toBe('error');
    expect(h2.controller.getSnapshot().gpsError).toBe('unsupported');
    expect(h2.listenerCount()).toBe(0);
  });

  it('skips iOS requestPermission and transient locating state when geolocation is unsupported', () => {
    const requestPermission = vi.fn(async () => 'granted' as const);
    const h = createSensorHarness({ hasGeolocation: false, requestPermission });
    h.controller.activate();

    expect(requestPermission).not.toHaveBeenCalled();
    expect(h.controller.getSnapshot().phase).toBe('error');
    expect(h.controller.getSnapshot().gpsError).toBe('unsupported');
    expect(h.onChangeCalls.some((s) => s.phase === 'locating')).toBe(false);
    expect(h.listenerCount()).toBe(0);
  });

  it('degrades to static-north when receiving continuous relative-only deviceorientation events', () => {
    const h = createSensorHarness();
    h.controller.activate();
    h.emitGpsFix(59.91, 10.75);

    for (let i = 0; i < 10; i += 1) {
      h.emitOrientation('deviceorientation', { alpha: 90 + i * 5, absolute: false });
      h.advanceMs(400);
    }
    expect(h.controller.getSnapshot().compassMode).toBe('static-north');
    expect(h.controller.getSnapshot().headingDegrees).toBeNull();
  });

  it('handles denied, rejected, throwing, hidden-grant, and superseded iOS permission prompts cleanly', async () => {
    // Denied
    const denied = createSensorHarness({ requestPermission: async () => 'denied' });
    denied.controller.activate();
    await Promise.resolve();
    expect(denied.controller.getSnapshot().compassMode).toBe('static-north');
    expect(denied.listenerCount()).toBe(0);

    // Rejected promise
    const rejected = createSensorHarness({
      requestPermission: async () => {
        throw new Error('Blocked');
      },
    });
    rejected.controller.activate();
    await Promise.resolve();
    await Promise.resolve();
    expect(rejected.controller.getSnapshot().compassMode).toBe('static-north');
    expect(rejected.listenerCount()).toBe(0);

    // Synchronous throw
    const syncThrow = createSensorHarness({
      requestPermission: () => {
        throw new Error('Not allowed');
      },
    });
    syncThrow.controller.activate();
    expect(syncThrow.controller.getSnapshot().compassMode).toBe('static-north');
    expect(syncThrow.listenerCount()).toBe(0);

    // Late grant after deactivate must not attach zombie listeners
    let resolveLate!: (v: 'granted' | 'denied') => void;
    const late = createSensorHarness({
      requestPermission: () =>
        new Promise<'granted' | 'denied'>((resolve) => {
          resolveLate = resolve;
        }),
    });
    late.controller.activate();
    late.controller.deactivate();
    resolveLate('granted');
    await Promise.resolve();
    expect(late.listenerCount()).toBe(0);

    // Granted while hidden waits until visible to attach listeners
    let resolveHidden!: (v: 'granted' | 'denied') => void;
    const hidden = createSensorHarness({
      requestPermission: () =>
        new Promise<'granted' | 'denied'>((resolve) => {
          resolveHidden = resolve;
        }),
    });
    hidden.controller.activate();
    hidden.setVisibility('hidden');
    resolveHidden('granted');
    await Promise.resolve();
    expect(hidden.listenerCount()).toBe(0);
    hidden.setVisibility('visible');
    expect(hidden.listenerCount()).toBeGreaterThan(0);
  });

  it('prefers deviceorientationabsolute over duplicate deviceorientation events', () => {
    const h = createSensorHarness();
    h.controller.activate();
    h.emitGpsFix(59.91, 10.75);

    h.emitOrientation('deviceorientationabsolute', { alpha: 0, beta: 0, gamma: 0, absolute: true });
    expect(h.controller.getSnapshot().headingDegrees).toBeCloseTo(0, 1);

    // Duplicate deviceorientation event with different heading must be ignored
    const callsBefore = h.onChangeCalls.length;
    h.emitOrientation('deviceorientation', {
      webkitCompassHeading: 180,
      webkitCompassAccuracy: 10,
    });
    expect(h.onChangeCalls.length).toBe(callsBefore);
    expect(h.controller.getSnapshot().headingDegrees).toBeCloseTo(0, 1);
  });

  it('ignores invalid GPS coords, transient accuracy spikes, and stale callbacks after hide/deactivate', () => {
    const h = createSensorHarness();
    h.controller.activate();

    // Invalid coordinates must be ignored
    h.emitGpsFix(Number.NaN, 10.75, 5, 1_000);
    h.emitGpsFix(999, 10.75, 5, 1_000);
    expect(h.controller.getSnapshot().phase).toBe('locating');

    // Valid good fix establishes baseline
    h.emitGpsFix(59.91, 10.75, 10, 2_000);
    expect(h.controller.getSnapshot().phase).toBe('active');
    expect(h.controller.getSnapshot().position?.accuracyMeters).toBe(10);

    // Transient spike within 12s (> 80m and > 3x baseline) is rejected
    h.emitGpsFix(59.92, 10.76, 150, 5_000);
    expect(h.controller.getSnapshot().position?.accuracyMeters).toBe(10);
    expect(h.controller.getSnapshot().position?.coords.lat).toBe(59.91);

    // Stale callback after deactivate must be ignored
    h.controller.deactivate();
    h.emitGpsFix(59.95, 10.8, 5, 6_000);
    expect(h.controller.getSnapshot().phase).toBe('idle');
    expect(h.controller.getSnapshot().position).toBeNull();
  });
});

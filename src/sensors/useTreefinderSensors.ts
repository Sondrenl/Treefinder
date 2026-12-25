import { useCallback, useEffect, useRef, useState } from 'react';
import {
  computeSmoothingAlpha,
  shortestAngleDelta,
  smoothHeadingDegrees,
} from '../geo/angles.ts';
import { isValidCoords } from '../geo/geodesic.ts';
import type { Coords } from '../geo/types.ts';
import {
  getScreenOrientationAngle,
  normalizeOrientationEvent,
  type OrientationReading,
} from './heading.ts';

export type SensorPhase = 'idle' | 'locating' | 'active' | 'error';
export type GpsErrorCode = 'unsupported' | 'denied' | 'unavailable' | 'timeout';
export type CompassMode = 'pending' | 'live' | 'static-north';
type OrientationPermissionState = 'unknown' | 'pending' | 'granted' | 'denied';

export interface PositionFix {
  coords: Coords;
  accuracyMeters: number;
  timestamp: number;
}

interface DeviceOrientationEventWithPermission extends DeviceOrientationEvent {
  webkitCompassHeading?: number;
  webkitCompassAccuracy?: number;
}

interface DeviceOrientationConstructorWithPermission {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

const COMPASS_SIGNAL_TIMEOUT_MS = 3_500;
const HEADING_SMOOTHING_TAU_MS = 120;
const HEADING_EMIT_MIN_DELTA_DEG = 0.35;
const GPS_GOOD_FIX_MAX_ACCURACY_METERS = 35;
const GPS_GOOD_FIX_WINDOW_MS = 12_000;
const GPS_SPIKE_MIN_ACCURACY_METERS = 80;
const GPS_SPIKE_RATIO = 3;
const GEOLOCATION_OPTIONS: PositionOptions = {
  enableHighAccuracy: true,
  timeout: 15_000,
  maximumAge: 0,
};

function mapGeoErrorCode(code: number): GpsErrorCode {
  if (code === 1) return 'denied';
  if (code === 3) return 'timeout';
  return 'unavailable';
}

export function useTreefinderSensors() {
  const [phase, setPhase] = useState<SensorPhase>('idle');
  const [position, setPosition] = useState<PositionFix | null>(null);
  const [gpsError, setGpsError] = useState<GpsErrorCode | null>(null);
  const [compassMode, setCompassMode] = useState<CompassMode>('pending');
  const [headingDegrees, setHeadingDegrees] = useState<number | null>(null);
  const [headingAccuracyDegrees, setHeadingAccuracyDegrees] = useState<number | null>(null);
  const [isPaused, setIsPaused] = useState(false);

  const activeRef = useRef(false);
  const activationSeqRef = useRef(0);
  const geoWatchSeqRef = useRef(0);
  const watchIdRef = useRef<number | null>(null);
  const smoothedHeadingRef = useRef<number | null>(null);
  const lastHeadingTimeRef = useRef<number | null>(null);
  const lastEmittedHeadingRef = useRef<number | null>(null);
  const lastGoodFixRef = useRef<{ accuracyMeters: number; timestamp: number } | null>(null);
  const compassTimeoutRef = useRef<number | null>(null);
  const orientationBoundRef = useRef(false);
  const orientationPermissionStateRef = useRef<OrientationPermissionState>('unknown');
  const receivedAbsoluteRef = useRef(false);
  const prefersAbsoluteEventRef = useRef(false);

  const clearCompassTimer = useCallback(() => {
    if (compassTimeoutRef.current !== null) {
      window.clearTimeout(compassTimeoutRef.current);
      compassTimeoutRef.current = null;
    }
  }, []);

  const handleOrientation = useCallback(
    (rawEvent: Event) => {
      const event = rawEvent as DeviceOrientationEventWithPermission;
      if (event.type === 'deviceorientation' && prefersAbsoluteEventRef.current) {
        return;
      }

      const reading: OrientationReading = {
        alpha: event.alpha,
        beta: event.beta,
        gamma: event.gamma,
        absolute: event.absolute,
        webkitCompassHeading: event.webkitCompassHeading,
        webkitCompassAccuracy: event.webkitCompassAccuracy,
      };

      const sample = normalizeOrientationEvent(reading, getScreenOrientationAngle());
      if (!sample) return;

      if (event.type === 'deviceorientationabsolute' && sample.source === 'android-absolute') {
        prefersAbsoluteEventRef.current = true;
      }

      clearCompassTimer();
      receivedAbsoluteRef.current = true;

      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const dtMs = lastHeadingTimeRef.current === null ? 0 : now - lastHeadingTimeRef.current;
      lastHeadingTimeRef.current = now;
      const alpha = computeSmoothingAlpha(dtMs, HEADING_SMOOTHING_TAU_MS);
      const smoothed = smoothHeadingDegrees(
        smoothedHeadingRef.current,
        sample.headingDegrees,
        alpha
      );
      smoothedHeadingRef.current = smoothed;

      const shouldEmitHeading =
        lastEmittedHeadingRef.current === null ||
        Math.abs(shortestAngleDelta(lastEmittedHeadingRef.current, smoothed)) >=
          HEADING_EMIT_MIN_DELTA_DEG;

      if (shouldEmitHeading) {
        lastEmittedHeadingRef.current = smoothed;
        setHeadingDegrees(smoothed);
      }
      setHeadingAccuracyDegrees(sample.accuracyDegrees);
      setCompassMode('live');
    },
    [clearCompassTimer]
  );

  const detachOrientationListeners = useCallback(() => {
    clearCompassTimer();
    if (typeof window !== 'undefined' && orientationBoundRef.current) {
      window.removeEventListener('deviceorientationabsolute', handleOrientation);
      window.removeEventListener('deviceorientation', handleOrientation);
      orientationBoundRef.current = false;
    }
  }, [clearCompassTimer, handleOrientation]);

  const stopGeolocation = useCallback(() => {
    geoWatchSeqRef.current += 1;
    if (
      watchIdRef.current !== null &&
      typeof navigator !== 'undefined' &&
      navigator.geolocation
    ) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
  }, []);

  const attachOrientationListeners = useCallback(() => {
    if (typeof window === 'undefined') return;
    if (
      orientationPermissionStateRef.current === 'pending' ||
      orientationPermissionStateRef.current === 'denied'
    ) {
      return;
    }
    if (!('DeviceOrientationEvent' in window)) {
      setCompassMode('static-north');
      return;
    }
    if (orientationBoundRef.current) return;

    orientationBoundRef.current = true;
    receivedAbsoluteRef.current = false;
    prefersAbsoluteEventRef.current = false;
    window.addEventListener('deviceorientationabsolute', handleOrientation);
    window.addEventListener('deviceorientation', handleOrientation);

    clearCompassTimer();
    const seq = activationSeqRef.current;
    compassTimeoutRef.current = window.setTimeout(() => {
      compassTimeoutRef.current = null;
      if (
        seq === activationSeqRef.current &&
        !receivedAbsoluteRef.current &&
        activeRef.current
      ) {
        setCompassMode('static-north');
        setHeadingDegrees(null);
        setHeadingAccuracyDegrees(null);
      }
    }, COMPASS_SIGNAL_TIMEOUT_MS);
  }, [clearCompassTimer, handleOrientation]);

  const startGeolocation = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setGpsError('unsupported');
      setPhase('error');
      return;
    }
    if (watchIdRef.current !== null) return;

    const seq = activationSeqRef.current;
    const watchSeq = ++geoWatchSeqRef.current;
    watchIdRef.current = navigator.geolocation.watchPosition(
      (geoPos) => {
        if (
          !activeRef.current ||
          seq !== activationSeqRef.current ||
          watchSeq !== geoWatchSeqRef.current
        ) {
          return;
        }
        const { latitude, longitude, accuracy } = geoPos.coords;
        const coords: Coords = { lat: latitude, lon: longitude };
        if (!isValidCoords(coords)) return;

        const accuracyMeters = Number.isFinite(accuracy) ? Math.max(0, Math.round(accuracy)) : 0;
        const fixTimestamp = geoPos.timestamp || Date.now();
        const prevGood = lastGoodFixRef.current;
        const ageMs = prevGood !== null ? fixTimestamp - prevGood.timestamp : -1;

        if (
          prevGood !== null &&
          ageMs >= 0 &&
          ageMs <= GPS_GOOD_FIX_WINDOW_MS &&
          accuracyMeters > GPS_SPIKE_MIN_ACCURACY_METERS &&
          accuracyMeters > prevGood.accuracyMeters * GPS_SPIKE_RATIO
        ) {
          return;
        }

        if (
          Number.isFinite(accuracy) &&
          accuracyMeters > 0 &&
          accuracyMeters <= GPS_GOOD_FIX_MAX_ACCURACY_METERS
        ) {
          lastGoodFixRef.current = { accuracyMeters, timestamp: fixTimestamp };
        }

        setGpsError(null);
        setPosition({
          coords,
          accuracyMeters,
          timestamp: fixTimestamp,
        });
        setPhase('active');
      },
      (geoErr) => {
        if (
          !activeRef.current ||
          seq !== activationSeqRef.current ||
          watchSeq !== geoWatchSeqRef.current
        ) {
          return;
        }
        const mapped = mapGeoErrorCode(geoErr.code);
        setGpsError(mapped);
        setPhase('error');
        stopGeolocation();
        detachOrientationListeners();
        activeRef.current = false;
      },
      GEOLOCATION_OPTIONS
    );
  }, [detachOrientationListeners, stopGeolocation]);

  /**
   * Must be invoked directly from the compass logo or retry button click handler.
   * iOS Safari requires DeviceOrientationEvent.requestPermission() to run
   * synchronously on the user-gesture call stack before any await.
   */
  const activate = useCallback(() => {
    const seq = ++activationSeqRef.current;
    activeRef.current = true;
    orientationPermissionStateRef.current = 'unknown';
    prefersAbsoluteEventRef.current = false;
    smoothedHeadingRef.current = null;
    lastHeadingTimeRef.current = null;
    lastEmittedHeadingRef.current = null;
    lastGoodFixRef.current = null;
    setIsPaused(false);
    setPosition(null);
    setGpsError(null);
    setCompassMode('pending');
    setHeadingDegrees(null);
    setHeadingAccuracyDegrees(null);
    setPhase('locating');

    detachOrientationListeners();

    if (typeof window !== 'undefined' && 'DeviceOrientationEvent' in window) {
      const OrientationCtor =
        window.DeviceOrientationEvent as unknown as DeviceOrientationConstructorWithPermission;
      if (typeof OrientationCtor.requestPermission === 'function') {
        orientationPermissionStateRef.current = 'pending';
        try {
          const permissionPromise = OrientationCtor.requestPermission();
          permissionPromise.then(
            (state) => {
              if (!activeRef.current || seq !== activationSeqRef.current) return;
              if (state === 'granted') {
                orientationPermissionStateRef.current = 'granted';
                if (typeof document === 'undefined' || document.visibilityState === 'visible') {
                  attachOrientationListeners();
                }
              } else {
                orientationPermissionStateRef.current = 'denied';
                detachOrientationListeners();
                setCompassMode('static-north');
              }
            },
            () => {
              if (!activeRef.current || seq !== activationSeqRef.current) return;
              orientationPermissionStateRef.current = 'denied';
              detachOrientationListeners();
              setCompassMode('static-north');
            }
          );
        } catch {
          orientationPermissionStateRef.current = 'denied';
          detachOrientationListeners();
          setCompassMode('static-north');
        }
      } else {
        orientationPermissionStateRef.current = 'granted';
        attachOrientationListeners();
      }
    } else {
      orientationPermissionStateRef.current = 'denied';
      setCompassMode('static-north');
    }

    stopGeolocation();
    startGeolocation();
  }, [attachOrientationListeners, detachOrientationListeners, startGeolocation, stopGeolocation]);

  const deactivate = useCallback(() => {
    activationSeqRef.current += 1;
    activeRef.current = false;
    orientationPermissionStateRef.current = 'unknown';
    prefersAbsoluteEventRef.current = false;
    smoothedHeadingRef.current = null;
    lastHeadingTimeRef.current = null;
    lastEmittedHeadingRef.current = null;
    lastGoodFixRef.current = null;
    stopGeolocation();
    detachOrientationListeners();
    setPhase('idle');
    setPosition(null);
    setGpsError(null);
    setCompassMode('pending');
    setHeadingDegrees(null);
    setHeadingAccuracyDegrees(null);
    setIsPaused(false);
  }, [detachOrientationListeners, stopGeolocation]);

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const onVisibilityChange = () => {
      if (!activeRef.current) return;
      if (document.visibilityState === 'hidden') {
        lastHeadingTimeRef.current = null;
        lastGoodFixRef.current = null;
        setIsPaused(true);
        stopGeolocation();
        detachOrientationListeners();
      } else if (document.visibilityState === 'visible') {
        setIsPaused(false);
        startGeolocation();
        attachOrientationListeners();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [attachOrientationListeners, detachOrientationListeners, startGeolocation, stopGeolocation]);

  useEffect(() => {
    return () => {
      activationSeqRef.current += 1;
      activeRef.current = false;
      stopGeolocation();
      detachOrientationListeners();
    };
  }, [detachOrientationListeners, stopGeolocation]);

  return {
    phase,
    position,
    gpsError,
    compassMode,
    headingDegrees,
    headingAccuracyDegrees,
    isPaused,
    activate,
    deactivate,
  };
}

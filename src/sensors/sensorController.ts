import {
  computeSmoothingAlpha,
  shortestAngleDelta,
  smoothHeadingDegrees,
} from '../geo/angles.ts';
import { isValidCoords } from '../geo/geodesic.ts';
import type { Coords } from '../geo/types.ts';
import {
  type GoodGpsFix,
  isGpsAccuracySpike,
  updateLastGoodGpsFix,
} from './gpsFilter.ts';
import {
  type CalibrationState,
  getScreenOrientationAngle,
  initialCalibrationState,
  normalizeOrientationEvent,
  type OrientationReading,
  updateCalibrationState,
} from './heading.ts';

export type SensorPhase = 'idle' | 'locating' | 'active' | 'error';
export type GpsErrorCode = 'unsupported' | 'denied' | 'unavailable' | 'timeout';
export type CompassMode = 'pending' | 'live' | 'static-north';
type OrientationPermissionState = 'unknown' | 'pending' | 'granted' | 'denied';

interface PositionFix {
  coords: Coords;
  accuracyMeters: number;
  timestamp: number;
}

export interface SensorSnapshot {
  phase: SensorPhase;
  position: PositionFix | null;
  gpsError: GpsErrorCode | null;
  compassMode: CompassMode;
  headingDegrees: number | null;
  needsCalibration: boolean;
  isPaused: boolean;
}

interface DeviceOrientationEventWithPermission {
  type: string;
  alpha: number | null;
  beta: number | null;
  gamma: number | null;
  absolute: boolean;
  webkitCompassHeading?: number;
  webkitCompassAccuracy?: number;
}

interface OrientationConstructorLike {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

interface GeolocationLike {
  watchPosition(
    successCallback: PositionCallback,
    errorCallback?: PositionErrorCallback | null,
    options?: PositionOptions
  ): number;
  clearWatch(watchId: number): void;
}

export interface SensorEnvironment {
  getGeolocation: () => GeolocationLike | null;
  hasDeviceOrientation: () => boolean;
  getOrientationConstructor: () => OrientationConstructorLike | null;
  addOrientationListener: (
    type: 'deviceorientationabsolute' | 'deviceorientation',
    handler: (event: Event) => void
  ) => void;
  removeOrientationListener: (
    type: 'deviceorientationabsolute' | 'deviceorientation',
    handler: (event: Event) => void
  ) => void;
  getVisibilityState: () => DocumentVisibilityState | 'visible';
  getScreenOrientationAngle: () => number;
  now: () => number;
  setTimeout: (cb: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout: (id: ReturnType<typeof globalThis.setTimeout>) => void;
}

export const COMPASS_SIGNAL_TIMEOUT_MS = 3_500;
export const PERMISSION_PROMPT_TIMEOUT_MS = 15_000;
const HEADING_SMOOTHING_TAU_MS = 120;
const HEADING_EMIT_MIN_DELTA_DEG = 0.35;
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

export function createInitialSensorSnapshot(): SensorSnapshot {
  return {
    phase: 'idle',
    position: null,
    gpsError: null,
    compassMode: 'pending',
    headingDegrees: null,
    needsCalibration: false,
    isPaused: false,
  };
}

export function createBrowserSensorEnvironment(): SensorEnvironment {
  return {
    getGeolocation: () =>
      typeof navigator !== 'undefined' && navigator.geolocation ? navigator.geolocation : null,
    hasDeviceOrientation: () => typeof window !== 'undefined' && 'DeviceOrientationEvent' in window,
    getOrientationConstructor: () => {
      if (typeof window === 'undefined' || !('DeviceOrientationEvent' in window)) return null;
      return window.DeviceOrientationEvent as unknown as OrientationConstructorLike;
    },
    addOrientationListener: (type, handler) => {
      if (typeof window !== 'undefined') {
        window.addEventListener(type, handler);
      }
    },
    removeOrientationListener: (type, handler) => {
      if (typeof window !== 'undefined') {
        window.removeEventListener(type, handler);
      }
    },
    getVisibilityState: () =>
      typeof document === 'undefined' ? 'visible' : document.visibilityState,
    getScreenOrientationAngle,
    now: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
    setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
}

export class SensorController {
  private readonly env: SensorEnvironment;
  private readonly onChange: (snapshot: SensorSnapshot) => void;
  private snapshot: SensorSnapshot = createInitialSensorSnapshot();

  private active = false;
  private activationSeq = 0;
  private geoWatchSeq = 0;
  private watchId: number | null = null;
  private hasFix = false;
  private hasConfirmedCompass = false;
  private smoothedHeading: number | null = null;
  private lastHeadingTime: number | null = null;
  private lastEmittedHeading: number | null = null;
  private lastGoodFix: GoodGpsFix | null = null;
  private calibrationState: CalibrationState = initialCalibrationState();
  private compassTimeoutId: ReturnType<typeof globalThis.setTimeout> | null = null;
  private permissionTimeoutId: ReturnType<typeof globalThis.setTimeout> | null = null;
  private orientationBound = false;
  private orientationPermissionState: OrientationPermissionState = 'unknown';
  private receivedAbsolute = false;
  private prefersAbsoluteEvent = false;

  constructor(env: SensorEnvironment, onChange: (snapshot: SensorSnapshot) => void) {
    this.env = env;
    this.onChange = onChange;
  }

  getSnapshot(): SensorSnapshot {
    return this.snapshot;
  }

  private emit(patch: Partial<SensorSnapshot>): void {
    let changed = false;
    for (const key of Object.keys(patch) as Array<keyof SensorSnapshot>) {
      if (patch[key] !== this.snapshot[key]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    this.snapshot = { ...this.snapshot, ...patch };
    this.onChange(this.snapshot);
  }

  private clearCompassTimer(): void {
    if (this.compassTimeoutId !== null) {
      this.env.clearTimeout(this.compassTimeoutId);
      this.compassTimeoutId = null;
    }
  }

  private clearPermissionTimer(): void {
    if (this.permissionTimeoutId !== null) {
      this.env.clearTimeout(this.permissionTimeoutId);
      this.permissionTimeoutId = null;
    }
  }

  private resetHeadingTracking(): void {
    this.smoothedHeading = null;
    this.lastHeadingTime = null;
    this.lastEmittedHeading = null;
    this.calibrationState = initialCalibrationState();
  }

  private readonly handleOrientation = (rawEvent: Event): void => {
    if (!this.active) {
      return;
    }
    const event = rawEvent as unknown as DeviceOrientationEventWithPermission;
    if (event.type === 'deviceorientation' && this.prefersAbsoluteEvent) {
      return;
    }

    const now = this.env.now();
    const nextCalibration = updateCalibrationState(
      this.calibrationState,
      event.webkitCompassAccuracy,
      now
    );
    const calibrationChanged =
      nextCalibration.needsCalibration !== this.calibrationState.needsCalibration;
    this.calibrationState = nextCalibration;

    const reading: OrientationReading = {
      alpha: event.alpha,
      beta: event.beta,
      gamma: event.gamma,
      absolute: event.absolute,
      webkitCompassHeading: event.webkitCompassHeading,
      webkitCompassAccuracy: event.webkitCompassAccuracy,
    };

    const sample = normalizeOrientationEvent(reading, this.env.getScreenOrientationAngle());
    if (!sample) {
      if (calibrationChanged) {
        this.emit({ needsCalibration: nextCalibration.needsCalibration });
      }
      return;
    }

    if (event.type === 'deviceorientationabsolute' && sample.source === 'android-absolute') {
      this.prefersAbsoluteEvent = true;
    }

    this.clearCompassTimer();
    this.receivedAbsolute = true;
    this.hasConfirmedCompass = true;

    const dtMs = this.lastHeadingTime === null ? 0 : now - this.lastHeadingTime;
    this.lastHeadingTime = now;
    const alpha = computeSmoothingAlpha(dtMs, HEADING_SMOOTHING_TAU_MS);
    const smoothed = smoothHeadingDegrees(this.smoothedHeading, sample.headingDegrees, alpha);
    this.smoothedHeading = smoothed;

    const patch: Partial<SensorSnapshot> = { compassMode: 'live' };
    if (
      this.lastEmittedHeading === null ||
      Math.abs(shortestAngleDelta(this.lastEmittedHeading, smoothed)) >= HEADING_EMIT_MIN_DELTA_DEG
    ) {
      this.lastEmittedHeading = smoothed;
      patch.headingDegrees = smoothed;
    }
    if (calibrationChanged) {
      patch.needsCalibration = nextCalibration.needsCalibration;
    }
    this.emit(patch);
  };

  private detachOrientationListeners(): void {
    this.clearCompassTimer();
    if (this.orientationBound) {
      this.env.removeOrientationListener('deviceorientationabsolute', this.handleOrientation);
      this.env.removeOrientationListener('deviceorientation', this.handleOrientation);
      this.orientationBound = false;
    }
  }

  private stopGeolocation(): void {
    this.geoWatchSeq += 1;
    const geolocation = this.env.getGeolocation();
    if (this.watchId !== null && geolocation) {
      const id = this.watchId;
      this.watchId = null;
      geolocation.clearWatch(id);
    }
  }

  private attachOrientationListeners(): void {
    if (!this.active) {
      return;
    }
    if (
      this.orientationPermissionState === 'pending' ||
      this.orientationPermissionState === 'denied'
    ) {
      return;
    }
    if (!this.env.hasDeviceOrientation()) {
      this.resetHeadingTracking();
      this.emit({ compassMode: 'static-north', headingDegrees: null, needsCalibration: false });
      return;
    }
    if (this.orientationBound) return;

    this.orientationBound = true;
    this.receivedAbsolute = false;
    this.prefersAbsoluteEvent = false;
    this.env.addOrientationListener('deviceorientationabsolute', this.handleOrientation);
    this.env.addOrientationListener('deviceorientation', this.handleOrientation);

    this.clearCompassTimer();
    if (!this.hasConfirmedCompass) {
      const seq = this.activationSeq;
      this.compassTimeoutId = this.env.setTimeout(() => {
        this.compassTimeoutId = null;
        if (seq === this.activationSeq && !this.receivedAbsolute && this.active) {
          this.resetHeadingTracking();
          this.emit({
            compassMode: 'static-north',
            headingDegrees: null,
            needsCalibration: false,
          });
        }
      }, COMPASS_SIGNAL_TIMEOUT_MS);
    }
  }

  private startGeolocation(): void {
    const geolocation = this.env.getGeolocation();
    if (!geolocation) {
      this.active = false;
      this.orientationPermissionState = 'unknown';
      this.clearPermissionTimer();
      this.detachOrientationListeners();
      this.resetHeadingTracking();
      this.emit({
        gpsError: 'unsupported',
        phase: 'error',
        headingDegrees: null,
        needsCalibration: false,
      });
      return;
    }
    if (this.watchId !== null) return;

    const seq = this.activationSeq;
    const watchSeq = ++this.geoWatchSeq;
    const watchId = geolocation.watchPosition(
      (geoPos) => {
        if (!this.active || seq !== this.activationSeq || watchSeq !== this.geoWatchSeq) {
          return;
        }
        const { latitude, longitude, accuracy } = geoPos.coords;
        const coords: Coords = { lat: latitude, lon: longitude };
        if (!isValidCoords(coords)) return;

        const accuracyMeters = Number.isFinite(accuracy) ? Math.max(0, Math.round(accuracy)) : 0;
        const fixTimestamp = geoPos.timestamp || Date.now();
        if (isGpsAccuracySpike(this.lastGoodFix, accuracyMeters, fixTimestamp)) {
          return;
        }
        this.lastGoodFix = updateLastGoodGpsFix(
          this.lastGoodFix,
          accuracy,
          accuracyMeters,
          fixTimestamp
        );
        this.hasFix = true;

        this.emit({
          gpsError: null,
          position: {
            coords,
            accuracyMeters,
            timestamp: fixTimestamp,
          },
          phase: 'active',
        });
      },
      (geoErr) => {
        if (!this.active || seq !== this.activationSeq || watchSeq !== this.geoWatchSeq) {
          return;
        }
        const mapped = mapGeoErrorCode(geoErr.code);
        // Keep active tracking sessions alive across transient canopy/tunnel dropouts.
        if (this.hasFix && (mapped === 'timeout' || mapped === 'unavailable')) {
          return;
        }
        this.active = false;
        this.hasFix = false;
        this.clearPermissionTimer();
        this.stopGeolocation();
        this.detachOrientationListeners();
        this.emit({
          gpsError: mapped,
          phase: 'error',
          needsCalibration: false,
        });
      },
      GEOLOCATION_OPTIONS
    );

    if (!this.active || seq !== this.activationSeq || watchSeq !== this.geoWatchSeq) {
      geolocation.clearWatch(watchId);
      return;
    }
    this.watchId = watchId;
  }

  /**
   * Must be invoked directly from the compass logo or retry button click handler.
   * iOS Safari requires DeviceOrientationEvent.requestPermission() to run
   * synchronously on the user-gesture call stack before any await.
   */
  activate(): void {
    const seq = ++this.activationSeq;
    this.hasFix = false;
    this.hasConfirmedCompass = false;
    this.orientationPermissionState = 'unknown';
    this.prefersAbsoluteEvent = false;
    this.lastGoodFix = null;
    this.resetHeadingTracking();
    this.clearPermissionTimer();
    this.detachOrientationListeners();
    this.stopGeolocation();

    if (!this.env.getGeolocation()) {
      this.active = false;
      this.emit({
        phase: 'error',
        position: null,
        gpsError: 'unsupported',
        compassMode: 'pending',
        headingDegrees: null,
        needsCalibration: false,
        isPaused: false,
      });
      return;
    }

    this.active = true;
    this.emit({
      phase: 'locating',
      position: null,
      gpsError: null,
      compassMode: 'pending',
      headingDegrees: null,
      needsCalibration: false,
      isPaused: false,
    });

    if (this.env.hasDeviceOrientation()) {
      const orientationCtor = this.env.getOrientationConstructor();
      if (typeof orientationCtor?.requestPermission === 'function') {
        this.orientationPermissionState = 'pending';
        this.permissionTimeoutId = this.env.setTimeout(() => {
          this.permissionTimeoutId = null;
          if (
            this.active &&
            seq === this.activationSeq &&
            this.orientationPermissionState === 'pending'
          ) {
            this.emit({ compassMode: 'static-north', needsCalibration: false });
          }
        }, PERMISSION_PROMPT_TIMEOUT_MS);

        try {
          const permissionPromise = orientationCtor.requestPermission();
          permissionPromise.then(
            (state) => {
              if (!this.active || seq !== this.activationSeq) return;
              this.clearPermissionTimer();
              if (state === 'granted') {
                this.orientationPermissionState = 'granted';
                if (this.env.getVisibilityState() === 'visible') {
                  this.attachOrientationListeners();
                }
              } else {
                this.orientationPermissionState = 'denied';
                this.detachOrientationListeners();
                this.resetHeadingTracking();
                this.emit({
                  compassMode: 'static-north',
                  headingDegrees: null,
                  needsCalibration: false,
                });
              }
            },
            () => {
              if (!this.active || seq !== this.activationSeq) return;
              this.clearPermissionTimer();
              this.orientationPermissionState = 'denied';
              this.detachOrientationListeners();
              this.resetHeadingTracking();
              this.emit({
                compassMode: 'static-north',
                headingDegrees: null,
                needsCalibration: false,
              });
            }
          );
        } catch {
          this.clearPermissionTimer();
          this.orientationPermissionState = 'denied';
          this.detachOrientationListeners();
          this.resetHeadingTracking();
          this.emit({
            compassMode: 'static-north',
            headingDegrees: null,
            needsCalibration: false,
          });
        }
      } else {
        this.orientationPermissionState = 'granted';
        this.attachOrientationListeners();
      }
    } else {
      this.orientationPermissionState = 'denied';
      this.emit({ compassMode: 'static-north', needsCalibration: false });
    }

    this.stopGeolocation();
    this.startGeolocation();
  }

  deactivate(): void {
    this.activationSeq += 1;
    this.active = false;
    this.hasFix = false;
    this.hasConfirmedCompass = false;
    this.orientationPermissionState = 'unknown';
    this.prefersAbsoluteEvent = false;
    this.lastGoodFix = null;
    this.resetHeadingTracking();
    this.clearPermissionTimer();
    this.stopGeolocation();
    this.detachOrientationListeners();
    this.emit(createInitialSensorSnapshot());
  }

  handleVisibilityChange(state: DocumentVisibilityState): void {
    if (!this.active) return;
    if (state === 'hidden') {
      this.lastGoodFix = null;
      this.resetHeadingTracking();
      this.stopGeolocation();
      this.detachOrientationListeners();
      this.emit({ isPaused: true, needsCalibration: false });
    } else if (state === 'visible') {
      this.emit({ isPaused: false });
      this.startGeolocation();
      if (this.active) {
        this.attachOrientationListeners();
      }
    }
  }

  dispose(): void {
    this.activationSeq += 1;
    this.active = false;
    this.clearPermissionTimer();
    this.stopGeolocation();
    this.detachOrientationListeners();
  }
}

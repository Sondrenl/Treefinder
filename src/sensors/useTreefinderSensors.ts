import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type CompassMode,
  createBrowserSensorEnvironment,
  createInitialSensorSnapshot,
  type GpsErrorCode,
  SensorController,
  type SensorPhase,
  type SensorSnapshot,
} from './sensorController.ts';

export type { CompassMode, GpsErrorCode, SensorPhase };

export function useTreefinderSensors() {
  const [snapshot, setSnapshot] = useState<SensorSnapshot>(createInitialSensorSnapshot);
  const controllerRef = useRef<SensorController | null>(null);

  if (!controllerRef.current) {
    controllerRef.current = new SensorController(createBrowserSensorEnvironment(), setSnapshot);
  }

  const activate = useCallback(() => {
    controllerRef.current?.activate();
  }, []);

  const deactivate = useCallback(() => {
    controllerRef.current?.deactivate();
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      controllerRef.current?.handleVisibilityChange(document.visibilityState);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    return () => {
      controllerRef.current?.dispose();
    };
  }, []);

  return {
    phase: snapshot.phase,
    position: snapshot.position,
    gpsError: snapshot.gpsError,
    compassMode: snapshot.compassMode,
    headingDegrees: snapshot.headingDegrees,
    needsCalibration: snapshot.needsCalibration,
    isPaused: snapshot.isPaused,
    activate,
    deactivate,
  };
}

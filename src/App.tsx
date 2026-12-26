import { RefreshCw, Square } from 'lucide-react';
import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CompassDial } from './components/CompassDial.tsx';
import {
  DEFAULT_SEARCH_RADIUS_METERS,
  EXPANDED_SEARCH_RADIUS_METERS,
  TreeDataClient,
  type TreeFetchResult,
} from './data/treeClient.ts';
import { findNearestTree, formatDistanceMeters, haversineDistanceMeters } from './geo/geodesic.ts';
import { snapToPrivacyGrid } from './geo/mercator.ts';
import { type GpsErrorCode, useTreefinderSensors } from './sensors/useTreefinderSensors.ts';

const MIN_MANUAL_RESEARCH_MS = 750;

function getGpsErrorMessage(code: GpsErrorCode): { title: string; detail: string } {
  switch (code) {
    case 'denied':
      return {
        title: 'Location access denied',
        detail:
          'Allow location access for this site in your browser settings, then tap Try again.',
      };
    case 'timeout':
      return {
        title: 'Location request timed out',
        detail: 'Step outside or near a window for a clearer GPS fix, then retry.',
      };
    case 'unsupported':
      return {
        title: 'Geolocation unavailable',
        detail: 'This browser does not support device location services.',
      };
    default:
      return {
        title: 'Could not determine location',
        detail: 'Check that device location services are turned on and try again.',
      };
  }
}

export const App: React.FC = () => {
  const sensors = useTreefinderSensors();
  const clientRef = useRef<TreeDataClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new TreeDataClient();
  }

  const [treeData, setTreeData] = useState<TreeFetchResult | null>(null);
  const [searchRadius, setSearchRadius] = useState(DEFAULT_SEARCH_RADIUS_METERS);
  const [isLoadingTrees, setIsLoadingTrees] = useState(false);
  const [hasDataError, setHasDataError] = useState(false);
  const [announcement, setAnnouncement] = useState('');

  // Guards against infinite retry loops on upstream errors, prevents GPS ticks
  // from aborting in-flight lookups, and stops aborted requests from mutating UI.
  const lookupGenRef = useRef(0);
  const failedAttemptKeyRef = useRef<string | null>(null);
  const inFlightKeyRef = useRef<string | null>(null);
  const forceRefreshNextRef = useRef(false);
  const minSearchUntilRef = useRef(0);
  const minSearchTimerRef = useRef<number | null>(null);

  const clearMinSearchTimer = useCallback(() => {
    if (minSearchTimerRef.current !== null) {
      window.clearTimeout(minSearchTimerRef.current);
      minSearchTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      lookupGenRef.current += 1;
      clearMinSearchTimer();
      clientRef.current?.abort();
    };
  }, [clearMinSearchTimer]);

  const lastAnnouncementRef = useRef<{ time: number; meters: number; cardinal: string }>({
    time: 0,
    meters: -1,
    cardinal: '',
  });

  const runLookup = useCallback(
    async (
      coords: { lat: number; lon: number },
      options: { radiusMeters?: number; forceRefresh?: boolean } = {}
    ) => {
      const client = clientRef.current;
      if (!client) return;

      const radius = options.radiusMeters ?? searchRadius;
      const cell = snapToPrivacyGrid(coords);
      const attemptKey = `${cell.key}@${String(radius)}`;
      inFlightKeyRef.current = attemptKey;
      failedAttemptKeyRef.current = null;

      clearMinSearchTimer();
      const gen = ++lookupGenRef.current;
      setIsLoadingTrees(true);
      setHasDataError(false);

      try {
        const result = await client.lookup(coords, {
          radiusMeters: radius,
          forceRefresh: options.forceRefresh,
        });
        if (gen !== lookupGenRef.current) {
          return;
        }
        if (!result) {
          minSearchUntilRef.current = 0;
          return;
        }

        const remainingMs = minSearchUntilRef.current - performance.now();
        if (remainingMs > 0) {
          await new Promise<void>((resolve) => {
            minSearchTimerRef.current = window.setTimeout(() => {
              minSearchTimerRef.current = null;
              resolve();
            }, Math.min(MIN_MANUAL_RESEARCH_MS, remainingMs));
          });
        }
        if (gen === lookupGenRef.current) {
          minSearchUntilRef.current = 0;
          failedAttemptKeyRef.current = result.isStale ? attemptKey : null;
          setTreeData(result);
        }
      } catch {
        if (gen === lookupGenRef.current) {
          minSearchUntilRef.current = 0;
          failedAttemptKeyRef.current = attemptKey;
          setTreeData(null);
          setHasDataError(true);
        }
      } finally {
        if (gen === lookupGenRef.current) {
          inFlightKeyRef.current = null;
          setIsLoadingTrees(false);
        }
      }
    },
    [clearMinSearchTimer, searchRadius]
  );

  // Trigger lookup when GPS arrives, radius changes, cached data expires, or user
  // enters a new cell near the cached coverage boundary. Suppresses automatic
  // retries only while a lookup is in-flight or after a failed/stale attempt for
  // the same (cellKey, radius).
  useEffect(() => {
    const pos = sensors.position;
    if (sensors.phase !== 'active' || !pos) return;

    const currentCell = snapToPrivacyGrid(pos.coords);
    const attemptKey = `${currentCell.key}@${String(searchRadius)}`;
    if (
      attemptKey === inFlightKeyRef.current ||
      attemptKey === failedAttemptKeyRef.current
    ) {
      return;
    }

    const isExpired = treeData !== null && Date.now() >= treeData.expiresAt;
    const crossedBoundary =
      treeData !== null &&
      treeData.cellKey !== currentCell.key &&
      haversineDistanceMeters(pos.coords, treeData.center) >
        Math.min(treeData.searchRadiusMeters, Math.max(150, treeData.effectiveRadiusMeters)) * 0.7;

    const needsFetch =
      !treeData || treeData.searchRadiusMeters !== searchRadius || isExpired || crossedBoundary;

    if (needsFetch) {
      const forceRefresh = forceRefreshNextRef.current;
      forceRefreshNextRef.current = false;
      void runLookup(pos.coords, { radiusMeters: searchRadius, forceRefresh });
    }
  }, [runLookup, searchRadius, sensors.phase, sensors.position, treeData]);

  // Nearest-tree recomputation runs purely on-device for instant updates as the user walks
  const nearest = useMemo(() => {
    if (!sensors.position || !treeData || treeData.candidates.length === 0) {
      return null;
    }
    return findNearestTree(sensors.position.coords, treeData.candidates);
  }, [sensors.position, treeData]);

  // Throttle aria-live updates so screen readers aren't flooded by live ticks
  useEffect(() => {
    if (!nearest) return;
    const now = Date.now();
    const prev = lastAnnouncementRef.current;
    const roundedMeters = Math.round(nearest.distanceMeters);
    const significantMove = Math.abs(roundedMeters - prev.meters) >= 5;
    const cardinalChanged = nearest.cardinal !== prev.cardinal;

    if (prev.time === 0 || (now - prev.time >= 3_000 && (significantMove || cardinalChanged))) {
      const formatted = formatDistanceMeters(nearest.distanceMeters);
      setAnnouncement(`Nearest tree ${formatted.spoken} ${nearest.cardinal}`);
      lastAnnouncementRef.current = {
        time: now,
        meters: roundedMeters,
        cardinal: nearest.cardinal,
      };
    }
  }, [nearest]);

  const startFreshSearch = (forceRefresh: boolean) => {
    // Call sensors.activate() directly inside the click handler with zero awaits
    // so iOS Safari preserves the user-gesture token for DeviceOrientationEvent.requestPermission()
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    lookupGenRef.current += 1;
    failedAttemptKeyRef.current = null;
    inFlightKeyRef.current = null;
    forceRefreshNextRef.current = forceRefresh;
    clearMinSearchTimer();
    minSearchUntilRef.current =
      forceRefresh && !prefersReducedMotion ? performance.now() + MIN_MANUAL_RESEARCH_MS : 0;
    clientRef.current?.abort();
    setHasDataError(false);
    setTreeData(null);
    setIsLoadingTrees(false);
    setSearchRadius(DEFAULT_SEARCH_RADIUS_METERS);
    lastAnnouncementRef.current = { time: 0, meters: -1, cardinal: '' };
    setAnnouncement('Searching for nearest tree');
    sensors.activate();
  };

  const handleLocateClick = () => {
    startFreshSearch(false);
  };

  const handleNewSearch = () => {
    startFreshSearch(true);
  };

  const handleRetrySearch = () => {
    if (sensors.phase === 'active' && sensors.position) {
      failedAttemptKeyRef.current = null;
      void runLookup(sensors.position.coords, {
        radiusMeters: searchRadius,
        forceRefresh: true,
      });
      return;
    }
    handleNewSearch();
  };

  const handleStopClick = () => {
    lookupGenRef.current += 1;
    failedAttemptKeyRef.current = null;
    inFlightKeyRef.current = null;
    forceRefreshNextRef.current = false;
    clearMinSearchTimer();
    minSearchUntilRef.current = 0;
    clientRef.current?.abort();
    setTreeData(null);
    setHasDataError(false);
    setIsLoadingTrees(false);
    setAnnouncement('');
    sensors.deactivate();
  };

  const handleExpandSearch = () => {
    if (!sensors.position) return;
    const isAlreadyExpanded = searchRadius >= EXPANDED_SEARCH_RADIUS_METERS;
    setTreeData(null);
    setSearchRadius(EXPANDED_SEARCH_RADIUS_METERS);
    void runLookup(sensors.position.coords, {
      radiusMeters: EXPANDED_SEARCH_RADIUS_METERS,
      forceRefresh: isAlreadyExpanded,
    });
  };

  const noTreesFound =
    sensors.phase === 'active' &&
    !isLoadingTrees &&
    !hasDataError &&
    treeData !== null &&
    treeData.candidates.length === 0;

  const isIdle = sensors.phase === 'idle';
  const distanceDisplay = nearest ? formatDistanceMeters(nearest.distanceMeters) : null;
  const errorCopy = sensors.gpsError ? getGpsErrorMessage(sensors.gpsError) : null;
  const displayedRadius = treeData?.effectiveRadiusMeters ?? searchRadius;

  return (
    <main className="treefinder-main h-full w-full overflow-hidden bg-md-background text-md-on-background grid grid-rows-[minmax(0,1fr)_auto_minmax(min-content,1fr)] justify-items-center items-center pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1.25rem,env(safe-area-inset-left))] pr-[max(1.25rem,env(safe-area-inset-right))]">
      <div
        className="treefinder-dial-stage row-start-2 relative z-10 flex items-center justify-center"
        data-idle={String(isIdle)}
      >
        <div className="relative flex items-center justify-center">
          <p
            aria-hidden={!isIdle}
            className={`treefinder-idle-prompt absolute bottom-full left-1/2 -translate-x-1/2 pb-3 sm:pb-4 whitespace-nowrap pointer-events-none select-none text-xl sm:text-2xl font-semibold tracking-tight text-md-primary transition-opacity duration-300 ${isIdle ? 'opacity-100' : 'opacity-0'}`}
          >
            Tap to find a tree
          </p>

          <CompassDial
            phase={sensors.phase}
            isLoadingTrees={isLoadingTrees}
            hasDataError={hasDataError}
            noTreesFound={noTreesFound}
            compassMode={sensors.compassMode}
            headingDegrees={sensors.headingDegrees}
            nearest={nearest}
            onActivate={handleLocateClick}
          />
        </div>
      </div>

      <div className="treefinder-panel" data-idle={String(isIdle)} aria-hidden={isIdle}>
        <div className="treefinder-header row-start-1 w-full max-w-sm self-stretch min-h-0 flex flex-col items-center justify-end pb-3 sm:pb-4">
          {sensors.phase === 'active' && distanceDisplay && nearest && (
            <div
              className={`flex items-baseline gap-1.5 text-md-on-surface leading-none transition-opacity duration-200 ${isLoadingTrees ? 'opacity-60' : 'opacity-100'}`}
            >
              <span className="treefinder-distance-value text-[clamp(2.5rem,7dvh,3rem)] sm:text-[clamp(2.5rem,7.5dvh,3.75rem)] font-mono font-extrabold tracking-tighter tabular-nums">
                {distanceDisplay.value}
              </span>
              <span className="text-xl sm:text-2xl font-bold text-md-on-surface-variant">
                {distanceDisplay.unit}
              </span>
            </div>
          )}
        </div>

        <div className="treefinder-controls row-start-3 relative z-10 w-full max-w-sm self-stretch flex flex-col items-center justify-start pt-3 sm:pt-4 gap-3">

        {/* Active controls & telemetry chips */}
        {(sensors.phase === 'locating' || sensors.phase === 'active') && (
          <div className="w-full flex flex-col items-center gap-3.5">
            {/* Empty radius state */}
            {noTreesFound && (
              <div className="w-full py-1 text-center flex flex-col items-center gap-3">
                <p className="text-sm text-md-on-surface-variant">
                  No trees found within {String(displayedRadius)} m.
                </p>
                {searchRadius < EXPANDED_SEARCH_RADIUS_METERS ? (
                  <button
                    type="button"
                    onClick={handleExpandSearch}
                    className="min-h-[44px] px-5 py-2 rounded-full bg-md-primary hover:bg-md-primary-hover text-md-on-primary text-sm font-semibold shadow-xs active:scale-95 transition-all motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-md-primary/30"
                  >
                    Expand search to 1.2 km
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleExpandSearch}
                    className="min-h-[44px] px-5 py-2 rounded-full bg-md-secondary-container hover:bg-md-secondary-container-hover text-md-on-secondary-container text-sm font-semibold active:scale-95 transition-all motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-md-primary/30"
                  >
                    Search again
                  </button>
                )}
              </div>
            )}

            {/* Transient network/API error */}
            {hasDataError && (
              <div className="w-full py-1 text-center flex flex-col items-center gap-3">
                <p className="text-sm font-semibold text-md-on-surface">Lookup unavailable</p>
                <p className="text-xs text-md-on-surface-variant leading-relaxed">
                  Please try again in a moment.
                </p>
                <button
                  type="button"
                  onClick={handleRetrySearch}
                  className="min-h-[44px] px-5 py-2 rounded-full bg-md-primary hover:bg-md-primary-hover text-md-on-primary text-sm font-semibold active:scale-95 transition-all motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-md-primary/30"
                >
                  Retry search
                </button>
              </div>
            )}

            {/* Secondary circular controls */}
            <div className="flex items-center justify-center gap-4">
              <button
                type="button"
                onClick={handleNewSearch}
                aria-label="New search"
                title="New search"
                className="w-12 h-12 rounded-full bg-md-surface-container-high hover:bg-md-surface-container-highest text-md-on-surface flex items-center justify-center shadow-xs active:scale-95 transition-all motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-md-primary/30"
              >
                <RefreshCw className="w-5 h-5" aria-hidden="true" />
              </button>

              <button
                type="button"
                onClick={handleStopClick}
                aria-label="Stop compass"
                title="Stop compass"
                className="w-12 h-12 rounded-full bg-md-surface-container-high hover:bg-md-surface-container-highest text-md-on-surface flex items-center justify-center shadow-xs active:scale-95 transition-all motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-md-primary/30"
              >
                <Square className="w-4 h-4 fill-current" aria-hidden="true" />
              </button>
            </div>

            {(sensors.position ||
              sensors.isPaused ||
              (sensors.phase === 'active' &&
                (sensors.compassMode === 'static-north' ||
                  (sensors.compassMode === 'live' && sensors.needsCalibration)))) && (
              <div className="flex flex-col items-center gap-2.5">
                {sensors.position && (
                  <p className="text-xs font-medium text-md-on-surface-variant font-mono tabular-nums">
                    GPS ±{String(sensors.position.accuracyMeters)} m
                  </p>
                )}

                {(sensors.isPaused ||
                  (sensors.phase === 'active' &&
                    (sensors.compassMode === 'static-north' ||
                      (sensors.compassMode === 'live' && sensors.needsCalibration)))) && (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {sensors.isPaused && (
                      <span className="px-3 py-1.5 rounded-full bg-amber-500/10 border border-amber-500/25 text-xs font-medium text-amber-900">
                        Paused
                      </span>
                    )}

                    {sensors.phase === 'active' && sensors.compassMode === 'static-north' && (
                      <span className="px-3 py-1.5 rounded-full bg-amber-500/10 border border-amber-500/25 text-xs font-medium text-amber-900">
                        No compass sensor
                      </span>
                    )}

                    {sensors.phase === 'active' &&
                      sensors.compassMode === 'live' &&
                      sensors.needsCalibration && (
                        <span className="px-3 py-1.5 rounded-full bg-amber-500/10 border border-amber-500/25 text-xs font-medium text-amber-900">
                          Calibrate compass
                        </span>
                      )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Actionable GPS error message */}
        {sensors.phase === 'error' && errorCopy && (
          <div className="w-full py-1 text-center flex flex-col items-center gap-3">
            <h2 className="text-base font-bold text-md-on-surface">{errorCopy.title}</h2>
            <p className="text-xs text-md-on-surface-variant leading-relaxed">{errorCopy.detail}</p>
            <button
              type="button"
              onClick={handleNewSearch}
              className="mt-1 min-h-[48px] px-7 py-2.5 rounded-full bg-md-primary hover:bg-md-primary-hover text-md-on-primary text-sm font-semibold shadow-elevation-1 active:scale-95 transition-all motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-md-primary/30"
            >
              Try again
            </button>
          </div>
        )}

        </div>
      </div>

      {/* Throttled screen-reader live region */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
    </main>
  );
};

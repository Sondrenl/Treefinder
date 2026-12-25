import { Compass, RefreshCw, ShieldCheck, Square, Trees } from 'lucide-react';
import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CompassDial } from './components/CompassDial.tsx';
import { TreeMark } from './components/TreeMark.tsx';
import {
  DEFAULT_SEARCH_RADIUS_METERS,
  EXPANDED_SEARCH_RADIUS_METERS,
  TreeDataClient,
  type TreeFetchResult,
} from './data/treeClient.ts';
import { findNearestTree, formatDistanceMeters, haversineDistanceMeters } from './geo/geodesic.ts';
import { snapToPrivacyGrid } from './geo/mercator.ts';
import { type GpsErrorCode, useTreefinderSensors } from './sensors/useTreefinderSensors.ts';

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
  const [dataError, setDataError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  // Guards against infinite retry loops on upstream errors and prevents aborted
  // requests from clearing loading/error state owned by a newer in-flight lookup.
  const lookupGenRef = useRef(0);
  const lastAttemptKeyRef = useRef<string | null>(null);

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
      lastAttemptKeyRef.current = `${cell.key}@${String(radius)}`;

      const gen = ++lookupGenRef.current;
      setIsLoadingTrees(true);
      setDataError(null);

      try {
        const result = await client.lookup(coords, {
          radiusMeters: radius,
          forceRefresh: options.forceRefresh,
        });
        if (gen === lookupGenRef.current && result) {
          setTreeData(result);
        }
      } catch (err) {
        if (gen === lookupGenRef.current) {
          setDataError(err instanceof Error ? err.message : 'Unable to reach tree data service.');
        }
      } finally {
        if (gen === lookupGenRef.current) {
          setIsLoadingTrees(false);
        }
      }
    },
    [searchRadius]
  );

  // Trigger lookup when GPS arrives, user enters a new cell/radius, or moves near
  // the cached cell boundary. Never retries automatically after an error for the
  // same (cellKey, radius) until the user explicitly taps Retry or moves.
  useEffect(() => {
    const pos = sensors.position;
    if (sensors.phase !== 'active' || !pos) return;

    const currentCell = snapToPrivacyGrid(pos.coords);
    const attemptKey = `${currentCell.key}@${String(searchRadius)}`;
    if (attemptKey === lastAttemptKeyRef.current) {
      return;
    }

    const needsFetch =
      !treeData ||
      treeData.searchRadiusMeters !== searchRadius ||
      haversineDistanceMeters(pos.coords, treeData.center) > treeData.searchRadiusMeters * 0.7;

    if (needsFetch) {
      void runLookup(pos.coords, { radiusMeters: searchRadius });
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

  const handleLocateClick = () => {
    // Call sensors.activate() directly inside the click handler with zero awaits
    // so iOS Safari preserves the user-gesture token for DeviceOrientationEvent.requestPermission()
    lookupGenRef.current += 1;
    lastAttemptKeyRef.current = null;
    setDataError(null);
    setTreeData(null);
    setSearchRadius(DEFAULT_SEARCH_RADIUS_METERS);
    lastAnnouncementRef.current = { time: 0, meters: -1, cardinal: '' };
    sensors.activate();
  };

  const handleStopClick = () => {
    lookupGenRef.current += 1;
    lastAttemptKeyRef.current = null;
    clientRef.current?.abort();
    setTreeData(null);
    setDataError(null);
    setIsLoadingTrees(false);
    setAnnouncement('');
    sensors.deactivate();
  };

  const handleRefreshClick = () => {
    if (!sensors.position) return;
    void runLookup(sensors.position.coords, {
      radiusMeters: searchRadius,
      forceRefresh: true,
    });
  };

  const handleExpandSearch = () => {
    if (!sensors.position) return;
    setSearchRadius(EXPANDED_SEARCH_RADIUS_METERS);
    void runLookup(sensors.position.coords, {
      radiusMeters: EXPANDED_SEARCH_RADIUS_METERS,
      forceRefresh: true,
    });
  };

  const noTreesFound =
    sensors.phase === 'active' &&
    !isLoadingTrees &&
    !dataError &&
    treeData !== null &&
    treeData.candidates.length === 0;

  const sourceLabel =
    treeData?.source === 'chmv2' ? 'Meta CHMv2' : treeData?.source === 'osm' ? 'OSM' : null;
  const errorCopy = sensors.gpsError ? getGpsErrorMessage(sensors.gpsError) : null;
  const displayedRadius = treeData?.effectiveRadiusMeters ?? searchRadius;

  return (
    <div className="min-h-[100dvh] w-full bg-md-background text-md-on-background flex flex-col">
      {/* Minimal transparent top bar matching Focus-timer calm shell */}
      <header className="w-full max-w-xl mx-auto px-5 pt-5 pb-2 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-md-primary text-md-on-primary flex items-center justify-center shadow-xs">
            <TreeMark className="w-5 h-5" />
          </div>
          <div className="flex flex-col">
            <h1 className="text-lg font-bold tracking-tight leading-none text-md-on-surface">
              Treefinder
            </h1>
            <span className="text-[11px] font-medium text-md-outline mt-0.5">
              Nearest canopy compass
            </span>
          </div>
        </div>

        <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-md-surface-container text-xs font-medium text-md-on-surface-variant border border-md-outline-variant/20 shadow-xs">
          <ShieldCheck className="w-3.5 h-3.5 text-md-primary" aria-hidden="true" />
          <span className="hidden sm:inline">Private grid</span>
          <span className="sm:hidden">Private</span>
        </div>
      </header>

      {/* Cardless hero workspace */}
      <main className="flex-1 w-full max-w-xl mx-auto px-5 py-4 flex flex-col items-center justify-center gap-5">
        <CompassDial
          phase={sensors.phase}
          isLoadingTrees={isLoadingTrees}
          hasDataError={Boolean(dataError)}
          noTreesFound={noTreesFound}
          compassMode={sensors.compassMode}
          compassReason={sensors.compassReason}
          headingDegrees={sensors.headingDegrees}
          nearest={nearest}
        />

        {/* Idle primary entry point */}
        {sensors.phase === 'idle' && (
          <div className="flex flex-col items-center gap-4 w-full max-w-sm">
            <button
              type="button"
              onClick={handleLocateClick}
              className="w-full sm:w-auto min-h-[56px] px-9 py-3.5 rounded-full bg-md-primary hover:bg-md-primary-hover text-md-on-primary text-base font-semibold shadow-elevation-2 hover:shadow-elevation-3 active:scale-95 transition-all duration-200 inline-flex items-center justify-center gap-2.5"
            >
              <Compass className="w-5 h-5" aria-hidden="true" />
              <span>Locate tree</span>
            </button>
            <p className="text-xs text-md-on-surface-variant text-center leading-relaxed">
              Exact GPS stays on your device. Only a coarse ~450 m grid cell is queried.
            </p>
          </div>
        )}

        {/* Active telemetry chips & controls */}
        {(sensors.phase === 'locating' || sensors.phase === 'active') && (
          <div className="w-full flex flex-col items-center gap-5">
            {sensors.position && (
              <div className="flex flex-wrap items-center justify-center gap-2">
                <span className="px-3 py-1.5 rounded-full bg-md-surface-container border border-md-outline-variant/20 text-xs font-medium text-md-on-surface-variant font-mono tabular-nums">
                  GPS ±{String(sensors.position.accuracyMeters)} m
                </span>

                {nearest?.tree.heightMeters !== null && nearest?.tree.heightMeters !== undefined && (
                  <span className="px-3 py-1.5 rounded-full bg-md-secondary-container text-xs font-medium text-md-on-secondary-container font-mono tabular-nums">
                    Canopy ~{String(nearest.tree.heightMeters)} m
                  </span>
                )}

                {sourceLabel && (
                  <span className="px-3 py-1.5 rounded-full bg-md-surface-container border border-md-outline-variant/20 text-xs font-medium text-md-on-surface-variant inline-flex items-center gap-1.5">
                    <Trees className="w-3.5 h-3.5 text-md-primary" aria-hidden="true" />
                    <span>{treeData?.isStale ? `${sourceLabel} (cached)` : sourceLabel}</span>
                  </span>
                )}

                {sensors.isPaused && (
                  <span className="px-3 py-1.5 rounded-full bg-amber-500/10 border border-amber-500/25 text-xs font-medium text-amber-900">
                    Paused
                  </span>
                )}
              </div>
            )}

            {/* Honest guidance when compass is unavailable */}
            {sensors.phase === 'active' && sensors.compassMode === 'static-north' && (
              <p className="text-xs text-md-on-surface-variant text-center max-w-xs leading-relaxed">
                {sensors.compassReason === 'ios-denied'
                  ? 'Motion access was declined. Dial stays North-up showing true bearing.'
                  : 'Live compass is unavailable on this device. Dial stays North-up showing true bearing.'}
              </p>
            )}

            {/* Empty radius state */}
            {noTreesFound && (
              <div className="w-full max-w-sm rounded-3xl border-2 border-dashed border-md-outline-variant/50 bg-md-surface-container/60 p-5 text-center flex flex-col items-center gap-3">
                <p className="text-xs text-md-on-surface-variant leading-relaxed">
                  No canopy detected within {String(displayedRadius)} m of this grid cell.
                </p>
                {searchRadius < EXPANDED_SEARCH_RADIUS_METERS ? (
                  <button
                    type="button"
                    onClick={handleExpandSearch}
                    className="min-h-[44px] px-5 py-2 rounded-full bg-md-primary hover:bg-md-primary-hover text-md-on-primary text-sm font-semibold shadow-xs active:scale-95 transition-all"
                  >
                    Expand search to 1.2 km
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleRefreshClick}
                    className="min-h-[44px] px-5 py-2 rounded-full bg-md-secondary-container hover:bg-md-secondary-container-hover text-md-on-secondary-container text-sm font-semibold active:scale-95 transition-all"
                  >
                    Search again
                  </button>
                )}
              </div>
            )}

            {/* Transient network/API error */}
            {dataError && (
              <div className="w-full max-w-sm rounded-3xl border border-md-error/25 bg-md-error/5 p-5 text-center flex flex-col items-center gap-3">
                <p className="text-sm font-semibold text-md-on-surface">Lookup unavailable</p>
                <p className="text-xs text-md-on-surface-variant leading-relaxed">{dataError}</p>
                <button
                  type="button"
                  onClick={handleRefreshClick}
                  className="min-h-[44px] px-5 py-2 rounded-full bg-md-primary hover:bg-md-primary-hover text-md-on-primary text-sm font-semibold active:scale-95 transition-all"
                >
                  Retry lookup
                </button>
              </div>
            )}

            {/* Secondary circular controls */}
            <div className="flex items-center justify-center gap-4 pt-1">
              <button
                type="button"
                onClick={handleRefreshClick}
                disabled={!sensors.position || isLoadingTrees}
                aria-label="Refresh tree lookup"
                title="Refresh tree lookup"
                className="w-12 h-12 rounded-full bg-md-surface-container-high hover:bg-md-surface-container-highest text-md-on-surface disabled:opacity-40 flex items-center justify-center shadow-xs active:scale-95 transition-all"
              >
                <RefreshCw
                  className={`w-5 h-5 ${isLoadingTrees ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
              </button>

              <button
                type="button"
                onClick={handleStopClick}
                aria-label="Stop compass"
                title="Stop compass"
                className="w-12 h-12 rounded-full bg-md-surface-container-high hover:bg-md-surface-container-highest text-md-on-surface flex items-center justify-center shadow-xs active:scale-95 transition-all"
              >
                <Square className="w-4 h-4 fill-current" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        {/* Actionable GPS error card */}
        {sensors.phase === 'error' && errorCopy && (
          <div className="w-full max-w-sm rounded-3xl border border-md-error/25 bg-md-error/5 p-6 text-center flex flex-col items-center gap-3">
            <h2 className="text-base font-bold text-md-on-surface">{errorCopy.title}</h2>
            <p className="text-xs text-md-on-surface-variant leading-relaxed">
              {errorCopy.detail}
            </p>
            <button
              type="button"
              onClick={handleLocateClick}
              className="mt-1 min-h-[48px] px-7 py-2.5 rounded-full bg-md-primary hover:bg-md-primary-hover text-md-on-primary text-sm font-semibold shadow-elevation-1 active:scale-95 transition-all"
            >
              Try again
            </button>
          </div>
        )}
      </main>

      <footer className="w-full max-w-xl mx-auto px-5 pb-5 pt-2 text-center">
        <p className="text-[11px] text-md-outline">
          Satellite canopy estimates carry multi-meter uncertainty · Data: Meta/WRI CHMv2 &amp; OSM
        </p>
      </footer>

      {/* Throttled screen-reader live region */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
    </div>
  );
};

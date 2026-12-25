export interface Coords {
  lat: number;
  lon: number;
}

export interface MercatorPoint {
  x: number;
  y: number;
}

export interface QuadKeyTileRef {
  quadKey: string;
  mercatorXOffset: number;
}

export type CardinalDirection = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';

export type TreeSource = 'chmv2' | 'osm';

export interface TreeCandidate {
  id: string;
  coords: Coords;
  heightMeters: number | null;
  source: TreeSource;
}

export interface PrivacyGridCell {
  key: string;
  center: Coords;
  cellSizeMeters: number;
}

export interface NearestTreeResult {
  tree: TreeCandidate;
  distanceMeters: number;
  bearingDegrees: number;
  cardinal: CardinalDirection;
}

export interface TreeLookupResponse {
  status: 'ok' | 'no_trees';
  cellKey: string;
  center: Coords;
  searchRadiusMeters: number;
  effectiveRadiusMeters: number;
  source: TreeSource | null;
  candidates: TreeCandidate[];
}

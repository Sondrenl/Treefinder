import { describe, expect, it } from 'vitest';
import { haversineDistanceMeters } from '../src/geo/geodesic.ts';
import {
  coordsToQuadKey,
  groundMetersToMercatorMeters,
  mercatorMetersToGroundMeters,
  mercatorToWgs84,
  snapToPrivacyGrid,
  wgs84ToMercator,
} from '../src/geo/mercator.ts';

describe('Web Mercator projection and cos(lat) scaling', () => {
  it('round-trips WGS84 <-> EPSG:3857 accurately at equator and high latitude', () => {
    for (const point of [
      { lat: 0, lon: 0 },
      { lat: 59.9139, lon: 10.7522 },
      { lat: 69.6492, lon: 18.9553 },
      { lat: -33.8688, lon: 151.2093 },
    ]) {
      const merc = wgs84ToMercator(point);
      const back = mercatorToWgs84(merc);
      expect(back.lat).toBeCloseTo(point.lat, 6);
      expect(back.lon).toBeCloseTo(point.lon, 6);
    }
  });

  it('scales ground meters by 1/cos(lat) in Web Mercator', () => {
    expect(groundMetersToMercatorMeters(100, 0)).toBeCloseTo(100, 4);
    expect(groundMetersToMercatorMeters(100, 60)).toBeCloseTo(200, 0);
    expect(mercatorMetersToGroundMeters(200, 60)).toBeCloseTo(100, 0);
    expect(groundMetersToMercatorMeters(100, 70)).toBeGreaterThan(290);
  });

  it('computes Meta CHMv2 zoom-10 quadkey for Oslo matching verified S3 object', () => {
    expect(coordsToQuadKey({ lat: 59.9139, lon: 10.7522 }, 10)).toBe('1200213112');
  });

  it('quantizes nearby GPS points into the exact same privacy grid cell without leaking raw coords', () => {
    const a = { lat: 59.91391, lon: 10.75221 };
    const b = { lat: 59.91395, lon: 10.75228 };
    const cellA = snapToPrivacyGrid(a);
    const cellB = snapToPrivacyGrid(b);

    expect(cellA.key).toBe(cellB.key);
    expect(cellA.center).toEqual(cellB.center);
    expect(haversineDistanceMeters(a, cellA.center)).toBeLessThan(400);
    expect(cellA.key).not.toContain('59.91391');

    const arctic = snapToPrivacyGrid({ lat: 84.999, lon: 10.75 });
    expect(arctic.center.lat).toBeLessThanOrEqual(85);
    expect(arctic.center.lat).toBeGreaterThanOrEqual(-85);
  });
});

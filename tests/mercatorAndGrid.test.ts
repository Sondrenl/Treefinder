import { describe, expect, it } from 'vitest';
import { haversineDistanceMeters } from '../src/geo/geodesic.ts';
import {
  coordsToQuadKey,
  coordsToQuadKeysInRadius,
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

  it('enumerates adjacent zoom-10 quadkeys across seams, corners, antimeridian, and high latitudes', () => {
    // Non-seam Oslo center returns only the single primary quadkey
    const single = coordsToQuadKeysInRadius({ lat: 59.9139, lon: 10.7522 }, 600, 10);
    expect(single).toEqual([{ quadKey: '1200213112', mercatorXOffset: 0 }]);

    // r=0 matches coordsToQuadKey exactly
    expect(coordsToQuadKeysInRadius({ lat: 59.914436, lon: 10.894429 }, 0, 10)).toEqual([
      { quadKey: coordsToQuadKey({ lat: 59.914436, lon: 10.894429 }, 10), mercatorXOffset: 0 },
    ]);

    // Eastern Oslo 2-way seam between 1200213112 and 1200213113
    const seam = coordsToQuadKeysInRadius({ lat: 59.914436, lon: 10.894429 }, 600, 10);
    expect(seam.map((r) => r.quadKey)).toEqual(['1200213112', '1200213113']);
    expect(seam.every((r) => r.mercatorXOffset === 0)).toBe(true);

    // 4-way corner intersection (tileX=542/543, tileY=297/298 boundary around lon=10.8984375)
    const cornerSeamLon = (543 / 1024) * 360 - 180;
    const cornerMercY = Math.PI * 6_378_137 - (298 / 1024) * (2 * Math.PI * 6_378_137);
    const cornerLat = mercatorToWgs84({ x: 0, y: cornerMercY }).lat;
    const fourWay = coordsToQuadKeysInRadius(
      { lat: cornerLat + 0.0005, lon: cornerSeamLon - 0.0005 },
      600,
      10
    );
    expect(fourWay).toHaveLength(4);
    expect(new Set(fourWay.map((r) => r.quadKey)).size).toBe(4);

    // Antimeridian wrap (+179.999° crosses to -180° with +worldSize offset; lat=1 avoids equator seam)
    const eastEdge = coordsToQuadKeysInRadius({ lat: 1, lon: 179.999 }, 600, 10);
    expect(eastEdge).toHaveLength(2);
    expect(eastEdge[0]?.mercatorXOffset).toBe(0);
    expect(eastEdge[1]?.mercatorXOffset).toBeGreaterThan(0);

    // Antimeridian wrap (-179.999° crosses to +180° with -worldSize offset)
    const westEdge = coordsToQuadKeysInRadius({ lat: 1, lon: -179.999 }, 600, 10);
    expect(westEdge).toHaveLength(2);
    expect(westEdge[0]?.mercatorXOffset).toBe(0);
    expect(westEdge[1]?.mercatorXOffset).toBeLessThan(0);

    // Even at |lat| = 85° and r = 1500 m, returns <= 4 quadkeys globally
    const arcticCorner = coordsToQuadKeysInRadius({ lat: 85, lon: cornerSeamLon }, 1500, 10);
    expect(arcticCorner.length).toBeLessThanOrEqual(4);
    expect(arcticCorner.length).toBeGreaterThanOrEqual(2);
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

import { describe, expect, it } from 'vitest';
import {
  bearingToCardinal,
  findNearestTree,
  formatDistanceMeters,
  haversineDistanceMeters,
  initialBearingDegrees,
  isValidCoords,
} from '../src/geo/geodesic.ts';
import type { TreeCandidate } from '../src/geo/types.ts';

describe('geodesic math', () => {
  it('validates finite WGS84 ranges and rejects NaN / out-of-range coordinates', () => {
    expect(isValidCoords({ lat: 59.9139, lon: 10.7522 })).toBe(true);
    expect(isValidCoords({ lat: -90, lon: -180 })).toBe(true);
    expect(isValidCoords({ lat: 90, lon: 180 })).toBe(true);
    expect(isValidCoords({ lat: 90.01, lon: 0 })).toBe(false);
    expect(isValidCoords({ lat: 0, lon: -180.01 })).toBe(false);
    expect(isValidCoords({ lat: Number.NaN, lon: 10 })).toBe(false);
    expect(isValidCoords({ lat: 59, lon: Number.POSITIVE_INFINITY })).toBe(false);
  });

  it('returns exact 0 distance and 0 bearing for identical points', () => {
    const oslo = { lat: 59.9139, lon: 10.7522 };
    expect(haversineDistanceMeters(oslo, oslo)).toBe(0);
    expect(initialBearingDegrees(oslo, oslo)).toBe(0);
  });

  it('computes accurate distances and cardinal bearings at high Norwegian latitudes (60°N and 70°N)', () => {
    const oslo = { lat: 59.9139, lon: 10.7522 };
    const north = { lat: 59.9149, lon: 10.7522 };
    const east = { lat: 59.9139, lon: 10.7542 };

    // 0.001 deg lat ≈ 111.2 m
    expect(haversineDistanceMeters(oslo, north)).toBeCloseTo(111.2, 0);
    expect(initialBearingDegrees(oslo, north)).toBeCloseTo(0, 1);

    // At ~60°N, 0.002 deg lon ≈ 111.2 * 2 * cos(59.9139°) ≈ 111.5 m
    expect(haversineDistanceMeters(oslo, east)).toBeCloseTo(111.5, 0);
    expect(initialBearingDegrees(oslo, east)).toBeCloseTo(90, 1);

    // Tromsø (~69.65°N): cos(69.65°) ≈ 0.3478
    const tromso = { lat: 69.6492, lon: 18.9553 };
    const tromsoEast = { lat: 69.6492, lon: 18.9573 };
    expect(haversineDistanceMeters(tromso, tromsoEast)).toBeCloseTo(77.4, 0);
  });

  it('handles antimeridian (±180°) shortest path without jumping around the globe', () => {
    const westSide = { lat: 0, lon: 179.9 };
    const eastSide = { lat: 0, lon: -179.9 };
    expect(haversineDistanceMeters(westSide, eastSide)).toBeCloseTo(22_239, -2);
    expect(initialBearingDegrees(westSide, eastSide)).toBeCloseTo(90, 1);
    expect(initialBearingDegrees(eastSide, westSide)).toBeCloseTo(270, 1);
  });

  it('maps boundary bearings to 8-point cardinals accurately', () => {
    expect(bearingToCardinal(0)).toBe('N');
    expect(bearingToCardinal(359)).toBe('N');
    expect(bearingToCardinal(45)).toBe('NE');
    expect(bearingToCardinal(90)).toBe('E');
    expect(bearingToCardinal(225)).toBe('SW');
    expect(bearingToCardinal(315)).toBe('NW');
  });

  it('formats distances honestly without centimeter precision', () => {
    expect(formatDistanceMeters(42.73)).toEqual({
      value: '43',
      unit: 'm',
      label: '43 m',
      spoken: '43 meters',
    });
    expect(formatDistanceMeters(999.6)).toEqual({
      value: '1.0',
      unit: 'km',
      label: '1.0 km',
      spoken: '1.0 kilometers',
    });
    expect(formatDistanceMeters(1240)).toEqual({
      value: '1.2',
      unit: 'km',
      label: '1.2 km',
      spoken: '1.2 kilometers',
    });
  });

  it('selects nearest valid tree and skips invalid candidate coordinates', () => {
    const user = { lat: 59.9139, lon: 10.7522 };
    const candidates: TreeCandidate[] = [
      { id: 'bad', coords: { lat: Number.NaN, lon: 10 }, heightMeters: 10, source: 'chmv2' },
      { id: 'far', coords: { lat: 59.915, lon: 10.7522 }, heightMeters: 14, source: 'chmv2' },
      { id: 'near', coords: { lat: 59.9142, lon: 10.7522 }, heightMeters: 9, source: 'chmv2' },
    ];
    const nearest = findNearestTree(user, candidates);
    expect(nearest?.tree.id).toBe('near');
    expect(nearest?.cardinal).toBe('N');
    expect(nearest?.distanceMeters).toBeCloseTo(33.4, 0);
  });
});

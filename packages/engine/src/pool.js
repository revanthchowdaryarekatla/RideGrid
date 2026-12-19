import { gridDisk, latLngToCell } from 'h3-js';
import { greatCircleDistance, toRadians } from './geo.js';

/** H3 resolution used to bucket pickups (~0.46 km edge) and drop-offs (~1.2 km edge). */
export const POOL_PICKUP_RES = 8;
export const POOL_DROPOFF_RES = 7;

/**
 * Initial compass bearing (0-360 degrees) from point A to point B.
 */
export function bearingDeg(aLat, aLng, bLat, bLng) {
  const phi1 = toRadians(aLat);
  const phi2 = toRadians(bLat);
  const dLng = toRadians(bLng - aLng);
  const y = Math.sin(dLng) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLng);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Smallest absolute difference between two bearings (0-180 degrees). */
export function angleDiffDeg(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Cheap H3-based pre-filter: can these two ride requests plausibly share a vehicle?
 *
 * Two requests are compatible when
 *   1. their pickups fall in the same or nearby H3 cells (res 8, within `pickupRing` rings),
 *   2. their drop-offs fall in the same or nearby H3 cells (res 7, within `dropoffRing` rings),
 *   3. they travel in broadly the same direction (bearing difference <= `maxBearingDiffDeg`).
 *
 * This is O(1) per pair (a few cell look-ups) and runs before the more expensive
 * route-order search in `planPoolRoute`.
 *
 * @param {{ pickup: {lat:number,lng:number}, dropoff: {lat:number,lng:number} }} a
 * @param {{ pickup: {lat:number,lng:number}, dropoff: {lat:number,lng:number} }} b
 */
export function poolCompatible(
  a,
  b,
  { pickupRing = 2, dropoffRing = 2, maxBearingDiffDeg = 60 } = {}
) {
  const pa = latLngToCell(a.pickup.lat, a.pickup.lng, POOL_PICKUP_RES);
  const pb = latLngToCell(b.pickup.lat, b.pickup.lng, POOL_PICKUP_RES);
  if (pa !== pb && !gridDisk(pa, pickupRing).includes(pb)) return false;

  const da = latLngToCell(a.dropoff.lat, a.dropoff.lng, POOL_DROPOFF_RES);
  const db = latLngToCell(b.dropoff.lat, b.dropoff.lng, POOL_DROPOFF_RES);
  if (da !== db && !gridDisk(da, dropoffRing).includes(db)) return false;

  const bearA = bearingDeg(a.pickup.lat, a.pickup.lng, a.dropoff.lat, a.dropoff.lng);
  const bearB = bearingDeg(b.pickup.lat, b.pickup.lng, b.dropoff.lat, b.dropoff.lng);
  return angleDiffDeg(bearA, bearB) <= maxBearingDiffDeg;
}

/**
 * Choose the best stop order for two riders sharing one vehicle.
 *
 * Only orders in which both riders are in the car at the same time are considered
 * (otherwise nothing is shared):
 *   PA PB DA DB | PA PB DB DA | PB PA DA DB | PB PA DB DA
 *
 * An order is feasible when each rider's in-vehicle distance is at most
 * `maxDetourFactor x` their direct (solo) distance plus `detourSlackM`, and the shared
 * route is shorter than the two solo trips added together. The feasible order with the
 * shortest total distance wins.
 *
 * @param {{ id: string, pickup: {lat:number,lng:number}, dropoff: {lat:number,lng:number} }} a
 * @param {{ id: string, pickup: {lat:number,lng:number}, dropoff: {lat:number,lng:number} }} b
 * @param {{ maxDetourFactor?: number, detourSlackM?: number, minTripM?: number }} [opts]
 * @returns {null | {
 *   stops: Array<{ key: string, kind: 'pickup'|'dropoff', requestId: string, lat: number, lng: number }>,
 *   totalM: number, soloM: number, savedM: number,
 *   detours: Record<string, number>
 * }}
 */
export function planPoolRoute(
  a,
  b,
  { maxDetourFactor = 1.6, detourSlackM = 600, minTripM = 300 } = {}
) {
  const dist = (p, q) => greatCircleDistance(p.lat, p.lng, q.lat, q.lng);

  const points = {
    PA: { ...a.pickup, kind: 'pickup', requestId: a.id },
    PB: { ...b.pickup, kind: 'pickup', requestId: b.id },
    DA: { ...a.dropoff, kind: 'dropoff', requestId: a.id },
    DB: { ...b.dropoff, kind: 'dropoff', requestId: b.id },
  };

  const soloA = dist(a.pickup, a.dropoff);
  const soloB = dist(b.pickup, b.dropoff);
  if (soloA < minTripM || soloB < minTripM) return null;

  const orders = [
    ['PA', 'PB', 'DA', 'DB'],
    ['PA', 'PB', 'DB', 'DA'],
    ['PB', 'PA', 'DA', 'DB'],
    ['PB', 'PA', 'DB', 'DA'],
  ];

  let best = null;
  for (const order of orders) {
    // cumulative distance at each stop along this order
    const cum = [0];
    for (let i = 1; i < order.length; i += 1) {
      cum.push(cum[i - 1] + dist(points[order[i - 1]], points[order[i]]));
    }
    const totalM = cum[cum.length - 1];
    const inCar = (pickupKey, dropKey) => cum[order.indexOf(dropKey)] - cum[order.indexOf(pickupKey)];

    const inCarA = inCar('PA', 'DA');
    const inCarB = inCar('PB', 'DB');
    if (inCarA > soloA * maxDetourFactor + detourSlackM) continue;
    if (inCarB > soloB * maxDetourFactor + detourSlackM) continue;

    const savedM = soloA + soloB - totalM;
    if (savedM <= 0) continue;

    if (!best || totalM < best.totalM) {
      best = {
        stops: order.map((key) => ({
          key,
          kind: points[key].kind,
          requestId: points[key].requestId,
          lat: points[key].lat,
          lng: points[key].lng,
        })),
        totalM: Number(totalM.toFixed(1)),
        soloM: Number((soloA + soloB).toFixed(1)),
        savedM: Number(savedM.toFixed(1)),
        detours: {
          [a.id]: Number((inCarA / soloA).toFixed(3)),
          [b.id]: Number((inCarB / soloB).toFixed(3)),
        },
      };
    }
  }
  return best;
}

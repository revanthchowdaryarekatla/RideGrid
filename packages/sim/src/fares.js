/**
 * Vehicle profiles and fare model (Uber / Rapido style: base + per-km + per-minute, with a
 * minimum fare, optional surge multiplier and a ride-pool discount).
 */

export const VEHICLE_PROFILES = Object.freeze({
  bike: { label: 'Bike', emoji: '🏍️', seats: 1, poolAllowed: false },
  auto: { label: 'Auto', emoji: '🛺', seats: 3, poolAllowed: true },
  cab: { label: 'Cab', emoji: '🚕', seats: 4, poolAllowed: true },
});

/** Fraction taken off the fare when the rider shares the trip with a co-rider. */
export const POOL_DISCOUNT = 0.3;

const RATES = {
  nyc: {
    currency: '$',
    decimals: 2,
    bike: { base: 1.5, perKm: 0.9, perMin: 0.12, min: 3 },
    auto: { base: 2.5, perKm: 1.4, perMin: 0.2, min: 5 },
    cab: { base: 3.5, perKm: 1.9, perMin: 0.35, min: 7 },
  },
  hyderabad: {
    currency: '₹',
    decimals: 0,
    bike: { base: 15, perKm: 6, perMin: 0.6, min: 25 },
    auto: { base: 25, perKm: 11, perMin: 1, min: 40 },
    cab: { base: 40, perKm: 14, perMin: 1.5, min: 70 },
  },
};

/**
 * Estimate a fare.
 *
 * @param {object} p
 * @param {string} [p.cityId='nyc']
 * @param {'bike'|'auto'|'cab'} [p.type='cab']
 * @param {number} p.distanceM Road distance in metres
 * @param {number} p.durationSec Expected trip duration in seconds
 * @param {number} [p.surge=1] Surge multiplier
 * @param {boolean} [p.pooled=false] Apply the ride-pool discount
 * @returns {{ currency: string, amount: number, display: string }}
 */
export function estimateFare({
  cityId = 'nyc',
  type = 'cab',
  distanceM,
  durationSec,
  surge = 1,
  pooled = false,
}) {
  const table = RATES[cityId] ?? RATES.nyc;
  const rate = table[type] ?? table.cab;
  const km = Math.max(0, distanceM) / 1000;
  const min = Math.max(0, durationSec) / 60;

  let amount = Math.max(rate.min, rate.base + rate.perKm * km + rate.perMin * min) * surge;
  if (pooled) amount *= 1 - POOL_DISCOUNT;

  const factor = 10 ** table.decimals;
  amount = Math.round(amount * factor) / factor;
  return {
    currency: table.currency,
    amount,
    display: `${table.currency}${amount.toFixed(table.decimals)}`,
  };
}

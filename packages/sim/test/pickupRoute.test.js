import { describe, expect, it } from 'vitest';
import { TripSimulation } from '../src/index.js';

function makeSim(onUserMatch) {
  return new TripSimulation({
    cityId: 'nyc',
    driverCount: 200,
    requestsPerMin: 0,
    tickMs: 500,
    speed: 1,
    seed: 7,
    onUserMatch,
  });
}

function mkRequest(sim) {
  const center = sim.city.hotspots?.[0] ?? { lat: 40.758, lng: -73.9855 };
  return sim.createRequest({
    pickup: { lat: center.lat, lng: center.lng },
    dropoff: { lat: center.lat + 0.01, lng: center.lng + 0.01 },
    isUser: true,
    tripPath: [
      { lat: center.lat, lng: center.lng },
      { lat: center.lat + 0.01, lng: center.lng + 0.01 },
    ],
  });
}

describe('road route for the driver -> pickup leg (rider requests)', () => {
  it('holds the matched driver until a route arrives, then follows it vertex by vertex', () => {
    let hookArgs = null;
    const sim = makeSim((args) => {
      hookArgs = args;
    });
    const req = mkRequest(sim);
    sim.step();

    expect(hookArgs).not.toBeNull();
    expect(hookArgs.requestId).toBe(req.id);
    const driver = sim.drivers.get(hookArgs.driverId);
    expect(driver.state).toBe('TO_PICKUP');
    expect(driver.routePending).toBe(true);

    // While waiting for the route, the driver must not drift in a straight line
    const before = { lat: driver.lat, lng: driver.lng };
    for (let i = 0; i < 5; i += 1) sim.step();
    expect(driver.lat).toBe(before.lat);
    expect(driver.lng).toBe(before.lng);

    // Provide an L-shaped "road" route (via a corner) and confirm it is followed
    const corner = { lat: hookArgs.from.lat, lng: hookArgs.to.lng };
    const path = sim.setPickupPath(req.id, [hookArgs.from, corner, hookArgs.to]);
    expect(path.length).toBeGreaterThanOrEqual(3);
    expect(driver.routePending).toBe(false);
    expect(driver.path).toBe(path);

    let sawCornerSide = false;
    for (let i = 0; i < 4000 && driver.state === 'TO_PICKUP'; i += 1) {
      sim.step();
      // Straight line would cut across; on the L route, lat stays ~constant before the corner
      if (Math.abs(driver.lat - hookArgs.from.lat) < 1e-6 && driver.lng !== before.lng) {
        sawCornerSide = true;
      }
    }
    expect(sawCornerSide).toBe(true);
    expect(['ON_TRIP', 'IDLE']).toContain(driver.state);
  });

  it('does not delay normal simulated riders (no hook call for non-user requests)', () => {
    let calls = 0;
    const sim = makeSim(() => {
      calls += 1;
    });
    const center = sim.city.hotspots?.[0] ?? { lat: 40.758, lng: -73.9855 };
    sim.createRequest({
      pickup: { lat: center.lat, lng: center.lng },
      dropoff: { lat: center.lat + 0.01, lng: center.lng + 0.01 },
      isUser: false,
    });
    sim.step();
    expect(calls).toBe(0);
  });

  it('frees a driver whose route never arrives (failsafe)', () => {
    const sim = makeSim(() => {});
    const req = mkRequest(sim);
    sim.step();
    const driver = sim.drivers.get(req.driverId);
    expect(driver.routePending).toBe(true);
    for (let i = 0; i < 260; i += 1) sim.step();
    expect(driver.routePending).toBe(false);
  });
});

import {
  BruteForce,
  H3Grid,
  SquareGrid,
  createProjector,
  greatCircleDistance,
  planPoolRoute,
  poolCompatible,
  scoreDispatchCandidate,
} from '@ridegrid/engine';
import { getCity, isPointOnLand } from './cities.js';
import { createRng, generateDrivers, sampleCityPoint } from './index.js';

export const DRIVER_STATES = Object.freeze({
  IDLE: 'IDLE',
  TO_PICKUP: 'TO_PICKUP',
  ON_TRIP: 'ON_TRIP',
});

export const REQUEST_STATES = Object.freeze({
  WAITING: 'WAITING',
  MATCHED: 'MATCHED',
  PICKED_UP: 'PICKED_UP',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
});

/**
 * Sample Poisson(lambda) arrivals using Knuth's algorithm.
 */
function samplePoisson(lambda, rand) {
  if (lambda <= 0) return 0;
  const L = Math.exp(-Math.min(lambda, 50));
  let k = 0;
  let p = 1;
  do {
    k += 1;
    p *= rand();
  } while (p > L);
  return k - 1;
}

/**
 * Split one multi-stop road polyline into per-stop legs. Each stop is matched to the nearest
 * polyline vertex at or after the previous stop, so legs follow the route in order.
 */
function splitPolylineByStops(polyline, stops) {
  if (!Array.isArray(polyline) || polyline.length < 2) return null;
  const idx = [];
  let from = 0;
  for (const stop of stops) {
    let best = from;
    let bestD = Infinity;
    for (let i = from; i < polyline.length; i += 1) {
      const d = greatCircleDistance(stop.lat, stop.lng, polyline[i].lat, polyline[i].lng);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    idx.push(best);
    from = best;
  }
  const legs = [];
  let start = 0;
  for (let j = 0; j < idx.length; j += 1) {
    const seg = polyline.slice(start, idx[j] + 1).map((p) => ({ lat: p.lat, lng: p.lng }));
    if (seg.length === 0) seg.push({ lat: stops[j].lat, lng: stops[j].lng });
    legs.push(seg);
    start = idx[j];
  }
  return legs;
}

/** Failsafe: release a driver waiting for a road route after this many ticks. */
const ROUTE_PENDING_MAX_TICKS = 200;

/**
 * Advance a driver along a polyline path by `budgetM` metres.
 */
function advanceAlongPath(lat, lng, path, pathIndex, budgetM) {
  let curLat = lat;
  let curLng = lng;
  let idx = pathIndex;
  let remaining = budgetM;

  while (idx < path.length && remaining > 0) {
    const target = path[idx];
    const segDist = greatCircleDistance(curLat, curLng, target.lat, target.lng);
    if (segDist <= remaining) {
      curLat = target.lat;
      curLng = target.lng;
      remaining -= segDist;
      idx += 1;
    } else {
      const ratio = remaining / segDist;
      curLat += (target.lat - curLat) * ratio;
      curLng += (target.lng - curLng) * ratio;
      remaining = 0;
    }
  }

  return {
    lat: curLat,
    lng: curLng,
    pathIndex: idx,
    arrived: idx >= path.length,
  };
}

/**
 * Tick-based live ride-hailing simulation with driver/request state machines,
 * Poisson arrivals, dispatch scoring, and 1-in-10 BruteForce parity auditing.
 */
export class TripSimulation {
  constructor(options = {}) {
    const {
      cityId = 'nyc',
      driverCount = 1000,
      layout = 'uniform',
      rushHour = false,
      engineName = 'h3',
      k = 5,
      speed = 1,
      requestsPerMin = 120,
      maxRadiusM = 5000,
      waitTimeoutSec = 20,
      tickMs = 500,
      seed = 42,
    } = options;

    /**
     * Optional hook for rider-initiated (isUser) requests. Called synchronously on match with
     * `{ requestId, driverId, from, to }` so the host can fetch a road route for the pickup leg
     * and call `setPickupPath()`. The matched driver holds position until the route arrives.
     */
    this.onUserMatch = options.onUserMatch ?? null;

    /**
     * Optional hook for pooled trips. Called on match with `{ poolId, driverId, from, stops }`
     * so the host can fetch one multi-stop road route and call `setPoolRoute()`.
     */
    this.onPoolMatch = options.onPoolMatch ?? null;
    /** Spawn a simulated co-rider when a rider's pool request finds no real partner. */
    this.autoPoolPartner = options.autoPoolPartner ?? true;
    /** Seconds to wait for a pool partner before falling back to a solo ride. */
    this.poolWaitSec = options.poolWaitSec ?? 20;
    /** Seconds before a simulated co-rider appears (when autoPoolPartner is on). */
    this.poolPartnerDelaySec = options.poolPartnerDelaySec ?? 3;
    this.maxDetourFactor = options.maxDetourFactor ?? 1.6;
    /** @type {Map<string, object>} */
    this.pools = new Map();
    this.poolSeq = 0;

    this.cityId = cityId;
    this.city = getCity(cityId);
    this.layout = layout;
    this.rushHour = rushHour;
    this.engineName = engineName;
    this.k = k;
    this.speed = speed;
    this.requestsPerMin = requestsPerMin;
    this.maxRadiusM = maxRadiusM;
    this.waitTimeoutSec = waitTimeoutSec;
    this.tickMs = tickMs;
    this.rand = createRng(seed);

    this.simTimeSec = 0;
    this.reqSeq = 0;

    /** @type {Map<string, object>} */
    this.drivers = new Map();
    /** @type {Map<string, object>} */
    this.requests = new Map();
    /** @type {Array<object>} */
    this.recentTrips = [];

    this.metrics = {
      totalRequests: 0,
      matches: 0,
      cancellations: 0,
      completedTrips: 0,
      waitTimeSumSec: 0,
      recentWaitTimesSec: [],
      activeLatencyUs: 0,
      bruteLatencyUs: 0,
      parityChecks: 0,
      parityMismatches: 0,
      pooledTrips: 0,
      poolRiders: 0,
      poolSavedM: 0,
    };

    this._initEnginesAndDrivers(driverCount, options.drivers);
  }

  _buildEngine(name, n) {
    const bbox = this.city.bbox;
    if (name === 'brute') {
      return new BruteForce({ metric: 'greatCircle', bbox });
    }
    if (name === 'square') {
      const { areaKm2 } = createProjector(bbox);
      const cellSize = Math.sqrt((areaKm2 * 2.5) / Math.max(1, n));
      return new SquareGrid({ cellSize, bbox });
    }
    return new H3Grid({ expectedDrivers: Math.max(1, n), bbox });
  }

  _initEnginesAndDrivers(driverCount, initialDrivers) {
    const list =
      initialDrivers ??
      generateDrivers({
        count: driverCount,
        layout: this.layout,
        cityId: this.cityId,
        rushHour: this.rushHour,
        seed: 42,
      });

    const n = list.length;
    this.activeEngine = this._buildEngine(this.engineName, n);
    const bruteMetric = this.engineName === 'square' ? 'euclidean' : 'greatCircle';
    this.bruteEngine = new BruteForce({ metric: bruteMetric, bbox: this.city.bbox });

    this.drivers.clear();
    this.requests.clear();
    this.pools.clear();

    for (const d of list) {
      const attrs = {
        type: d.attrs?.type ?? 'cab',
        available: true,
        rating: d.attrs?.rating ?? 4.7,
        idleSeconds: d.attrs?.idleSeconds ?? 60,
      };
      const record = {
        id: d.id,
        lat: d.lat,
        lng: d.lng,
        state: DRIVER_STATES.IDLE,
        requestId: null,
        path: null,
        pathIndex: 0,
        attrs,
      };
      this.drivers.set(d.id, record);
      this.activeEngine.insert(d.id, d.lat, d.lng, attrs);
      this.bruteEngine.insert(d.id, d.lat, d.lng, attrs);
    }
  }

  setEngine(engineName) {
    this.engineName = engineName;
    const n = this.drivers.size;
    this.activeEngine = this._buildEngine(engineName, n);
    const bruteMetric = engineName === 'square' ? 'euclidean' : 'greatCircle';
    this.bruteEngine = new BruteForce({ metric: bruteMetric, bbox: this.city.bbox });

    for (const d of this.drivers.values()) {
      this.activeEngine.insert(d.id, d.lat, d.lng, d.attrs);
      this.bruteEngine.insert(d.id, d.lat, d.lng, d.attrs);
    }
  }

  /**
   * Create a new ride request (background or user-initiated).
   */
  createRequest({
    pickup,
    dropoff,
    isUser = false,
    pickupPath = null,
    tripPath = null,
    vehicleType = null,
    pool = false,
    fare = null,
  } = {}) {
    this.reqSeq += 1;
    const id = `req-${this.reqSeq}`;
    const p =
      pickup ??
      sampleCityPoint({
        city: this.city,
        layout: this.layout,
        rushHour: this.rushHour,
        rand: this.rand,
      });
    const d =
      dropoff ??
      sampleCityPoint({
        city: this.city,
        layout: this.layout,
        rushHour: this.rushHour,
        rand: this.rand,
      });

    const req = {
      id,
      pickup: p,
      dropoff: d,
      state: REQUEST_STATES.WAITING,
      driverId: null,
      createdAtSec: this.simTimeSec,
      matchedAtSec: null,
      pickedUpAtSec: null,
      completedAtSec: null,
      isUser,
      pickupPath,
      tripPath,
      vehicleType,
      pool,
      poolId: null,
      poolFallback: false,
      partnerSpawned: false,
      simulatedPartner: false,
      fare,
    };
    this.requests.set(id, req);
    this.metrics.totalRequests += 1;
    return req;
  }

  _tryMatchRequest(req, events) {
    const wantType = req.vehicleType;
    const filter = (attrs) => attrs.available === true && (!wantType || attrs.type === wantType);

    const t0 = process.hrtime.bigint();
    const out = this.activeEngine.knn(req.pickup.lat, req.pickup.lng, this.k, filter);
    const activeUs = Number(process.hrtime.bigint() - t0) / 1000;
    this.metrics.activeLatencyUs = Number(activeUs.toFixed(2));

    // Roughly 1 in 10 requests: cross-check BruteForce latency & exact parity
    if (this.metrics.matches % 10 === 0) {
      const b0 = process.hrtime.bigint();
      const bfOut = this.bruteEngine.knn(req.pickup.lat, req.pickup.lng, this.k, filter);
      const bruteUs = Number(process.hrtime.bigint() - b0) / 1000;
      this.metrics.bruteLatencyUs = Number(bruteUs.toFixed(2));
      this.metrics.parityChecks += 1;

      const same =
        out.results.length === bfOut.results.length &&
        out.results.every((r, idx) => r.id === bfOut.results[idx].id);
      if (!same) {
        this.metrics.parityMismatches += 1;
      }
    }

    const isKm = this.engineName === 'square';
    let best = null;
    for (const cand of out.results) {
      const distM = isKm ? cand.dist * 1000 : cand.dist;
      if (distM > this.maxRadiusM) continue;
      const driver = this.drivers.get(cand.id);
      if (!driver || driver.state !== DRIVER_STATES.IDLE) continue;

      const scored = scoreDispatchCandidate(distM, driver.attrs);
      if (!best || scored.score < best.score) {
        best = { driver, distM, score: scored.score };
      }
    }

    if (!best) return false;

    const { driver, distM } = best;
    driver.state = DRIVER_STATES.TO_PICKUP;
    driver.requestId = req.id;
    driver.attrs = { ...driver.attrs, available: false };
    const needsRoute = Boolean(req.isUser && !req.pickupPath && typeof this.onUserMatch === 'function');
    driver.path = needsRoute ? [] : (req.pickupPath ?? [req.pickup]);
    driver.pathIndex = 0;
    driver.routePending = needsRoute;
    driver.routePendingTicks = 0;

    this.activeEngine.setAttrs(driver.id, { available: false });
    this.bruteEngine.setAttrs(driver.id, { available: false });

    req.state = REQUEST_STATES.MATCHED;
    req.driverId = driver.id;
    req.matchedAtSec = this.simTimeSec;
    req.matchDistM = Number(distM.toFixed(1));

    const waitSec = this.simTimeSec - req.createdAtSec;
    this.metrics.matches += 1;
    this.metrics.waitTimeSumSec += waitSec;
    this.metrics.recentWaitTimesSec.push(Number(waitSec.toFixed(2)));
    if (this.metrics.recentWaitTimesSec.length > 200) {
      this.metrics.recentWaitTimesSec.shift();
    }

    events.push({
      type: 'matched',
      requestId: req.id,
      driverId: driver.id,
      pickup: req.pickup,
      dropoff: req.dropoff,
      distM: req.matchDistM,
      waitSec: Number(waitSec.toFixed(2)),
      isUser: req.isUser,
    });

    if (needsRoute) {
      try {
        this.onUserMatch({
          requestId: req.id,
          driverId: driver.id,
          from: { lat: driver.lat, lng: driver.lng },
          to: { lat: req.pickup.lat, lng: req.pickup.lng },
        });
      } catch {
        this.setPickupPath(req.id, [req.pickup]);
      }
    }
    return true;
  }

  /**
   * Provide the road polyline the matched driver should follow to reach the pickup point.
   * Releases the driver if it was holding for a route. Returns the final path (or null).
   *
   * @param {string} requestId
   * @param {Array<{lat:number,lng:number}>} polyline
   */
  setPickupPath(requestId, polyline) {
    const req = this.requests.get(requestId);
    if (!req || !Array.isArray(polyline) || polyline.length === 0) return null;

    const path = polyline.map((pt) => ({ lat: pt.lat, lng: pt.lng }));
    const last = path[path.length - 1];
    if (greatCircleDistance(last.lat, last.lng, req.pickup.lat, req.pickup.lng) > 1) {
      path.push({ lat: req.pickup.lat, lng: req.pickup.lng });
    }
    req.pickupPath = path;

    const driver = this.drivers.get(req.driverId);
    if (driver && driver.requestId === requestId && driver.state === DRIVER_STATES.TO_PICKUP) {
      driver.path = path;
      driver.pathIndex = 0;
      driver.routePending = false;
      driver.routePendingTicks = 0;
    }
    return path;
  }

  /** Nearest idle driver (optionally of one vehicle type) using the active spatial engine. */
  _findIdleDriver(lat, lng, type = null) {
    const filter = (attrs) => attrs.available === true && (!type || attrs.type === type);
    const out = this.activeEngine.knn(lat, lng, this.k, filter);
    const isKm = this.engineName === 'square';
    let best = null;
    for (const cand of out.results) {
      const distM = isKm ? cand.dist * 1000 : cand.dist;
      if (distM > this.maxRadiusM) continue;
      const driver = this.drivers.get(cand.id);
      if (!driver || driver.state !== DRIVER_STATES.IDLE) continue;
      const scored = scoreDispatchCandidate(distM, driver.attrs);
      if (!best || scored.score < best.score) best = { driver, distM, score: scored.score };
    }
    return best;
  }

  /**
   * Pair WAITING pool requests. For each unpaired request: look for a compatible partner
   * (H3 cell proximity + direction), plan the best stop order, and assign one nearby driver.
   * If nobody is found the request optionally gets a simulated co-rider, and after
   * `poolWaitSec` it falls back to a normal solo ride.
   */
  _processPooling(events) {
    const waiting = [];
    for (const r of this.requests.values()) {
      if (r.state === REQUEST_STATES.WAITING && r.pool && !r.poolFallback) waiting.push(r);
    }
    if (waiting.length === 0) return;

    const used = new Set();
    for (const a of waiting) {
      if (used.has(a.id)) continue;

      let paired = false;
      for (const b of waiting) {
        if (b.id === a.id || used.has(b.id)) continue;
        if ((a.vehicleType ?? 'cab') !== (b.vehicleType ?? 'cab')) continue;
        if (!poolCompatible(a, b)) continue;
        const plan = planPoolRoute(a, b, { maxDetourFactor: this.maxDetourFactor });
        if (!plan) continue;
        if (this._startPool(a, b, plan, events)) {
          used.add(a.id);
          used.add(b.id);
          paired = true;
          break;
        }
      }
      if (paired) continue;

      const waited = this.simTimeSec - a.createdAtSec;
      if (a.isUser && this.autoPoolPartner && !a.partnerSpawned && waited >= this.poolPartnerDelaySec) {
        a.partnerSpawned = true;
        const partner = this._spawnPoolPartner(a);
        events.push({
          type: 'request_created',
          requestId: partner.id,
          pickup: partner.pickup,
          dropoff: partner.dropoff,
        });
        // Give the new co-rider at least one full tick to be paired before any solo fallback
        // (at high simulation speed a single tick can be longer than `poolWaitSec`).
        continue;
      }
      if (waited >= this.poolWaitSec) {
        a.poolFallback = true;
        events.push({ type: 'pool_fallback', requestId: a.id, isUser: a.isUser });
      }
    }
  }

  /** Create a simulated co-rider travelling roughly the same way as `req`. */
  _spawnPoolPartner(req) {
    const jitter = (metres) => ((this.rand() * 2 - 1) * metres) / 111000;
    const nearby = (pt, metres) => {
      for (let i = 0; i < 10; i += 1) {
        const cand = { lat: pt.lat + jitter(metres), lng: pt.lng + jitter(metres) };
        if (isPointOnLand(cand.lat, cand.lng, this.city)) return cand;
      }
      return { lat: pt.lat, lng: pt.lng };
    };
    const partner = this.createRequest({
      pickup: nearby(req.pickup, 300),
      dropoff: nearby(req.dropoff, 400),
      isUser: false,
      vehicleType: req.vehicleType,
      pool: true,
    });
    partner.simulatedPartner = true;
    return partner;
  }

  /** Assign one driver to two pooled riders following the planned stop order. */
  _startPool(a, b, plan, events) {
    const first = plan.stops[0];
    const type = a.vehicleType ?? b.vehicleType ?? null;
    const best = this._findIdleDriver(first.lat, first.lng, type);
    if (!best) return false;

    const { driver, distM } = best;
    this.poolSeq += 1;
    const poolId = `pool-${this.poolSeq}`;
    const pool = {
      id: poolId,
      requestIds: [a.id, b.id],
      driverId: driver.id,
      stops: plan.stops.map((s) => ({ ...s })),
      leg: 0,
      legPaths: null,
      polyline: null,
      soloM: plan.soloM,
      plannedM: plan.totalM,
      savedM: plan.savedM,
      detours: plan.detours,
      simulatedPartner: Boolean(a.simulatedPartner || b.simulatedPartner),
    };
    this.pools.set(poolId, pool);

    const needsRoute = typeof this.onPoolMatch === 'function';
    driver.state = DRIVER_STATES.TO_PICKUP;
    driver.requestId = a.id;
    driver.poolId = poolId;
    driver.attrs = { ...driver.attrs, available: false };
    driver.path = [];
    driver.pathIndex = 0;
    driver.routePending = needsRoute;
    driver.routePendingTicks = 0;
    this.activeEngine.setAttrs(driver.id, { available: false });
    this.bruteEngine.setAttrs(driver.id, { available: false });

    for (const r of [a, b]) {
      r.state = REQUEST_STATES.MATCHED;
      r.driverId = driver.id;
      r.matchedAtSec = this.simTimeSec;
      r.matchDistM = Number(distM.toFixed(1));
      r.poolId = poolId;

      const waitSec = this.simTimeSec - r.createdAtSec;
      this.metrics.matches += 1;
      this.metrics.waitTimeSumSec += waitSec;
      this.metrics.recentWaitTimesSec.push(Number(waitSec.toFixed(2)));
      if (this.metrics.recentWaitTimesSec.length > 200) this.metrics.recentWaitTimesSec.shift();

      events.push({
        type: 'matched',
        requestId: r.id,
        driverId: driver.id,
        pickup: r.pickup,
        dropoff: r.dropoff,
        distM: r.matchDistM,
        waitSec: Number(waitSec.toFixed(2)),
        isUser: r.isUser,
        pooled: true,
        poolId,
      });
    }

    events.push({
      type: 'pool_matched',
      poolId,
      driverId: driver.id,
      requestIds: pool.requestIds,
      stops: pool.stops,
      savedM: pool.savedM,
      soloM: pool.soloM,
      plannedM: pool.plannedM,
      detours: pool.detours,
      simulatedPartner: pool.simulatedPartner,
    });

    if (needsRoute) {
      try {
        this.onPoolMatch({
          poolId,
          driverId: driver.id,
          from: { lat: driver.lat, lng: driver.lng },
          stops: pool.stops,
        });
      } catch {
        this.setPoolRoute(poolId, null);
      }
    } else {
      this.setPoolRoute(poolId, null);
    }
    return true;
  }

  /**
   * Give a pooled trip its road geometry: one polyline through the driver's position and
   * every stop, in order. Pass `null` to fall back to straight lines between stops.
   * Releases the driver if it was holding for the route.
   */
  setPoolRoute(poolId, polyline) {
    const pool = this.pools.get(poolId);
    if (!pool) return null;
    const driver = this.drivers.get(pool.driverId);

    let legs = splitPolylineByStops(polyline, pool.stops);
    if (legs) {
      pool.polyline = polyline.map((p) => ({ lat: p.lat, lng: p.lng }));
    } else {
      legs = pool.stops.map((s) => [{ lat: s.lat, lng: s.lng }]);
      pool.polyline = [
        ...(driver ? [{ lat: driver.lat, lng: driver.lng }] : []),
        ...pool.stops.map((s) => ({ lat: s.lat, lng: s.lng })),
      ];
    }
    pool.legPaths = legs;

    if (driver && driver.poolId === poolId) {
      driver.path = legs[pool.leg] ?? [];
      driver.pathIndex = 0;
      driver.routePending = false;
      driver.routePendingTicks = 0;
    }
    return { polyline: pool.polyline, legs: legs.length };
  }

  /** A pooled driver reached its current stop: board / drop off a rider, then head to the next. */
  _arrivePoolStop(driver, events) {
    const pool = this.pools.get(driver.poolId);
    if (!pool) {
      driver.poolId = null;
      return;
    }
    const stop = pool.stops[pool.leg];
    const req = this.requests.get(stop.requestId);

    if (stop.kind === 'pickup') {
      driver.state = DRIVER_STATES.ON_TRIP; // at least one rider is on board from now on
      if (req) {
        req.state = REQUEST_STATES.PICKED_UP;
        req.pickedUpAtSec = this.simTimeSec;
        events.push({
          type: 'pickup',
          requestId: req.id,
          driverId: driver.id,
          isUser: req.isUser,
          pooled: true,
          poolId: pool.id,
        });
      }
    } else if (req) {
      req.state = REQUEST_STATES.COMPLETED;
      req.completedAtSec = this.simTimeSec;
      this.metrics.completedTrips += 1;
      this.recentTrips.push({
        id: req.id,
        driverId: driver.id,
        pickup: req.pickup,
        dropoff: req.dropoff,
        completedAtSec: req.completedAtSec,
      });
      if (this.recentTrips.length > 50) this.recentTrips.shift();
      this.requests.delete(req.id);
      events.push({
        type: 'completed',
        requestId: req.id,
        driverId: driver.id,
        isUser: req.isUser,
        pooled: true,
        poolId: pool.id,
      });
    }

    pool.leg += 1;
    if (pool.leg < pool.stops.length) {
      const next = pool.stops[pool.leg];
      driver.requestId = next.requestId;
      driver.path = pool.legPaths?.[pool.leg] ?? [{ lat: next.lat, lng: next.lng }];
      driver.pathIndex = 0;
      return;
    }

    // Pool finished: free the driver and record the savings
    this.metrics.pooledTrips += 1;
    this.metrics.poolRiders += pool.requestIds.length;
    this.metrics.poolSavedM += pool.savedM;
    events.push({ type: 'pool_completed', poolId: pool.id, driverId: driver.id, savedM: pool.savedM });
    this.pools.delete(pool.id);

    driver.state = DRIVER_STATES.IDLE;
    driver.requestId = null;
    driver.poolId = null;
    driver.path = null;
    driver.pathIndex = 0;
    driver.attrs = { ...driver.attrs, available: true, idleSeconds: 0 };
    this.activeEngine.setAttrs(driver.id, { available: true, idleSeconds: 0 });
    this.bruteEngine.setAttrs(driver.id, { available: true, idleSeconds: 0 });
  }

  /**
   * Advance the simulation by one tick (`tickMs * speed`).
   */
  step() {
    const dtSec = (this.tickMs / 1000) * this.speed;
    this.simTimeSec += dtSec;
    const events = [];
    const driverUpdates = [];

    // 1. Poisson arrivals
    const lambda = (this.requestsPerMin / 60) * dtSec;
    const arrivals = samplePoisson(lambda, this.rand);
    for (let i = 0; i < arrivals; i += 1) {
      const req = this.createRequest();
      events.push({
        type: 'request_created',
        requestId: req.id,
        pickup: req.pickup,
        dropoff: req.dropoff,
      });
    }

    // 2a. Pair compatible ride-pool requests (H3 pre-filter + stop-order planner)
    this._processPooling(events);

    // 2b. Match WAITING requests or cancel after waitTimeoutSec
    for (const req of this.requests.values()) {
      if (req.state !== REQUEST_STATES.WAITING) continue;
      if (req.pool && !req.poolFallback) continue; // still searching for a co-rider
      const matched = this._tryMatchRequest(req, events);
      if (!matched && this.simTimeSec - req.createdAtSec >= this.waitTimeoutSec) {
        req.state = REQUEST_STATES.CANCELLED;
        this.metrics.cancellations += 1;
        events.push({ type: 'cancelled', requestId: req.id, pickup: req.pickup });
        this.requests.delete(req.id);
      }
    }

    // 3. Move drivers
    const speedMps = (this.city.avgSpeedKmh * 1000) / 3600;
    const travelBudgetM = speedMps * dtSec;
    const wanderDeg = 0.00018 * Math.min(this.speed, 5);

    for (const driver of this.drivers.values()) {
      if (driver.state === DRIVER_STATES.IDLE) {
        driver.attrs.idleSeconds += dtSec;
        // Wander only a subset (~15%) of idle drivers per tick to keep updates compact
        if (this.rand() < 0.15) {
          const nextLat = Math.min(
            this.city.bbox.maxLat,
            Math.max(this.city.bbox.minLat, driver.lat + (this.rand() * 2 - 1) * wanderDeg)
          );
          const nextLng = Math.min(
            this.city.bbox.maxLng,
            Math.max(this.city.bbox.minLng, driver.lng + (this.rand() * 2 - 1) * wanderDeg)
          );
          driver.lat = nextLat;
          driver.lng = nextLng;
          this.activeEngine.move(driver.id, nextLat, nextLng);
          this.bruteEngine.move(driver.id, nextLat, nextLng);
          driverUpdates.push({ id: driver.id, lat: nextLat, lng: nextLng, state: driver.state });
        }
        continue;
      }

      if (driver.routePending) {
        driver.routePendingTicks = (driver.routePendingTicks ?? 0) + 1;
        if (driver.routePendingTicks <= ROUTE_PENDING_MAX_TICKS) continue;
        if (driver.poolId) {
          this.setPoolRoute(driver.poolId, null); // straight-line legs
        } else {
          const pendingReq = this.requests.get(driver.requestId);
          driver.path = pendingReq ? [pendingReq.pickup] : [];
        }
        driver.routePending = false;
      }

      if (!driver.path || driver.path.length === 0) continue;
      const moved = advanceAlongPath(
        driver.lat,
        driver.lng,
        driver.path,
        driver.pathIndex,
        travelBudgetM
      );
      driver.lat = moved.lat;
      driver.lng = moved.lng;
      driver.pathIndex = moved.pathIndex;
      this.activeEngine.move(driver.id, moved.lat, moved.lng);
      this.bruteEngine.move(driver.id, moved.lat, moved.lng);
      driverUpdates.push({ id: driver.id, lat: moved.lat, lng: moved.lng, state: driver.state });

      if (moved.arrived && driver.poolId) {
        this._arrivePoolStop(driver, events);
        continue;
      }

      if (moved.arrived) {
        const req = this.requests.get(driver.requestId);
        if (driver.state === DRIVER_STATES.TO_PICKUP) {
          driver.state = DRIVER_STATES.ON_TRIP;
          driver.path = req?.tripPath ?? (req ? [req.dropoff] : []);
          driver.pathIndex = 0;
          if (req) {
            req.state = REQUEST_STATES.PICKED_UP;
            req.pickedUpAtSec = this.simTimeSec;
            events.push({
              type: 'pickup',
              requestId: req.id,
              driverId: driver.id,
              isUser: req.isUser,
            });
          }
        } else if (driver.state === DRIVER_STATES.ON_TRIP) {
          driver.state = DRIVER_STATES.IDLE;
          driver.requestId = null;
          driver.path = null;
          driver.pathIndex = 0;
          driver.attrs = { ...driver.attrs, available: true, idleSeconds: 0 };
          this.activeEngine.setAttrs(driver.id, { available: true, idleSeconds: 0 });
          this.bruteEngine.setAttrs(driver.id, { available: true, idleSeconds: 0 });

          if (req) {
            req.state = REQUEST_STATES.COMPLETED;
            req.completedAtSec = this.simTimeSec;
            this.metrics.completedTrips += 1;
            this.recentTrips.push({
              id: req.id,
              driverId: driver.id,
              pickup: req.pickup,
              dropoff: req.dropoff,
              completedAtSec: req.completedAtSec,
            });
            if (this.recentTrips.length > 50) this.recentTrips.shift();
            this.requests.delete(req.id);
            events.push({
              type: 'completed',
              requestId: req.id,
              driverId: driver.id,
              isUser: req.isUser,
            });
          }
        }
      }
    }

    return {
      driverUpdates,
      events,
      metrics: this.getMetrics(),
    };
  }

  getMetrics() {
    let idle = 0;
    let toPickup = 0;
    let onTrip = 0;
    for (const d of this.drivers.values()) {
      if (d.state === DRIVER_STATES.IDLE) idle += 1;
      else if (d.state === DRIVER_STATES.TO_PICKUP) toPickup += 1;
      else if (d.state === DRIVER_STATES.ON_TRIP) onTrip += 1;
    }

    return {
      simTimeSec: Number(this.simTimeSec.toFixed(1)),
      totalRequests: this.metrics.totalRequests,
      matches: this.metrics.matches,
      cancellations: this.metrics.cancellations,
      completedTrips: this.metrics.completedTrips,
      driversByState: { IDLE: idle, TO_PICKUP: toPickup, ON_TRIP: onTrip },
      avgWaitTimeSec:
        this.metrics.matches > 0
          ? Number((this.metrics.waitTimeSumSec / this.metrics.matches).toFixed(2))
          : 0,
      recentWaitTimesSec: [...this.metrics.recentWaitTimesSec],
      activeLatencyUs: this.metrics.activeLatencyUs,
      bruteLatencyUs: this.metrics.bruteLatencyUs,
      parityChecks: this.metrics.parityChecks,
      parityMismatches: this.metrics.parityMismatches,
      pooling: {
        pooledTrips: this.metrics.pooledTrips,
        poolRiders: this.metrics.poolRiders,
        poolSavedKm: Number((this.metrics.poolSavedM / 1000).toFixed(2)),
        activePools: this.pools.size,
      },
    };
  }

  getSnapshot() {
    return {
      cityId: this.cityId,
      layout: this.layout,
      rushHour: this.rushHour,
      engineName: this.engineName,
      k: this.k,
      speed: this.speed,
      requestsPerMin: this.requestsPerMin,
      simTimeSec: this.simTimeSec,
      reqSeq: this.reqSeq,
      drivers: Array.from(this.drivers.values()),
      requests: Array.from(this.requests.values()),
      pools: Array.from(this.pools.values()),
      poolSeq: this.poolSeq,
      recentTrips: this.recentTrips,
      metrics: this.metrics,
    };
  }

  restoreSnapshot(snap) {
    if (!snap || !Array.isArray(snap.drivers)) return false;
    this.cityId = snap.cityId ?? this.cityId;
    this.city = getCity(this.cityId);
    this.layout = snap.layout ?? this.layout;
    this.rushHour = Boolean(snap.rushHour);
    this.engineName = snap.engineName ?? this.engineName;
    this.k = snap.k ?? this.k;
    this.speed = snap.speed ?? this.speed;
    this.requestsPerMin = snap.requestsPerMin ?? this.requestsPerMin;
    this.simTimeSec = snap.simTimeSec ?? 0;
    this.reqSeq = snap.reqSeq ?? 0;
    this.recentTrips = snap.recentTrips ?? [];
    if (snap.metrics) this.metrics = { ...this.metrics, ...snap.metrics };

    this.activeEngine = this._buildEngine(this.engineName, snap.drivers.length);
    const bruteMetric = this.engineName === 'square' ? 'euclidean' : 'greatCircle';
    this.bruteEngine = new BruteForce({ metric: bruteMetric, bbox: this.city.bbox });

    this.drivers.clear();
    for (const d of snap.drivers) {
      this.drivers.set(d.id, d);
      this.activeEngine.insert(d.id, d.lat, d.lng, d.attrs);
      this.bruteEngine.insert(d.id, d.lat, d.lng, d.attrs);
    }

    this.requests.clear();
    for (const r of snap.requests ?? []) {
      this.requests.set(r.id, r);
    }
    this.pools.clear();
    for (const p of snap.pools ?? []) {
      this.pools.set(p.id, p);
    }
    this.poolSeq = snap.poolSeq ?? 0;
    return true;
  }
}

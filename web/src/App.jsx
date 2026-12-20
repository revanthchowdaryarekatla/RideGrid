import { pathLengthM, remainingPath } from './geoUtils.js';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  WS_URL,
  batchMatchRiders,
  explainNearest,
  fetchCells,
  fetchFareEstimates,
  fetchDrivers,
  queryDispatch,
  queryNearest,
  restoreSimFromRedis,
  seedDrivers,
  startSimulation,
  stopSimulation,
  submitRiderRequest,
  triggerSurge,
  updateSimConfig,
} from './api.js';
import BenchmarkPage from './components/BenchmarkPage.jsx';
import LiveMetricsCharts from './components/LiveMetricsCharts.jsx';
import MapView from './components/MapView.jsx';

function formatDist(dist, unit, displayUnit = 'mi') {
  const metres = unit === 'km' ? dist * 1000 : dist;
  if (displayUnit === 'mi') {
    const miles = metres / 1609.344;
    return miles < 0.2 ? `${Math.round(metres * 3.28084)} ft` : `${miles.toFixed(2)} mi`;
  }
  return metres < 1000 ? `${Math.round(metres)} m` : `${(metres / 1000).toFixed(2)} km`;
}

// How often driver points move; nearest-driver results are recalculated after each move
const UPDATE_MS = 3000;

// Vehicle filter for the Ops map (empty key = any vehicle type)
const VEHICLE_FILTERS = [
  { key: '', label: 'Any', emoji: '🚗' },
  { key: 'bike', label: 'Bike', emoji: '🏍️' },
  { key: 'auto', label: 'Auto', emoji: '🛺' },
  { key: 'cab', label: 'Cab', emoji: '🚕' },
];
const VEHICLE_EMOJI = { bike: '🏍️', auto: '🛺', cab: '🚕' };

function initialTheme() {
  try {
    return localStorage.getItem('theme') === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export default function App() {
  const [theme, setTheme] = useState(initialTheme);
  const [moveSeq, setMoveSeq] = useState(0);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('theme', theme);
    } catch {
      // storage unavailable: theme lasts for this visit only
    }
  }, [theme]);
  const [tab, setTab] = useState('map'); // 'map' | 'metrics' | 'bench'
  const [mode, setMode] = useState('ops'); // 'ops' | 'rider'

  const [cityId, setCityId] = useState('nyc');
  const [cityConfig, setCityConfig] = useState({
    id: 'nyc',
    name: 'New York City',
    center: [40.7306, -73.9866],
    zoom: 12,
    distanceUnit: 'mi',
    avgSpeedKmh: 19,
    hotspots: [],
  });

  const [drivers, setDrivers] = useState([]);
  const vehicleCounts = useMemo(() => {
    const counts = { bike: 0, auto: 0, cab: 0 };
    for (const d of drivers) {
      const t = d.attrs?.type;
      if (t in counts) counts[t] += 1;
    }
    return counts;
  }, [drivers]);
  const [activeRequests, setActiveRequests] = useState([]);
  const [cells, setCells] = useState([]);
  const [driverCount, setDriverCount] = useState(1000);
  const [layout, setLayout] = useState('uniform');
  const [rushHour, setRushHour] = useState(false);
  const [engine, setEngine] = useState('h3');
  const [k, setK] = useState(5);
  const [speed, setSpeed] = useState(5);
  const [requestRate, setRequestRate] = useState(120);
  const [vehicleType, setVehicleType] = useState('');
  const [onlyAvailable, setOnlyAvailable] = useState(false);
  const [useDispatchScore, setUseDispatchScore] = useState(false);
  const [maxRadiusM, setMaxRadiusM] = useState(5000);

  // Manual vs Auto tuning
  const [autoParam, setAutoParam] = useState(true);
  const [h3Res, setH3Res] = useState(8);
  const [cellSizeKm, setCellSizeKm] = useState(1.0);
  const [autoParamsInfo, setAutoParamsInfo] = useState({ cellSizeKm: 1.0, h3Res: 8 });

  // Map overlay toggles
  const [showCells, setShowCells] = useState(true);
  const [heatmapMode, setHeatmapMode] = useState(true);
  const [showDemand, setShowDemand] = useState(true);
  const [showHotspots, setShowHotspots] = useState(true);

  // Ops query / explainer / batch state
  const [queryPoint, setQueryPoint] = useState(null);
  const [matchResult, setMatchResult] = useState(null);
  const [explainData, setExplainData] = useState(null);
  const [explainStep, setExplainStep] = useState(0);
  const [explainPlaying, setExplainPlaying] = useState(false);
  const [batchResult, setBatchResult] = useState(null);

  // Simulation + live 60s metrics state
  const [simRunning, setSimRunning] = useState(false);
  const [metricsHistory, setMetricsHistory] = useState([]);
  const [latestMetrics, setLatestMetrics] = useState(null);
  const [hasRedisSnapshot, setHasRedisSnapshot] = useState(false);

  // Rider Mode state
  const [riderDraft, setRiderDraft] = useState(null); // { pickup, dropoff }
  const [riderRide, setRiderRide] = useState(null); // { requestId, status, driver, distM, routeSource, polyline }
  const [pickupRoutes, setPickupRoutes] = useState({}); // requestId -> road polyline (driver -> pickup)
  const [rideOptions, setRideOptions] = useState(null); // fare + ETA per vehicle type
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [selectedVehicle, setSelectedVehicle] = useState('cab');
  const [poolOn, setPoolOn] = useState(false);
  const [poolRoutes, setPoolRoutes] = useState({}); // poolId -> { polyline, stops, requestIds }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const refreshMapData = useCallback(
    async (activeEngine = engine) => {
      const overlayEngine = activeEngine === 'brute' || activeEngine === 'redis' ? 'h3' : activeEngine;
      const [drvRes, cellRes] = await Promise.all([fetchDrivers(), fetchCells(overlayEngine)]);
      setDrivers(drvRes.drivers);
      setDriverCount(drvRes.n);
      setLayout(drvRes.layout);
      if (drvRes.city) setCityId(drvRes.city);
      if (drvRes.cityConfig) setCityConfig(drvRes.cityConfig);
      setAutoParamsInfo(drvRes.params);
      if (autoParam) {
        setH3Res(drvRes.params.h3Res);
        setCellSizeKm(drvRes.params.cellSizeKm);
      }
      setCells(cellRes.cells);
    },
    [engine, autoParam]
  );

  useEffect(() => {
    refreshMapData().catch((err) => setError(err.message));
  }, []);

  // WebSocket listener for snapshot, driver_updates, events, and 1s metrics
  useEffect(() => {
    const ws = new WebSocket(WS_URL);
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'snapshot') {
          if (msg.city) setCityId(msg.city);
          if (msg.cityConfig) setCityConfig(msg.cityConfig);
          if (Array.isArray(msg.drivers)) {
            setDrivers(msg.drivers);
            setDriverCount(msg.drivers.length);
          }
          if (Array.isArray(msg.requests)) setActiveRequests(msg.requests);
          if (msg.simRunning !== undefined) setSimRunning(Boolean(msg.simRunning));
          if (msg.hasRedisSnapshot !== undefined) setHasRedisSnapshot(Boolean(msg.hasRedisSnapshot));
          if (msg.metrics) setLatestMetrics(msg.metrics);
        } else if (msg.type === 'driver_updates') {
          const patch = new Map(msg.updates.map((u) => [u.id, u]));
          setDrivers((prev) =>
            prev.map((d) => {
              const u = patch.get(d.id);
              return u ? { ...d, lat: u.lat, lng: u.lng, state: u.state } : d;
            })
          );
          setMoveSeq((n) => n + 1);
        } else if (msg.type === 'events') {
          setActiveRequests((prev) => {
            const map = new Map(prev.map((r) => [r.id, r]));
            for (const ev of msg.events) {
              if (ev.type === 'request_created') {
                map.set(ev.requestId, {
                  id: ev.requestId,
                  pickup: ev.pickup,
                  dropoff: ev.dropoff,
                  state: 'WAITING',
                });
              } else if (ev.type === 'matched') {
                const cur = map.get(ev.requestId) ?? { id: ev.requestId, pickup: ev.pickup };
                map.set(ev.requestId, {
                  ...cur,
                  state: 'MATCHED',
                  driverId: ev.driverId,
                  distM: ev.distM,
                  isUser: ev.isUser,
                });
              } else if (ev.type === 'pickup') {
                const cur = map.get(ev.requestId);
                if (cur) map.set(ev.requestId, { ...cur, state: 'PICKED_UP' });
              } else if (ev.type === 'completed' || ev.type === 'cancelled') {
                map.delete(ev.requestId);
              }
            }
            return Array.from(map.values());
          });

          // Update Rider Mode status if user's ride progressed
          for (const ev of msg.events) {
            if (ev.type === 'pickup_route' && Array.isArray(ev.polyline)) {
              setPickupRoutes((prev) => ({ ...prev, [ev.requestId]: ev.polyline }));
            }
            if (ev.type === 'pool_route' && Array.isArray(ev.polyline)) {
              setPoolRoutes((prev) => ({
                ...prev,
                [ev.poolId]: { polyline: ev.polyline, stops: ev.stops ?? [], requestIds: ev.requestIds ?? [] },
              }));
            }
            setRiderRide((cur) => {
              if (ev.type === 'pool_matched') {
                if (!cur || !ev.requestIds?.includes(cur.requestId)) return cur;
                return {
                  ...cur,
                  poolId: ev.poolId,
                  poolInfo: {
                    savedM: ev.savedM,
                    soloM: ev.soloM,
                    plannedM: ev.plannedM,
                    simulatedPartner: ev.simulatedPartner,
                    stops: ev.stops ?? [],
                  },
                };
              }
              if (!cur || cur.requestId !== ev.requestId) return cur;
              if (ev.type === 'pool_fallback') return { ...cur, poolFallback: true };
              if (ev.type === 'matched') {
                return {
                  ...cur,
                  status: 'TO_PICKUP',
                  driverId: ev.driverId,
                  distM: ev.distM,
                  poolId: ev.poolId ?? cur.poolId,
                };
              }
              if (ev.type === 'pickup') return { ...cur, status: 'ON_TRIP' };
              if (ev.type === 'completed') return { ...cur, status: 'COMPLETED' };
              if (ev.type === 'cancelled') return { ...cur, status: 'CANCELLED' };
              return cur;
            });
          }
        } else if (msg.type === 'metrics') {
          setLatestMetrics(msg);
          setSimRunning(Boolean(msg.simRunning));
          setMetricsHistory((prev) => [...prev.slice(-59), msg]);
        } else if (msg.type === 'sim_status') {
          setSimRunning(Boolean(msg.running));
        }
      } catch {
        // ignore malformed WS frames
      }
    };
    return () => ws.close();
  }, []);

  useEffect(() => {
    const overlayEngine = engine === 'brute' || engine === 'redis' ? 'h3' : engine;
    fetchCells(overlayEngine)
      .then((res) => setCells(res.cells))
      .catch(() => {});
  }, [engine, cityId]);

  useEffect(() => {
    if (!explainPlaying || !explainData?.steps?.length) return;
    if (explainStep >= explainData.steps.length - 1) {
      setExplainPlaying(false);
      return;
    }
    const timer = setTimeout(() => {
      setExplainStep((s) => Math.min(s + 1, explainData.steps.length - 1));
    }, 650);
    return () => clearTimeout(timer);
  }, [explainPlaying, explainStep, explainData]);

  const runQuery = useCallback(
    async (lat, lng, overrides = {}) => {
      const activeEngine = overrides.engine ?? engine;
      const activeK = overrides.k ?? k;
      const activeType = overrides.type ?? vehicleType;
      const activeAvail = overrides.onlyAvailable ?? onlyAvailable;
      const activeScore = overrides.useDispatchScore ?? useDispatchScore;
      const activeRadius = overrides.maxRadiusM ?? maxRadiusM;
      const isAuto = overrides.autoParam ?? autoParam;
      const activeRes = overrides.h3Res ?? h3Res;
      const activeCell = overrides.cellSizeKm ?? cellSizeKm;

      setQueryPoint({ lat, lng });
      setBatchResult(null);
      setError(null);
      try {
        const res = activeScore
          ? await queryDispatch({
              lat,
              lng,
              k: activeK,
              engine: activeEngine === 'redis' ? 'h3' : activeEngine,
              type: activeType || undefined,
              available: activeAvail,
              maxRadiusM: activeRadius,
              res: !isAuto && activeEngine === 'h3' ? activeRes : undefined,
              cellSize: !isAuto && activeEngine === 'square' ? activeCell : undefined,
            })
          : await queryNearest({
              lat,
              lng,
              k: activeK,
              engine: activeEngine,
              type: activeType || undefined,
              available: activeAvail ? true : undefined,
              res: !isAuto && activeEngine === 'h3' ? activeRes : undefined,
              cellSize: !isAuto && activeEngine === 'square' ? activeCell : undefined,
            });
        setMatchResult(res);
        if (res.params) setAutoParamsInfo(res.params);
        if (!overrides.keepExplain) {
          setExplainData(null);
          setExplainPlaying(false);
        }
      } catch (err) {
        setError(err.message);
      }
    },
    [engine, k, vehicleType, onlyAvailable, useDispatchScore, maxRadiusM, autoParam, h3Res, cellSizeKm]
  );

  // Recalculate everything on screen each time the driver points move
  useEffect(() => {
    if (!moveSeq) return;
    const overlayEngine = engine === 'brute' || engine === 'redis' ? 'h3' : engine;
    fetchCells(overlayEngine)
      .then((res) => setCells(res.cells))
      .catch(() => {});

    if (batchResult) {
      const riders = batchResult.assignments.map((a) => ({
        id: a.riderId,
        lat: a.riderLat,
        lng: a.riderLng,
      }));
      batchMatchRiders({ riders, engine: engine === 'redis' ? 'h3' : engine })
        .then(setBatchResult)
        .catch((err) => setError(err.message));
    } else if (queryPoint) {
      runQuery(queryPoint.lat, queryPoint.lng, { keepExplain: true });
      if (explainData) {
        explainNearest({ ...queryPoint, k, engine, type: vehicleType || undefined })
          .then((res) => {
            setExplainData(res);
            setExplainStep((s) => Math.min(s, res.steps.length - 1));
          })
          .catch((err) => setError(err.message));
      }
    }
  }, [moveSeq]);

  async function handleMapClick(lat, lng) {
    if (mode === 'ops') {
      runQuery(lat, lng);
      return;
    }

    // Rider mode: tap pickup, then tap drop-off, then choose a ride (vehicle + optional pool)
    if (!riderDraft?.pickup || (riderDraft.pickup && riderDraft.dropoff)) {
      setRiderDraft({ pickup: { lat, lng }, dropoff: null });
      setRiderRide(null);
      setRideOptions(null);
      return;
    }

    if (riderDraft.pickup && !riderDraft.dropoff) {
      prepareRide({ pickup: riderDraft.pickup, dropoff: { lat, lng } });
    }
  }

  // Load fares + ETAs for bike / auto / cab so the rider can choose
  async function prepareRide(draft) {
    setRiderDraft(draft);
    setRiderRide(null);
    setRideOptions(null);
    setOptionsLoading(true);
    setError(null);
    try {
      const est = await fetchFareEstimates(draft);
      setRideOptions(est);
      const current = est.options.find((o) => o.type === selectedVehicle);
      if (!current?.available) {
        const firstAvailable = est.options.find((o) => o.available);
        if (firstAvailable) setSelectedVehicle(firstAvailable.type);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setOptionsLoading(false);
    }
  }

  // Send the ride request with the chosen vehicle type and pool option
  async function requestRide() {
    if (!riderDraft?.pickup || !riderDraft?.dropoff) return;
    const option = rideOptions?.options.find((o) => o.type === selectedVehicle);
    const wantsPool = poolOn && Boolean(option?.poolAllowed);
    setRiderRide({ status: 'FINDING', vehicleType: selectedVehicle, pool: wantsPool });
    try {
      if (!simRunning) {
        await startSimulation({ tickMs: UPDATE_MS });
        setSimRunning(true);
      }
      const res = await submitRiderRequest({
        pickup: riderDraft.pickup,
        dropoff: riderDraft.dropoff,
        vehicleType: selectedVehicle,
        pool: wantsPool,
      });
      const req = res.request;
      if (res.pickupPolyline) {
        setPickupRoutes((prev) => ({ ...prev, [req.id]: res.pickupPolyline }));
      }
      setRiderRide((cur) => ({
        ...cur,
        requestId: req.id,
        status:
          req.state === 'COMPLETED'
            ? 'COMPLETED'
            : req.state === 'PICKED_UP'
            ? 'ON_TRIP'
            : req.state === 'MATCHED'
            ? 'TO_PICKUP'
            : 'FINDING',
        driverId: req.driverId,
        distM: req.matchDistM,
        routeSource: res.routeSource,
        polyline: res.polyline,
        vehicleType: selectedVehicle,
        pool: wantsPool,
        fare: res.fare,
        poolId: req.poolId ?? null,
      }));
    } catch (err) {
      setError(err.message);
      setRiderRide(null);
    }
  }

  async function applyConfig(patch) {
    setBusy(true);
    setError(null);
    try {
      await updateSimConfig(patch);
      await refreshMapData(patch.engine ?? engine);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleSimulation() {
    try {
      if (simRunning) {
        await stopSimulation();
        setSimRunning(false);
      } else {
        await startSimulation({ tickMs: UPDATE_MS });
        setSimRunning(true);
      }
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleBatchDemo() {
    const center = queryPoint ?? { lat: cityConfig.center[0], lng: cityConfig.center[1] };
    const riders = [
      { id: 'Rider-A', lat: center.lat + 0.002, lng: center.lng - 0.002 },
      { id: 'Rider-B', lat: center.lat - 0.001, lng: center.lng + 0.003 },
      { id: 'Rider-C', lat: center.lat + 0.004, lng: center.lng + 0.001 },
    ];
    try {
      const res = await batchMatchRiders({
        riders,
        engine: engine === 'redis' ? 'h3' : engine,
      });
      setBatchResult(res);
      setMatchResult(null);
      setExplainData(null);
    } catch (err) {
      setError(err.message);
    }
  }

  const matchedDriverObj = riderRide?.driverId
    ? drivers.find((d) => d.id === riderRide.driverId)
    : null;

  // Live remaining distance & ETA countdown based on driver's current coordinates
  let liveRemainingM = riderRide?.distM ?? null;
  const targetPt =
    riderRide?.status === 'ON_TRIP' ? riderDraft?.dropoff : riderDraft?.pickup;
  if (matchedDriverObj && targetPt) {
    const dLat = ((targetPt.lat - matchedDriverObj.lat) * Math.PI) / 180;
    const dLng = ((targetPt.lng - matchedDriverObj.lng) * Math.PI) / 180;
    const lat1 = (matchedDriverObj.lat * Math.PI) / 180;
    const lat2 = (targetPt.lat * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    liveRemainingM = 6371007.18 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }
  const riderPickupRoute = riderRide?.requestId ? pickupRoutes[riderRide.requestId] : null;
  if (riderRide?.status === 'TO_PICKUP' && matchedDriverObj && riderPickupRoute?.length >= 2) {
    // Use remaining road distance (not straight-line) while the driver approaches the pickup
    liveRemainingM = pathLengthM(remainingPath(riderPickupRoute, matchedDriverObj));
  }
  const etaSeconds =
    liveRemainingM != null
      ? Math.max(1, Math.round(liveRemainingM / (((cityConfig.avgSpeedKmh || 19) * 1000) / 3600)))
      : null;
  const etaLabel =
    etaSeconds != null
      ? etaSeconds < 60
        ? `${etaSeconds}s`
        : `${Math.ceil(etaSeconds / 60)} min`
      : '—';

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <h1>RideGrid</h1>
          <span>
            {cityConfig.name} · {driverCount.toLocaleString()} drivers
          </span>
        </div>

        <div className="nav-tabs">
          <button
            className={`tab-btn ${mode === 'ops' && tab === 'map' ? 'active' : ''}`}
            onClick={() => {
              setMode('ops');
              setTab('map');
              setRiderDraft(null);
            }}
          >
            Ops Map
          </button>
          <button
            className={`tab-btn ${mode === 'rider' && tab === 'map' ? 'active' : ''}`}
            onClick={() => {
              setMode('rider');
              setTab('map');
              setQueryPoint(null);
              setMatchResult(null);
              setRiderDraft({ pickup: null, dropoff: null });
            }}
          >
            Rider View
          </button>
          <button
            className={`tab-btn ${tab === 'metrics' ? 'active' : ''}`}
            onClick={() => setTab('metrics')}
          >
            Live Graphs
          </button>
          <button
            className={`tab-btn ${tab === 'bench' ? 'active' : ''}`}
            onClick={() => setTab('bench')}
          >
            Benchmarks
          </button>
          <button className="tab-btn" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
            {theme === 'dark' ? '☀️ Light mode' : '🌙 Dark mode'}
          </button>
        </div>
      </header>

      {tab === 'bench' ? (
        <BenchmarkPage />
      ) : tab === 'metrics' ? (
        <div className="bench-page">
          <LiveMetricsCharts history={metricsHistory} latestMetrics={latestMetrics} />
        </div>
      ) : (
        <div className="main-layout">
          <aside className="sidebar">
            {hasRedisSnapshot && (
              <div className="card" style={{ borderColor: '#f59e0b' }}>
                <div className="control-label">
                  <span>Saved state found in Redis</span>
                  <button
                    className="small-btn"
                    onClick={async () => {
                      await restoreSimFromRedis();
                      setHasRedisSnapshot(false);
                      await refreshMapData();
                    }}
                  >
                    Restore
                  </button>
                </div>
              </div>
            )}

            {mode === 'rider' ? (
              <div className="card">
                <h2>Rider Mode ({cityConfig.name})</h2>
                <p style={{ fontSize: '0.8rem', color: '#93a3c8', marginTop: 0 }}>
                  Tap a pickup point, then a drop-off point. Pick Bike, Auto or Cab — or share the ride
                  (Pool) with a co-rider heading your way. Uses OSRM road routing.
                </p>
                {!riderRide && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {!riderDraft?.dropoff && (
                      <div className="agree-badge ok">
                        {riderDraft?.pickup ? 'Now tap drop-off on map' : 'Tap pickup on map'}
                      </div>
                    )}
                    {!riderDraft?.dropoff && (
                      <button
                        className="small-btn"
                        onClick={() => {
                          const p = cityConfig.hotspots?.[0] ?? { lat: 40.758, lng: -73.9855 };
                          const d = cityConfig.hotspots?.[1] ?? { lat: 40.7075, lng: -74.0113 };
                          prepareRide({
                            pickup: { lat: p.lat, lng: p.lng },
                            dropoff: { lat: d.lat, lng: d.lng },
                          });
                        }}
                      >
                        Quick Demo Route (Hotspot 1 → Hotspot 2)
                      </button>
                    )}

                    {riderDraft?.dropoff && (
                      <>
                        <div style={{ fontSize: '0.8rem', color: '#93a3c8' }}>
                          {optionsLoading || !rideOptions
                            ? 'Getting fares…'
                            : `Trip ≈ ${formatDist(rideOptions.distanceM, 'm', cityConfig.distanceUnit)} · about ${Math.max(
                                1,
                                Math.round(rideOptions.durationSec / 60)
                              )} min`}
                        </div>

                        {rideOptions?.options.map((o) => {
                          const selected = selectedVehicle === o.type;
                          const showPool = poolOn && o.poolAllowed && o.poolFare;
                          return (
                            <button
                              key={o.type}
                              disabled={!o.available}
                              onClick={() => {
                                setSelectedVehicle(o.type);
                                if (!o.poolAllowed) setPoolOn(false);
                              }}
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: 8,
                                padding: '8px 10px',
                                borderRadius: 8,
                                border: selected ? '1px solid #38bdf8' : '1px solid #2a3a5e',
                                background: selected ? 'rgba(56,189,248,0.15)' : 'transparent',
                                color: 'inherit',
                                cursor: o.available ? 'pointer' : 'not-allowed',
                                opacity: o.available ? 1 : 0.45,
                                fontSize: '0.85rem',
                                textAlign: 'left',
                              }}
                            >
                              <span>
                                {o.emoji} <strong>{o.label}</strong>
                                <span style={{ color: '#93a3c8' }}>
                                  {' '}· {o.seats} seat{o.seats > 1 ? 's' : ''}
                                  {o.available ? ` · ${o.etaMin} min away` : ' · no drivers nearby'}
                                </span>
                              </span>
                              <span style={{ fontWeight: 700 }}>
                                {showPool ? (
                                  <>
                                    <s style={{ color: '#93a3c8', fontWeight: 400 }}>{o.fare.display}</s>{' '}
                                    {o.poolFare.display}
                                  </>
                                ) : (
                                  o.fare.display
                                )}
                              </span>
                            </button>
                          );
                        })}

                        {(() => {
                          const opt = rideOptions?.options.find((o) => o.type === selectedVehicle);
                          const canPool = Boolean(opt?.poolAllowed);
                          return (
                            <>
                              <label
                                style={{
                                  display: 'flex',
                                  gap: 8,
                                  alignItems: 'flex-start',
                                  fontSize: '0.82rem',
                                  opacity: canPool ? 1 : 0.5,
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={poolOn && canPool}
                                  disabled={!canPool}
                                  onChange={(e) => setPoolOn(e.target.checked)}
                                />
                                <span>
                                  👥 <strong>Share ride (Pool)</strong> — about 30% cheaper, shared with one
                                  co-rider heading your way.
                                  {!canPool && ' Not available for bikes.'}
                                </span>
                              </label>
                              <button
                                className="primary-btn"
                                disabled={!opt?.available}
                                onClick={requestRide}
                              >
                                {opt
                                  ? `Request ${opt.label}${poolOn && canPool ? ' Pool' : ''}`
                                  : 'Request ride'}
                              </button>
                            </>
                          );
                        })()}
                      </>
                    )}
                  </div>
                )}
                {riderRide?.status === 'FINDING' && (
                  <div className="agree-badge ok">
                    {riderRide.poolFallback
                      ? 'No co-rider found — matching you with a solo ride…'
                      : riderRide.pool
                      ? '👥 Looking for a co-rider heading your way…'
                      : 'Finding nearest driver...'}
                  </div>
                )}
                {(riderRide?.status === 'TO_PICKUP' || riderRide?.status === 'ON_TRIP') && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="agree-badge ok">
                      {riderRide.status === 'TO_PICKUP'
                        ? `${matchedDriverObj?.attrs?.type === 'bike' ? '🏍️' : matchedDriverObj?.attrs?.type === 'auto' ? '🛺' : '🚕'} Driver en route · ETA ${etaLabel}`
                        : `${matchedDriverObj?.attrs?.type === 'bike' ? '🏍️' : matchedDriverObj?.attrs?.type === 'auto' ? '🛺' : '🚕'} On trip · ETA ${etaLabel}`}
                    </div>
                    <div className="btn-group">
                      {[1, 5, 20].map((s) => (
                        <button
                          key={s}
                          className={`pill-btn ${speed === s ? 'active' : ''}`}
                          onClick={() => {
                            setSpeed(s);
                            updateSimConfig({ speed: s });
                          }}
                        >
                          {s}x speed
                        </button>
                      ))}
                    </div>
                    {riderRide.pool && riderRide.poolInfo && (
                      <div
                        style={{
                          border: '1px solid #a78bfa',
                          borderRadius: 8,
                          padding: '8px 10px',
                          fontSize: '0.82rem',
                          background: 'rgba(167,139,250,0.12)',
                        }}
                      >
                        <div style={{ fontWeight: 700, marginBottom: 4 }}>
                          👥 Sharing with {riderRide.poolInfo.simulatedPartner ? 'a simulated co-rider' : 'a co-rider'}
                        </div>
                        <div style={{ color: '#c4b5fd' }}>
                          Shared route {(riderRide.poolInfo.plannedM / 1000).toFixed(1)} km instead of{' '}
                          {(riderRide.poolInfo.soloM / 1000).toFixed(1)} km — saves{' '}
                          {(riderRide.poolInfo.savedM / 1000).toFixed(1)} km of driving.
                        </div>
                        {(poolRoutes[riderRide.poolId]?.stops ?? riderRide.poolInfo.stops).length > 0 && (
                          <ol style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                            {(poolRoutes[riderRide.poolId]?.stops ?? riderRide.poolInfo.stops).map((st, i) => (
                              <li key={`${st.requestId}-${st.kind}-${i}`}>
                                {st.kind === 'pickup' ? 'Pick up' : 'Drop off'}{' '}
                                {st.requestId === riderRide.requestId ? <strong>you</strong> : 'co-rider'}
                              </li>
                            ))}
                          </ol>
                        )}
                      </div>
                    )}
                    {riderRide.pool && !riderRide.poolInfo && riderRide.poolFallback && (
                      <div className="agree-badge mismatch">No co-rider found — riding solo at the normal fare</div>
                    )}
                    <div className="stat-grid">
                      <div className="stat-box">
                        <div className="label">Fare</div>
                        <div className="value">
                          {riderRide.fare
                            ? riderRide.poolInfo && riderRide.fare.pooled
                              ? riderRide.fare.pooled.display
                              : riderRide.fare.solo.display
                            : '—'}
                          {riderRide.poolInfo && riderRide.fare?.pooled ? ' (pool)' : ''}
                        </div>
                      </div>
                      <div className="stat-box">
                        <div className="label">Driver</div>
                        <div className="value">{riderRide.driverId}</div>
                      </div>
                      <div className="stat-box">
                        <div className="label">Vehicle / Rating</div>
                        <div className="value">
                          {matchedDriverObj?.attrs?.type ?? 'cab'} · ★
                          {matchedDriverObj?.attrs?.rating ?? 4.8}
                        </div>
                      </div>
                      <div className="stat-box">
                        <div className="label">Remaining Distance</div>
                        <div className="value">
                          {liveRemainingM != null
                            ? formatDist(liveRemainingM, 'm', cityConfig.distanceUnit)
                            : '—'}
                        </div>
                      </div>
                      <div className="stat-box">
                        <div className="label">Route Source</div>
                        <div className="value">{riderRide.routeSource ?? 'osrm'}</div>
                      </div>
                    </div>
                  </div>
                )}
                {riderRide?.status === 'COMPLETED' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="agree-badge ok">
                      Trip Completed!
                      {riderRide.fare
                        ? ` Fare ${
                            riderRide.poolInfo && riderRide.fare.pooled
                              ? riderRide.fare.pooled.display
                              : riderRide.fare.solo.display
                          }`
                        : ''}
                    </div>
                    {riderRide.poolInfo && (
                      <div style={{ fontSize: '0.82rem', color: '#c4b5fd' }}>
                        👥 Pooling saved {(riderRide.poolInfo.savedM / 1000).toFixed(1)} km of driving.
                      </div>
                    )}
                    <button
                      className="primary-btn"
                      onClick={() => {
                        setRiderDraft({ pickup: null, dropoff: null });
                        setRiderRide(null);
                        setRideOptions(null);
                      }}
                    >
                      Request Another Ride
                    </button>
                  </div>
                )}
                {riderRide?.status === 'CANCELLED' && (
                  <div className="agree-badge mismatch">No driver available nearby — Cancelled</div>
                )}
              </div>
            ) : (
              <>
                <div className="card">
                  <h2>Live Simulation Controls</h2>
                  <div className="control-row">
                    <div className="btn-group">
                      <button className="primary-btn" style={{ flex: 1 }} onClick={toggleSimulation}>
                        {simRunning ? 'Pause Sim' : 'Start Sim'}
                      </button>
                      <button
                        className="small-btn"
                        style={{ background: '#7f1d1d', borderColor: '#ef4444' }}
                        onClick={() => triggerSurge(18)}
                      >
                        Surge (Times Sq)
                      </button>
                    </div>
                  </div>

                  <div className="control-row">
                    <div className="control-label">
                      <span>Speed</span>
                      <strong>{speed}x</strong>
                    </div>
                    <div className="btn-group">
                      {[1, 5, 20].map((s) => (
                        <button
                          key={s}
                          className={`pill-btn ${speed === s ? 'active' : ''}`}
                          onClick={() => {
                            setSpeed(s);
                            updateSimConfig({ speed: s });
                          }}
                        >
                          {s}x
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="control-row">
                    <div className="control-label">
                      <span>Request Rate</span>
                      <strong>{requestRate} req/min</strong>
                    </div>
                    <input
                      type="range"
                      min="10"
                      max="600"
                      step="10"
                      value={requestRate}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setRequestRate(val);
                        updateSimConfig({ rate: val });
                      }}
                    />
                  </div>

                  <div className="control-row">
                    <div className="control-label">
                      <span>City</span>
                    </div>
                    <div className="btn-group">
                      {['nyc', 'hyderabad'].map((c) => (
                        <button
                          key={c}
                          disabled={busy}
                          className={`pill-btn ${cityId === c ? 'active' : ''}`}
                          onClick={() => {
                            setCityId(c);
                            applyConfig({ city: c });
                          }}
                        >
                          {c === 'nyc' ? 'New York' : 'Hyderabad'}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="card">
                  <h2>Dataset & Layout</h2>
                  <div className="control-row">
                    <div className="control-label">
                      <span>Drivers (n)</span>
                      <strong>{driverCount.toLocaleString()}</strong>
                    </div>
                    <div className="btn-group">
                      {[1000, 5000, 20000].map((val) => (
                        <button
                          key={val}
                          disabled={busy}
                          className={`pill-btn ${driverCount === val ? 'active' : ''}`}
                          onClick={() => applyConfig({ driverCount: val })}
                        >
                          {val / 1000}k
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="control-row">
                    <div className="btn-group">
                      {['uniform', 'clustered'].map((l) => (
                        <button
                          key={l}
                          disabled={busy}
                          className={`pill-btn ${layout === l ? 'active' : ''}`}
                          onClick={() => applyConfig({ layout: l })}
                        >
                          {l}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="control-row">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={rushHour}
                        onChange={(e) => {
                          const val = e.target.checked;
                          setRushHour(val);
                          updateSimConfig({ rushHour: val });
                        }}
                      />
                      Rush Hour (boost Midtown & FiDi)
                    </label>
                  </div>
                </div>

                <div className="card">
                  <h2>Engine & Map Overlays</h2>
                  <div className="control-row">
                    <div className="btn-group">
                      {[
                        ['brute', 'Brute'],
                        ['square', 'Square'],
                        ['h3', 'H3'],
                        ['redis', 'Redis'],
                      ].map(([key, label]) => (
                        <button
                          key={key}
                          className={`pill-btn ${engine === key ? 'active' : ''}`}
                          onClick={() => {
                            setEngine(key);
                            if (key !== 'redis') updateSimConfig({ engine: key });
                            if (queryPoint) runQuery(queryPoint.lat, queryPoint.lng, { engine: key });
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="control-row">
                    <div className="control-label">
                      <span>Vehicle type</span>
                      <strong>
                        {vehicleType
                          ? `${VEHICLE_EMOJI[vehicleType]} ${vehicleType} only`
                          : 'Any vehicle'}
                      </strong>
                    </div>
                    <div className="btn-group">
                      {VEHICLE_FILTERS.map((v) => (
                        <button
                          key={v.key || 'any'}
                          className={`pill-btn ${vehicleType === v.key ? 'active' : ''}`}
                          title={v.key ? `${vehicleCounts[v.key]} ${v.label} drivers on the map` : 'All drivers'}
                          onClick={() => {
                            setVehicleType(v.key);
                            if (queryPoint) runQuery(queryPoint.lat, queryPoint.lng, { type: v.key });
                          }}
                        >
                          {v.emoji} {v.label}
                        </button>
                      ))}
                    </div>
                    <div style={{ fontSize: '0.75rem', color: '#93a3c8', marginTop: 4 }}>
                      🏍️ {vehicleCounts.bike} · 🛺 {vehicleCounts.auto} · 🚕 {vehicleCounts.cab} drivers
                      {vehicleType ? ' — other types are dimmed on the map' : ''}
                    </div>
                  </div>

                  <div className="control-row">
                    <div className="control-label">
                      <span>Nearest k</span>
                      <strong>{k}</strong>
                    </div>
                    <input
                      type="range"
                      min="1"
                      max="20"
                      value={k}
                      onChange={(e) => {
                        const nextK = Number(e.target.value);
                        setK(nextK);
                        updateSimConfig({ k: nextK });
                        if (queryPoint) runQuery(queryPoint.lat, queryPoint.lng, { k: nextK });
                      }}
                    />
                  </div>

                  <div className="control-row">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={showCells}
                        onChange={(e) => setShowCells(e.target.checked)}
                      />
                      H3 / Square Cell Overlay
                    </label>
                    {showCells && (
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={heatmapMode}
                          onChange={(e) => setHeatmapMode(e.target.checked)}
                        />
                        Supply Heatmap
                      </label>
                    )}
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={showDemand}
                        onChange={(e) => setShowDemand(e.target.checked)}
                      />
                      Demand Layer (active requests)
                    </label>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={showHotspots}
                        onChange={(e) => setShowHotspots(e.target.checked)}
                      />
                      Hotspot Labels
                    </label>
                  </div>

                  <button className="small-btn" style={{ width: '100%' }} onClick={handleBatchDemo}>
                    Batch Match 3 Riders (No Double-Book)
                  </button>
                </div>
              </>
            )}

            {error && (
              <div className="card" style={{ borderColor: '#ef4444', color: '#fca5a5' }}>
                {error}
              </div>
            )}

            {matchResult && mode === 'ops' && (
              <div className="card">
                <h2>Match Results</h2>
                {matchResult.brute ? (
                  <div className={`agree-badge ${matchResult.brute.agree ? 'ok' : 'mismatch'}`}>
                    {matchResult.brute.agree
                      ? '✓ Agrees with BruteForce'
                      : '✕ Differs from BruteForce'}
                  </div>
                ) : null}
                <div className="stat-grid">
                  <div className="stat-box">
                    <div className="label">Engine Latency</div>
                    <div className="value">{matchResult.takenUs} us</div>
                  </div>
                  <div className="stat-box">
                    <div className="label">Points Measured</div>
                    <div className="value">
                      {matchResult.stats.pointsMeasured} / {matchResult.n}
                    </div>
                  </div>
                </div>
                <ul className="driver-list">
                  {matchResult.results.map((r, idx) => (
                    <li className="driver-item" key={r.id}>
                      <span>
                        #{idx + 1} {VEHICLE_EMOJI[r.attrs?.type] ?? ''} <strong>{r.id}</strong> ({r.attrs?.type})
                      </span>
                      <span>{formatDist(r.dist, matchResult.unit, cityConfig.distanceUnit)}</span>
                    </li>
                  ))}
                </ul>
                {engine !== 'brute' && engine !== 'redis' && (
                  <button
                    className="primary-btn"
                    style={{ width: '100%', marginTop: 8 }}
                    onClick={async () => {
                      const res = await explainNearest({
                        lat: queryPoint.lat,
                        lng: queryPoint.lng,
                        k,
                        engine,
                        type: vehicleType || undefined,
                      });
                      setExplainData(res);
                      setExplainStep(0);
                      setExplainPlaying(true);
                    }}
                  >
                    Animate Ring Expansion
                  </button>
                )}
              </div>
            )}

            {batchResult && mode === 'ops' && (
              <div className="card">
                <h2>Batch Match</h2>
                <div className="agree-badge ok">
                  {batchResult.assignments.length} distinct drivers in {batchResult.takenUs} us
                </div>
                <ul className="driver-list">
                  {batchResult.assignments.map((a) => (
                    <li className="driver-item" key={a.riderId}>
                      <span>
                        <strong>{a.riderId}</strong> → {a.driverId}
                      </span>
                      <span>{formatDist(a.distM, 'm', cityConfig.distanceUnit)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {explainData?.steps?.length > 0 && mode === 'ops' && (
              <div className="card">
                <h2>Query Explainer (Ring {explainData.steps[explainStep].ring})</h2>
                <div className="btn-group" style={{ marginBottom: 8 }}>
                  <button className="small-btn" onClick={() => setExplainPlaying((p) => !p)}>
                    {explainPlaying ? 'Pause' : 'Play'}
                  </button>
                  <button
                    className="small-btn"
                    onClick={() => {
                      setExplainPlaying(false);
                      setExplainData(null);
                    }}
                  >
                    Clear
                  </button>
                </div>
                <input
                  type="range"
                  min="0"
                  max={explainData.steps.length - 1}
                  value={explainStep}
                  onChange={(e) => {
                    setExplainPlaying(false);
                    setExplainStep(Number(e.target.value));
                  }}
                />
              </div>
            )}
          </aside>

          <MapView
            cityConfig={cityConfig}
            drivers={drivers}
            activeRequests={activeRequests}
            cells={cells}
            showCells={showCells}
            heatmapMode={heatmapMode}
            showDemand={showDemand}
            showHotspots={showHotspots}
            queryPoint={queryPoint}
            matchResult={matchResult}
            explainData={explainData}
            explainStep={explainStep}
            batchResult={batchResult}
            riderDraft={riderDraft}
            riderRide={riderRide}
            riderPolyline={riderRide?.polyline}
            riderPickupPolyline={riderPickupRoute}
            vehicleFilter={vehicleType}
            poolRoute={riderRide?.poolId ? poolRoutes[riderRide.poolId] : null}
            riderRequestId={riderRide?.requestId}
            onMapClick={handleMapClick}
          />
        </div>
      )}
    </div>
  );
}

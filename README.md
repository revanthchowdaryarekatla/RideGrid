# RideGrid — Real-Time Spatial $k$-NN Driver Matching & Dispatch Simulator

**RideGrid** is an in-memory spatial indexing engine and live New York City ride-hailing dispatch simulator. Given $n$ moving drivers and a rider's GPS query, it finds the $k$ nearest matching drivers **without scanning all $n$**, comparing **BruteForce**, **SquareGrid**, **Uber H3 (`h3-js` v4)**.
## Documentation

- **[Project Guide (`docs/PROJECT_GUIDE.md`)](docs/PROJECT_GUIDE.md)** — Complete architecture, algorithm proofs & worked examples, NYC simulation, REST/WebSocket API reference, benchmarks, testing, deployment, 26 interview Q&As, and presentation guide.
- **[Architecture Diagrams (`docs/ARCHITECTURE_DIAGRAMS.md`)](docs/ARCHITECTURE_DIAGRAMS.md)** — Slide-ready Mermaid diagrams for system architecture, request flows, and state machines.

---

## Key Capabilities

- **Four Spatial Engines (`packages/engine`):**
  - `BruteForce`: $O(n \log n)$ ground-truth baseline (`euclidean` km & `greatCircle` m).
  - `SquareGrid`: projected planar grid with ring-by-ring expansion and a strict geometric stop rule (`kthDist <= safe`).
  - `H3Grid`: Uber H3 hexagonal grid with an area-based resolution autotuner (~2.5 drivers/cell) and automatic hotspot refinement ($T = 64$).
- **NYC & Hyderabad Simulation (`packages/sim`):**
  - Defaults to **New York City** (`lat 40.60–40.88`, `lng -74.03–-73.77`, 8 weighted hotspots, 19 km/h avg speed, miles UI) with polygon land-mask rejection for the Hudson River, East River, and NY Harbor.
  - Full driver (`IDLE` $\to$ `TO_PICKUP` $\to$ `ON_TRIP`) and request (`WAITING` $\to$ `MATCHED` $\to$ `PICKED_UP` $\to$ `COMPLETED` / `CANCELLED`) state machines, Poisson arrivals, and 1-in-10 `BruteForce` parity auditing.
- **Interactive Ops & Rider UI (`web/`):**
  - **Ops Map:** Canvas-accelerated Leaflet map (`L.canvas`) with `requestAnimationFrame` driver interpolation, H3/Square supply & demand heatmaps, hotspot labels, **Query Explainer** (animated ring expansion + $k$-th radius vs. safe boundary), **Dispatch Scoring**, **Batch Matching** (no double-booking), and **Times Square Surge**.
  - **Rider View:** Tap pickup & drop-off in NYC (or use **Quick Demo Ride**) to fetch an OSRM road route, track the matched vehicle (`🏍️` / `🛺` / `🚕`) with a live ETA countdown, and view trip completion.
  - **Live 60s Graphs & Benchmarks:** Real-time Chart.js charts (Active vs. BruteForce latency, drivers by state, matched/cancelled counts, wait-time histogram) and an interactive benchmark runner.

---

## Architecture

The **matching hot path (`SquareGrid` / `H3Grid` `knn`) stays 100% in-process** and never calls Redis.

```mermaid
flowchart LR
  UI["React + Vite + Leaflet + Chart.js (web/)"] <-->|REST + WS /stream| API["Express + TripSimulation (server/)"]
  API -->|In-process hot path| Grid["SquareGrid / H3Grid (packages/engine)"]
  API -->|1. OSRM Route Cache 24h TTL| Redis[("Optional Redis (ioredis)")]
  API -->|2. Batched Snapshot Persistence| Redis
  API -->|3. Pub/Sub WS Fan-out| Redis
  API -->|4. Benchmark Comparison| RedisGeo["RedisGeoEngine (GEOADD/GEOSEARCH)"]
  API -->|User trip polyline| OSRM["OSRM Routing API"]
```

---

## Algorithm & Complexity

### Why Strict Ring Expansion (`kthDist <= safe`)?
Finding $k$ drivers in ring `0` is **not** enough to stop—if a rider stands near a cell edge, an unseen driver across the boundary can still be closer. Expanding ring by ring until the $k$-th candidate distance $\le \text{safe}(r)$ guarantees **0 mismatches** against `BruteForce` across 5,000+ randomized fuzz trials.

| Operation | BruteForce | SquareGrid | H3Grid |
| :--- | :--- | :--- | :--- |
| `insert` / `remove` / `move` / `setAttrs` | $O(1)$ avg | $O(1)$ avg | $O(1)$ avg |
| `knn` (uniform density) | $O(n \log n)$ | $O(m \log m)$ ($m \ll n$, ~$O(1)$ for fixed $k$) | $O(m \log m)$ ($m \ll n$) |
| Space | $O(n)$ | $O(n + \text{populated cells})$ | $O(n + \text{populated cells})$ |

---

## Benchmark Results (NYC, $n = 1{,}000 / 5{,}000 / 20{,}000$, $k = 5$, 200 queries)

Measured via `npm run bench` (exact parity verified against `BruteForce` before timing):

| Drivers ($n$) | BruteForce Mean (us) | SquareGrid Mean (us) | Square Speedup | H3Grid Mean (us) | H3 Speedup | Avg Pts Measured (Sq / H3) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1,000 | 181.93 | 4.73 | **37.10x** (97.30% ↓) | 33.01 | **5.51x** (81.86% ↓) | 27.40 / 43.95 |
| 5,000 | 1,065.88 | 4.99 | **207.13x** (99.52% ↓) | 28.24 | **37.74x** (97.35% ↓) | 29.11 / 39.40 |
| 20,000 | 5,411.72 | 15.23 | **365.31x** (99.73% ↓) | 43.72 | **123.78x** (99.19% ↓) | 29.08 / 87.97 |

- **Update Throughput ($n = 20{,}000 \times 5$ steps):** SquareGrid `11,189,385 moves/sec` | H3Grid `1,282,973 moves/sec`.

---

## Project Layout

```text
ridegrid/
├── packages/
│   ├── engine/   # BruteForce, SquareGrid, H3Grid, RedisGeoEngine, dispatch & batchMatch
│   ├── sim/      # NYC & Hyderabad city configs, land mask, TripSimulation
│   └── bench/    # Benchmark runner, sweeps, move throughput, CSV/JSON output
├── server/       # Express REST API, WebSocket /stream, OSRM cache, optional Redis
├── web/          # React + Vite + Leaflet + Chart.js Ops & Rider UI
├── docs/         # benchmark.json, benchmark.csv, DEMO.md
└── render.yaml   # Free-tier Render deployment blueprint
```

---

## Quick Start (No Docker Required)

```bash
# 1. Install workspace dependencies
npm install

# 2. Run unit, fuzz, and API tests
npm test

# 3. Run CLI demo and NYC benchmarks
node packages/engine/demo.js
npm run bench

# 4. Start API server (:3001) and Web UI (:5173)
npm start --workspace=@ridegrid/server
npm run dev --workspace=@ridegrid/web
```

### Environment Variables & Deployment
- **Server (`server/.env.example`):** `PORT=3001`, `REDIS_URL` *(optional)*, `OSRM_BASE_URL=https://router.project-osrm.org`, `SEED_FILE=./data/seed-drivers.json`
- **Web (`web/.env.example`):** `VITE_API_URL=http://localhost:3001`, `VITE_WS_URL=ws://localhost:3001/stream`, `VITE_TILE_URL=https://tile.openstreetmap.org/{z}/{x}/{y}.png`

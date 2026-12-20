# RideGrid – Real-Time Spatial k-NN Driver Matching & Dispatch Simulator

RideGrid is a real-time spatial indexing and ride-hailing dispatch simulation platform designed to efficiently identify the nearest available drivers to a rider's location.

The project explores and compares different spatial indexing techniques, including **BruteForce, SquareGrid, and Uber H3**, to demonstrate how spatial data structures can significantly improve nearest-neighbor search performance.

It combines custom spatial indexing algorithms, real-time driver simulation, intelligent dispatching, interactive maps, live performance monitoring, and benchmarking in a single full-stack application.

## 🚀 Live Demo

| Component | Link |
|---|---|
| **Live Application** | https://h3-spatialindex-engine-team-1.onrender.com |
| **Backend API** | https://ridegrid-api-ljh6.onrender.com |
| **GitHub Repository** | https://github.com/revanthchowdaryarekatla/RideGrid |

## 📌 Project Overview

In a ride-hailing application, when a rider requests a vehicle, the system must identify the nearest available drivers based on their geographical coordinates.

A traditional approach checks every driver individually, which becomes expensive as the number of drivers increases.

RideGrid addresses this problem using spatial indexing techniques that organize geographical locations into cells. Instead of searching every driver, the system examines nearby cells and progressively expands its search until it can safely determine the nearest candidates.

The project demonstrates the performance and trade-offs of different spatial indexing approaches under both uniform and clustered driver distributions.

## ✨ Key Features

### 1. Multiple Spatial Indexing Engines
- **BruteForce:** Baseline nearest-neighbor search that examines all drivers.
- **SquareGrid:** Custom grid-based spatial indexing with ring-by-ring expansion.
- **H3Grid:** Hexagonal hierarchical spatial indexing using Uber's H3 library.
- **RedisGeoEngine:** Redis-based geographical search implementation for comparison.

### 2. Real-Time Driver Simulation
- Simulates thousands of moving drivers.
- Supports different vehicle types such as bikes, autos, and cabs.
- Models driver and rider trip states, including idle, approaching pickup, on-trip, completed, and cancelled.
- Generates ride requests dynamically using Poisson arrivals.
- Supports uniform and clustered driver distributions.
- Simulates driver movement, pickup, trips, and completion.
- Supports New York City and Hyderabad configurations.

### 3. Interactive Operations Dashboard
- Live geographical driver map.
- Driver availability and movement visualization.
- H3 and SquareGrid supply and demand heatmaps.
- Hotspot visualization.
- Query Explainer for understanding spatial search.
- Dispatch scoring and driver matching.
- Batch matching without double-booking drivers.
- Vehicle-type filter for the nearest-driver search: choose Bike, Auto, or Cab (or Any) and only drivers of that type are returned, other types are dimmed on the map, and the Query Explainer follows the same filter.

### 4. Rider Application and Ride Pooling
- Select pickup and drop-off locations directly on the interactive map.
- Choose a supported vehicle type: bike, auto, or cab.
- View fare estimates based on road distance, estimated duration, vehicle type, and city.
- Receive driver matching, vehicle details, ETA, and live trip progress.
- Follow road-based routes returned by OSRM, including the driver's route to the pickup point.
- Request a shared ride for eligible vehicle types (auto and cab).
- Match compatible ride requests using H3 pickup/drop-off proximity and travel-direction similarity.
- Plan shared pickup/drop-off stop orders while enforcing configurable detour limits.
- Show the shared route, numbered stops, co-rider pickup/drop-off events, and pooled fare discount.
- Fall back to a solo ride when no compatible co-rider is found.

### 5. Fare Estimation
- Calculates fares using a base charge, per-kilometre rate, per-minute rate, and minimum fare.
- Uses separate fare configurations for New York City and Hyderabad.
- Supports vehicle-specific pricing for bikes, autos, and cabs.
- Applies a pooled-ride discount (30% in the current fare model).
- Exposes fare estimates through the `/fare/estimate` endpoint and includes fare information in rider requests.

### 6. Live Monitoring and Benchmarking
- Real-time WebSocket updates for driver movement, ride events, and metrics.
- Live active-engine versus BruteForce query-latency chart.
- Driver-state monitoring (IDLE, TO_PICKUP, ON_TRIP).
- Matched and cancelled request statistics.
- Rider wait-time histogram and average wait-time metric.
- Redis connection status and route-cache hit-rate indicator.
- Interactive benchmark page for comparing spatial engines and configurations.

### 7. Redis Integration
Redis is optional and supports:
- Route caching.
- Simulation snapshot persistence.
- WebSocket Pub/Sub for multi-instance broadcasting.
- Redis GEO benchmarking.

The core SquareGrid and H3Grid matching operations execute in memory without requiring Redis.

## 🧠 Core Algorithms

### BruteForce Search

The baseline approach iterates through all available drivers, calculates their distances from the requested location, sorts the candidates, and returns the nearest k drivers.

**Time Complexity:** O(n log n)

### SquareGrid Spatial Indexing

SquareGrid divides the geographical area into smaller rectangular cells.

1. Convert geographical coordinates into a local planar coordinate system.
2. Calculate the grid cell containing the query location.
3. Search the current cell.
4. Expand outward through neighboring cell rings.
5. Calculate the distances of candidate drivers.
6. Apply a geometric stopping condition to determine whether further searching is necessary.

The algorithm stops when the kth candidate distance is less than or equal to the minimum distance to the boundary of the searched region.

This prevents the algorithm from missing a closer driver in an unexplored cell.

### H3 Hexagonal Spatial Indexing

H3Grid uses Uber's H3 hierarchical hexagonal geographical indexing system.

1. Convert latitude and longitude into an H3 cell index.
2. Identify drivers belonging to the corresponding hexagonal cell.
3. Expand the search through neighboring hexagonal rings.
4. Calculate geographical distances using great-circle distance.
5. Apply a conservative stopping condition.
6. Return the nearest k drivers.

Additional optimizations include:
- Automatic H3 resolution selection based on geographical area and driver density.
- Hotspot refinement for heavily populated cells.
- Fallback handling for H3 pentagon-related ring traversal issues.

### Why Ring Expansion?

Finding k drivers in the initial cell does not guarantee that they are the globally nearest drivers.

A driver in an adjacent cell might be closer than one in the current cell.

Therefore, RideGrid progressively searches neighboring rings and applies a geometric stopping condition before terminating the search.

This approach improves performance while preserving correctness against the BruteForce baseline in the documented randomized tests.

### Dispatch Scoring and Batch Matching

The dispatch layer does more than return the closest raw coordinates:

- Filters candidates by availability and requested vehicle type.
- Applies a maximum matching radius.
- Scores candidates using physical distance plus penalties for lower driver ratings and longer idle time.
- Sorts candidates by effective dispatch score and returns the top `k` results.
- Supports batch matching across multiple riders while preventing a driver from being assigned to more than one rider in the same batch.

### Shared Ride Matching

Ride pooling is supported for auto and cab requests (not bikes).

1. Pickup points are bucketed with H3 resolution 8 and drop-off points with resolution 7.
2. Nearby pickup and drop-off cells are checked as a fast spatial compatibility filter.
3. The bearing between each pickup and drop-off pair is compared to reject trips travelling in substantially different directions.
4. For compatible requests, the planner evaluates four valid pickup/drop-off stop orders in which both riders share the vehicle.
5. A candidate is accepted only if each rider's in-car distance stays within the configured detour factor and slack, and the shared route is shorter than the two solo trips combined.
6. The best feasible stop order is selected and rendered as a shared route with numbered stops.

The current planner uses great-circle distances for pool compatibility and stop-order planning. Road polylines are used by the rider trip flow for route display and fare distance calculation.

## 🏗️ System Architecture

<p align="center">
  <img
    src="docs/images/ridegrid-architecture.png"
    alt="RideGrid project architecture showing the React frontend, Express backend, spatial indexing engines, simulation engine, WebSocket communication, Redis, maps, routing, and benchmarking"
    width="100%"
  />
</p>


### Architecture Explanation

- **Frontend:** Provides interactive maps, rider functionality, operations dashboard, and performance visualization.
- **Backend:** Handles API requests, driver management, simulation, and dispatch operations.
- **Spatial Engine:** Performs nearest-neighbor searches using BruteForce, SquareGrid, and H3Grid.
- **Simulation Engine:** Manages driver movement, ride requests, matching, and trip lifecycle.
- **WebSocket:** Sends live driver updates, events, and performance metrics.
- **Redis:** Provides optional caching, persistence, and Pub/Sub.
- **OSRM:** Provides road-based routing for rider trips.

## 🛠️ Technology Stack

| Category | Technologies |
|---|---|
| Frontend | React.js, Vite, JavaScript |
| Backend | Node.js, Express.js |
| Spatial Indexing | Uber H3, h3-js, Custom SquareGrid |
| Maps | Leaflet, OpenStreetMap |
| Real-Time Communication | WebSockets (ws) |
| Data Visualization | Chart.js |
| Caching & Persistence | Redis, ioredis |
| Routing | OSRM |
| Testing | Vitest, Supertest |
| Deployment | Render |

## 📊 Performance Benchmarks

The following results are from the project's documented benchmark dataset.

**Benchmark Configuration:**
- City: New York City
- Driver distribution: Uniform
- Nearest drivers requested: k = 5
- Queries: 200
- Driver counts: 1,000, 5,000, and 20,000

| Drivers | BruteForce | SquareGrid | H3Grid |
|---:|---:|---:|---:|
| 1,000 | 181.93 µs | 4.73 µs | 33.01 µs |
| 5,000 | 1,065.88 µs | 4.99 µs | 28.24 µs |
| 20,000 | 5,411.72 µs | 15.23 µs | 43.72 µs |

### Performance Improvement at 20,000 Drivers

| Algorithm | Speedup vs BruteForce |
|---|---:|
| SquareGrid | 365.31x |
| H3Grid | 123.78x |

**Important:** These are local algorithm benchmark measurements in microseconds, not end-to-end production API response times. The benchmark methodology includes warm-up queries and correctness checks against BruteForce before timing.

The benchmark dataset also includes a **uniform-versus-clustered comparison at 20,000 drivers**, SquareGrid cell-size sweeps, H3 resolution sweeps, driver-move throughput measurements, and an H3 hotspot-refinement before/after experiment. The interactive benchmark page displays the available comparison results, including mean/median latency, points measured, speedup, and latency reduction. Exact parity is checked against BruteForce before timed benchmark runs.

## 📁 Project Structure

```text
H3-spatialindex-engine/
│
├── packages/
│   ├── engine/
│   │   ├── src/
│   │   │   ├── bruteForce.js
│   │   │   ├── squareGrid.js
│   │   │   ├── h3Grid.js
│   │   │   ├── dispatch.js
│   │   │   ├── pool.js
│   │   │   ├── geo.js
│   │   │   └── redisGeo.js
│   │   └── test/
│   │
│   ├── sim/
│   │   ├── src/
│   │   │   ├── simulation.js
│   │   │   ├── cities.js
│   │   │   └── fares.js
│   │   └── test/
│   │
│   └── bench/
│       ├── src/
│       └── test/
│
├── server/
│   ├── src/
│   │   ├── app.js
│   │   ├── index.js
│   │   ├── state.js
│   │   ├── redis.js
│   │   └── osrm.js
│   └── test/
│
├── web/
│   ├── src/
│   │   ├── components/
│   │   ├── App.jsx
│   │   ├── api.js
│   │   └── main.jsx
│   └── package.json
│
├── docs/
│   ├── PROJECT_GUIDE.md
│   ├── ARCHITECTURE_DIAGRAMS.md
│   ├── benchmark.json
│   ├── benchmark.csv
│   └── DEMO.md
│
├── package.json
├── package-lock.json
├── vitest.config.js
└── render.yaml
```

## ⚙️ Installation and Setup

### Prerequisites

- Node.js 22 recommended.
- npm.
- Git.
- Redis (optional).

### 1. Clone the Repository

```bash
git clone https://github.com/revanthchowdaryarekatla/RideGrid.git

cd H3-spatialindex-engine
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Configure Environment Variables

Create `server/.env`:

```env
PORT=3001
OSRM_BASE_URL=https://router.project-osrm.org
SEED_FILE=./data/seed-drivers.json

# Optional
REDIS_URL=redis://localhost:6379
```

Create `web/.env`:

```env
VITE_API_URL=http://localhost:3001
VITE_WS_URL=ws://localhost:3001/stream
VITE_TILE_URL=https://tile.openstreetmap.org/{z}/{x}/{y}.png
```

### 4. Start the Backend

```bash
npm start --workspace=@ridegrid/server
```

Backend runs at:

```text
http://localhost:3001
```

### 5. Start the Frontend

Open another terminal:

```bash
npm run dev --workspace=@ridegrid/web
```

Frontend runs at:

```text
http://localhost:5173
```

## 🧪 Testing

Run the complete test suite:

```bash
npm test
```

Run tests in watch mode:

```bash
npm run test:watch
```

The test suite covers:
- Spatial indexing operations.
- Nearest-neighbor correctness.
- Randomized fuzz testing.
- Driver movement and updates.
- H3 pentagon handling.
- Hotspot refinement.
- Dispatch and batch matching.
- Simulation lifecycle.
- REST API and WebSocket functionality.
- Redis integration.

## ⚡ Running Benchmarks

Run the benchmark suite:

```bash
npm run bench
```

The benchmark runner compares the spatial engines at different driver counts and generates:

- `docs/benchmark.json`
- `docs/benchmark.csv`

The benchmark results include query latency, speedup, cells checked, points measured, and other performance metrics.

## 🔌 Backend API

The backend exposes REST endpoints for driver management, nearest-neighbor queries, simulation, dispatch, and rider requests.

| Method | Endpoint | Description |
|---|---|---|
| GET | `/health` | API health check |
| GET | `/cities` | Available city configurations |
| GET | `/drivers` | Retrieve drivers |
| POST | `/drivers` | Add or update a driver |
| PUT | `/drivers/:id/location` | Update driver location |
| GET | `/nearest` | Find nearest drivers |
| GET | `/explain` | Explain spatial search |
| GET | `/dispatch` | Dispatch-scored matching |
| POST | `/batch-match` | Match multiple riders |
| POST | `/seed` | Generate driver data |
| GET | `/bench` | Run performance benchmarks |
| GET | `/cells` | Retrieve populated spatial cells |
| GET | `/sim/status` | Simulation status |
| GET | `/sim/state` | Simulation state |
| POST | `/sim/start` | Start simulation |
| POST | `/sim/stop` | Stop simulation |
| POST | `/sim/config` | Configure simulation |
| POST | `/sim/restore` | Restore a saved simulation snapshot |
| POST | `/sim/surge` | Generate hotspot demand |
| GET | `/fare/estimate` | Estimate trip fares for supported vehicle types |
| POST | `/rider/request` | Create a rider trip, optionally requesting a pooled ride |

### WebSocket

The WebSocket server is available at:

```text
ws://localhost:3001/stream
```

It broadcasts:
- Simulation snapshots.
- Driver location updates.
- Ride matching events.
- Real-time metrics.
- Simulation status changes.

## 🌐 Deployment

The application is deployed using Render.

### Frontend

Live URL:

https://h3-spatialindex-engine-team-1.onrender.com

Frontend environment variables:

```env
VITE_API_URL=https://ridegrid-api-ljh6.onrender.com
VITE_WS_URL=wss://ridegrid-api-ljh6.onrender.com/stream
VITE_TILE_URL=https://tile.openstreetmap.org/{z}/{x}/{y}.png
```

### Backend

Live URL:

https://ridegrid-api-ljh6.onrender.com

Backend environment variables:

```env
NODE_ENV=production
PORT=3001
OSRM_BASE_URL=https://router.project-osrm.org
```

Redis can optionally be configured using `REDIS_URL`.

**Note:** The frontend must use the secure `wss://` WebSocket URL when connecting from an HTTPS deployment.

## ⚠️ Limitations and Future Improvements

- Add authentication and role-based access control for operations endpoints.
- Improve persistence and state synchronization for multiple backend instances.
- Introduce more accurate road-based movement for simulated drivers.
- Improve geographical land-mask precision.
- Optimize distributed spatial indexing for larger driver populations.
- Unify the separate server-side state holders.
- Expand performance testing under concurrent production workloads.

## 📚 Documentation

For a deeper technical understanding, refer to:

- [Complete Project Guide](docs/PROJECT_GUIDE.md)
- [Architecture Diagrams](docs/ARCHITECTURE_DIAGRAMS.md)
- [Benchmark Results](docs/benchmark.json)
- [Benchmark CSV](docs/benchmark.csv)
- [Demo Guide](docs/DEMO.md)

## 👨‍💻 Project Information

**Project Name:** RideGrid – Real-Time Spatial k-NN Driver Matching & Dispatch Simulator

**Category:** Full-Stack Development, Spatial Indexing, Algorithms and Data Structures

**Primary Focus:** Efficient geographical nearest-neighbor search and real-time driver dispatch.

---

⭐ If you find this project interesting, consider giving the repository a star!
# Krikbuzz Live — Match Instrument

A real-time T20 cricket match centre built with an industrial skeuomorphic Match Instrument UI (brushed graphite chassis, machined antique brass gauges, recessed oxblood glass display, tactile delivery tokens, and stitched saddle-leather rail), PostgreSQL-backed durable event sequencing, raw WebSocket replay-before-live streaming, race-safe over predictions, moderated fan chat, and grounded AI commentary & Q&A.

## Project Status

- **Live Production URL:** [https://krikbuzz-acio.indiasouthcentral.cloudapp.azure.com](https://krikbuzz-acio.indiasouthcentral.cloudapp.azure.com) (Azure `vm-algions-staging`, `Standard_B1ms`, India South Central, Caddy 2 Let's Encrypt HTTPS/WSS, container-local persistent PostgreSQL 17, prebuilt GHCR image [`ghcr.io/areeb8792/aciokrikbuzz/app:latest`](https://github.com/Areeb8792/acioKrikbuzz/pkgs/container/aciokrikbuzz%2Fapp)).
- **Local, Test & CI Verification:** Passing across Phases 0–12 (unit, contract, PostgreSQL integration on Neon `test` branch, external 50-client WSS load proof on the live Azure origin, Chromium desktop + Firefox mobile + isolated two-context Playwright E2E, Watch Live broadcast player, real-world CricketData adaptive adapter, Web Push VAPID, G1 Redis cluster benchmark, live Gemini 3.5/3.8 + Gemma fallback, GitHub Actions CI + GHCR publish).
- **Development & Test Databases:** Neon PostgreSQL 17 (`main` `krikbuzz_dev` & isolated `test` `br-flat-union-bsjizubh`) unchanged; production uses container-local PostgreSQL 17 (`krikbuzz-postgres` inside Docker bridge network, zero public DB exposure) with automated daily `pg_dump` backups.
- **Public Repository:** [github.com/Areeb8792/acioKrikbuzz](https://github.com/Areeb8792/acioKrikbuzz).
- Detailed architecture, data model, operations runbook & interview walkthrough guide: [ARCHITECTURE.md](ARCHITECTURE.md) | Verification evidence & screenshots ([docs/evidence/](docs/evidence/)): [docs/STATUS.md](docs/STATUS.md).

## Feature Matrix

| ID | Requirement | Status | Implementation |
|---|---|---|---|
| M1 | Auth & RBAC (`fan`/`admin`) | Live Verified | `scrypt` password hashing, HS256 JWT (`jose`), server-enforced roles, signup role-escalation rejection (`403`), stable dialog focus across live ticks |
| M2 | Durable live feed & pure reducer | Live Verified | Pure integer-arithmetic T20 reducer, `SELECT ... FOR UPDATE` monotonic `seq`, distinct live vs completed over bars |
| M3 | Realtime WS + replay-before-live | Live Verified | Raw `ws` at `/ws?matchId=&since=`, register-before-HWM buffering, CSWSH `403`, streaming chunked `/balls?since=&limit=`, external 50-client WSS proof (`3000/3000`, `max 396 ms`) |
| M4 | Predictions & live leaderboard | Live Verified | Shared `matches` row lock, first-delivery lock (incl. wides), `10/3/0` scoring, WS `leaderboard` broadcast, personal accuracy % analytics |
| M5 | Fan chat, 429 rate limit, 422 moderation | Live Verified | Rolling 5/10s limiter (`429`), deterministic + Gemini priority-isolated moderation fallback (`gemini-3-flash-preview` / `gemma-4-26b-a4b-it`, `422`), sanitized fail-closed `503` on outage |
| M6 | Non-blocking AI commentary & grounded Ask | Live Verified | Lease-based `ai_jobs` worker, 8-ball coalescing, 9-field delivery cache + SQL join fallback, daily background call cap (`300/day`), `REPEATABLE READ` snapshot Ask bounded by `seq <= asOfSeq` with Ball Receipt citations |
| M7 | Responsive UX, a11y, tests, docs | Live Verified | `320px–1440px` (incl. `768px` tablet) zero overflow, Chromium + Firefox verified, self-hosted fonts (`data:` CSP), `Escape`/focus trapping, `prefers-reduced-motion` |
| G1 | Two-instance Redis WS scaling | Tested (Single-vCPU Prod Retained) | `RedisClusterBus` (`REDIS_URL`), distributed chat limiter, PG advisory-lock leader & `ops/docker-compose.cluster.yml` benchmarked on `B1ms` (`3000/3000`, failover OK, idle CPU `10–15%` > `10%` threshold; single-instance prod retained) |
| G2 | Grounded innings summary (3 highlights) | Live Verified | Idempotent per `(match_id, cycle, innings_no)` with supporting ball/over citations |
| B1 | Offline PWA scorecard | Live Verified | `sw.js` (`v3`) + `192px`/`512px`/`maskable` PNG icons + IndexedDB public scorecard cache verified in incognito reload |
| B2 | Voice Ask (push-to-talk) | Implemented & Mock-Verified | Feature-detected `SpeechRecognition`, live PipeWire mic verified, editable transcript/denial/fallback verified via Playwright mocks; unbranded Chromium lacks proprietary STT backend |
| B3 | Wicket push notifications | Backend & Live VAPID Verified | VAPID keys persisted in `app_settings`, idempotent `push_dispatch_log`, `404`/`410` endpoint pruning, SW `push` + `notificationclick`; real background OS Push awaiting branded browser opt-in |
| P1+P2 | Real-world CricketData & Partnerships | Implemented & Integration-Verified (Standby Live) | Quota-aware adaptive `CricketDataProvider` (`/api/external/matches`, `80/day` cap), `MatchesDiscoveryView`, live partnerships & `50`/`100` badges; live external fixtures awaiting user `CRICKETDATA_API_KEY` |
| P10 | Watch Live Broadcast Hub & Fan Prefs | Live Verified | Allowlisted YouTube/Official Board adapters (`POST /api/admin/broadcasts`), narrowed `frame-src` CSP, `003_broadcasts_and_fan_prefs.sql`, countdowns, highlights hub, favourite teams & isolated room chat |

## Quickstart (Local Development)

### Prerequisites
- Node.js `>= 24.0.0` (`v24.24.0` verified)
- PostgreSQL 17 (configured via `DATABASE_URL` and isolated `TEST_DATABASE_URL`)

### Setup

1. Install dependencies:
   ```sh
   npm ci
   ```
2. Copy `.env.example` to `.env` and fill in your connection strings and secrets (never commit `.env`):
   ```sh
   cp .env.example .env
   ```
3. Run database migrations and seed the `demo` match + disposable fan accounts:
   ```sh
   npm run db:migrate
   npm run db:migrate:test
   npm run db:seed
   ```
4. Optionally bootstrap a private admin account (configure `ADMIN_BOOTSTRAP_EMAIL` and `ADMIN_BOOTSTRAP_PASSWORD` in `.env` first):
   ```sh
   npm run db:bootstrap-admin
   ```
5. Start development servers (API on `:3001`, Vite SPA on `:5173` proxying `/api` and `/ws`):
   ```sh
   npm run dev
   ```
   Or build and run single-origin production mode:
   ```sh
   npm run build
   npm start
   ```

## Environment Variables (`.env.example`)

| Variable | Purpose |
|---|---|
| `PORT`, `PUBLIC_ORIGIN` | HTTP/WS port (`3001`) and public origin |
| `DATABASE_URL` | PostgreSQL connection string for dev/production |
| `TEST_DATABASE_URL` | Isolated PostgreSQL database/branch for tests (never point at prod) |
| `JWT_SECRET`, `JWT_EXPIRES_IN` | HS256 JWT signing key (min 16 chars; 32+ recommended) |
| `ADMIN_BOOTSTRAP_EMAIL`, `ADMIN_BOOTSTRAP_PASSWORD`, `ADMIN_BOOTSTRAP_NAME` | Private CLI admin provisioning inputs |
| `DEMO_INTERVAL_MS`, `SIMULATOR_ENABLED` | Simulator delivery cadence (`2000` ms, capped `<= 3000` ms) |
| `LLM_PROVIDER`, `LLM_API_KEY` | `gemini` or `fake`; supply Gemini API key for live AI |
| `LLM_MODEL`, `LLM_MODERATION_MODEL`, `LLM_ASK_MODEL` | Defaults: `gemini-3.5-flash-lite` (commentary/moderation), `gemini-3.8-flash` (Ask) |
| `AI_COMMENTARY_ENABLED`, `AI_CACHE_EQUIVALENT_FACTS`, `AI_COMMENTARY_RPM_LIMIT`, `AI_COMMENTARY_DAILY_LIMIT`, `AI_COMMENTARY_BATCH_SIZE` | Async commentary worker toggle, 9-field fact-hash + SQL fallback cache, RPM/daily caps (`10` RPM / `300` RPD), and batch size (`8`) |
| `REDIS_URL` | Optional Redis connection string enabling G1 pub/sub fanout & PG advisory-lock simulator leadership |
| `CRICKETDATA_API_KEY` | Optional CricketData/CricAPI key for `/api/external/matches` (cached 15m, capped 80/day) |
| `VAPID_SUBJECT`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Optional Web Push VAPID keys (auto-generated & persisted in DB if omitted) |

## Disposable Test Fan Accounts

Seeded by `npm run db:seed` for manual fan testing only (no admin credentials are ever published):
- `fan1@krikbuzz.test` / `fan1-demo-password`
- `fan2@krikbuzz.test` / `fan2-demo-password`

## Mandatory API & WebSocket Contracts

- `GET /api/health` → `200` `{"status":"ok"}`
- `GET /api/ready` → `200` DB, simulator & AI readiness check
- `POST /api/auth/signup` `{email, password, name}` → `201` `{token, user}` (server always assigns `fan`; role escalation returns `403`)
- `POST /api/auth/login` `{email, password}` → `200` `{token, user}`
- `GET /api/matches` → `200` `{matches: [...]}` including `id: "demo"` and `nextPrediction`
- `GET /api/matches/:id/snapshot` → `200` consistent scoreboard snapshot at `asOfSeq`
- `GET /api/matches/:id/balls?since=<seq>` → `200` `{"balls":[...]}` strictly ascending `seq > since`
- `WS /ws?matchId=<id>&since=<seq>` → raw JSON events (`"type":"ball"` with monotonic `"seq"`, plus `commentary`, `chat`, `leaderboard`, `innings_end`, `match_reset`, `innings_summary`)
- `POST /api/matches/:id/predictions` (Bearer) `{innings, over, bucket}` (`"0-5"`, `"6-10"`, `"11+"`) → `201` or `409` on duplicate/locked
- `GET /api/matches/:id/leaderboard` → `200` public ranked points (no emails or hashes)
- `POST /api/matches/:id/chat` (Bearer) `{text}` → `201` (or `422` moderation block, `429` >5 attempts/10s, `503` moderation outage)
- `POST /api/matches/:id/ask` `{question}` → `200` `{"answer":"...", scope, citations, grounded}`
- `POST /api/matches/:id/simulate` (Admin Bearer only) → `200` (`401` unauthenticated, `403` fan)

### Over Numbering & Prediction Scoring Rules

- **Over Ordinals:** Prediction targets and delivery `over` fields are **1-based** (`1..20`), while score overs display completed overs plus legal remainder (e.g., `15.2` means 15 completed overs and 2 legal balls inside **Over 16**, so the next open prediction target is **Over 17**).
- **Locking:** An over locks atomically on its first delivery attempt — even if that delivery is a `wide` or `noball`.
- **Scoring:** `0-5` (bucket 0), `6-10` (bucket 1), `11+` (bucket 2). Exact bucket match earns **10 pts**, adjacent bucket (index distance 1) earns **3 pts**, opposite bucket earns **0 pts**.
- **Early Innings End Policy:** If an active over finishes early due to all-out or chase completion, it is settled using its actual deliveries; any unstarted future overs are marked `void`.
- **Leaderboard Scope:** Cumulative points across demo cycles (ties broken by exact hits, earliest first pick, then user ID).

## Verification Commands

```sh
npm run typecheck
npm run lint
npm run test:unit
npm run test:contract
npm run test:integration
npm run test:ws50
npm run build
npm run test:e2e
npm run test:ai-live   # requires LLM_API_KEY
npm run test:ai-audit  # 60s sustained live Gemini throughput + 5k-ball cache curve (requires LLM_API_KEY)
```

## AI Usage & Limitations

- Full AI assistance & design log: [docs/AI_USAGE.md](docs/AI_USAGE.md).
- **Known Limitations:** `demo` uses scripted fictional squads (`IND` / `AUS`) so simulated figures are never confused with real-world matches. Single-instance `RollingRateLimiter` and `WsHub` require Redis pub/sub (`G1`, deferred) before horizontal multi-node scaling.

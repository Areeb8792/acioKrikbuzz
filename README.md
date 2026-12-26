# Krikbuzz Live — Match Instrument

A real-time T20 cricket match centre built with an industrial skeuomorphic Match Instrument UI (brushed graphite chassis, machined antique brass gauges, recessed oxblood glass display, tactile delivery tokens, and stitched saddle-leather rail), PostgreSQL-backed durable event sequencing, raw WebSocket replay-before-live streaming, race-safe over predictions, moderated fan chat, and grounded AI commentary & Q&A.

## Project Status

- **Local & Live AI Verification:** Complete across Phases 0–8 (unit, contract, PostgreSQL integration on Neon `test` branch, 50-client WS load proof, Playwright E2E across `320px–1440px`, live Gemini 3.5/3.8 smoke tests, and 60s sustained live Gemini throughput audit).
- **Isolated Production Database:** Neon PostgreSQL 17 `production` branch (`br-bold-fire-bsq32sy5`) migrated (`001_init.sql`) and clean-seeded.
- **Public Repository:** [github.com/Areeb8792/acioKrikbuzz](https://github.com/Areeb8792/acioKrikbuzz).
- **Live Public Deployment:** Pending host authorization & final external acceptance audit (Docker & Nginx TLS proxy templates provided in [ops/](ops/)).
- Detailed checklist, screenshots ([docs/evidence/](docs/evidence/)), and timestamped evidence: [docs/STATUS.md](docs/STATUS.md).

## Feature Matrix

| ID | Requirement | Status | Implementation |
|---|---|---|---|
| M1 | Auth & RBAC (`fan`/`admin`) | Local Pass | `scrypt` password hashing, HS256 JWT (`jose`), server-enforced roles, signup role-escalation rejection (`403`) |
| M2 | Durable live feed & pure reducer | Local Pass | Pure integer-arithmetic T20 reducer, `SELECT ... FOR UPDATE` monotonic `seq`, `GET /api/matches/:id/balls?since=` |
| M3 | Realtime WS + replay-before-live | Local Pass | Raw `ws` at `/ws?matchId=&since=`, register-before-HWM buffering, durable head reconciliation, 50-client proof |
| M4 | Predictions & live leaderboard | Local Pass | Shared `matches` row lock, first-delivery lock (incl. wides), `10/3/0` scoring, WS `leaderboard` broadcast |
| M5 | Fan chat, 429 rate limit, 422 moderation | Local Pass | Rolling 5/10s limiter (`429`), deterministic + AI moderation (`422`), fail-closed `503` on outage |
| M6 | Non-blocking AI commentary & grounded Ask | Local Pass (Live Gemini Verified) | Lease-based `ai_jobs` worker, 6-ball coalescing batches, validated exact-fact-set cache, closed Ask intents + parameterized SQL + Ball Receipt citations |
| M7 | Responsive UX, a11y, tests, docs | Local Pass | `320px–1440px` zero overflow, self-hosted fonts, `Escape`/focus management, `prefers-reduced-motion` |
| G1 | Two-instance Redis WS scaling | Deferred | Architecture documented; deferred to protect core stability |
| G2 | Grounded innings summary (3 highlights) | Local Pass | Idempotent per `(match_id, cycle, innings_no)` with supporting ball/over citations |
| B1 | Offline PWA scorecard | Local Pass | `sw.js` shell cache + IndexedDB public scorecard cache (`Offline · last updated ...`), auth/tokens excluded |
| B2 | Voice Ask (push-to-talk) | Local Pass | Feature-detected `SpeechRecognition` with editable transcript & text fallback |
| B3 | Wicket push notifications | Deferred | Omitted in favor of Offline PWA Scorecard & Voice Ask |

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
| `AI_COMMENTARY_ENABLED`, `AI_CACHE_EQUIVALENT_FACTS`, `AI_COMMENTARY_RPM_LIMIT`, `AI_COMMENTARY_BATCH_SIZE` | Async commentary worker toggle, validated fact-hash cache reuse, RPM budget (`10`), and batch size (`6`) |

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

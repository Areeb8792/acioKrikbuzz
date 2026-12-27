# Krikbuzz Live — Architecture & Engineering Design

## 1. System Overview

Krikbuzz Live packages the built React/Vite SPA, Express HTTP API, and raw `ws` WebSocket server behind a **single HTTPS/WSS origin** on Azure (`vm-algions-staging`, `Standard_B1ms`, `krikbuzz-acio.indiasouthcentral.cloudapp.azure.com`) using [ops/docker-compose.prod.yml](ops/docker-compose.prod.yml) and [ops/Caddyfile](ops/Caddyfile). Development and test suites run against Neon PostgreSQL 17, while production runs on container-local persistent PostgreSQL 17 inside a private Docker bridge network (`5432` never exposed publicly):

```text
Browser (SPA + IndexedDB + SW)
   │
   ├── HTTPS /api/* ──► Caddy 2 (Let's Encrypt TLS, HTTP/2 & /ws upgrade, 128 MiB limit)
   └── WSS   /ws            │
                            ▼
                     Express + WsHub (prebuilt GHCR image, 512 MiB limit, --max-old-space-size=320)
                            ▲
                            │ commit-before-publish
                    DemoSimulator (2s monotonic loop)
                            │
                            ▼
                     PostgreSQL 17 (Prod: container-local persistent krikbuzz_pgdata, 512 MiB limit; Dev/Test: Neon)
                       ├── matches (single-row lock + snapshot JSONB)
                       ├── balls (append-only, PK (match_id, seq))
                       ├── overs, innings, predictions, chat_messages
                       └── ai_jobs ──► CommentaryWorker ──► Gemini / Fake
                                            └── broadcasts 'commentary' event
```

## 2. Data Model & Transaction Boundaries

1. **Pure Cricket Reducer (`apps/server/src/cricket/reducer.ts`)**:
   All cricket arithmetic (bat runs, wides, no-balls, free-hit persistence across wides, strike rotation on odd running runs & over ends, maidens, innings crossover, chase wins on extras, ties, and cycle rollovers) lives in one pure TypeScript reducer using integer math.
2. **Delivery Transaction (`apps/server/src/simulator/engine.ts`)**:
   - Acquires `SELECT ... FROM matches WHERE id = $1 FOR UPDATE`.
   - Applies `applyDelivery(state, outcome, nextSeq, matchId)`.
   - Executes a **single PostgreSQL CTE** atomically inserting/updating `overs` (`started_at` on first attempt), `balls` (`PK (match_id, seq)`), `innings`, and `ai_jobs` (`pending`).
   - If the over completed or innings ended, settles pending `predictions` (`FOR UPDATE`, guarded `status = 'pending'`) and voids unstarted future overs.
   - Updates `matches.last_seq`, `scoreboard_json`, and `leaderboard_version`, then **COMMITs before publishing** any WebSocket frame. Any error rolls back `seq` and all side effects cleanly.

## 3. WebSocket Replay-Before-Live Protocol (`apps/server/src/realtime/wsHub.ts`)

To guarantee zero missed balls and zero duplicates across concurrent deliveries during reconnect replay:

1. **Register Before High-Water Mark (`H`)**: On `/ws?matchId=<id>&since=<seq>`, the hub adds the subscriber to `rooms.get(matchId)` in `mode = 'replaying'` **before** querying `SELECT last_seq FROM matches`.
2. **Buffer Live Events**: While in `replaying` mode, any `broadcast()` ball with `seq > lastSentSeq` is stored in the subscriber's bounded `buffer` keyed by `seq`.
3. **Bounded Replay**: The hub streams `since < seq <= H` from `balls` in ascending batches (`LIMIT 200`) with `ws.bufferedAmount` backpressure checks. If `since > H`, it emits `resync_required` and closes with `4009`.
4. **Drain & Synchronous Flip**: Once replay reaches `H`, the hub drains consecutive buffered events `> H` (fetching any hole from PostgreSQL if detected) and flips `sub.mode = 'live'` synchronously in the single JS event loop turn when the buffer is empty.
5. **Client Store (`apps/web/src/state/useMatchStore.ts`)**: Discards `seq <= lastAppliedSeq`, buffers out-of-order gaps without advancing the cursor, heals holes via `GET /api/matches/:id/balls?since=`, and summarizes genuine interruptions into the Reconnect Recap banner.

## 4. Prediction Concurrency & Settlement Integrity

Both `commitSingleDelivery` and `POST /api/matches/:id/predictions` acquire the `matches` row lock (`SELECT ... FOR UPDATE`) in the **same lock order**:
- UI locks alone fail when two tabs or a concurrent delivery race at the over boundary.
- Inside the transaction, the server derives `cycle`, checks `overs.started_at IS NULL`, verifies `currentOverAttempts === 0` if targeting the current over, and relies on `UNIQUE (user_id, match_id, cycle, innings_no, over_no)` to reject duplicate picks with `409 Conflict`.

## 5. AI Guardrails & Quota Engineering

- **Non-blocking Commentary**: `DemoSimulator` never awaits LLM calls. `CommentaryWorker` claims `ai_jobs` via `FOR UPDATE SKIP LOCKED` with 20s leases, resolves validated cached lines immediately (`source = 'cached_ai'`, both via 9-field `fact_hash` and indexed SQL join across equivalent `balls` rows, even during quota cooldowns), enforces a configurable `300/day` background call ceiling, and coalesces up to 8 uncached deliveries (`maxBatchWaitMs = 8500ms`) into structured batch calls. Removing unused `innings` and `phase` fields from `computeFactHash` enables immediate reuse of validated historical AI lines without regenerating across innings/overs, while exponential `429` cooldowns (`30s`→`300s`) and priority-isolated fallback chains (`background`: `flash-lite` → `gemma-4-26b-a4b-it`; `interactive`: `flash-lite` → `gemini-3-flash-preview` → `flash` → `gemma-4-26b-a4b-it`) prevent commentary backlogs from exhausting interactive chat/Ask quotas. Every generated and cached line passes semantic validation (required batter/bowler surnames, blocking other squad names, blocking wicket/boundary/wide/noball contradictions and unrecorded shot claims); repeated validation failures move to `dead` rather than faking AI attribution, and upstream provider errors are sanitized server-side before returning to clients.
- **Grounded Ask (`GroundedAskService`)**: Questions are classified into a closed intent enum (`top_scorer`, `leading_bowler`, `last_completed_over`, `over_runs`, `current_score`, `extras_summary`, `wickets_summary`, `batter_stats`, `bowler_stats`, `boundaries_summary`, `partnership_summary`, `match_scope_summary`, `unsupported`). All reads execute inside a single `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY` transaction bounded strictly by `seq <= asOfSeq`, returning explicit scope labels (`Innings 1`, `Innings 2`, or `Full Current Match`) and Ball Receipt citations while refusing prompt injections and unrecorded stats.
- **Hybrid Real-World Match Provider (`ExternalMatchService`)**: Wraps `CricketDataProvider` with quota-aware adaptive PostgreSQL caching (`2–5m` during live matches, `20m` quiet, `30m` budget conservation above 75%), PG advisory-lock cross-instance deduplication (`77331199`), hourly `/v1/matches` schedule merging alongside `/v1/currentMatches`, a daily `80`-hit quota guard, and full isolation from `demo`.
- **Authorized Broadcast Hub (`BroadcastService`)**: Curates and strictly allowlists official video embeds (`youtube-nocookie.com/embed/<id>`, `youtube.com`, `players.brightcove.net`) and official board external portals (`icc-cricket.com`, `bcci.tv`, `cricket.com.au`, `ecb.co.uk`) behind narrowed `frame-src` CSP and `'strict-origin-when-cross-origin'` referrer policies, explicitly linked by `external_match_id` with real-world room chat isolation (`/ws?matchId=ext-...`), comma-separated `highlights,replay` filtering (`004_commentary_index_and_broadcast_cleanup.sql`), status-gated countdowns (`status === 'scheduled'`), favourite teams, and match-start preferences (`003_broadcasts_and_fan_prefs.sql`).
- **Web Push Notifications (`WebPushService`)**: Auto-generates and persists VAPID keys in `app_settings` when not overridden by env, deduplicates deliveries via `push_dispatch_log` (`(match_id, seq, event_type)`), prunes `404`/`410` expired endpoints, and sends zero PII payloads asynchronously off the simulator critical path.
- **Fail-Closed Moderation (`ChatModerationService`)**: Rate limiting (5 attempts / 10s -> `429`, optionally shared via `RedisClusterBus`) runs before moderation. Deterministic filters catch clear slurs/XSS (`422`), LLM classification evaluates ambiguous cricket idioms (`"killer yorker"` -> `201`), and provider outages fail closed (`503`) rather than approving unclassified text.

## 6. Trade-offs & 100,000-Fan Scaling Analysis

- **What breaks first at 100,000 concurrent fans?**
  - At 100,000 WebSocket clients and ~1 KB per delivery every 2 seconds, raw payload egress alone is **~50 MB/s (~400 Mbps)** sustained — and because a naive loop sends synchronously at tick commit, instantaneous burst egress, TCP socket write buffers, and Node event-loop serialization dominate first.
  - Per-connection memory (~5–15 KB/socket in Node + TLS buffers ≈ 0.5–1.5 GB) and file-descriptor limits (`ulimit -n`) also constrain a single Node process.
- **Mitigations implemented now:** Pre-serialized JSON payload once per broadcast (`JSON.stringify` outside the subscriber loop), `perMessageDeflate: false` to avoid per-socket zlib CPU/memory overhead, slow-consumer buffer eviction (`maxBufferedBytes`), streaming 1,000-row keyset `/balls?since=` responses with `drain` backpressure + optional `?limit=` pagination, and `RedisClusterBus` (`REDIS_URL`) pub/sub + PostgreSQL advisory-lock simulator leadership ([ops/docker-compose.cluster.yml](ops/docker-compose.cluster.yml), [ops/Caddyfile.cluster](ops/Caddyfile.cluster)).
- **Path to 100,000 fans:** Run the advisory-locked match writer once per match, publish committed events over Redis pub/sub / NATS to horizontally scaled stateless WS gateway nodes, serve `/snapshot` and `/balls?since=` from read replicas / CDN-cached edge windows for reconnect storms, and stagger client reconnects with exponential backoff + jitter (already implemented in `useMatchStore.ts`).

## 7. Data Model & Endpoint Reference

### Core PostgreSQL Tables (`apps/server/src/db/migrations/001..005`)

| Table | Purpose & Key Constraints |
|---|---|
| `matches` | Authoritative match state (`id`, `status`, `cycle`, `last_seq`, `version`, `current_innings_no`, `innings1_total_runs`, `target_runs`, `last_result`) locked with `SELECT ... FOR UPDATE` on writes |
| `innings` | Per-`(match_id, cycle, innings_no)` totals, wickets, legal balls, extras breakdown, and striker/non-striker/bowler slots |
| `overs` | Per-`(match_id, cycle, innings_no, over_no)` completed/live flag, runs conceded, wickets, legal balls (for prediction settlement) |
| `balls` | Append-only immutable delivery log keyed by `(match_id, seq)` with `UNIQUE(match_id, cycle, innings_no, over_no, ball_in_over, seq)` and indexed `(match_id, seq DESC)` for fast tail & keyset replay |
| `users` | Registered accounts (`id`, `email` unique case-insensitive, `display_name`, `role` `fan`/`admin`, `scrypt` password hash) |
| `predictions` | Fan next-over picks (`0-5`, `6-10`, `11+`) unique per `(match_id, cycle, innings_no, over_no, user_id)` with `points_awarded` (`10`/`3`/`0`) |
| `chat_messages` | Persistent room chat keyed by `match_id`, `user_id`, sanitized `body`, and creation timestamp |
| `ball_commentary` | AI/fallback commentary indexed by `(match_id, seq)` plus `fact_hash` (`004` index) for 9-field delivery template reuse |
| `ai_jobs` | Lease-based asynchronous queue (`queued`, `processing`, `done`, `dead`) with retry timestamps (`available_at`) and sanitized error reasons |
| `innings_summaries` | Idempotent 3-bullet highlights per `(match_id, cycle, innings_no)` with `citations` JSON and `source` (`ai`/`deterministic`) |
| `external_matches` | Quota-cached CricketData snapshots keyed by external match ID, separated cleanly from `demo` |
| `broadcast_streams` | Curated Watch Live broadcaster entries (`003` + `005` `ICC-tv` migration) validated against an explicit official-host allowlist |
| `push_subscriptions` / `push_dispatch_log` | VAPID Web Push endpoints and `(match_id, seq, event_type)` wicket notification deduplication (`002`) |
| `fan_preferences` / `app_settings` | Favourite teams, alert opt-ins, and persistent server VAPID keys |

### Primary API & WebSocket Contracts

- `GET /api/health` -> `{ ok, db, uptimeSec, env }`
- `GET /api/ready` -> simulator head `seq`, DB readiness, AI queue breakdown (`pending`, `done`, `dead`, `aiErrors`, `cacheHits`), active Gemini cooldowns, and Redis bus status
- `POST /api/auth/signup`, `POST /api/auth/login` -> `scrypt` verification + Bearer HS256 JWT (`role` hardcoded server-side to `'fan'` on signup)
- `GET /api/matches`, `GET /api/matches/:id/snapshot`, `GET /api/matches/:id/balls?since=&limit=`, `POST /api/matches/:id/simulate` (admin only)
- `POST /api/matches/:id/predictions`, `GET /api/matches/:id/predictions/me`, `GET /api/matches/:id/leaderboard`
- `GET /api/matches/:id/chat`, `POST /api/matches/:id/chat` (`429` >5/10s, `422` moderated abuse, `503` fail-closed outage)
- `POST /api/matches/:id/ask`, `GET /api/matches/:id/summaries`
- `GET /api/broadcasts`, `POST /api/admin/broadcasts`, `GET/PUT /api/preferences/me`, `GET/POST/DELETE /api/notifications/subscriptions`, `GET /api/external/matches`
- `WS /ws?matchId=<id>&since=<seq>` -> CSWSH-verified origin, pre-buffered historical replay (`since < seq <= hwm`) followed strictly by ordered live frames (`ball`, `chat`, `leaderboard`, `commentary`, `summary`, `ping`)

## 8. Operations, Monitoring, Backup & Rollback

- **Production Topology (`vm-algions-staging`):** Caddy 2 (`443` Let's Encrypt auto-renewed TLS -> `app:3001`) + prebuilt GHCR Node 24 container (`--max-old-space-size=320`) + PostgreSQL 17 (`shared_buffers=256MB`, `effective_cache_size=512MB`, `max_connections=40`, `512m` limit, `2.0Gi` swap).
- **Scheduled Ops (`/etc/cron.d/krikbuzz-ops`):**
  - `15 3 * * *`: `/opt/krikbuzz/backup-db.sh` creates compressed `pg_dump` snapshots under `/var/backups/krikbuzz/` with 14-day retention (`chmod 600`).
  - `*/2 * * * *`: `/opt/krikbuzz/watchdog.sh` probes `https://.../api/ready`; after 3 consecutive non-200 checks it recreates `app` and `caddy`.
  - `/etc/logrotate.d/krikbuzz`: Daily rotation (14 compressed archives) for `/var/log/krikbuzz-*.log`; Docker `json-file` capped at `20m x 5`.
- **Database Restore Verification:**
  ```sh
  gunzip -c /var/backups/krikbuzz/krikbuzz_prod_<ts>.sql.gz | docker exec -i krikbuzz-postgres psql -U krikbuzz -d krikbuzz_prod_verify
  ```
- **Container Rollback Procedure:**
  1. Pin `KRIKBUZZ_IMAGE=ghcr.io/areeb8792/aciokrikbuzz/app:<previous-sha>` in `/opt/krikbuzz/.env` (or pull the known-good digest).
  2. Run `docker compose -f /opt/krikbuzz/docker-compose.prod.yml --env-file /opt/krikbuzz/.env up -d app`.
  3. Verify `curl -fsS https://krikbuzz-acio.indiasouthcentral.cloudapp.azure.com/api/ready`.

## 9. Walkthrough Preparation Guide

1. **How reconnect replay avoids gaps and duplicates:** Before querying PostgreSQL for missed events, the server adds the WebSocket client to the room map with an active replay buffer (`queue`). Only after registration does it query `(since, highWaterMark]` in ascending `seq` order and drain any live events that committed during the DB query (`seq > highWaterMark`). On the browser side, `useMatchStore` tracks contiguous `lastSeq` and keeps an out-of-order buffer so delayed frames never advance `lastSeq` over a hole; for chat recovery, `ws.onopen` also refreshes recent room history unconditionally on reconnect even when ball deliveries are already caught up.
2. **How row-level locking protects predictions:** Both delivery ingestion and prediction writes acquire `SELECT ... FOR UPDATE` on the parent `matches` row inside a PostgreSQL transaction. Because a prediction check-and-insert sees the exact committed `current_innings_no`, `overs.legal_balls`, and `balls` count while holding that lock, a simulated delivery cannot sneak in between checking "has over N started?" and inserting the row—and `UNIQUE(match_id, cycle, innings_no, over_no, user_id)` prevents double submits.
3. **How cricket scoring correctly handles extras and legal deliveries:** Wides and no-balls add penalty/bat runs and update partnership totals (`runs`), but do **not** increment `innings.legal_balls`, `overs.legal_balls`, or batter balls-faced for wides. Only legal deliveries advance the `6`-ball over counter (`formatOvers`), mark an over complete, and unlock maiden-over checks; on-field `freeHit` is armed on a no-ball and consumed only by the subsequent legal delivery.
4. **How stored data grounds the AI:** Every `/ask` request opens a `REPEATABLE READ READ ONLY` transaction, reads the head `asOfSeq`, classifies intent against a closed list of intents (`current_score`, `partnership_summary`, `best_over`, `batter_stats`, etc.—never free-form LLM-generated SQL), computes every statistic solely from immutable rows `seq <= asOfSeq`, and rejects out-of-scope, prompt-injection, or secret-extraction prompts safely with real ball citations (`seq`).
5. **How commentary stays off the critical live-feed path:** Committing a delivery inserts an `ai_jobs` row in the same transaction and immediately publishes the `ball` frame over WebSocket. A separate background worker polls due jobs asynchronously, batches up to 8 deliveries per request, validates semantic and numeric facts (`validateCommentaryLine`) before storing in `ball_commentary`, and pushes commentary asynchronously—so Gemini latency or outages never slow down the 2-second match clock.
6. **How Gemini quota sustainability is managed:** Interactive endpoints (chat moderation and Ask) use a priority-isolated fallback chain (`gemini-3-flash-preview` -> `gemini-3.8-flash` -> `gemini-3.6-flash` -> `gemma-4-26b-a4b-it`), while background commentary stays on lightweight Lite/Gemma models with a daily request cap (`300 RPD`), 8-ball coalesced batching, and a 9-field equivalent-fact template cache (`computeFactHash` + indexed SQL join lookup) that satisfies >80–90% of routine deliveries once warmed.
7. **How AI moderation and rate limiting protect chat:** `POST /chat` enforces a sliding 5-requests-per-10s limiter (`429`) before invoking AI so spam cannot burn Gemini tokens. Deterministic filters catch explicit slurs/XSS (`422`), legitimate cricket idioms like `"killer yorker"` go through contextual LLM classification (`201`), sanitized text is stored/broadcast, and if all moderation models fail, the route fails closed (`503`) rather than waving unmoderated abuse through.
8. **What breaks first at 100,000 concurrent fans:** Outbound bandwidth (~50 MB/s at 1 KB/2s) and burst TCP socket writes across 100k WebSockets overwhelm a single Node event loop and VM NIC first, followed by per-socket TLS/heap memory and reconnect thundering herds hitting `/snapshot` and `/balls?since=`.
9. **How Redis and horizontal scaling address bottlenecks:** `RedisClusterBus` (`REDIS_URL`) decouples the single advisory-locked match writer from stateless WebSocket gateway replicas via Redis pub/sub (`krikbuzz:ws:<matchId>`), shares sliding-window chat rate limits across instances, and lets PostgreSQL remain the durable replay source if a pub/sub frame drops during failover.
10. **Why the current production topology was chosen:** The existing Azure VM is `Standard_B1ms` (`1 vCPU`, `1.8 GiB` RAM, CPU burst credits). Containerized local PostgreSQL 17 removes Neon internet round-trip latency from the 2-second write/replay loop, while keeping single-instance `app` + Caddy keeps idle CPU near ~0.6–2% instead of burning burst credits running redundant local Redis/app replicas.
11. **How the partnership calculation was corrected:** Previously, `askEngine` updated the highest partnership's ball count only on strict `curRuns > bestRuns`, leaving `bestLegal` stale when a top active partnership faced subsequent dot balls, and showed dismissed batters right after a wicket. Extracting a shared pure helper (`summarizePartnerships` in `@krikbuzz/contracts`) tracks completed vs active stands cleanly with `(runs DESC, legalBalls ASC)` tie-breaking, so `LivePlayersPanel` and grounded `/ask` always report identical numbers.
12. **How the deployment is kept available through the evaluation period:** Systemd manages Docker on reboot, Docker `unless-stopped` restarts crashed containers, a 2-minute cron watchdog auto-recovers failed `/api/ready` checks, logrotate + `max-size` log limits prevent disk exhaustion, Let's Encrypt auto-renews TLS through March 2027, and 2 GB swap + daily off-container compressed `pg_dump` backups protect against transient memory spikes or disk corruption.

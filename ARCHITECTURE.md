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

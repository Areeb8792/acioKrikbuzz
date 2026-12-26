# Krikbuzz Live — Verification & Delivery Status

**Deadline:** Sunday 27 December 2026, 11:59 PM IST  
**Live Availability Target:** Through 31 January 2027 inclusive  
**Live URL:** https://krikbuzz-acio.indiasouthcentral.cloudapp.azure.com  
**Production Host:** Azure `vm-algions-staging` (`Standard_B1ms`, `1 vCPU`, `1893 MiB` RAM + `2047 MiB` swap, `indiasouthcentral`) — prebuilt GHCR image (`ghcr.io/areeb8792/aciokrikbuzz/app:latest`), Caddy 2 HTTPS/WSS (`Let's Encrypt`), container-local persistent PostgreSQL 17 (`krikbuzz_pgdata`, port `5432` closed externally)  
**Dev / Test Databases:** Neon PostgreSQL 17 (`proud-hat-75724343`, `aws-ap-southeast-1`) — `main` (`krikbuzz_dev`), `test` (`br-flat-union-bsjizubh`), and standby `production` branch (`br-bold-fire-bsq32sy5`)  
**Repository:** https://github.com/Areeb8792/acioKrikbuzz  
**AI Provider:** Google Gemini (`gemini-3.5-flash-lite` + `gemini-3.1-flash-lite` fallback for commentary/moderation; `gemini-3.8-flash` + `gemini-3.6-flash` fallback for Ask/summaries — live verified)

## Requirement Matrix

| ID | Area | Local Status | Live Status | Notes / Blocker |
|---|---|---|---|---|
| M1 | Auth & roles (`signup`, `login`, Bearer, `fan`/`admin` RBAC) | Local Pass (Phase 1) | Live Pass | Verified role-escalation `403`, fan signup `201`, login `200`, unauth `/simulate` `401` & fan `403` on HTTPS origin |
| M2 | Live feed, pure reducer, durable sequence, REST replay | Local Pass (Phase 2) | Live Pass | Verified multi-cycle rollover (Cycle #1 → #2), monotonic `seq`, `/snapshot`, & ascending `/balls?since=` |
| M3 | Realtime WSS fan-out (<1s), 50-client proof, reconnect replay | Local Pass (Phase 2) | Live Pass | External `WS50_ORIGIN` on Azure `B1ms`: `3000/3000` deliveries, `0` missing/dup/out-of-order, `publishLatencyMs` `p50: 65ms` / `max: 235ms` (`ge1000ms: 0`), `commitLatencyMs` `max: 242ms`; CSWSH `403`; contiguous WSS replay |
| M4 | Predictions, first-ball lock, scoring (10/3/0), leaderboard | Local Pass (Phase 3) | Live Pass | Verified over pick `201`, duplicate lock `409`, automated settlement & leaderboard on live origin |
| M5 | Fan chat, 5/10s rate limit (429), AI moderation (422) | Local Pass (Phase 4) | Live Pass | Verified cricket idiom `201`, live Gemini abuse block `422`, and `429` after 5/10s attempts |
| M6 | AI commentary (non-blocking) & grounded Ask the match | Local Pass (Live Gemini Verified) | Live Pass | Live Gemini batch coalescing (`avgBatchSize: 5`, `avgLatencyMs: 1328`, `0` errors), cache hits persisting across restart, grounded Ask English/Hinglish with citations, injection `grounded: false` |
| M7 | UX, mobile/desktop responsiveness, a11y, tests, docs | Local Pass (Phase 5) | Live Pass | Live incognito `1440px` (`prod-desktop-1440.png`) & `390px` (`prod-mobile-390.png`) zero overflow, zero online console/network errors, self-hosted fonts rendered |
| G1 | Two-instance WS scaling with Redis pub/sub | Deferred | Deferred | Single Azure `B1ms` handles 50+ WSS clients at `140 MiB` total RAM & `< 1%` CPU |
| G2 | AI innings summary (3 grounded highlights) | Local Pass (Phase 4) | Live Pass | Cycle #1 Innings 1 & 2 grounded 3-highlight summaries rendered live |
| B1 | Offline PWA scorecard (IndexedDB + Service Worker) | Local Pass (Phase 5) | Live Pass | Active SW (`cacheShellAndAssets`) + IndexedDB verified in incognito offline reload (`7,260` chars rendered) |
| B2 | Voice Ask (push-to-talk) | Local Pass (Browser feature-gated) | Live Pass | Verified `Mic` control & fallback in live UI |
| B3 | Wicket push notifications | Deferred | Deferred | Not needed before submission |

## Phase Log

- **Phase 0 (Preflight):** Completed (`350edbb`) — Git initialized, `.gitignore` and `.env.example` created, Neon `main` (`krikbuzz_dev`) + `test` (`br-flat-union-bsjizubh`) branches provisioned, Gemini model quotas verified (`gemini-3.5-flash-lite`, `gemini-3.8-flash`), `@krikbuzz/contracts` schemas & smoke tests passing, CI workflow configured.
- **Phase 1 (Core):** Completed (`9d308a1`) — Versioned SQL migration `001_init.sql` applied to Neon `main` and `test`; demo match & disposable fan accounts seeded; `scrypt` + `jose` HS256 auth/RBAC; pure cricket reducer (`applyDelivery`) + non-overlapping `DemoSimulator` transaction loop.
- **Phase 2 (Live Slice & Match Instrument UI):** Completed — Resilient DB startup retry (`waitForDatabase`), `/ws` hub with replay-before-live high-water mark buffering & durable head reconciliation, single-origin Express SPA serving, React/Vite Concept 03 Match Instrument UI (`320px–1440px`), Ball Receipt modal, Over Brass Strip, Ball Feed, Scorecard, and Reconnect Recap.
- **Phase 3 (Predictions & Leaderboard):** Completed — `POST /api/matches/:id/predictions` (shared `matches` row lock, server cycle derivation, stale cycle guard, first-ball lock, unique constraint), `GET /api/matches/:id/leaderboard`, `GET /api/matches/:id/predictions/me`, single-CTE delivery commit optimization, tactile `PredictionsPanel` + live leaderboard + auth intent preservation.
- **Phase 4 (AI & Chat):** Completed — `GeminiProvider` + `FakeTestProvider`, lease-based `CommentaryWorker` with exact-fact-set caching & grounding check, `ChatModerationService` (deterministic + LLM allow/block + 503 fail-closed), rolling 5/10s rate limiter (`429`), `GroundedAskService` (English + Hinglish + prompt-injection refusal + citations), G2 innings highlights, `ChatPanel` & `AskPanel` UI.
- **Phase 5 (Finish Instrument, PWA & Polish):** Completed (`cfb477d`) — Offline PWA shell (`manifest.webmanifest`, `sw.js`, `icon.svg`) + IndexedDB public scorecard cache (`offlineCache.ts`), Voice Ask push-to-talk fallback, `/` keyboard shortcut, `ErrorBoundary`, Docker/Nginx ops configs (`ops/Dockerfile`, `ops/docker-compose.yml`, `ops/nginx.conf`), and full E2E verification (`phase5-full.spec.ts`).
- **Phase 6 (Verification & Secret Scan):** Completed — Full regression suite (`typecheck`, `lint`, `test:unit`, `test:contract`, `test:integration`, `build`, `test:ws50`, `test:e2e`) and Git history secret scan (`SECRET_SCAN_CLEAN`) all passed. Live public deployment & live Gemini smoke (`test:ai-live`) remain pending host deployment & `LLM_API_KEY`.
- **Phase 7 (Documentation & Handover):** Completed (`3eee37e`) — Wrote [README.md](../README.md), [ARCHITECTURE.md](../ARCHITECTURE.md), and [docs/AI_USAGE.md](AI_USAGE.md).
- **Phase 8 (Production Hardening, GitHub Release & Azure VM Deployment):** Complete and live verified on `vm-algions-staging` (`https://krikbuzz-acio.indiasouthcentral.cloudapp.azure.com`):
  - Preserved existing Algions deployment (`pg_dump` DB dump `72K` + `/opt/algions` tarball `5.8K` backed up in `/var/backups/algions/`, containers stopped via `docker compose stop`, `algions-azure_pgdata_azure` volume preserved untouched).
  - Deployed prebuilt GHCR image (`ghcr.io/areeb8792/aciokrikbuzz/app:latest`, CI run `51961417970`) alongside memory-tuned PostgreSQL 17 (`shared_buffers=256MB`, `512m` limit, internal network only; port `5432` confirmed closed externally) and Caddy 2 Let's Encrypt HTTPS/WSS proxy (`128m` limit).
  - Configured VM swap tuning (`vm.swappiness=20`, `2047 MiB` swap active), daily `03:15 UTC` compressed `pg_dump` backups (`/var/backups/krikbuzz/`, 14-day retention), logrotate, 2-minute `/api/ready` watchdog, restricted NSG SSH (`Allow-SSH-Restricted`), and confirmed zero Azure auto-shutdown schedules.
  - Caught and fixed production CSP `font-src 'self' data:` (Vite inlined `@fontsource` fonts), SW precaching of `/assets/*` (`sw.js`), and inline feed metadata block layout (`instrument.css`), verified visually in [prod-desktop-1440.png](evidence/prod-desktop-1440.png) and [prod-mobile-390.png](evidence/prod-mobile-390.png).
  - Measured live VM footprint under 50-client WSS load: `139.86 MiB` total containers (`krikbuzz-app` `43.47 MiB` / `0.21%` CPU, `krikbuzz-caddy` `26.73 MiB` / `0.02%` CPU, `krikbuzz-postgres` `69.66 MiB` / `0.69%` CPU), `1,111 MiB` system RAM free, `12.6 MiB` swap used.

## Verification Evidence Log

| Date (IST) | Gate / Command | Env | Commit | Result | Evidence |
|---|---|---|---|---|---|
| 2026-12-26 15:55 | `npm run typecheck --workspace=@krikbuzz/contracts && npm run lint && npm run test:contract` | Local Node 24.24.0 | `350edbb` | PASS (5/5) | `tests/contract/contracts.test.ts` |
| 2026-12-26 15:58 | `npm run typecheck && npm run lint && npm run test:unit && npm run test:contract && npm run test:integration` | Local Node 24.24.0 + Neon `test` | `9d308a1` | PASS (14/14) | Unit 7/7, Contract 5/5, Integration 2/2 |
| 2026-12-26 16:15 | `npm run test:integration && npm run test:ws50` | Local Node 24.24.0 + Neon `test` | `99eccc2` | PASS | Integration 4/4; WS50: 50 clients × 60 balls = 3000/3000, max publish 5ms, max commit 891ms |
| 2026-12-26 16:19 | `npm run build --workspace=@krikbuzz/web && npm run test:e2e` | Chromium 161 + Neon `test` | `99eccc2` | PASS (1/1) | `phase2-instrument.spec.ts` |
| 2026-12-26 16:39 | `npm run typecheck && npm run lint && npm run test:unit && npm run test:contract && npm run test:integration && npm run build` | Local Node 24.24.0 + Neon `test` | `a364a19` | PASS (17/17) | Unit 7/7, Contract 5/5, Integration 5/5 (`phase3-predictions.test.ts`) |
| 2026-12-26 16:45 | `npm run typecheck && npm run lint && npm run test:unit && npm run test:contract && npm run test:integration && npm run build` | Local Node 24.24.0 + Neon `test` | `de3e309` | PASS (19/19) | Unit 7/7, Contract 5/5, Integration 7/7 (`phase4-ai-chat.test.ts`) |
| 2026-12-26 16:48 | `npm run build --workspace=@krikbuzz/web && npm run test:e2e` | Chromium 161 + Neon `test` | `cfb477d` | PASS (2/2) | `phase2-instrument.spec.ts` + `phase5-full.spec.ts` |
| 2026-12-26 16:52 | Secret scan + `typecheck && lint && test:unit && test:contract && test:integration && build && test:ws50 && test:e2e` | Local Node 24.24.0 + Neon `test` + Chromium 161 | `3eee37e` | PASS (21/21 + WS50 3000/3000) | `SECRET_SCAN_CLEAN`; WS50 publish max 5ms (`ge1000ms: 0`), commit max 842ms |
| 2026-12-26 18:05 | `npm audit` + `typecheck && lint && test:unit && test:contract && test:integration && build` + bundle scan + `test:e2e` | Local Node 24.24.0 + Neon `test` + Chromium 161 | `57a2a81` | PASS (24/24) | `npm audit`: 0 vulnerabilities; `BUNDLE_SECRET_SCAN_CLEAN`; Unit 10/10 (`security.test.ts`), Contract 5/5, Integration 7/7 (incl. WS origin 403), E2E 2/2; `1440px` & `390px` screenshots verified |
| 2026-12-26 18:19 | `npm run test:ai-live && npm run typecheck && npm run lint` | Live Gemini API + Neon `test` | `fc5ca73` | PASS (3/3) | Live `gemini-3.5-flash-lite` + `gemini-3.8-flash`: commentary 1090ms/2719ms, 6-ball batch 1383ms (593/228 tokens), cacheHits=1, live moderation allow/block, live Ask English+Hinglish+injection refusal |
| 2026-12-26 18:39 | `npm run test:ai-audit` + full checks (`typecheck`, `lint`, `unit`, `contract`, `integration`, `build`) | Live Gemini API + Neon `test` | `59f005b` | PASS | 60s sustained audit: 30/30 balls, 6 API calls (`avgBatchSize: 5.2`), `aiErrors: 0`, `quotaBackoffs: 0`, `queueAfterDrain: 0`, 5k-ball cache hit `86.9%` (`1292` hashes); full check suite green |
| 2026-12-26 19:59 | `npm run typecheck && npm run lint && npm run test:e2e` + CI (`51961417970`) | Local + GitHub Actions + GHCR | `646a87f` | PASS | `verify` (`51s`) + `docker` GHCR publish (`32s`); E2E `2/2` passed |
| 2026-12-26 20:05 | Live acceptance + incognito Playwright + external `WS50_ORIGIN` | Azure `vm-algions-staging` HTTPS/WSS | `646a87f` | PASS (3000/3000) | `WS50` external: 3000/3000, `0` missing/dup/out-of-order, publish `p50: 65ms` / `max: 235ms` (`ge1000ms: 0`), commit `max: 242ms`; `0` console/network errors; offline PWA `true` (`7,260` chars); screenshots [prod-desktop-1440.png](evidence/prod-desktop-1440.png) & [prod-mobile-390.png](evidence/prod-mobile-390.png) |

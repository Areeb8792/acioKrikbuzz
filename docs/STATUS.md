# Krikbuzz Live — Verification & Delivery Status

**Deadline:** Sunday 27 December 2026, 11:59 PM IST  
**Live Availability Target:** Through 31 January 2027 inclusive  
**Database:** Neon PostgreSQL 17 (`proud-hat-75724343`, `aws-ap-southeast-1`) — `main` branch (`krikbuzz_dev`) & isolated `test` branch (`br-flat-union-bsjizubh`)  
**AI Provider:** Google Gemini (`gemini-3.5-flash-lite` for commentary/moderation, `gemini-3.8-flash` for Ask/summaries; awaiting `LLM_API_KEY` for live verification)

## Requirement Matrix

| ID | Area | Local Status | Live Status | Notes / Blocker |
|---|---|---|---|---|
| M1 | Auth & roles (`signup`, `login`, Bearer, `fan`/`admin` RBAC) | Local Pass (Phase 1) | Untested | Verified on Neon `test` branch (`phase1-core.test.ts`) |
| M2 | Live feed, pure reducer, durable sequence, REST replay | Local Pass (Phase 1) | Untested | Verified scoring fixtures, durable commit, restart & `/balls?since=` |
| M3 | Realtime WSS fan-out (<1s), 50-client proof, reconnect replay | Untested | Untested | Planned in Phase 2 & 6 |
| M4 | Predictions, first-ball lock, scoring (10/3/0), leaderboard | Partial (Phase 1 engine settles) | Untested | Full API + concurrent race + UI in Phase 3 |
| M5 | Fan chat, 5/10s rate limit (429), AI moderation (422) | Untested | Untested | Planned in Phase 4 |
| M6 | AI commentary (non-blocking) & grounded Ask the match | Blocked (no `LLM_API_KEY` yet) | Untested | Deterministic adapter & tests in Phase 4; live Gemini smoke awaits key |
| M7 | UX, mobile/desktop responsiveness, a11y, tests, docs | Untested | Untested | Planned in Phase 2–7 |
| G1 | Two-instance WS scaling with Redis pub/sub | Deferred | Untested | Optional after M1–M7 |
| G2 | AI innings summary (3 grounded highlights) | Untested | Untested | Planned after M1–M7 |
| B1 | Offline PWA scorecard (IndexedDB + Service Worker) | Untested | Untested | Primary bonus candidate |
| B2 | Voice Ask (push-to-talk) | Untested | Untested | Optional bonus |
| B3 | Wicket push notifications | Untested | Untested | Optional bonus |

## Phase Log

- **Phase 0 (Preflight):** Completed (`350edbb`) — Git initialized, `.gitignore` and `.env.example` created, Neon `main` (`krikbuzz_dev`) + `test` (`br-flat-union-bsjizubh`) branches provisioned, Gemini model quotas verified (`gemini-3.5-flash-lite`, `gemini-3.8-flash`), `@krikbuzz/contracts` schemas & smoke tests passing, CI workflow configured.
- **Phase 1 (Core):** Completed — Versioned SQL migration `001_init.sql` applied to Neon `main` and `test`; demo match & disposable fan accounts seeded; `scrypt` + `jose` HS256 auth/RBAC; pure cricket reducer (`applyDelivery`) + non-overlapping `DemoSimulator` transaction loop; `typecheck`, `lint`, `test:unit`, `test:contract`, `test:integration` all passing.

## Verification Evidence Log

| Date (IST) | Gate / Command | Env | Commit | Result | Evidence |
|---|---|---|---|---|---|
| 2026-12-26 15:55 | `npm run typecheck --workspace=@krikbuzz/contracts && npm run lint && npm run test:contract` | Local Node 24.24.0 | `350edbb` | PASS (5/5) | `tests/contract/contracts.test.ts` all 5 contract schema checks passed |
| 2026-12-26 15:58 | `npm run typecheck && npm run lint && npm run test:unit && npm run test:contract && npm run test:integration` | Local Node 24.24.0 + Neon `test` (`br-flat-union-bsjizubh`) | Phase 1 | PASS (14/14) | Unit 7/7 (`reducer.test.ts`, `auth.test.ts`), Contract 5/5 (`contracts.test.ts`), Integration 2/2 (`phase1-core.test.ts`) |

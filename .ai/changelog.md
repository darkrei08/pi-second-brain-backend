# Change & refactor log

> Notable changes and refactors, newest first. This is memory, not a release
> changelog: capture *why* and *what to know next time*, not every commit.
> `aimem save "<title>" "<body>"` appends here.

<!-- ## YYYY-MM-DD — <title>
     What changed, why, and any gotcha a future contributor must know. -->

## 2026-12-11 — Postgres connector store adapter (playbook #94)

Added `src/connectors/paperless/postgres-connector-store.js`: opt-in
Postgres-backed store behind `CONNECTOR_STORE=postgres` + `DATABASE_URL`
(`createConnectorStoreFromEnv`); unset/`memory` still returns the Map
store unchanged, so the production path is untouched. `pg` was already a
declared dependency (`^8.23.1`); it is loaded by dynamic import at
`init()` with a clear error if missing. Same method names and sync call
shape as the Map store: an in-memory cache (delegated to the Map store)
loaded at `init()`, write-behind upserts to self-created
`connector_documents`/`connector_aliases`/`connector_quarantine`/
`connector_cursor` tables, `flush()` full-syncs (capturing in-place
engine mutations), `close()` flushes. Gotchas: reads are cache reads
(second writer not seen until re-`init()`); the sync engine does not call
`flush()` itself. Tests: 9 fake-pool unit tests (CRUD equivalence vs
Map, round-trip, env factory) + live `postgres:16` integration test
(skipped without `TEST_DATABASE_URL`/`DATABASE_URL`); full suite 173
pass / 34 skipped / 0 fail. Live archive_checksum (disposable Paperless
v3.5.1, OCR'd PNG): DB value == archive-file sha256 == connector
offline/engine tuple value (PASS); API v10 exposes no `archive_checksum`
(recorded separately in the playbook evidence).

## 2026-12-11 — Paperless Tier T connector (WF-09, playbook #94)

Added `src/connectors/paperless/` (client, sync engine, in-memory store,
README) + 16 tests covering the WF-09 list. Why: Paperless stays canonical
DMS, Second Brain canonical retrieval; connector syncs via webhook hints +
reconciliation with fencing, mass-loss guard, cross-boundary dedup refusal.
Gotchas: trash route is `GET /api/trash/` (live-verified); soft-delete does
not bump `modified`; purge is implemented as a tombstone vault (dropped on
hard-delete, tuple key removed so equal-tuple reappearance re-ingests).
Postgres adapter intentionally not built yet (interface only, mapping in
connector README); live webhook payload NOT RUN (workflow created, no
delivery observed). Full suite: 157 pass / 33 skipped / 0 fail.

## 2026-12-11 — Connector reconcile scheduler (playbook #94, live follow-up)

Added in-engine scheduler lifecycle to `sync-engine.js`: `startScheduler()`/
`stopScheduler()` run `reconcile()` on two unref'd `setInterval` timers -
frequent sweep (default hourly) and daily full reconcile (default 24 h).
Cadences configurable via options or `PAPERLESS_CONNECTOR_RECONCILE_INTERVAL_MS`
/ `PAPERLESS_CONNECTOR_FULL_RECONCILE_INTERVAL_MS` env (invalid values fail
creation). Ticks never overlap an in-flight pass (skipped + counted in
`schedulerStats`); tick errors are recorded/reported via `onSchedulerError`,
never thrown into the loop. Gotcha: BOTH cadences run the same authoritative
full-diff `reconcile()`; the `modified__gte` incremental sweep is still NOT a
separate mode. Why: residual of playbook #94 - deployed cadence was proposed
only. Live follow-up in the playbook repo proved webhook delivery on a
disposable Paperless v3.5.1 stack (root causes: `use_params` default ignores
body, missing host-gateway extra_hosts, loopback-only listener bind,
`as_json:true` JSON-string payload). Postgres adapter still NOT VERIFIED
(in-memory Map store unchanged). Tests: +6 scheduler lifecycle tests;
connector suite 23/23, full suite 164 pass / 33 skipped / 0 fail.

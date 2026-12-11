# Change & refactor log

> Notable changes and refactors, newest first. This is memory, not a release
> changelog: capture *why* and *what to know next time*, not every commit.
> `aimem save "<title>" "<body>"` appends here.

<!-- ## YYYY-MM-DD — <title>
     What changed, why, and any gotcha a future contributor must know. -->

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

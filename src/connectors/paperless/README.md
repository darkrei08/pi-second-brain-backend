# Paperless -> Second Brain connector (Tier T)

Implements the WF-09 contract in the playbook repo
(`docs/document-intelligence/second-brain-connector.md`): hybrid webhook
hint + scheduled reconciliation, natural-key identity, revision tuples.

## Files

- `paperless-client.js`: REST client over `fetch` (API v10): `listDocuments`
  (ordering `modified,id`, `page_size`, `modified__gte`, `full_perms=true`),
  `getDocument(id, {version})` (effective-version resolution, also exported
  as `resolveEffectiveVersion`), `listTrash()` (configurable path +
  candidate fallback on 404). `401/403` raise `PaperlessCredentialError`
  (distinct type: pause, never tombstone); `404` raises
  `PaperlessNotFoundError`.
- `connector-store.js`: store interface + in-memory implementation.
  Documents keyed by `natural_key` (`<boundary>|paperless-<instance>|<root>`)
  and `backend_urn` (`urn:pi-second-brain:paperless:<boundary>/paperless-<instance>/<root>`),
  `version_ref = <urn>#v<version_id>`, per-version segments (via the existing
  `segmentDocument` on normalised Paperless `content`), embedding rows via
  the injected embedder (`{model_id, dimensions, inputs} -> vectors[]`, the
  `embedding-client.js` shape), revision tuple
  `(version_id, checksum, archive_checksum, sha256(normalised text))`,
  permission-snapshot hash, cursor, aliases, quarantine.
- `sync-engine.js`: `reconcile()` (full diff classification per spec §2:
  create / content-update / metadata-only / revoke / delete / hard-delete /
  restore-equal / restore-changed / alias), `handleWebhook(payload)` +
  `createWebhookHttpHandler(engine)` (`node:http`), retrieval guard
  `queryDocuments(boundaryClass, predicate)`, connector-local
  `resolveConnectorCitation` (the existing `citation-resolver.js` only
  accepts active `urn:document:` results, so it cannot express
  superseded/revoked/deleted stubs).

## Interpretation notes (where the spec needed a decision)

- **Fence-then-purge vs equal-tuple restore.** Spec §2/WF-09 test 2-3 require
  both purge-on-revoke/delete and no-re-embed restore with identical row
  ids. Resolution: purge moves segments/embeddings out of the active
  version into a tombstone `vault` (active rows read zero, retrieval
  returns nothing, citations stub). An equal-tuple restore moves them back
  without calling the embedder. The vault is dropped on hard-delete
  confirmation (trash emptied). If your deployment requires physical
  erasure at purge time, equal-tuple restore must re-embed instead -
  segment/embedding ids stay identical either way (both are deterministic).
- **Permission-snapshot diff while still visible** is treated as a
  metadata/projection update, not a revoke: with the connector's own token,
  an actual revoke makes the document vanish from the visible list (that is
  the revoke path). Snapshot direction (grant vs revoke) cannot be derived
  from a hash.
- **Mass-loss guard** (default threshold `0.2`, config): >20% of previously
  visible ids vanished unexplained (not in trash) -> fence the vanished set
  as `access_revoked` with `pending_operator_confirmation`, purge nothing,
  do not advance the cursor. `engine.confirmPendingFences()` (or
  `reconcile({confirmMassLoss: true})`) then classifies them as deletions.
  `401/403` aborts the pass as `paused` with no tombstoning.
- **Out-of-order webhooks**: tuple already committed -> no-op
  (`duplicate-superseded`); lower numeric version id than current -> no-op
  (`stale-out-of-order`); never rolls back.
- **Cursor** advances only at the end of a successful full pass (or, on the
  webhook path, monotonically to the processed document) - never on
  `paused` / `mass_loss_guard` outcomes.
- **Tier T only**: text is Paperless `content`; no page/bbox is ever
  emitted; the connector runs no OCR.

## Configuration

```js
createSyncEngine({
  client,                  // createPaperlessClient(...)
  instance,                // e.g. 'convega' -> component paperless-convega
  boundaryClass,           // default boundary (per-doc boundary:<class> tag
                           // or boundary_class custom field overrides it)
  embedder,                // async ({model_id, dimensions, inputs}) => vectors
  embeddingModelId, embeddingDimensions,
  maxSegmentChars = 1200,
  massLossThreshold = 0.2,
  crossRootHashDedup = true,
  pageSize = 1000,
  reconcileIntervalMs,       // frequent sweep cadence (see Scheduler)
  fullReconcileIntervalMs,   // daily full-reconcile cadence
  onSchedulerError           // optional (error) => void
});
createPaperlessClient({
  baseUrl,                 // e.g. http://localhost:18081
  token,                   // OR tokenEnv: 'PAPERLESS_CONNECTOR_TOKEN'
  apiVersion = '10',
  trashPath = '/api/trash/', trashPathCandidates = [...]
});
```

The token comes from config/env by name and is never logged (errors carry
only the HTTP status).

## Scheduler

`engine.startScheduler()` / `engine.stopScheduler()` run the authoritative
`reconcile()` on two `setInterval` timers (both `unref()`'d, so they never
keep the host process alive): a frequent sweep (default hourly) and a daily
full reconcile (default 24 h). Cadences are configurable per-engine
(`reconcileIntervalMs`, `fullReconcileIntervalMs`) or by env
(`PAPERLESS_CONNECTOR_RECONCILE_INTERVAL_MS`,
`PAPERLESS_CONNECTOR_FULL_RECONCILE_INTERVAL_MS`, milliseconds; invalid
values fail engine creation). Both ticks run the same full-diff
`reconcile()` - the `modified__gte` incremental sweep is still not a
separate mode. Ticks never overlap: a tick arriving while a pass is in
flight is skipped and counted in `engine.schedulerStats` (also: errors,
last tick times, running flag). Tick errors are recorded in
`schedulerStats.lastError` and reported to `onSchedulerError`, never
thrown into the timer loop. Start/stop are idempotent and restartable.
Live evidence (playbook #94): deployed-cadence operation on a host is
still an operator decision; in-engine wiring + lifecycle are unit-tested
(`test/connectors/paperless-scheduler.test.js`). Dedicated Paperless user per spec §5: global View
Documents only, no Add/Edit/Delete/Workflows/Admin, not superuser (minimal
permission set still NOT VERIFIED live).

## Live discovery (2026-12-11, disposable v3.5.1 stack)

Run in the playbook worktree `stacks/paperless` with project `paperless-conn`,
`PAPERLESS_PORT=18081` (verified free first; 8000 was occupied by an
unrelated stack), profile-a override, superuser created, one `.txt`
fixture ingested via `consume/`, then trashed via the API. Stack removed
with `docker compose down -v` afterwards; no leftover containers.

- **Trash route literal: YES - `GET /api/trash/`** returns `200`
  `{count,next,previous,results:[document...]}`; trashed rows carry
  `deleted_at`. `/api/trash/documents/` also returned `200` with the same
  list; `/api/documents/trash/` returned `404`. Schema (`/api/schema/`)
  lists only `/api/trash/` (`get`, `post` for restore/empty actions).
- **`DELETE /api/documents/{id}/` returns `204`** and soft-deletes into
  trash. `modified` was byte-identical before and after the delete:
  soft-delete does NOT bump `modified` (now VERIFIED, was NOT VERIFIED).
- **List/detail shape (API v10)**: root carries `content` (latest version's
  text, present in list rows too), `versions:[{id, added, version_label,
  checksum, is_root}]`. No root-level `checksum`; no `archive_checksum` on
  the version entry of a text document (NOT VERIFIED for archived PDFs).
  Permissions field is `permissions:{view:{users,groups},change:{...}}`
  (not `set_permissions`); `owner` may be `null`; `created` is a date only
  (`2026-12-11`). The engine tolerates all of this (checksum falls back
  version-entry -> root; permission snapshot accepts both field names;
  timestamps fall back `created` -> `modified`) and does not depend on
  list-row `content` (detail fetch only for changed ids).
- **Webhook**: workflow creation VERIFIED live (`POST /api/workflows/`
  -> `201`): a webhook action requires the nested object
  `"actions":[{"type":4,"webhook":{"url":...,"as_json":true,"body":...}}]`
  (flat fields -> `400` "Webhook data is required for webhook actions");
  trigger `{"type":2}` is Document Added. The server stored
  `use_params:true` despite the body being set. **Live delivery: NOT
  RECEIVED** - a host listener on `127.0.0.1:18099` (reachable in
  principle via `host.docker.internal:host-gateway` extra_hosts) got no
  POST within ~150s of ingesting the fixture; cause undetermined
  (params-vs-body mode, host routing, or async workflow failure).
  So the exact wire payload dictating `{{doc_id}}` substitution remains
  NOT RUN; `extractWebhookDocumentId` stays tolerant by design.

## Postgres mapping

Status (2026-12-11, #94): **Postgres adapter implemented, opt-in only;
default remains the in-memory Map store.**
`postgres-connector-store.js` (`createPostgresConnectorStore`,
`createConnectorStoreFromEnv`) exposes the same method names and
synchronous call shape as the Map store: `await store.init()` loads the
cache from four self-created tables (`connector_documents` keyed by
`natural_key` with the full record as JSONB, `connector_aliases`,
`connector_quarantine`, `connector_cursor`), mutating calls enqueue
upserts and schedule a flush, and `await store.flush()` /
`await store.close()` persist (flush also full-syncs the cache, capturing
in-place mutations the engine makes through returned references). The
`pg` driver (declared dependency `^8.23.1`) is loaded by dynamic import
at `init()`; if it is missing, `init()` fails with a clear error.
Selection is by env flag only:

```js
import { createConnectorStoreFromEnv } from './postgres-connector-store.js';
const store = createConnectorStoreFromEnv(process.env); // CONNECTOR_STORE=postgres + DATABASE_URL
await store.init?.(); // no-op for the Map store
```

Unset/`memory`/`map` returns the Map store unchanged (no production
behaviour change); `postgres` without `DATABASE_URL` (and no injected
pool) throws immediately; unknown values throw. Limitations, honestly:
reads are cache reads (another process writing the same tables is not
seen until a fresh `init()`), and the sync engine does not call
`flush()` itself - callers using the Postgres store with the engine must
flush on shutdown/periodically. The pre-existing product schema
(`documents`/`segments`/`segment_embeddings` via `createStorage`) is
untouched; connector state lives in the side tables above. Covered by
`test/connectors/postgres-connector-store.test.js` (fake-pool CRUD
equivalence vs the Map store, 9 tests) and
`test/integration/postgres-connector-store.test.js` (live database,
skipped when no `TEST_DATABASE_URL`/`DATABASE_URL`).

## NOT RUN

- Webhook wire payload on delivery: NOT RUN / not received (see above;
  workflow creation shape IS verified). The async workflow failure mode
  was not diagnosed.
- `archive_checksum` via API v10: NOT EXPOSED live (2026-12-11,
  disposable v3.5.1 stack, OCR'd PNG): detail/list carry no
  `archive_checksum` on root or version entries, so the live tuple
  component stays `null`. DB-level equivalence IS verified: Paperless
  DB `archive_checksum` equals the sha256 of the archive file in the
  container, and the connector offline/engine tuple path carries that
  same value (`resolveEffectiveVersion` + `tupleKeyOf`). Playbook
  evidence: `benchmarks/connector-live-evidence-94.md` section 9.
- Minimal Paperless permission set for the dedicated connector user
  (discovery used a superuser token).
- Rate limits and clock-skew bounds. Postgres persistence is opt-in
  (see Postgres mapping above; Map remains the default). Hourly/daily cadence wiring is
  implemented in-engine (see Scheduler); deployed host/cadence choice
  remains an operator decision.
- The `modified__gte` fast-path sweep as a separate mode: `reconcile()`
  always does the full diff (authoritative); the client accepts
  `modifiedGte` for a future incremental sweep.

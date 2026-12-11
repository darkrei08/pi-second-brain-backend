// Tier T Paperless -> Second Brain sync engine (spec sections 2, 4, 5).
// Hybrid transport: webhook hints re-fetch by id; scheduled reconciliation
// is authoritative for delete/revoke. Cursor advances only after a full
// pass commits (in-memory store: the state writes themselves).

import { segmentDocument } from '../../segment-document.js';
import { PaperlessCredentialError, resolveEffectiveVersion } from './paperless-client.js';
import {
  backendUrn,
  createConnectorStore,
  currentVersion,
  dropVault,
  instanceComponent,
  naturalKey,
  permissionSnapshotHash,
  purgeDerivedData,
  queryDocuments as storeQueryDocuments,
  restoreDerivedData,
  resolveConnectorCitation,
  sha256Hex,
  versionRef
} from './connector-store.js';

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

export function normaliseText(text) {
  return String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

export function extractWebhookDocumentId(payload) {
  if (typeof payload === 'number' || (typeof payload === 'string' && /^\d+$/.test(payload.trim()))) {
    return Number(String(payload).trim());
  }
  if (!payload || typeof payload !== 'object') return null;
  const candidates = [
    payload.doc_id, payload.document_id, payload.documentId, payload.id,
    payload.doc?.id, payload.document?.id, payload.document?.document_id
  ];
  for (const c of candidates) {
    if (c !== null && c !== undefined && String(c).trim() !== '') {
      const n = Number(c);
      return Number.isFinite(n) ? n : String(c);
    }
  }
  return null;
}

function isCredentialError(error) {
  return error instanceof PaperlessCredentialError ||
    error?.name === 'PaperlessCredentialError' ||
    error?.status === 401 || error?.status === 403;
}

function isNotFound(error) {
  return error?.name === 'PaperlessNotFoundError' || error?.status === 404;
}

function sanitizeOpaque(value) {
  return String(value).replace(/[^A-Za-z0-9._~-]/g, '-').replace(/^-+/, '') || 'x';
}

function sanitizeLabel(value, fallback) {
  const cleaned = String(value ?? '').replace(/[/\\\u0000-\u001f\u007f]/g, '-').replace(/\.\./g, '-').trim();
  return cleaned && cleaned !== '-' ? cleaned : fallback;
}

function validTimestamp(value, fallback) {
  return typeof value === 'string' && RFC3339.test(value) && !Number.isNaN(Date.parse(value)) ? value : fallback;
}

function extractTags(raw) {
  if (!Array.isArray(raw?.tags)) return [];
  return raw.tags.map((t) => (typeof t === 'object' && t !== null ? String(t.slug ?? t.name ?? '') : String(t)))
    .filter(Boolean);
}

// Boundary class: beside-Paperless manifest/config default, overridden by
// an explicit per-document marker (boundary:<class> tag or custom field).
export function extractBoundaryClass(raw, fallback) {
  for (const tag of extractTags(raw)) {
    if (tag.startsWith('boundary:') && tag.length > 'boundary:'.length) return tag.slice('boundary:'.length);
  }
  const cf = raw?.custom_fields;
  const fromObject = cf && !Array.isArray(cf) ? (cf.boundary_class ?? cf.boundary ?? cf.tenant_boundary_class) : null;
  if (fromObject) return String(fromObject);
  if (Array.isArray(cf)) {
    const hit = cf.find((f) => f && ['boundary_class', 'boundary', 'tenant_boundary_class'].includes(f.key ?? f.name));
    if (hit?.value) return String(hit.value);
  }
  return fallback;
}

function tupleKeyOf(tuple) {
  return [tuple.version_id, tuple.checksum ?? '', tuple.archive_checksum ?? '', tuple.text_sha256 ?? ''].join('|');
}

function listTupleOf(raw) {
  const eff = resolveEffectiveVersion(raw);
  return { version_id: eff.version_id, checksum: eff.checksum, archive_checksum: eff.archive_checksum };
}

function asResults(body) {
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body.results)) return body.results;
  return [];
}

export function createWebhookHttpHandler(engine, { maxBodyBytes = 1024 * 1024 } = {}) {
  return async function webhookHandler(req, res) {
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxBodyBytes) return send(413, { error: 'body too large' });
      chunks.push(chunk);
    }
    let payload;
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
    } catch {
      return send(400, { error: 'invalid JSON body' });
    }
    try {
      const result = await engine.handleWebhook(payload);
      return send(result.action.startsWith('ignored') ? 400 : 200, result);
    } catch (error) {
      if (isCredentialError(error)) return send(503, { error: 'credential failure; connector paused' });
      return send(500, { error: 'webhook handling failed' });
    }
  };
}

const HOURLY_RECONCILE_MS = 60 * 60 * 1000;
const DAILY_RECONCILE_MS = 24 * HOURLY_RECONCILE_MS;

function resolveIntervalMs(value, envName, fallback, label) {
  if (value !== undefined) {
    if (!(typeof value === 'number' && Number.isFinite(value) && value > 0)) {
      throw new TypeError(`${label} must be a positive number of milliseconds`);
    }
    return value;
  }
  const fromEnv = process.env[envName];
  if (fromEnv === undefined || fromEnv === '') return fallback;
  const parsed = Number(fromEnv);
  if (!(Number.isFinite(parsed) && parsed > 0)) {
    throw new TypeError(`${envName} must be a positive number of milliseconds`);
  }
  return parsed;
}

export function createSyncEngine({
  client,
  store = createConnectorStore(),
  instance,
  boundaryClass,
  embedder,
  embeddingModelId = 'deterministic-fake',
  embeddingDimensions = 3,
  maxSegmentChars = 1200,
  massLossThreshold = 0.2,
  crossRootHashDedup = true,
  pageSize = 1000,
  reconcileIntervalMs,
  fullReconcileIntervalMs,
  onSchedulerError
} = {}) {
  if (!client || typeof client.listDocuments !== 'function' || typeof client.getDocument !== 'function') {
    throw new TypeError('client must provide listDocuments() and getDocument()');
  }
  if (!instance) throw new TypeError('instance is required');
  if (!boundaryClass) throw new TypeError('boundaryClass is required');
  if (typeof embedder !== 'function') throw new TypeError('embedder function is required');
  if (!(massLossThreshold > 0 && massLossThreshold <= 1)) {
    throw new TypeError('massLossThreshold must be in (0, 1]');
  }
  const instComp = instanceComponent(instance);
  const stats = { embeddingCalls: 0, commits: 0 };
  const sweepIntervalMs = resolveIntervalMs(
    reconcileIntervalMs, 'PAPERLESS_CONNECTOR_RECONCILE_INTERVAL_MS', HOURLY_RECONCILE_MS, 'reconcileIntervalMs');
  const dailyIntervalMs = resolveIntervalMs(
    fullReconcileIntervalMs, 'PAPERLESS_CONNECTOR_FULL_RECONCILE_INTERVAL_MS', DAILY_RECONCILE_MS, 'fullReconcileIntervalMs');
  if (onSchedulerError !== undefined && typeof onSchedulerError !== 'function') {
    throw new TypeError('onSchedulerError must be a function');
  }

  async function embedTexts(texts) {
    stats.embeddingCalls += 1;
    const vectors = await embedder({
      model_id: embeddingModelId,
      dimensions: embeddingDimensions,
      inputs: texts
    });
    if (!Array.isArray(vectors) || vectors.length !== texts.length) {
      throw new Error('embedder must return one vector per input');
    }
    return vectors;
  }

  function newRecord(raw, boundary) {
    const nk = naturalKey(boundary, instance, raw.id);
    const urn = backendUrn(boundary, instance, raw.id);
    const rec = {
      natural_key: nk,
      backend_urn: urn,
      boundary_class: boundary,
      instance: instComp,
      root_id: raw.id,
      state: 'active',
      pending_operator_confirmation: false,
      hard_delete_confirmed: false,
      title: raw.title ?? null,
      modified: raw.modified ?? null,
      created: raw.created ?? null,
      tags: extractTags(raw),
      perm_hash: permissionSnapshotHash(raw),
      current_version_key: null,
      versions: {},
      committed_tuple_keys: [],
      quarantine: null
    };
    store.saveDocument(rec);
    return rec;
  }

  function updateMetadata(rec, raw) {
    rec.title = raw.title ?? rec.title;
    rec.modified = raw.modified ?? rec.modified;
    rec.created = raw.created ?? rec.created;
    rec.tags = extractTags(raw);
    rec.perm_hash = permissionSnapshotHash(raw);
  }

  // Segment + embed a fetched detail document; commit as a new version.
  async function ingestDetail(rec, rawList, detail) {
    const eff = resolveEffectiveVersion(detail ?? rawList);
    const text = normaliseText(eff.content ?? '');
    const textHash = sha256Hex(text);
    const tuple = {
      version_id: eff.version_id,
      checksum: eff.checksum,
      archive_checksum: eff.archive_checksum,
      text_sha256: textHash
    };
    const key = tupleKeyOf(tuple);
    if (rec.committed_tuple_keys.includes(key)) return { committed: false, reason: 'duplicate-tuple' };

    const prior = currentVersion(rec);
    const kind = prior ? 'revision' : 'initial';
    const supersedes = prior?.revision_tuple.checksum
      ? (/^[0-9a-f]{64}$/i.test(prior.revision_tuple.checksum)
        ? `sha256:${prior.revision_tuple.checksum.toLowerCase()}`
        : prior.revision_tuple.checksum)
      : null;

    const versionKey = `${eff.version_id}:${textHash.slice(0, 16)}`;
    const vref = versionRef(rec.backend_urn, eff.version_id);
    let segments = [];
    let embeddings = [];
    if (text.trim().length > 0) {
      const createdAt = validTimestamp(rawList.created ?? detail?.created, validTimestamp(rawList.modified, '1970-01-01T00:00:00Z'));
      const mappedId = `urn:document:${sanitizeOpaque(rec.backend_urn)}-v${sanitizeOpaque(eff.version_id)}-${textHash.slice(0, 12)}`;
      const segResult = segmentDocument({
        document_id: mappedId,
        text,
        source_label: sanitizeLabel(rawList.title ?? rawList.file_name, `paperless-${rec.root_id}`),
        source_hash: `sha256:${textHash}`,
        lineage: { parser: 'paperless-content@1', model: null },
        created_at: createdAt,
        retention: { owner_id: sanitizeOpaque(rec.instance), state: 'active' }
      }, { max_segment_chars: maxSegmentChars });
      segments = segResult.segments;
      const vectors = await embedTexts(segments.map((s) => s.text));
      embeddings = segments.map((seg, i) => ({
        id: `urn:embedding:${seg.id}:${embeddingModelId}`,
        segment_id: seg.id,
        model_id: embeddingModelId,
        dimensions: embeddingDimensions,
        vector: vectors[i]
      }));
    }

    if (prior) prior.state = 'superseded';
    const version = {
      version_id: eff.version_id,
      version_ref: vref,
      kind,
      state: 'active',
      revision_tuple: tuple,
      tuple_key: key,
      perm_hash: permissionSnapshotHash(rawList),
      supersedes_content_hash: kind === 'revision' ? supersedes : null,
      segments,
      embeddings,
      segment_ids: segments.map((s) => s.id),
      vault: null
    };
    rec.versions[versionKey] = version;
    rec.current_version_key = versionKey;
    rec.committed_tuple_keys.push(key);
    rec.quarantine = null;
    stats.commits += 1;
    return { committed: true, version };
  }

  async function ingestWithQuarantine(rec, rawList) {
    const detail = await client.getDocument(rawList.id);
    try {
      return await ingestDetail(rec, rawList, detail);
    } catch (error) {
      if (isCredentialError(error)) throw error;
      rec.quarantine = { reason: String(error?.message ?? error), at_root_id: rec.root_id };
      store.quarantineDocument(rec.natural_key, { reason: rec.quarantine.reason, tuple_key: null });
      return { committed: false, reason: 'quarantined', error };
    }
  }

  function listMatchesStored(rec, rawList) {
    const v = currentVersion(rec);
    if (!v) return false;
    const lt = listTupleOf(rawList);
    return String(lt.version_id) === String(v.revision_tuple.version_id) &&
      (lt.checksum ?? null) === (v.revision_tuple.checksum ?? null) &&
      (lt.archive_checksum ?? null) === (v.revision_tuple.archive_checksum ?? null);
  }

  async function collectAll(listFn) {
    const out = [];
    let page = 1;
    for (;;) {
      const body = await listFn({ page, pageSize, ordering: 'modified,id' });
      const results = asResults(body);
      out.push(...results);
      const next = body && !Array.isArray(body) ? body.next : null;
      if (!next || results.length === 0) break;
      page += 1;
    }
    return out;
  }

  // Operator confirmation for a mass-loss fence: confirmed vanished docs
  // become deletions (tombstone, derived data purged to vault).
  function confirmPendingFences() {
    const confirmed = [];
    for (const rec of store.listDocuments()) {
      if (rec.instance !== instComp || !rec.pending_operator_confirmation) continue;
      rec.state = 'deleted';
      rec.pending_operator_confirmation = false;
      purgeDerivedData(rec);
      confirmed.push(rec.natural_key);
    }
    return confirmed;
  }

  async function reconcile({ confirmMassLoss = false } = {}) {
    let visible;
    let trash;
    try {
      visible = await collectAll((opts) => client.listDocuments(opts));
      trash = await collectAll((opts) => client.listTrash(opts));
    } catch (error) {
      if (isCredentialError(error)) return { status: 'paused', reason: 'credential_failure', classifications: {} };
      throw error;
    }

    const visibleById = new Map(visible.map((d) => [String(d.id), d]));
    const trashIds = new Set(trash.map((d) => String(d.id)));
    const prev = store.listDocuments().filter((r) => r.instance === instComp && r.state !== undefined);
    const previouslyVisible = prev.filter((r) => r.state === 'active' && !r.pending_operator_confirmation);
    const vanished = previouslyVisible.filter(
      (r) => !visibleById.has(String(r.root_id)) && !trashIds.has(String(r.root_id))
    );

    // Mass-loss guard runs before any purge.
    if (!confirmMassLoss && previouslyVisible.length > 0 &&
        vanished.length / previouslyVisible.length > massLossThreshold) {
      const fenced = [];
      for (const rec of vanished) {
        rec.state = 'access_revoked';
        rec.pending_operator_confirmation = true;
        fenced.push(rec.natural_key);
      }
      return {
        status: 'mass_loss_guard',
        fenced,
        vanished: vanished.length,
        previously_visible: previouslyVisible.length,
        threshold: massLossThreshold,
        classifications: {}
      };
    }

    const classifications = {};

    // Visible documents: create / alias / restore / metadata-only / update.
    for (const raw of visible) {
      const boundary = extractBoundaryClass(raw, boundaryClass);
      const nk = naturalKey(boundary, instance, raw.id);
      let rec = store.getDocument(nk) ?? store.findByRoot(instance, raw.id);

      const alias = store.getAlias(nk);
      if (alias && !rec) {
        const lt = listTupleOf(raw);
        if ((lt.checksum ?? null) === (alias.checksum ?? null)) {
          classifications[nk] = 'alias';
          continue;
        }
        store.deleteAlias(nk); // content diverged from the dedup target: own document now
      }

      if (!rec) {
        const lt = listTupleOf(raw);
        if (crossRootHashDedup && lt.checksum) {
          const target = store.findAcceptedByChecksum(boundary, lt.checksum);
          if (target && target.natural_key !== nk) {
            store.saveAlias({
              natural_key: nk,
              target_natural_key: target.natural_key,
              boundary_class: boundary,
              checksum: lt.checksum,
              instance: instComp,
              root_id: raw.id
            });
            classifications[nk] = 'alias';
            continue;
          }
        }
        rec = newRecord(raw, boundary);
        const res = await ingestWithQuarantine(rec, raw);
        classifications[nk] = res.committed ? 'create' : (res.reason === 'quarantined' ? 'quarantined' : 'unchanged');
        continue;
      }

      const wasDeleted = rec.state === 'deleted';
      const wasRevoked = rec.state === 'access_revoked';
      if (wasDeleted || wasRevoked) {
        rec.hard_delete_confirmed = false;
        if (listMatchesStored(rec, raw)) {
          const v = currentVersion(rec);
          rec.state = 'active';
          rec.pending_operator_confirmation = false;
          updateMetadata(rec, raw);
          if (v?.vault) restoreDerivedData(rec);
          else if (!v?.segments?.length && !v?.embeddings?.length) {
            // Vault dropped (hard-delete confirmed): deterministic re-ingest.
            await ingestWithQuarantine(rec, raw);
          }
          classifications[nk] = wasDeleted ? 'restore-from-trash-equal' : 'revocation-restored-equal';
        } else {
          rec.state = 'active';
          rec.pending_operator_confirmation = false;
          const res = await ingestWithQuarantine(rec, raw);
          classifications[nk] = res.committed ? (wasDeleted ? 'restore-from-trash-changed' : 'content-update') : 'quarantined';
        }
        continue;
      }

      // Active and visible.
      if (listMatchesStored(rec, raw)) {
        const before = JSON.stringify([rec.title, rec.modified, rec.perm_hash, rec.tags]);
        updateMetadata(rec, raw);
        const after = JSON.stringify([rec.title, rec.modified, rec.perm_hash, rec.tags]);
        classifications[nk] = before === after ? 'unchanged' : 'metadata-only';
      } else {
        const res = await ingestWithQuarantine(rec, raw);
        if (res.committed) {
          updateMetadata(rec, raw);
          classifications[nk] = 'content-update';
        } else {
          classifications[nk] = res.reason === 'quarantined' ? 'quarantined' : 'unchanged';
        }
      }
    }

    // Trash: fence + tombstone + purge.
    for (const rec of prev) {
      if (!trashIds.has(String(rec.root_id))) continue;
      if (rec.state === 'active' || rec.state === 'access_revoked') {
        rec.state = 'deleted';
        rec.pending_operator_confirmation = false;
        purgeDerivedData(rec);
        classifications[rec.natural_key] = 'delete';
      }
    }

    // Vanished and not in trash: single revoke (explained) or hard-delete.
    for (const rec of prev) {
      if (visibleById.has(String(rec.root_id)) || trashIds.has(String(rec.root_id))) continue;
      if (rec.state === 'active') {
        rec.state = 'access_revoked';
        purgeDerivedData(rec);
        classifications[rec.natural_key] = 'revoke';
      } else if (rec.state === 'deleted' && !rec.hard_delete_confirmed) {
        dropVault(rec);
        rec.hard_delete_confirmed = true;
        classifications[rec.natural_key] = 'hard-delete';
      }
      // already access_revoked: stays fenced, no-op
    }

    // Cursor advances only now, after the full pass committed.
    let best = null;
    for (const raw of visible) {
      const cand = { modified: raw.modified ?? null, id: raw.id };
      if (!best) best = cand;
      else if (String(cand.modified ?? '') > String(best.modified ?? '') ||
               (cand.modified === best.modified && Number(cand.id) > Number(best.id))) best = cand;
    }
    if (best) store.setCursor(best);

    return { status: 'ok', classifications, cursor: store.getCursor() };
  }

  function advanceCursor(raw) {
    const cand = { modified: raw?.modified ?? null, id: raw?.id ?? null };
    const cur = store.getCursor();
    if (!cur || String(cand.modified ?? '') > String(cur.modified ?? '') ||
        (cand.modified === cur.modified && Number(cand.id) > Number(cur.id))) {
      store.setCursor(cand);
    }
  }

  async function handleWebhook(payload) {
    const docId = extractWebhookDocumentId(payload);
    if (docId === null) return { action: 'ignored-no-id' };
    let detail;
    try {
      detail = await client.getDocument(docId);
    } catch (error) {
      if (isCredentialError(error)) throw error;
      if (isNotFound(error)) return { action: 'not-found', doc_id: docId };
      throw error;
    }
    const boundary = extractBoundaryClass(detail, boundaryClass);
    const nk = naturalKey(boundary, instance, detail.id ?? docId);
    let rec = store.getDocument(nk) ?? store.findByRoot(instance, detail.id ?? docId);

    if (store.getAlias(nk) && !rec) return { action: 'noop', classification: 'alias', doc_id: docId };

    if (!rec) {
      const lt = listTupleOf(detail);
      if (crossRootHashDedup && lt.checksum) {
        const target = store.findAcceptedByChecksum(boundary, lt.checksum);
        if (target && target.natural_key !== nk) {
          store.saveAlias({
            natural_key: nk, target_natural_key: target.natural_key,
            boundary_class: boundary, checksum: lt.checksum,
            instance: instComp, root_id: detail.id ?? docId
          });
          return { action: 'alias', doc_id: docId };
        }
      }
      rec = newRecord(detail, boundary);
      const res = await ingestDetail(rec, detail, detail).catch((e) => ({ committed: false, reason: 'quarantined', error: e }));
      if (res.error && isCredentialError(res.error)) throw res.error;
      if (res.error && !isCredentialError(res.error)) {
        rec.quarantine = { reason: String(res.error.message ?? res.error), at_root_id: rec.root_id };
      }
      if (res.committed) advanceCursor(detail);
      return { action: res.committed ? 'ingested' : 'noop', classification: 'create', doc_id: docId };
    }

    if (rec.state !== 'active') {
      // A visible document arriving by webhook while fenced/tombstoned is
      // a restore: equal tuple un-fences without re-embedding, a changed
      // tuple falls through to the content-update path below.
      const cur = currentVersion(rec);
      const eff0 = resolveEffectiveVersion(detail);
      const key0 = tupleKeyOf({
        version_id: eff0.version_id, checksum: eff0.checksum,
        archive_checksum: eff0.archive_checksum,
        text_sha256: sha256Hex(normaliseText(eff0.content ?? ''))
      });
      if (cur && key0 === cur.tuple_key &&
          !(cur.vault === null && rec.state === 'deleted' && rec.hard_delete_confirmed)) {
        rec.state = 'active';
        rec.pending_operator_confirmation = false;
        rec.hard_delete_confirmed = false;
        if (cur.vault) restoreDerivedData(rec);
        updateMetadata(rec, detail);
        advanceCursor(detail);
        return { action: 'ingested', classification: 'restore-equal', doc_id: docId };
      }
      if (cur && key0 === cur.tuple_key) {
        return { action: 'noop', classification: 'fenced', doc_id: docId };
      }
      rec.state = 'active';
      rec.pending_operator_confirmation = false;
      rec.hard_delete_confirmed = false;
    }

    const eff = resolveEffectiveVersion(detail);
    const textHash = sha256Hex(normaliseText(eff.content ?? ''));
    const incomingKey = tupleKeyOf({
      version_id: eff.version_id, checksum: eff.checksum,
      archive_checksum: eff.archive_checksum, text_sha256: textHash
    });
    const current = currentVersion(rec);
    if (current && incomingKey === current.tuple_key) {
      const before = JSON.stringify([rec.title, rec.modified, rec.perm_hash]);
      updateMetadata(rec, detail);
      advanceCursor(detail);
      const changed = before !== JSON.stringify([rec.title, rec.modified, rec.perm_hash]);
      return { action: 'noop', classification: changed ? 'metadata-only' : 'unchanged', doc_id: docId };
    }
    if (rec.committed_tuple_keys.includes(incomingKey)) {
      return { action: 'noop', classification: 'duplicate-superseded', doc_id: docId };
    }
    const curVersion = current ? Number(current.revision_tuple.version_id) : null;
    const incVersion = Number(eff.version_id);
    if (curVersion !== null && Number.isFinite(curVersion) && Number.isFinite(incVersion) && incVersion < curVersion) {
      return { action: 'noop', classification: 'stale-out-of-order', doc_id: docId };
    }
    const res = await ingestDetail(rec, detail, detail);
    updateMetadata(rec, detail);
    if (res.committed) advanceCursor(detail);
    return { action: res.committed ? 'ingested' : 'noop', classification: 'content-update', doc_id: docId };
  }

  // Connector lifecycle scheduler (spec section 4): a frequent reconcile
  // sweep plus a daily full reconcile. Both ticks run the same
  // authoritative full-diff reconcile() (the modified__gte incremental
  // sweep is still NOT a separate mode; see README). Ticks never overlap:
  // a tick arriving while a pass is in flight is skipped and counted.
  // Timers are unref'd so a started scheduler never keeps the host
  // process alive on its own. Errors are recorded, never thrown into
  // the timer loop.
  const schedulerStats = {
    running: false, sweepIntervalMs, dailyIntervalMs,
    sweepTicks: 0, fullTicks: 0, skippedTicks: 0, reconcileStarts: 0,
    errors: 0, lastError: null, lastSweepAt: null, lastFullAt: null
  };
  let sweepTimer = null;
  let dailyTimer = null;
  let reconcileInFlight = false;

  async function schedulerTick(kind) {
    if (kind === 'sweep') schedulerStats.sweepTicks += 1;
    else schedulerStats.fullTicks += 1;
    if (reconcileInFlight) {
      schedulerStats.skippedTicks += 1;
      return;
    }
    reconcileInFlight = true;
    schedulerStats.reconcileStarts += 1;
    try {
      await reconcile();
      const at = new Date().toISOString();
      if (kind === 'sweep') schedulerStats.lastSweepAt = at;
      else schedulerStats.lastFullAt = at;
    } catch (error) {
      schedulerStats.errors += 1;
      schedulerStats.lastError = String(error?.message ?? error);
      if (onSchedulerError) {
        try { onSchedulerError(error); } catch { /* error callback must not break the loop */ }
      }
    } finally {
      reconcileInFlight = false;
    }
  }

  function startScheduler() {
    if (schedulerStats.running) return false;
    sweepTimer = setInterval(() => { void schedulerTick('sweep'); }, sweepIntervalMs);
    dailyTimer = setInterval(() => { void schedulerTick('full'); }, dailyIntervalMs);
    sweepTimer.unref?.();
    dailyTimer.unref?.();
    schedulerStats.running = true;
    return true;
  }

  function stopScheduler() {
    if (!schedulerStats.running) return false;
    clearInterval(sweepTimer);
    clearInterval(dailyTimer);
    sweepTimer = null;
    dailyTimer = null;
    schedulerStats.running = false;
    return true;
  }

  return {
    reconcile,
    startScheduler,
    stopScheduler,
    schedulerStats,
    handleWebhook,
    confirmPendingFences,
    queryDocuments: (boundary, predicate) => storeQueryDocuments(store, boundary, predicate),
    resolveCitation: (ref) => resolveConnectorCitation(store, ref),
    stats,
    store
  };
}

export { createConnectorStore };

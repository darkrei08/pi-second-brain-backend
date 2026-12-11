// Connector store abstraction + in-memory implementation.
//
// Postgres mapping status: the existing schema (documents / segments /
// segment_embeddings, retention_state in active|tombstone|purged) cannot
// hold connector state (natural_key, aliases, per-version superseded
// segments, access_revoked, permission snapshots, cursor, restore vault)
// without a new migration. No migration is invented here; see README.md
// "Postgres mapping" for the proposed mapping. This module is the
// interface a future Postgres adapter must implement:
//   getDocument(naturalKey), getByBackendUrn(urn), findByRoot(id),
//   listDocuments(), saveDocument(rec), saveAlias(a), getAlias(nk),
//   findAcceptedByChecksum(boundary, checksum), getCursor(), setCursor(c),
//   snapshot(). In-memory "commit" = the state write itself.

import { createHash } from 'node:crypto';

const COMPONENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;

export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function requireComponent(value, name) {
  if (typeof value !== 'string' || !COMPONENT_PATTERN.test(value) || value.includes('|')) {
    throw new TypeError(`${name} must be a single opaque component without '|'`);
  }
}

export function instanceComponent(instance) {
  requireComponent(String(instance), 'instance');
  const bare = String(instance).replace(/^paperless-/, '');
  requireComponent(bare, 'instance');
  return `paperless-${bare}`;
}

export function naturalKey(boundaryClass, instance, rootId) {
  requireComponent(boundaryClass, 'boundaryClass');
  return `${boundaryClass}|${instanceComponent(instance)}|${String(rootId)}`;
}

export function backendUrn(boundaryClass, instance, rootId) {
  requireComponent(boundaryClass, 'boundaryClass');
  return `urn:pi-second-brain:paperless:${boundaryClass}/${instanceComponent(instance)}/${String(rootId)}`;
}

export function versionRef(urn, versionId) {
  return `${urn}#v${String(versionId)}`;
}

function normalizePrincipal(principal) {
  if (principal === null || principal === undefined) return null;
  if (typeof principal === 'object') return String(principal.username ?? principal.id ?? principal.slug ?? '');
  return String(principal);
}

function normalizeGrantSet(grant) {
  if (!grant || typeof grant !== 'object') return null;
  const out = {};
  for (const key of Object.keys(grant).sort()) {
    const v = grant[key];
    out[key] = Array.isArray(v) ? v.map(normalizePrincipal).sort() : normalizePrincipal(v);
  }
  return out;
}

// Permission snapshot from a list row: owner + set_permissions/permissions.
// Tags and title are deliberately excluded (metadata-only changes must not
// alter the permission hash).
export function extractPermissionSnapshot(raw) {
  const perms = raw?.set_permissions ?? raw?.permissions ?? null;
  return {
    owner: normalizePrincipal(raw?.owner ?? null),
    set_permissions: perms && typeof perms === 'object' ? normalizeGrantSet(perms) : null
  };
}

export function permissionSnapshotHash(raw) {
  return sha256Hex(stableStringify(extractPermissionSnapshot(raw)));
}

// Move derived rows (segments/embeddings) out of the retrievable version
// into the tombstone vault. Active rows become empty, so retrieval and
// row counts over the active version read zero. The vault exists only for
// an equal-tuple restore without re-embedding (WF-09 tests 2-3); it is
// dropped on hard-delete confirmation.
export function purgeDerivedData(record) {
  const version = record.versions[record.current_version_key];
  if (!version || version.vault) return;
  version.vault = { segments: version.segments, embeddings: version.embeddings };
  version.segments = [];
  version.embeddings = [];
}

export function restoreDerivedData(record) {
  const version = record.versions[record.current_version_key];
  if (!version?.vault) return false;
  version.segments = version.vault.segments;
  version.embeddings = version.vault.embeddings;
  version.vault = null;
  return true;
}

export function dropVault(record) {
  const version = record.versions[record.current_version_key];
  if (!version) return;
  version.vault = null;
  // Derived data is gone, so this tuple is no longer committed: an
  // equal-tuple reappearance must re-ingest instead of restoring an
  // empty vault as a phantom active document with zero segments.
  if (version.tuple_key && Array.isArray(record.committed_tuple_keys)) {
    record.committed_tuple_keys = record.committed_tuple_keys.filter(
      (key) => key !== version.tuple_key
    );
  }
}

export function currentVersion(record) {
  return record?.versions?.[record.current_version_key] ?? null;
}

export function createConnectorStore() {
  const documents = new Map(); // natural_key -> record
  const aliases = new Map(); // natural_key -> alias record
  const quarantine = new Map(); // natural_key -> {reason, tuple_key}
  let cursor = null;

  const store = {
    getDocument(nk) {
      return documents.get(nk) ?? null;
    },
    getByBackendUrn(urn) {
      for (const rec of documents.values()) if (rec.backend_urn === urn) return rec;
      return null;
    },
    findByRoot(instance, rootId) {
      const comp = instanceComponent(instance);
      for (const rec of documents.values()) {
        if (rec.instance === comp && String(rec.root_id) === String(rootId)) return rec;
      }
      return null;
    },
    listDocuments() {
      return [...documents.values()].sort((a, b) => a.natural_key.localeCompare(b.natural_key));
    },
    saveDocument(rec) {
      documents.set(rec.natural_key, rec);
      return rec;
    },
    saveAlias(alias) {
      aliases.set(alias.natural_key, alias);
      return alias;
    },
    getAlias(nk) {
      return aliases.get(nk) ?? null;
    },
    deleteAlias(nk) {
      return aliases.delete(nk);
    },
    listAliases() {
      return [...aliases.values()].sort((a, b) => a.natural_key.localeCompare(b.natural_key));
    },
    findAcceptedByChecksum(boundaryClass, checksum) {
      if (!checksum) return null;
      for (const rec of documents.values()) {
        if (rec.boundary_class !== boundaryClass || rec.state !== 'active') continue;
        const v = currentVersion(rec);
        if (v && v.revision_tuple.checksum === checksum) return rec;
      }
      return null;
    },
    quarantineDocument(nk, entry) {
      quarantine.set(nk, entry);
    },
    getQuarantine(nk) {
      return quarantine.get(nk) ?? null;
    },
    listQuarantine() {
      return [...quarantine.entries()]
        .map(([natural_key, e]) => ({ natural_key, ...e }))
        .sort((a, b) => a.natural_key.localeCompare(b.natural_key));
    },
    getCursor() {
      return cursor;
    },
    setCursor(next) {
      cursor = next;
    },
    snapshot() {
      return {
        documents: store.listDocuments().map((r) => structuredClone(r)),
        aliases: store.listAliases().map((a) => structuredClone(a)),
        quarantine: store.listQuarantine()
      };
    }
  };
  return store;
}

// Retrieval guard: only active documents in exactly the requested boundary
// class, only their current version's segments. Fenced (access_revoked),
// deleted, superseded and aliased content is never returned.
export function queryDocuments(store, boundaryClass, predicate = null) {
  let test;
  if (predicate === null || predicate === undefined) test = () => true;
  else if (typeof predicate === 'function') test = predicate;
  else if (typeof predicate === 'string') {
    const needle = predicate.toLowerCase();
    test = (seg) => seg.text.toLowerCase().includes(needle);
  } else if (typeof predicate === 'object' && typeof predicate.contains === 'string') {
    const needle = predicate.contains.toLowerCase();
    test = (seg) => seg.text.toLowerCase().includes(needle);
  } else {
    throw new TypeError('predicate must be a function, string, {contains}, or null');
  }

  const out = [];
  for (const rec of store.listDocuments()) {
    if (rec.boundary_class !== boundaryClass || rec.state !== 'active') continue;
    const version = currentVersion(rec);
    if (!version || version.state !== 'active') continue;
    for (const seg of version.segments) {
      const view = {
        ...seg,
        backend_urn: rec.backend_urn,
        natural_key: rec.natural_key,
        version_ref: version.version_ref,
        boundary_class: rec.boundary_class,
        root_id: rec.root_id
      };
      if (test(view)) out.push(view);
    }
  }
  return out;
}

// Connector-local citation resolution. The existing resolveCitations()
// (src/citation-resolver.js) validates urn:document: ids and demands
// active retention, so it cannot express superseded/revoked/deleted
// stubs; this resolver returns text only for the active current version.
export function resolveConnectorCitation(store, ref) {
  const segmentId = typeof ref === 'string' ? ref : (ref?.segment_id ?? ref?.id);
  if (!segmentId || typeof segmentId !== 'string') {
    throw new TypeError('citation ref must provide a segment_id');
  }
  for (const rec of store.listDocuments()) {
    for (const version of Object.values(rec.versions)) {
      const pools = [
        { segments: version.segments, vaulted: false },
        ...(version.vault ? [{ segments: version.vault.segments, vaulted: true }] : [])
      ];
      for (const pool of pools) {
        const seg = pool.segments.find((s) => s.id === segmentId);
        if (!seg) continue;
        const stub = {
          segment_id: segmentId,
          backend_urn: rec.backend_urn,
          natural_key: rec.natural_key,
          version_ref: version.version_ref,
          document_id: seg.document_id
        };
        if (rec.state === 'deleted') return { state: 'deleted', ...stub };
        if (rec.state === 'access_revoked') return { state: 'access_revoked', ...stub };
        if (pool.vaulted || version.state === 'superseded') return { state: 'superseded', ...stub };
        return { state: 'active', ...stub, segment: seg, version_ref: version.version_ref };
      }
      // Vault dropped on hard-delete: the retained segment id list still
      // resolves to the tombstone stub (never to text).
      if (Array.isArray(version.segment_ids) && version.segment_ids.includes(segmentId)) {
        const stub = {
          segment_id: segmentId,
          backend_urn: rec.backend_urn,
          natural_key: rec.natural_key,
          version_ref: version.version_ref,
          document_id: null
        };
        if (rec.state === 'deleted') return { state: 'deleted', ...stub };
        if (rec.state === 'access_revoked') return { state: 'access_revoked', ...stub };
        if (version.state === 'superseded') return { state: 'superseded', ...stub };
      }
    }
  }
  return { state: 'not_found', segment_id: segmentId };
}

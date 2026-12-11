// Postgres-backed connector store adapter (#94).
//
// Same method names and synchronous call shape as the in-memory Map store
// in connector-store.js (createConnectorStore): the sync engine reads and
// mutates records by reference, so this adapter keeps an in-memory cache
// (delegated to a Map store) loaded by `await store.init()`, then persists
// write-behind: every mutating call enqueues an upsert and schedules a
// flush on a microtask, and `await store.flush()` drains the queue plus a
// full sync of the cache (which captures in-place mutations the engine
// makes without calling saveDocument). `await store.close()` flushes and
// ends the pool if this adapter created it. Reads are cache reads: a
// second process writing the same tables is not seen until init().
//
// Selected only explicitly: createConnectorStoreFromEnv() returns the Map
// store unless CONNECTOR_STORE=postgres (with DATABASE_URL), so the
// production path is unchanged by default. The `pg` driver is loaded by
// dynamic import at init() (it is a declared dependency, pg ^8.23.1); if
// it is missing init() fails with a clear error instead of a raw
// module-not-found from an unrelated stack.

import { createConnectorStore } from './connector-store.js';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS connector_documents (
  natural_key TEXT PRIMARY KEY,
  backend_urn TEXT NOT NULL,
  boundary_class TEXT NOT NULL,
  instance TEXT NOT NULL,
  root_id TEXT NOT NULL,
  state TEXT NOT NULL,
  record JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS connector_documents_backend_urn_idx
  ON connector_documents (backend_urn);
CREATE INDEX IF NOT EXISTS connector_documents_instance_root_idx
  ON connector_documents (instance, root_id);
CREATE TABLE IF NOT EXISTS connector_aliases (
  natural_key TEXT PRIMARY KEY,
  record JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS connector_quarantine (
  natural_key TEXT PRIMARY KEY,
  entry JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS connector_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cursor JSONB NOT NULL
)`;

const UPSERT_DOCUMENT_SQL = `
INSERT INTO connector_documents (natural_key, backend_urn, boundary_class, instance, root_id, state, record)
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (natural_key) DO UPDATE SET
  backend_urn = EXCLUDED.backend_urn,
  boundary_class = EXCLUDED.boundary_class,
  instance = EXCLUDED.instance,
  root_id = EXCLUDED.root_id,
  state = EXCLUDED.state,
  record = EXCLUDED.record`;

const UPSERT_ALIAS_SQL = `
INSERT INTO connector_aliases (natural_key, record) VALUES ($1, $2)
ON CONFLICT (natural_key) DO UPDATE SET record = EXCLUDED.record`;

const DELETE_ALIAS_SQL = 'DELETE FROM connector_aliases WHERE natural_key = $1';
const SELECT_ALIAS_KEYS_SQL = 'SELECT natural_key FROM connector_aliases';

const UPSERT_QUARANTINE_SQL = `
INSERT INTO connector_quarantine (natural_key, entry) VALUES ($1, $2)
ON CONFLICT (natural_key) DO UPDATE SET entry = EXCLUDED.entry`;

const UPSERT_CURSOR_SQL = `
INSERT INTO connector_cursor (id, cursor) VALUES (1, $1)
ON CONFLICT (id) DO UPDATE SET cursor = EXCLUDED.cursor`;

function documentParams(rec) {
  return [
    rec.natural_key,
    rec.backend_urn ?? '',
    rec.boundary_class ?? '',
    rec.instance ?? '',
    String(rec.root_id ?? ''),
    rec.state ?? '',
    structuredClone(rec)
  ];
}

async function loadPgPool(connectionString) {
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch (error) {
    throw new Error(
      "CONNECTOR_STORE=postgres requires the 'pg' package (declared dependency); " +
      'install dependencies or set CONNECTOR_STORE=memory',
      { cause: error }
    );
  }
  return new pg.Pool({ connectionString });
}

export function createPostgresConnectorStore({ pool: injectedPool, connectionString, databaseUrl } = {}) {
  const cs = connectionString ?? databaseUrl ?? null;
  if (!injectedPool && !cs) {
    throw new Error(
      'Postgres connector store requires DATABASE_URL (or connectionString) or an injected pool; ' +
      'set CONNECTOR_STORE=memory to use the in-memory store'
    );
  }
  let pool = injectedPool ?? null;
  let ownedPool = false;
  let ready = false;
  let closed = false;
  let initPromise = null;
  let flushPromise = null;
  let flushScheduled = false;
  const queue = [];
  const delegate = createConnectorStore();

  const store = {
    lastFlushError: null,

    async init() {
      if (initPromise) return initPromise;
      initPromise = (async () => {
        if (!pool) {
          pool = await loadPgPool(cs);
          ownedPool = true;
        }
        await pool.query(SCHEMA_SQL);
        const docs = await pool.query(
          'SELECT record FROM connector_documents ORDER BY natural_key'
        );
        for (const row of docs.rows) delegate.saveDocument(row.record);
        const aliases = await pool.query(
          'SELECT record FROM connector_aliases ORDER BY natural_key'
        );
        for (const row of aliases.rows) delegate.saveAlias(row.record);
        const quarantine = await pool.query(
          'SELECT natural_key, entry FROM connector_quarantine ORDER BY natural_key'
        );
        for (const row of quarantine.rows) {
          delegate.quarantineDocument(row.natural_key, row.entry);
        }
        const cursor = await pool.query(
          'SELECT cursor FROM connector_cursor WHERE id = 1'
        );
        if (cursor.rows.length > 0) delegate.setCursor(cursor.rows[0].cursor);
        ready = true;
        return store;
      })();
      return initPromise;
    },

    async flush() {
      requireReady();
      if (flushPromise) return flushPromise;
      flushPromise = (async () => {
        try {
          do {
            while (queue.length > 0) {
              const job = queue.shift();
              await pool.query(job.sql, job.params);
            }
            // Full sync: captures in-place record mutations made through
            // references returned by the cache (the sync-engine pattern).
            for (const rec of delegate.listDocuments()) {
              await pool.query(UPSERT_DOCUMENT_SQL, documentParams(rec));
            }
            const aliasKeys = new Set();
            for (const alias of delegate.listAliases()) {
              aliasKeys.add(alias.natural_key);
              await pool.query(UPSERT_ALIAS_SQL, [alias.natural_key, structuredClone(alias)]);
            }
            const existingAliases = await pool.query(SELECT_ALIAS_KEYS_SQL);
            for (const row of existingAliases.rows) {
              if (!aliasKeys.has(row.natural_key)) {
                await pool.query(DELETE_ALIAS_SQL, [row.natural_key]);
              }
            }
            for (const entry of delegate.listQuarantine()) {
              const { natural_key, ...rest } = entry;
              await pool.query(UPSERT_QUARANTINE_SQL, [natural_key, structuredClone(rest)]);
            }
            const cursor = delegate.getCursor();
            if (cursor !== null && cursor !== undefined) {
              await pool.query(UPSERT_CURSOR_SQL, [structuredClone(cursor)]);
            }
          } while (queue.length > 0);
          store.lastFlushError = null;
        } catch (error) {
          store.lastFlushError = error;
          throw error;
        } finally {
          flushPromise = null;
        }
      })();
      return flushPromise;
    },

    async close() {
      if (closed) return;
      try {
        if (ready) await store.flush();
      } finally {
        closed = true;
        ready = false;
        if (ownedPool && pool) await pool.end();
        pool = null;
      }
    },

    getDocument(nk) {
      requireReady();
      return delegate.getDocument(nk);
    },
    getByBackendUrn(urn) {
      requireReady();
      return delegate.getByBackendUrn(urn);
    },
    findByRoot(instance, rootId) {
      requireReady();
      return delegate.findByRoot(instance, rootId);
    },
    listDocuments() {
      requireReady();
      return delegate.listDocuments();
    },
    saveDocument(rec) {
      requireReady();
      if (!rec || typeof rec.natural_key !== 'string' || rec.natural_key.length === 0) {
        throw new TypeError('document record must have a natural_key');
      }
      const saved = delegate.saveDocument(rec);
      enqueue(UPSERT_DOCUMENT_SQL, documentParams(rec));
      scheduleFlush();
      return saved;
    },
    saveAlias(alias) {
      requireReady();
      const saved = delegate.saveAlias(alias);
      enqueue(UPSERT_ALIAS_SQL, [alias.natural_key, structuredClone(alias)]);
      scheduleFlush();
      return saved;
    },
    getAlias(nk) {
      requireReady();
      return delegate.getAlias(nk);
    },
    deleteAlias(nk) {
      requireReady();
      const removed = delegate.deleteAlias(nk);
      enqueue(DELETE_ALIAS_SQL, [nk]);
      scheduleFlush();
      return removed;
    },
    listAliases() {
      requireReady();
      return delegate.listAliases();
    },
    findAcceptedByChecksum(boundaryClass, checksum) {
      requireReady();
      return delegate.findAcceptedByChecksum(boundaryClass, checksum);
    },
    quarantineDocument(nk, entry) {
      requireReady();
      delegate.quarantineDocument(nk, entry);
      enqueue(UPSERT_QUARANTINE_SQL, [nk, structuredClone(entry)]);
      scheduleFlush();
    },
    getQuarantine(nk) {
      requireReady();
      return delegate.getQuarantine(nk);
    },
    listQuarantine() {
      requireReady();
      return delegate.listQuarantine();
    },
    getCursor() {
      requireReady();
      return delegate.getCursor();
    },
    setCursor(next) {
      requireReady();
      delegate.setCursor(next);
      enqueue(UPSERT_CURSOR_SQL, [structuredClone(next)]);
      scheduleFlush();
    },
    snapshot() {
      requireReady();
      return delegate.snapshot();
    }
  };

  function requireReady() {
    if (closed) throw new Error('Postgres connector store is closed');
    if (!ready) {
      throw new Error(
        'Postgres connector store is not initialized; call await store.init() before use'
      );
    }
  }

  function enqueue(sql, params) {
    queue.push({ sql, params });
  }

  function scheduleFlush() {
    if (flushScheduled || closed) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      // Errors are kept on lastFlushError and re-raised by an explicit
      // flush(); a background flush must not crash the host process.
      void store.flush().catch(() => {});
    });
  }

  return store;
}

// Env-flag factory: default (unset, "memory" or "map") returns the
// in-memory Map store unchanged. "postgres" returns the Postgres adapter
// (caller must `await store.init()`); DATABASE_URL comes from the env
// object (or opts.connectionString / opts.pool for tests/embedders).
export function createConnectorStoreFromEnv(env = process.env, opts = {}) {
  const kind = String(env?.CONNECTOR_STORE ?? 'memory').trim().toLowerCase();
  if (kind === '' || kind === 'memory' || kind === 'map' || kind === 'in-memory') {
    return createConnectorStore();
  }
  if (kind === 'postgres' || kind === 'postgresql') {
    const connectionString = opts.connectionString ?? opts.databaseUrl ?? env.DATABASE_URL ?? null;
    if (!connectionString && !opts.pool) {
      throw new Error(
        'CONNECTOR_STORE=postgres requires DATABASE_URL to be set (or an injected pool)'
      );
    }
    return createPostgresConnectorStore({ ...opts, connectionString });
  }
  throw new Error(
    `unsupported CONNECTOR_STORE value ${JSON.stringify(kind)}; use "memory" (default) or "postgres"`
  );
}

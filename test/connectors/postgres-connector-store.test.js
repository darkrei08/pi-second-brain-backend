import assert from 'node:assert/strict';
import test from 'node:test';

import { createConnectorStore } from '../../src/connectors/paperless/connector-store.js';
import {
  createConnectorStoreFromEnv,
  createPostgresConnectorStore
} from '../../src/connectors/paperless/postgres-connector-store.js';

// In-memory fake implementing exactly the SQL surface the adapter emits.
// It stores rows by primary key like the real tables, so a second adapter
// over the same fake pool must reload the same state.
class FakePool {
  constructor() {
    this.documents = new Map(); // natural_key -> {record}
    this.aliases = new Map(); // natural_key -> record
    this.quarantine = new Map(); // natural_key -> entry
    this.cursor = null;
    this.hasCursor = false;
  }

  async query(sql, params = []) {
    const text = String(sql).trim();
    if (text.startsWith('CREATE TABLE')) return { rows: [] };
    if (text.startsWith('INSERT INTO connector_documents')) {
      this.documents.set(params[0], { record: structuredClone(params[6]) });
      return { rows: [] };
    }
    if (text.startsWith('INSERT INTO connector_aliases')) {
      this.aliases.set(params[0], structuredClone(params[1]));
      return { rows: [] };
    }
    if (text.startsWith('INSERT INTO connector_quarantine')) {
      this.quarantine.set(params[0], structuredClone(params[1]));
      return { rows: [] };
    }
    if (text.startsWith('INSERT INTO connector_cursor')) {
      this.cursor = structuredClone(params[0]);
      this.hasCursor = true;
      return { rows: [] };
    }
    if (text.startsWith('SELECT record FROM connector_documents')) {
      const rows = [...this.documents.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, v]) => ({ record: structuredClone(v.record) }));
      return { rows };
    }
    if (text.startsWith('SELECT record FROM connector_aliases')) {
      const rows = [...this.aliases.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, v]) => ({ record: structuredClone(v) }));
      return { rows };
    }
    if (text.startsWith('SELECT natural_key, entry FROM connector_quarantine')) {
      const rows = [...this.quarantine.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([natural_key, entry]) => ({ natural_key, entry: structuredClone(entry) }));
      return { rows };
    }
    if (text.startsWith('SELECT natural_key FROM connector_aliases')) {
      return { rows: [...this.aliases.keys()].map((natural_key) => ({ natural_key })) };
    }
    if (text.startsWith('SELECT cursor FROM connector_cursor')) {
      return { rows: this.hasCursor ? [{ cursor: structuredClone(this.cursor) }] : [] };
    }
    if (text.startsWith('DELETE FROM connector_aliases')) {
      this.aliases.delete(params[0]);
      return { rows: [] };
    }
    throw new Error(`FakePool: unexpected SQL: ${text.slice(0, 80)}`);
  }

  async end() {}
}

function makeRecord(rootId, checksum) {
  const natural_key = `tenant-a|paperless-testinst|${rootId}`;
  const backend_urn = `urn:pi-second-brain:paperless:tenant-a/paperless-testinst/${rootId}`;
  const versionKey = `${rootId}:abc123`;
  return {
    natural_key,
    backend_urn,
    boundary_class: 'tenant-a',
    instance: 'paperless-testinst',
    root_id: rootId,
    state: 'active',
    pending_operator_confirmation: false,
    hard_delete_confirmed: false,
    title: `Doc ${rootId}`,
    modified: '2026-01-01T00:00:00Z',
    created: '2026-01-01',
    tags: ['boundary:tenant-a'],
    perm_hash: 'perm-hash',
    current_version_key: versionKey,
    versions: {
      [versionKey]: {
        version_id: rootId,
        version_ref: `${backend_urn}#v${rootId}`,
        kind: 'initial',
        state: 'active',
        revision_tuple: {
          version_id: rootId,
          checksum,
          archive_checksum: `arch-${checksum}`,
          text_sha256: `text-${checksum}`
        },
        tuple_key: `${rootId}|${checksum}|arch-${checksum}|text-${checksum}`,
        perm_hash: 'perm-hash',
        supersedes_content_hash: null,
        segments: [{ id: `seg-${rootId}`, text: `body ${rootId}` }],
        embeddings: [],
        segment_ids: [`seg-${rootId}`],
        vault: null
      }
    },
    committed_tuple_keys: [`${rootId}|${checksum}|arch-${checksum}|text-${checksum}`],
    quarantine: null
  };
}

// One CRUD script run against both stores; results must be identical.
function exercise(store) {
  const recA = makeRecord(1, 'checksum-a');
  const recB = makeRecord(2, 'checksum-b');
  store.saveDocument(recA);
  store.saveDocument(recB);
  // In-place mutation + re-save (the sync-engine update pattern).
  const fetched = store.getDocument(recA.natural_key);
  fetched.title = 'Doc 1 updated';
  store.saveDocument(fetched);

  const alias = {
    natural_key: 'tenant-a|paperless-testinst|3',
    target_natural_key: recA.natural_key,
    boundary_class: 'tenant-a',
    checksum: 'checksum-a',
    instance: 'paperless-testinst',
    root_id: 3
  };
  store.saveAlias(alias);
  store.quarantineDocument(recB.natural_key, { reason: 'boom', tuple_key: null });
  store.setCursor({ modified: '2026-01-02T00:00:00Z', id: 2 });

  const results = {
    getDocument: structuredClone(store.getDocument(recA.natural_key)),
    getByBackendUrn: structuredClone(store.getByBackendUrn(recB.backend_urn)),
    findByRoot: structuredClone(store.findByRoot('testinst', 1)),
    findByRootMissing: store.findByRoot('testinst', 99),
    listKeys: store.listDocuments().map((r) => r.natural_key),
    getAlias: structuredClone(store.getAlias(alias.natural_key)),
    listAliases: structuredClone(store.listAliases()),
    findAcceptedByChecksum: structuredClone(
      store.findAcceptedByChecksum('tenant-a', 'checksum-b')?.natural_key ?? null
    ),
    findAcceptedWrongBoundary: store.findAcceptedByChecksum('tenant-b', 'checksum-b'),
    findAcceptedEmpty: store.findAcceptedByChecksum('tenant-a', ''),
    getQuarantine: structuredClone(store.getQuarantine(recB.natural_key)),
    listQuarantine: structuredClone(store.listQuarantine()),
    getCursor: structuredClone(store.getCursor()),
    snapshot: store.snapshot()
  };

  const deletedAlias = store.deleteAlias(alias.natural_key);
  results.deletedAlias = deletedAlias;
  results.getAliasAfterDelete = store.getAlias(alias.natural_key);
  results.snapshotAfterDelete = store.snapshot();
  return results;
}

test('postgres adapter CRUD is equivalent to the Map store', async () => {
  const expected = exercise(createConnectorStore());

  const pool = new FakePool();
  const pgStore = createPostgresConnectorStore({ pool });
  await pgStore.init();
  const actual = exercise(pgStore);
  assert.deepEqual(actual, expected);

  await pgStore.flush();
  await pgStore.close();
});

test('postgres adapter persists and reloads identical state (round-trip)', async () => {
  const pool = new FakePool();
  const first = createPostgresConnectorStore({ pool });
  await first.init();
  const written = exercise(first);
  await first.flush();
  await first.close();

  const second = createPostgresConnectorStore({ pool });
  await second.init();
  assert.deepEqual(second.snapshot(), written.snapshotAfterDelete);
  assert.deepEqual(second.getCursor(), { modified: '2026-01-02T00:00:00Z', id: 2 });
  await second.close();
});

test('postgres adapter requires init() before use', async () => {
  const store = createPostgresConnectorStore({ pool: new FakePool() });
  assert.throws(() => store.getDocument('x'), /not initialized/);
  assert.throws(() => store.saveDocument(makeRecord(1, 'c')), /not initialized/);
  await assert.rejects(store.flush(), /not initialized/);
});

test('postgres adapter rejects records without natural_key', async () => {
  const store = createPostgresConnectorStore({ pool: new FakePool() });
  await store.init();
  assert.throws(() => store.saveDocument({}), /natural_key/);
  await store.close();
});

test('constructor without pool or DATABASE_URL fails clearly', () => {
  assert.throws(() => createPostgresConnectorStore({}), /DATABASE_URL/);
  assert.throws(() => createPostgresConnectorStore(), /DATABASE_URL/);
});

test('env factory defaults to the Map store (no behaviour change)', async () => {
  for (const env of [{}, { CONNECTOR_STORE: '' }, { CONNECTOR_STORE: 'memory' }, { CONNECTOR_STORE: 'map' }]) {
    const store = createConnectorStoreFromEnv(env);
    // Map store works synchronously with no init/flush.
    assert.equal(store.getDocument('missing'), null);
    assert.deepEqual(store.snapshot(), { documents: [], aliases: [], quarantine: [] });
  }
});

test('env factory postgres without DATABASE_URL fails clearly', () => {
  assert.throws(
    () => createConnectorStoreFromEnv({ CONNECTOR_STORE: 'postgres' }),
    /CONNECTOR_STORE=postgres requires DATABASE_URL/
  );
});

test('env factory postgres with an injected pool returns an initializable adapter', async () => {
  const store = createConnectorStoreFromEnv(
    { CONNECTOR_STORE: 'postgres' },
    { pool: new FakePool() }
  );
  await store.init();
  assert.deepEqual(store.snapshot(), { documents: [], aliases: [], quarantine: [] });
  await store.close();
});

test('env factory rejects unknown CONNECTOR_STORE values', () => {
  assert.throws(
    () => createConnectorStoreFromEnv({ CONNECTOR_STORE: 'sqlite' }),
    /unsupported CONNECTOR_STORE/
  );
});

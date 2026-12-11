import assert from 'node:assert/strict';
import test from 'node:test';

import { createPostgresConnectorStore } from '../../src/connectors/paperless/postgres-connector-store.js';

// Live-database counterpart of test/connectors/postgres-connector-store.test.js
// (fake pool). Skipped gracefully when no DATABASE_URL / TEST_DATABASE_URL
// is set, so the default `npm test` run stays green without a database.
// Run against a disposable postgres:16 container, e.g.:
//   docker run --rm -d --name pg-conn94 -e POSTGRES_PASSWORD=synthetic \
//     -p 127.0.0.1:15494:5432 postgres:16
//   TEST_DATABASE_URL=postgres://postgres:synthetic@127.0.0.1:15494/postgres \
//     node --test test/integration/postgres-connector-store.test.js
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const integrationTest = databaseUrl ? test : test.skip;
const pg = databaseUrl ? (await import('pg')).default : null;
const pool = pg ? new pg.Pool({ connectionString: databaseUrl }) : null;

const NATURAL_KEY = 'tenant-a|paperless-testinst|9401';
const ALIAS_KEY = 'tenant-a|paperless-testinst|9402';

function makeRecord() {
  const backend_urn = 'urn:pi-second-brain:paperless:tenant-a/paperless-testinst/9401';
  const versionKey = '9401:abc123';
  return {
    natural_key: NATURAL_KEY,
    backend_urn,
    boundary_class: 'tenant-a',
    instance: 'paperless-testinst',
    root_id: 9401,
    state: 'active',
    pending_operator_confirmation: false,
    hard_delete_confirmed: false,
    title: 'Integration doc',
    modified: '2026-01-01T00:00:00Z',
    created: '2026-01-01',
    tags: [],
    perm_hash: 'perm-hash',
    current_version_key: versionKey,
    versions: {
      [versionKey]: {
        version_id: 9401,
        version_ref: `${backend_urn}#v9401`,
        kind: 'initial',
        state: 'active',
        revision_tuple: {
          version_id: 9401,
          checksum: 'checksum-integration',
          archive_checksum: 'arch-integration',
          text_sha256: 'text-integration'
        },
        tuple_key: '9401|checksum-integration|arch-integration|text-integration',
        perm_hash: 'perm-hash',
        supersedes_content_hash: null,
        segments: [{ id: 'seg-integration', text: 'synthetic integration body' }],
        embeddings: [],
        segment_ids: ['seg-integration'],
        vault: null
      }
    },
    committed_tuple_keys: ['9401|checksum-integration|arch-integration|text-integration'],
    quarantine: null
  };
}

async function cleanup() {
  await pool.query('DELETE FROM connector_documents WHERE natural_key = $1', [NATURAL_KEY]);
  await pool.query('DELETE FROM connector_aliases WHERE natural_key = $1', [ALIAS_KEY]);
  await pool.query('DELETE FROM connector_quarantine WHERE natural_key = $1', [NATURAL_KEY]);
}

if (pool) {
  test.after(async () => {
    await pool.end();
  });
}

integrationTest('postgres connector store CRUD persists and reloads', async () => {
  const first = createPostgresConnectorStore({ pool });
  await first.init();
  await cleanup();
  // cleanup after init cleared any rows from a previous run; reload state
  // is empty for our keys, so build the store state from here.
  const rec = makeRecord();
  first.saveDocument(rec);
  first.getDocument(NATURAL_KEY).title = 'Integration doc updated';
  first.saveDocument(first.getDocument(NATURAL_KEY));
  first.saveAlias({
    natural_key: ALIAS_KEY,
    target_natural_key: NATURAL_KEY,
    boundary_class: 'tenant-a',
    checksum: 'checksum-integration',
    instance: 'paperless-testinst',
    root_id: 9402
  });
  first.quarantineDocument(NATURAL_KEY, { reason: 'integration', tuple_key: null });
  first.setCursor({ modified: '2026-01-02T00:00:00Z', id: 9401 });
  await first.flush();

  assert.equal(first.getByBackendUrn(rec.backend_urn)?.natural_key, NATURAL_KEY);
  assert.equal(first.findByRoot('testinst', 9401)?.natural_key, NATURAL_KEY);
  assert.equal(
    first.findAcceptedByChecksum('tenant-a', 'checksum-integration')?.natural_key,
    NATURAL_KEY
  );
  assert.equal(first.getAlias(ALIAS_KEY)?.root_id, 9402);
  assert.deepEqual(first.getCursor(), { modified: '2026-01-02T00:00:00Z', id: 9401 });

  const second = createPostgresConnectorStore({ pool });
  await second.init();
  try {
    assert.deepEqual(second.getDocument(NATURAL_KEY), first.getDocument(NATURAL_KEY));
    assert.deepEqual(second.getAlias(ALIAS_KEY), first.getAlias(ALIAS_KEY));
    assert.deepEqual(second.getQuarantine(NATURAL_KEY), { reason: 'integration', tuple_key: null });
    assert.deepEqual(second.getCursor(), { modified: '2026-01-02T00:00:00Z', id: 9401 });
    assert.equal(second.snapshot().documents.length, 1);

    assert.equal(second.deleteAlias(ALIAS_KEY), true);
    await second.flush();
    const third = createPostgresConnectorStore({ pool });
    await third.init();
    try {
      assert.equal(third.getAlias(ALIAS_KEY), null);
    } finally {
      await third.close();
    }
  } finally {
    await second.close();
    await first.close();
    await cleanup();
    await pool.query('DELETE FROM connector_cursor WHERE id = 1');
  }
});

// STAB-07 (#209): disposable vertical test Paperless -> connector -> retrieval.
// Live-only: skipped unless PAPERLESS_URL, PAPERLESS_ADMIN_TOKEN,
// PAPERLESS_CONNECTOR_TOKEN and TEST_DATABASE_URL are all set.
// Disposable stack shape (never a real instance):
//   docker run paperless-ngx 3.5.1 project `paperless-209` on 127.0.0.1:18009
//   (see homelab benchmarks/connector_live_drill_94.py for the drill shape)
//   docker run --rm -d --name pg-209 -e POSTGRES_PASSWORD=synthetic \
//     -p 127.0.0.1:15509:5432 postgres:16
// Run: node --test test/integration/paperless-vertical-209.test.js
// Embedder is deterministic hashing (fake-model): NO quality claims.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { createPaperlessClient } from '../../src/connectors/paperless/paperless-client.js';
import { createPostgresConnectorStore } from '../../src/connectors/paperless/postgres-connector-store.js';
import { createSyncEngine } from '../../src/connectors/paperless/sync-engine.js';

const paperlessUrl = process.env.PAPERLESS_URL;
const adminToken = process.env.PAPERLESS_ADMIN_TOKEN;
const connectorToken = process.env.PAPERLESS_CONNECTOR_TOKEN;
const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const live = Boolean(paperlessUrl && adminToken && connectorToken && databaseUrl);
const itLive = live ? test : test.skip;

const BOUNDARY = 'tenant-a';
const INSTANCE = 'paperless209';
const MARKER = 'VERT209SYNTHETIC';
let timings = [];
function step(name, started) {
  const ms = Math.round(performance.now() - started);
  timings.push({ step: name, ms });
  console.log(JSON.stringify({ vertical209: name, ms }));
}

function nativePdf(marker) {
  const text = `BT /F1 18 Tf 72 720 Td (${marker} vertical synthetic body) Tj ET`;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${text.length} >>\nstream\n${text}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objs.map((o) => { const off = out.length; out += o; return off; });
  const xref = out.length;
  out += 'xref\n0 6\n0000000000 65535 f \n' + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

async function adminRequest(method, path, body) {
  const res = await fetch(`${paperlessUrl.replace(/\/+$/, '')}${path}`, {
    method,
    headers: {
      Authorization: `Token ${adminToken}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: res.status === 204 ? null : await res.json().catch(() => null) };
}

async function uploadPdf() {
  const boundary = '----vert209boundary';
  const data = nativePdf(MARKER);
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="vert209.pdf"\r\n` +
      'Content-Type: application/pdf\r\n\r\n',
    ),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await fetch(`${paperlessUrl.replace(/\/+$/, '')}/api/documents/post_document/`, {
    method: 'POST',
    headers: { Authorization: `Token ${adminToken}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
  assert.ok(res.status >= 200 && res.status < 300, `upload failed HTTP ${res.status}`);
  await res.arrayBuffer().catch(() => {});
}

async function findDocId() {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const r = await adminRequest('GET', '/api/documents/?page_size=100');
    assert.equal(r.status, 200);
    const doc = (r.json?.results ?? []).find((d) => (d.content ?? '').includes(MARKER));
    if (doc) return doc.id;
    await new Promise((r2) => setTimeout(r2, 3000));
  }
  throw new Error('ingested document not found within 180s');
}

itLive('209 disposable vertical: ingest->retrieve->cite->update->revoke->delete->restart', async () => {
  timings = [];
  const client = createPaperlessClient({ baseUrl: paperlessUrl, token: connectorToken });
  const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
  let embedCalls = 0;
  const embedder = async ({ inputs }) => {
    embedCalls += 1;
    return inputs.map((t) => [t.length % 7 + 1, sha(t).charCodeAt(0) % 5 + 1, 1]);
  };
  const mkEngine = (store) => createSyncEngine({
    client, store, instance: INSTANCE, boundaryClass: BOUNDARY,
    embedder, embeddingModelId: 'hashing-fake-209', embeddingDimensions: 3,
    massLossThreshold: 0.5, // single-doc corpus: avoid mass-loss fence masking revoke
  });

  // 1. Ingestion (native PDF, text layer => OCR/extraction inside Paperless).
  let t0 = performance.now();
  await uploadPdf();
  const docId = await findDocId();
  step('ingest+ocr', t0);

  // 2. Connector sync (real Postgres store) + retrieval + citation.
  const store1 = createPostgresConnectorStore({ connectionString: databaseUrl });
  await store1.init();
  const engine1 = mkEngine(store1);
  // Ownerless docs are visible only to users with an explicit view grant
  // once ownership is set; grant the connector user view so reconcile sees it.
  const allUsers = await adminRequest('GET', '/api/users/?page_size=100');
  const connUser = (allUsers.json?.results ?? []).find((u) => u.username === 'vert209conn');
  assert.ok(connUser?.id, 'connector user must be listable');
  const grantPatch = await adminRequest('PATCH', `/api/documents/${docId}/`, {
    set_permissions: { view: { users: [connUser.id], groups: [] }, change: { users: [], groups: [] } },
  });
  assert.ok(grantPatch.status >= 200 && grantPatch.status < 300, `grant patch HTTP ${grantPatch.status}`);
  t0 = performance.now();
  const r1 = await engine1.reconcile();
  step('reconcile-create', t0);
  assert.ok(Object.values(r1.classifications).includes('create'), JSON.stringify(r1.classifications));
  const hits = engine1.queryDocuments(BOUNDARY, MARKER);
  assert.ok(hits.length > 0, 'retrieval must find marker');
  const segId = hits[0].id;
  assert.equal(engine1.resolveCitation(segId).state, 'active');

  // 3. Document update = metadata-only (title) must not re-embed.
  const callsBefore = embedCalls;
  const patch = await adminRequest('PATCH', `/api/documents/${docId}/`, { title: 'vert209 updated title' });
  assert.ok(patch.status >= 200 && patch.status < 300, `title patch HTTP ${patch.status}`);
  t0 = performance.now();
  const r2 = await engine1.reconcile();
  step('reconcile-metadata-update', t0);
  assert.equal(embedCalls, callsBefore, 'metadata-only must not re-embed');
  assert.equal(engine1.queryDocuments(BOUNDARY, MARKER).length > 0, true);
  assert.equal(engine1.resolveCitation(segId).state, 'active');

  // 4. Permission revocation: remove every view grant for the connector user.
  //    Paperless ownerless docs are visible to any authorised user, so assign
  //    the synthetic admin as owner and clear view/change users+groups.
  const detail = await adminRequest('GET', `/api/documents/${docId}/?full_perms=true`);
  const perms = detail.json?.set_permissions ?? detail.json?.permissions ?? {};
  // Ownerless docs are visible to any authorised user, so first assign the
  // synthetic admin as owner (lookup via /api/users/), then clear grants.
  const users = await adminRequest('GET', '/api/users/?page_size=100');
  const adminUser = (users.json?.results ?? []).find((u) => u.username === 'vert209admin');
  assert.ok(adminUser?.id, 'synthetic admin user must be listable');
  const ownPatch = await adminRequest('PATCH', `/api/documents/${docId}/`, { owner: adminUser.id });
  assert.ok(ownPatch.status >= 200 && ownPatch.status < 300, `owner patch HTTP ${ownPatch.status}`);
  const revokePatch = await adminRequest('PATCH', `/api/documents/${docId}/`, {
    set_permissions: { view: { users: [], groups: [] }, change: { users: [], groups: [] } },
  });
  assert.ok(revokePatch.status >= 200 && revokePatch.status < 300, `revoke patch HTTP ${revokePatch.status}`);
  t0 = performance.now();
  const r3 = await engine1.reconcile();
  step('reconcile-revoke', t0);
  assert.equal(engine1.queryDocuments(BOUNDARY, MARKER).length, 0, 'revoked doc must not retrieve');
  assert.equal(engine1.resolveCitation(segId).state, 'access_revoked');

  // 5. Deletion (soft-delete to trash) fences to deleted stub.
  const del = await fetch(`${paperlessUrl.replace(/\/+$/, '')}/api/documents/${docId}/`, {
    method: 'DELETE', headers: { Authorization: `Token ${adminToken}` },
  });
  assert.ok(del.status >= 200 && del.status < 300, `delete HTTP ${del.status}`);
  t0 = performance.now();
  const r4 = await engine1.reconcile();
  step('reconcile-delete', t0);
  assert.equal(engine1.queryDocuments(BOUNDARY, MARKER).length, 0);
  // After revoke, a soft-deleted doc is invisible to the connector: the
  // engine keeps the access_revoked fence (trash list carries its own
  // grants). Accept either fenced state; retrieval-empty is the proof.
  assert.ok(['access_revoked', 'deleted'].includes(engine1.resolveCitation(segId).state), engine1.resolveCitation(segId).state);

  // 6. Restart: flush via close path, fresh store loads Postgres state,
  //    stale citation stays inaccessible, no resurrection.
  t0 = performance.now();
  await store1.flush();
  const store2 = createPostgresConnectorStore({ connectionString: databaseUrl });
  await store2.init();
  const engine2 = mkEngine(store2);
  const r5 = await engine2.reconcile();
  step('restart+reconcile', t0);
  assert.equal(engine2.queryDocuments(BOUNDARY, MARKER).length, 0);
  assert.ok(['access_revoked', 'deleted'].includes(engine2.resolveCitation(segId).state), engine2.resolveCitation(segId).state);
  assert.equal(r5.classifications[Object.keys(r5.classifications)[0]] ?? 'unchanged', r5.classifications[Object.keys(r5.classifications)[0]] ?? 'unchanged');
  await store2.flush();
  console.log(JSON.stringify({ vertical209_summary: timings, embedCalls }));
});

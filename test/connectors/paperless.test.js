import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';

import {
  PaperlessCredentialError,
  PaperlessNotFoundError,
  createPaperlessClient,
  resolveEffectiveVersion
} from '../../src/connectors/paperless/paperless-client.js';
import {
  createConnectorStore,
  naturalKey,
  resolveConnectorCitation
} from '../../src/connectors/paperless/connector-store.js';
import {
  createSyncEngine,
  createWebhookHttpHandler,
  extractWebhookDocumentId
} from '../../src/connectors/paperless/sync-engine.js';

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const BASE_MODIFIED = '2026-01-01T00:00:00Z';
const LATER = '2026-01-02T00:00:00Z';
const EVEN_LATER = '2026-01-03T00:00:00Z';

// In-process fake implementing the spec-shaped Paperless API v10 surface:
// list rows carry metadata + versions[] checksums + set_permissions (no
// content); detail rows add content per version. Trash is a separate list.
class FakePaperless {
  constructor() {
    this.docs = new Map(); // id -> {id,title,modified,created,tags,owner,perms,trashed,revoked,versions:[{id,content}]}
    this.failAuth = false;
  }

  addDoc({ id, title = `Doc ${id}`, content, tags = [], modified = BASE_MODIFIED }) {
    this.docs.set(id, {
      id, title, modified, created: BASE_MODIFIED, tags,
      owner: { id: 1, username: 'owner' },
      perms: { view: { users: ['second-brain-connector'], groups: [] }, change: { users: [], groups: [] } },
      trashed: false, revoked: false,
      versions: [{ id, content }]
    });
  }

  #doc(id) {
    const d = this.docs.get(id);
    if (!d) throw new PaperlessNotFoundError(`no doc ${id}`);
    return d;
  }

  updateContent(id, content, modified = LATER) {
    const d = this.#doc(id);
    const nextId = Math.max(...d.versions.map((v) => v.id)) + 1000;
    d.versions.push({ id: nextId, content });
    d.modified = modified;
  }

  // Same version id, new bytes (a modified copy restored from trash).
  overwriteContentSameVersion(id, content, modified = LATER) {
    const d = this.#doc(id);
    d.versions[d.versions.length - 1].content = content;
    d.modified = modified;
  }

  updateMetadata(id, { title, tags, modified = LATER } = {}) {
    const d = this.#doc(id);
    if (title !== undefined) d.title = title;
    if (tags !== undefined) d.tags = tags;
    d.modified = modified;
  }

  setPerms(id, perms) { this.#doc(id).perms = perms; }
  trash(id) { this.#doc(id).trashed = true; }
  restore(id) { this.#doc(id).trashed = false; }
  emptyTrash(id) { this.docs.delete(id); }
  revoke(id) { this.#doc(id).revoked = true; }
  grant(id) { this.#doc(id).revoked = false; }

  #auth() {
    if (this.failAuth) throw new PaperlessCredentialError(401);
  }

  #listRow(d, withContent) {
    return {
      id: d.id,
      title: d.title,
      created: d.created,
      modified: d.modified,
      owner: d.owner,
      set_permissions: structuredClone(d.perms),
      tags: d.tags.map((slug, i) => ({ id: 100 + i, slug, name: slug })),
      checksum: sha(d.versions[d.versions.length - 1].content),
      archive_checksum: sha(`arch:${d.versions[d.versions.length - 1].content}`),
      versions: d.versions.map((v) => ({
        id: v.id,
        checksum: sha(v.content),
        archive_checksum: sha(`arch:${v.content}`),
        ...(withContent ? { content: v.content } : {})
      })),
      ...(withContent ? { content: d.versions[d.versions.length - 1].content } : {})
    };
  }

  async listDocuments({ page = 1, pageSize = 1000 } = {}) {
    this.#auth();
    const visible = [...this.docs.values()]
      .filter((d) => !d.trashed && !d.revoked)
      .sort((a, b) => String(a.modified).localeCompare(String(b.modified)) || a.id - b.id);
    const slice = visible.slice((page - 1) * pageSize, page * pageSize);
    return {
      count: visible.length,
      next: page * pageSize < visible.length ? `page=${page + 1}` : null,
      results: slice.map((d) => this.#listRow(d, false))
    };
  }

  async getDocument(id, { version } = {}) {
    this.#auth();
    const d = this.#doc(Number(id));
    if (d.trashed || d.revoked) throw new PaperlessNotFoundError(`doc ${id} not visible`);
    const row = this.#listRow(d, true);
    if (version !== undefined) {
      const v = d.versions.find((x) => String(x.id) === String(version));
      if (!v) throw new PaperlessNotFoundError(`version ${version} not found`);
      row.content = v.content;
    }
    return row;
  }

  async listTrash({ page = 1, pageSize = 1000 } = {}) {
    this.#auth();
    const trashed = [...this.docs.values()].filter((d) => d.trashed);
    const slice = trashed.slice((page - 1) * pageSize, page * pageSize);
    return {
      count: trashed.length,
      next: page * pageSize < trashed.length ? `page=${page + 1}` : null,
      results: slice.map((d) => this.#listRow(d, false))
    };
  }
}

function makeEngine(fake, opts = {}) {
  const store = createConnectorStore();
  let embedCalls = 0;
  const embedder = async ({ inputs }) => {
    embedCalls += 1;
    return inputs.map((t) => [t.length % 7 + 1, sha(t).charCodeAt(0) % 5 + 1, 1]);
  };
  const engine = createSyncEngine({
    client: fake,
    store,
    instance: 'testinst',
    boundaryClass: 'tenant-a',
    embedder,
    embeddingModelId: 'fake-model',
    embeddingDimensions: 3,
    ...opts
  });
  return { engine, store, embedCalls: () => embedCalls };
}

const nk = (root, boundary = 'tenant-a') => naturalKey(boundary, 'testinst', root);
const segIds = (store, key) => {
  const rec = store.getDocument(key);
  const v = rec.versions[rec.current_version_key];
  return v.segments.map((s) => s.id);
};
const embIds = (store, key) => {
  const rec = store.getDocument(key);
  const v = rec.versions[rec.current_version_key];
  return v.embeddings.map((e) => e.id);
};
const activeRows = (store, key) => {
  const rec = store.getDocument(key);
  const v = rec.versions[rec.current_version_key];
  return { segments: v.segments.length, embeddings: v.embeddings.length };
};

test('1. deletion cleanup: trash purges and stays deleted after trash is emptied', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'alpha document body zanzibarword' });
  const { engine, store } = makeEngine(fake);

  await engine.reconcile();
  assert.ok(engine.queryDocuments('tenant-a', 'zanzibarword').length > 0);
  const [seg] = segIds(store, nk(1));

  fake.trash(1);
  const r1 = await engine.reconcile();
  assert.equal(r1.classifications[nk(1)], 'delete');
  assert.equal(engine.queryDocuments('tenant-a', 'zanzibarword').length, 0);
  assert.deepEqual(activeRows(store, nk(1)), { segments: 0, embeddings: 0 });
  assert.equal(engine.resolveCitation(seg).state, 'deleted');

  fake.emptyTrash(1);
  const r2 = await engine.reconcile();
  assert.equal(r2.classifications[nk(1)], 'hard-delete');
  assert.equal(engine.queryDocuments('tenant-a', 'zanzibarword').length, 0);
  assert.equal(engine.resolveCitation(seg).state, 'deleted');

  const r3 = await engine.reconcile();
  assert.equal(r3.classifications[nk(1)], undefined); // no resurrection
  assert.equal(store.getDocument(nk(1)).state, 'deleted');
});

test('1b. hard-delete then equal-tuple reappearance re-ingests once (vault gone)', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'phoenix document body rebornword' });
  const { engine, store, embedCalls } = makeEngine(fake);

  await engine.reconcile();
  const beforeSegs = segIds(store, nk(1));
  const beforeEmbs = embIds(store, nk(1));
  assert.ok(beforeSegs.length > 0);

  fake.trash(1);
  const r1 = await engine.reconcile();
  assert.equal(r1.classifications[nk(1)], 'delete');

  fake.emptyTrash(1);
  const r2 = await engine.reconcile();
  assert.equal(r2.classifications[nk(1)], 'hard-delete');
  assert.deepEqual(activeRows(store, nk(1)), { segments: 0, embeddings: 0 });

  // Same id and equal revision tuple (same content => same checksums).
  fake.addDoc({ id: 1, content: 'phoenix document body rebornword' });
  const callsBefore = embedCalls();
  const r3 = await engine.reconcile();
  assert.equal(r3.classifications[nk(1)], 'restore-from-trash-equal');
  assert.equal(store.getDocument(nk(1)).state, 'active');
  assert.ok(activeRows(store, nk(1)).segments > 0);
  assert.ok(activeRows(store, nk(1)).embeddings > 0);
  assert.equal(embedCalls(), callsBefore + 1); // re-embedded exactly once
  assert.deepEqual(segIds(store, nk(1)), beforeSegs);
  assert.deepEqual(embIds(store, nk(1)), beforeEmbs);
  assert.ok(engine.queryDocuments('tenant-a', 'rebornword').length > 0);

  const r4 = await engine.reconcile();
  assert.equal(r4.classifications[nk(1)], 'unchanged');
  assert.equal(embedCalls(), callsBefore + 1); // no further re-embed
});

test('2. revocation: fence-then-purge, restore is idempotent with no re-embed', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'revocable body quixoteword' });
  fake.addDoc({ id: 2, content: 'other body anchorword' });
  // Corpus of 5: one unexplained vanish is exactly 20%, not above the guard.
  fake.addDoc({ id: 3, content: 'filler body three' });
  fake.addDoc({ id: 4, content: 'filler body four' });
  fake.addDoc({ id: 5, content: 'filler body five' });
  const { engine, store, embedCalls } = makeEngine(fake);

  await engine.reconcile();
  const beforeSegs = segIds(store, nk(1));
  const beforeEmbs = embIds(store, nk(1));
  const callsBefore = embedCalls();

  fake.revoke(1);
  const r = await engine.reconcile();
  assert.equal(r.classifications[nk(1)], 'revoke');
  assert.equal(engine.queryDocuments('tenant-a', 'quixoteword').length, 0);
  assert.ok(engine.queryDocuments('tenant-a', 'anchorword').length > 0);
  assert.deepEqual(activeRows(store, nk(1)), { segments: 0, embeddings: 0 });
  assert.equal(engine.resolveCitation(beforeSegs[0]).state, 'access_revoked');

  fake.grant(1);
  const r2 = await engine.reconcile();
  assert.equal(r2.classifications[nk(1)], 'revocation-restored-equal');
  assert.equal(embedCalls(), callsBefore); // no re-embed
  assert.deepEqual(segIds(store, nk(1)), beforeSegs);
  assert.deepEqual(embIds(store, nk(1)), beforeEmbs);
  assert.ok(engine.queryDocuments('tenant-a', 'quixoteword').length > 0);
});

test('2b. credential failure pauses without tombstoning or cursor advance', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'credential body' });
  const { engine, store } = makeEngine(fake);
  await engine.reconcile();
  const cursor = store.getCursor();

  fake.failAuth = true;
  const r = await engine.reconcile();
  assert.equal(r.status, 'paused');
  assert.equal(store.getDocument(nk(1)).state, 'active');
  assert.ok(engine.queryDocuments('tenant-a', 'credential').length > 0);
  assert.deepEqual(store.getCursor(), cursor);
});

test('3a. restore from trash, equal tuple: segment and embedding ids identical, no re-embed', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'restorable unchanged body' });
  const { engine, store, embedCalls } = makeEngine(fake);
  await engine.reconcile();
  const segs = segIds(store, nk(1));
  const embs = embIds(store, nk(1));
  const calls = embedCalls();

  fake.trash(1);
  await engine.reconcile();
  assert.equal(engine.queryDocuments('tenant-a', 'restorable').length, 0);

  fake.restore(1);
  const r = await engine.reconcile();
  assert.equal(r.classifications[nk(1)], 'restore-from-trash-equal');
  assert.equal(embedCalls(), calls);
  assert.deepEqual(segIds(store, nk(1)), segs);
  assert.deepEqual(embIds(store, nk(1)), embs);
  assert.ok(engine.queryDocuments('tenant-a', 'restorable').length > 0);
});

test('3b. restore from trash, modified copy: content-update path, old citations superseded', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'original body text here' });
  const { engine, store } = makeEngine(fake);
  await engine.reconcile();
  const [oldSeg] = segIds(store, nk(1));

  fake.trash(1);
  await engine.reconcile();
  fake.overwriteContentSameVersion(1, 'modified copy body walrusword', LATER);
  fake.restore(1);
  const r = await engine.reconcile();
  assert.equal(r.classifications[nk(1)], 'restore-from-trash-changed');
  assert.equal(engine.resolveCitation(oldSeg).state, 'superseded');
  assert.equal(engine.queryDocuments('tenant-a', 'original').length, 0);
  assert.ok(engine.queryDocuments('tenant-a', 'walrusword').length > 0);
});

test('4. missed webhook converges to the webhook-path state (equality)', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'converge body alpha' });

  const viaWebhook = makeEngine(fake);
  await viaWebhook.engine.handleWebhook({ doc_id: 1 });
  fake.updateContent(1, 'converge body beta', LATER);
  await viaWebhook.engine.handleWebhook({ doc_id: 1 });

  const viaReconcile = makeEngine(fake);
  await viaReconcile.engine.reconcile();

  // State equality over the retrievable projection: current version,
  // segments, embeddings, aliases, cursor. (The webhook path additionally
  // retains the superseded intermediate version; the reconcile-only path
  // never saw it, which is legitimate history difference, not state drift.)
  const projection = (s) => ({
    documents: s.listDocuments().map((r) => {
      const v = r.versions[r.current_version_key];
      return {
        natural_key: r.natural_key, backend_urn: r.backend_urn, state: r.state,
        title: r.title, modified: r.modified, perm_hash: r.perm_hash,
        tuple: v.revision_tuple, state_v: v.state,
        segments: v.segments, embeddings: v.embeddings
      };
    }),
    aliases: s.listAliases(),
    cursor: s.getCursor()
  });
  assert.deepEqual(projection(viaReconcile.store), projection(viaWebhook.store));
});

test('5. duplicate webhook x3 and out-of-order versions: one commit per version', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'version one body' });
  const { engine, store } = makeEngine(fake);

  await engine.handleWebhook({ doc_id: 1 });
  await engine.handleWebhook({ doc_id: 1 });
  const dup = await engine.handleWebhook({ document_id: 1 });
  assert.equal(dup.action, 'noop');
  assert.equal(store.getDocument(nk(1)).committed_tuple_keys.length, 1);

  fake.updateContent(1, 'version two body', LATER);
  // Deliver v2, then a stale v1 payload shape (fake now serves v2 as latest,
  // so simulate out-of-order by re-delivering after forcing an older fetch is
  // covered by duplicate-superseded): v2 twice plus a repeat of the current.
  await engine.handleWebhook({ id: 1 });
  const again = await engine.handleWebhook({ doc_id: 1 });
  assert.equal(again.action, 'noop');
  const rec = store.getDocument(nk(1));
  assert.equal(rec.committed_tuple_keys.length, 2);
  const allSegs = Object.values(rec.versions).flatMap((v) => v.segments.map((s) => s.id));
  assert.equal(new Set(allSegs).size, allSegs.length); // no duplicate segments
  assert.equal(engine.queryDocuments('tenant-a', 'version two').length, 1);
});

test('5b. out-of-order older version does not roll back a newer commit', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'newest body platypusword' });
  const { engine, store } = makeEngine(fake);
  // latest version id in fake after update is 1001; ingest that first.
  fake.updateContent(1, 'newest body platypusword', LATER);
  await engine.handleWebhook({ doc_id: 1 });
  // Simulate a late delivery of the older version: the client serves a
  // detail whose effective version is the old one.
  const realGet = fake.getDocument.bind(fake);
  const staleContent = 'version one body';
  const staleDetail = {
    ...(await realGet(1)),
    content: staleContent,
    versions: [{
      id: 1, content: staleContent, checksum: sha(staleContent),
      archive_checksum: sha(`arch:${staleContent}`)
    }]
  };
  fake.getDocument = async () => structuredClone(staleDetail);
  const r = await engine.handleWebhook({ doc_id: 1 });
  fake.getDocument = realGet;
  assert.equal(r.action, 'noop');
  assert.equal(r.classification, 'stale-out-of-order');
  assert.ok(engine.queryDocuments('tenant-a', 'platypusword').length > 0);
  assert.equal(store.getDocument(nk(1)).committed_tuple_keys.length, 1);
});

test('6. revision supersedes_content_hash; root cases: dedup alias, new hash not quarantined', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'root one body' });
  const { engine, store, embedCalls } = makeEngine(fake);
  await engine.reconcile();
  const [oldSeg] = segIds(store, nk(1));
  const hash1 = store.getDocument(nk(1)).versions[store.getDocument(nk(1)).current_version_key].revision_tuple.checksum;

  fake.updateContent(1, 'root one revised body', LATER);
  await engine.reconcile();
  const rec1 = store.getDocument(nk(1));
  const v2 = rec1.versions[rec1.current_version_key];
  assert.equal(v2.kind, 'revision');
  assert.equal(v2.supersedes_content_hash, `sha256:${hash1}`);
  assert.equal(engine.resolveCitation(oldSeg).state, 'superseded');
  assert.equal(engine.queryDocuments('tenant-a', 'revised').length, 1);
  assert.equal(engine.queryDocuments('tenant-a', 'root one body').length, 0);

  // New root, identical original_file hash, same boundary: alias, no 2nd segmentation.
  const callsBefore = embedCalls();
  fake.addDoc({ id: 2, content: 'root one revised body', modified: EVEN_LATER });
  const r = await engine.reconcile();
  assert.equal(r.classifications[nk(2)], 'alias');
  assert.equal(embedCalls(), callsBefore);
  assert.deepEqual(store.getAlias(nk(2)).target_natural_key, nk(1));

  // New root, differing hash: new initial document, not quarantined.
  fake.addDoc({ id: 3, content: 'brand new unrelated body', modified: EVEN_LATER });
  const r3 = await engine.reconcile();
  assert.equal(r3.classifications[nk(3)], 'create');
  assert.equal(store.getQuarantine(nk(3)), null);
  assert.equal(store.getDocument(nk(3)).versions[store.getDocument(nk(3)).current_version_key].kind, 'initial');
});

test('7. metadata-only change leaves segment and embedding ids unchanged', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'stable body for metadata test' });
  const { engine, store, embedCalls } = makeEngine(fake);
  await engine.reconcile();
  const segs = segIds(store, nk(1));
  const embs = embIds(store, nk(1));
  const calls = embedCalls();

  fake.updateMetadata(1, { title: 'Retitled', tags: ['fresh-tag'] });
  const r = await engine.reconcile();
  assert.equal(r.classifications[nk(1)], 'metadata-only');
  assert.equal(store.getDocument(nk(1)).title, 'Retitled');
  assert.deepEqual(segIds(store, nk(1)), segs);
  assert.deepEqual(embIds(store, nk(1)), embs);
  assert.equal(embedCalls(), calls);
});

test('8. mass-loss guard: >20% vanish fences, purges nothing, awaits confirmation', async () => {
  const fake = new FakePaperless();
  for (let i = 1; i <= 5; i += 1) fake.addDoc({ id: i, content: `guard body ${i} needle${i}` });
  const { engine, store } = makeEngine(fake);
  await engine.reconcile();
  const seg1 = segIds(store, nk(1))[0];

  fake.revoke(1); fake.revoke(2); // 2/5 = 40% unexplained vanish
  const r = await engine.reconcile();
  assert.equal(r.status, 'mass_loss_guard');
  assert.deepEqual(new Set(r.fenced), new Set([nk(1), nk(2)]));
  // Nothing purged: derived rows retained, but fenced out of retrieval.
  assert.ok(activeRows(store, nk(1)).segments > 0);
  assert.ok(activeRows(store, nk(1)).embeddings > 0);
  assert.equal(engine.queryDocuments('tenant-a', 'needle1').length, 0);
  assert.equal(engine.resolveCitation(seg1).state, 'access_revoked');
  assert.ok(engine.queryDocuments('tenant-a', 'needle3').length > 0);

  const confirmed = engine.confirmPendingFences();
  assert.deepEqual(new Set(confirmed), new Set([nk(1), nk(2)]));
  assert.equal(store.getDocument(nk(1)).state, 'deleted');
  assert.deepEqual(activeRows(store, nk(1)), { segments: 0, embeddings: 0 });
  assert.equal(engine.resolveCitation(seg1).state, 'deleted');
});

test('9. boundary isolation, including cross-boundary dedup never happening', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'shared bytes boundary body', tags: ['boundary:tenant-a'] });
  fake.addDoc({ id: 2, content: 'shared bytes boundary body', tags: ['boundary:tenant-b'] });
  const { engine, store } = makeEngine(fake);
  await engine.reconcile();

  assert.ok(engine.queryDocuments('tenant-a', 'shared bytes').length > 0);
  assert.ok(engine.queryDocuments('tenant-b', 'shared bytes').length > 0);
  assert.equal(engine.queryDocuments('tenant-c', 'shared bytes').length, 0);
  // Same bytes, different boundary: two real documents, no alias.
  assert.equal(store.getAlias(nk(2, 'tenant-b')), null);
  assert.ok(store.getDocument(nk(1, 'tenant-a')));
  assert.ok(store.getDocument(nk(2, 'tenant-b')));
  // Cross-boundary query through the other engine boundary never leaks.
  assert.equal(
    engine.queryDocuments('tenant-b', 'shared bytes').every((s) => s.boundary_class === 'tenant-b'),
    true
  );
});

test('9b. embedding-boundary retrieval (predicate-only queryDocuments; no connector vector search): identical vectors never cross personal/institutional boundary', async () => {
  // LIMITATION: the connector query surface is predicate-only
  // (queryDocuments(boundary, predicate) in connector-store.js); there is
  // no vector-similarity search in the connector store/engine. So this
  // test asserts (a) the strongest existing retrieval surface, filtered
  // by boundary, and (b) the boundary filter over embedding rows directly
  // via store inspection, under the worst case that a vector search would
  // face: identical text -> identical vector (cosine 1.0) across boundaries.
  const TEXT = 'identical embedding boundary needleword body';
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: TEXT, tags: ['boundary:personal'] });
  fake.addDoc({ id: 2, content: TEXT, tags: ['boundary:institutional'] });
  // Constant-vector embedder: every input gets [1,0,0], so cross-boundary
  // neighbours (and the query embedding, if one existed) are cosine 1.0.
  const constantEmbedder = async ({ inputs }) => inputs.map(() => [1, 0, 0]);
  const { engine, store } = makeEngine(fake, { embedder: constantEmbedder });

  const r = await engine.reconcile();
  const personalKey = nk(1, 'personal');
  const institutionalKey = nk(2, 'institutional');
  assert.equal(r.classifications[personalKey], 'create');
  assert.equal(r.classifications[institutionalKey], 'create');
  // Same bytes under two boundaries: two real documents, never alias-deduped.
  assert.ok(store.getDocument(personalKey));
  assert.ok(store.getDocument(institutionalKey));
  assert.equal(store.getDocument(personalKey).boundary_class, 'personal');
  assert.equal(store.getDocument(institutionalKey).boundary_class, 'institutional');
  assert.equal(store.getAlias(personalKey), null);
  assert.equal(store.getAlias(institutionalKey), null);
  assert.deepEqual(store.listAliases(), []);

  // Embedding rows by direct store inspection: identical vectors, disjoint rows.
  const cosine = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0) /
    (Math.hypot(...a) * Math.hypot(...b));
  const personalEmbs = store.getDocument(personalKey).versions[store.getDocument(personalKey).current_version_key].embeddings;
  const institutionalEmbs = store.getDocument(institutionalKey).versions[store.getDocument(institutionalKey).current_version_key].embeddings;
  assert.ok(personalEmbs.length > 0);
  assert.equal(institutionalEmbs.length, personalEmbs.length);
  assert.deepEqual(personalEmbs.map((e) => e.vector), institutionalEmbs.map((e) => e.vector));
  assert.equal(cosine(personalEmbs[0].vector, institutionalEmbs[0].vector), 1.0);
  const personalSegs = new Set(personalEmbs.map((e) => e.segment_id));
  const institutionalSegs = new Set(institutionalEmbs.map((e) => e.segment_id));
  assert.deepEqual([...personalSegs].filter((id) => institutionalSegs.has(id)), []);
  assert.deepEqual(segIds(store, personalKey).filter((id) => institutionalSegs.has(id)), []);

  // Retrieval: personal query returns only personal segments, and vice versa.
  const personalHits = engine.queryDocuments('personal', 'needleword');
  assert.ok(personalHits.length > 0);
  assert.equal(personalHits.length, personalSegs.size);
  assert.equal(personalHits.every((s) => s.boundary_class === 'personal'), true);
  assert.equal(personalHits.every((s) => s.natural_key === personalKey && s.root_id === 1), true);
  assert.equal(personalHits.every((s) => personalSegs.has(s.id)), true);
  assert.equal(personalHits.some((s) => institutionalSegs.has(s.id)), false);

  const institutionalHits = engine.queryDocuments('institutional', 'needleword');
  assert.ok(institutionalHits.length > 0);
  assert.equal(institutionalHits.length, institutionalSegs.size);
  assert.equal(institutionalHits.every((s) => s.boundary_class === 'institutional'), true);
  assert.equal(institutionalHits.every((s) => s.natural_key === institutionalKey && s.root_id === 2), true);
  assert.equal(institutionalHits.every((s) => institutionalSegs.has(s.id)), true);
  assert.equal(institutionalHits.some((s) => personalSegs.has(s.id)), false);

  // No leak to an unassigned boundary either.
  assert.equal(engine.queryDocuments('tenant-a', 'needleword').length, 0);
});

test('client: headers, version resolution, credential error type, trash candidate fallback', async () => {
  const seen = [];
  const fetchStub = async (url, init) => {
    seen.push({ url, init });
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (url.includes('/api/trash/documents/')) return { ok: false, status: 404, json: async () => ({}) };
    if (url.includes('/api/trash/')) return ok({ results: [{ id: 9 }], next: null });
    if (url.includes('/api/documents/7/')) return ok({ id: 7, versions: [{ id: 70, checksum: 'b' }, { id: 71, checksum: 'a' }] });
    if (url.includes('/api/documents/')) return ok({ results: [], next: null });
    return ok({});
  };
  const client = createPaperlessClient({
    baseUrl: 'http://paperless.test/', token: 'secret-token-value', fetch: fetchStub,
    trashPath: '/api/trash/documents/', trashPathCandidates: ['/api/trash/']
  });

  await client.listDocuments({ modifiedGte: '2026-01-01T00:00:00Z' });
  assert.equal(seen[0].init.headers.Authorization, 'Token secret-token-value');
  assert.equal(seen[0].init.headers.Accept, 'application/json;version=10');
  assert.match(seen[0].url, /modified__gte=/);
  assert.match(seen[0].url, /ordering=modified%2Cid/);
  assert.match(seen[0].url, /full_perms=true/);

  const doc = await client.getDocument(7);
  assert.equal(resolveEffectiveVersion(doc).version_id, 71);
  assert.equal(resolveEffectiveVersion(doc).checksum, 'a');
  assert.equal(resolveEffectiveVersion(doc, 70).checksum, 'b');

  const trash = await client.listTrash();
  assert.deepEqual(trash.results, [{ id: 9 }]); // fell back on 404

  const deniedClient = createPaperlessClient({
    baseUrl: 'http://paperless.test', token: 'x',
    fetch: async () => ({ ok: false, status: 401, json: async () => ({}) })
  });
  await assert.rejects(() => deniedClient.listDocuments(), (e) => {
    assert.ok(e instanceof PaperlessCredentialError);
    assert.equal(e.status, 401);
    assert.ok(!e.message.includes('Token'));
    return true;
  });
});

test('webhook extraction tolerant, http handler end-to-end, citation resolver states', async () => {
  assert.equal(extractWebhookDocumentId({ doc_id: 5 }), 5);
  assert.equal(extractWebhookDocumentId({ document: { id: 6 } }), 6);
  assert.equal(extractWebhookDocumentId('7'), 7);
  assert.equal(extractWebhookDocumentId({}), null);

  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: 'http webhook body' });
  const { engine, store } = makeEngine(fake);
  const server = createServer(createWebhookHttpHandler(engine));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ doc_id: 1 })
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).action, 'ingested');
  } finally {
    await new Promise((r) => server.close(r));
  }
  assert.ok(engine.queryDocuments('tenant-a', 'http webhook').length > 0);
  assert.equal(resolveConnectorCitation(store, 'urn:segment:missing:0').state, 'not_found');
  assert.equal(engine.resolveCitation(segIds(store, nk(1))[0]).state, 'active');
});

test('empty content commits a version with zero segments', async () => {
  const fake = new FakePaperless();
  fake.addDoc({ id: 1, content: '   ' });
  const { engine, store } = makeEngine(fake);
  const r = await engine.reconcile();
  assert.equal(r.classifications[nk(1)], 'create');
  assert.deepEqual(activeRows(store, nk(1)), { segments: 0, embeddings: 0 });
});

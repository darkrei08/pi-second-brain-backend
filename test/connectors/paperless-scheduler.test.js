// Scheduler lifecycle tests for the Paperless -> Second Brain connector
// (spec section 4): a started scheduler ticks reconcile() on cadence,
// a stopped scheduler never ticks again. Synthetic fixtures only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { createSyncEngine } from '../../src/connectors/paperless/sync-engine.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(5);
  }
  return predicate();
}

class CountingClient {
  constructor({ delayMs = 0, error = null } = {}) {
    this.listCalls = 0;
    this.delayMs = delayMs;
    this.error = error;
  }

  async listDocuments() {
    this.listCalls += 1;
    if (this.delayMs > 0) await sleep(this.delayMs);
    if (this.error) throw this.error;
    return { count: 0, next: null, results: [] };
  }

  async listTrash() {
    return { count: 0, next: null, results: [] };
  }

  async getDocument() {
    throw new Error('no documents in scheduler fixtures');
  }
}

const embedder = async ({ inputs }) => inputs.map(() => [0.1, 0.2, 0.3]);

function makeEngine(client, opts = {}) {
  return createSyncEngine({
    client,
    instance: 'sched-test',
    boundaryClass: 'synthetic-sched',
    embedder,
    ...opts
  });
}

test('scheduler: sweep tick triggers reconcile repeatedly', async () => {
  const client = new CountingClient();
  const engine = makeEngine(client, { reconcileIntervalMs: 15, fullReconcileIntervalMs: 60000 });
  try {
    assert.equal(engine.schedulerStats.running, false);
    assert.equal(engine.startScheduler(), true);
    assert.equal(engine.startScheduler(), false, 'second start is a no-op');
    assert.equal(engine.schedulerStats.running, true);
    assert.equal(await waitUntil(() => client.listCalls >= 3), true, 'ticks call listDocuments via reconcile');
    assert.ok(engine.schedulerStats.sweepTicks >= 2);
    assert.ok(engine.schedulerStats.reconcileStarts >= 2);
    assert.equal(engine.schedulerStats.lastError, null);
  } finally {
    engine.stopScheduler();
  }
  assert.equal(engine.schedulerStats.running, false);
});

test('scheduler: stop prevents further ticks; restart works', async () => {
  const client = new CountingClient();
  const engine = makeEngine(client, { reconcileIntervalMs: 15, fullReconcileIntervalMs: 60000 });
  try {
    engine.startScheduler();
    assert.equal(await waitUntil(() => client.listCalls >= 1), true);
    assert.equal(engine.stopScheduler(), true);
    assert.equal(engine.stopScheduler(), false, 'second stop is a no-op');
    const callsAtStop = client.listCalls;
    const ticksAtStop = engine.schedulerStats.sweepTicks;
    await sleep(80);
    assert.equal(client.listCalls, callsAtStop, 'no reconcile after stop');
    assert.equal(engine.schedulerStats.sweepTicks, ticksAtStop, 'no tick after stop');

    assert.equal(engine.startScheduler(), true, 'restart after stop');
    assert.equal(await waitUntil(() => engine.schedulerStats.sweepTicks > ticksAtStop), true);
  } finally {
    engine.stopScheduler();
  }
});

test('scheduler: daily full-reconcile cadence ticks independently', async () => {
  const client = new CountingClient();
  const engine = makeEngine(client, { reconcileIntervalMs: 60000, fullReconcileIntervalMs: 15 });
  try {
    engine.startScheduler();
    assert.equal(await waitUntil(() => engine.schedulerStats.fullTicks >= 2), true);
    assert.ok(client.listCalls >= 2);
    assert.ok(engine.schedulerStats.lastFullAt);
  } finally {
    engine.stopScheduler();
  }
});

test('scheduler: cadence from env, invalid cadence rejected', async () => {
  const prevSweep = process.env.PAPERLESS_CONNECTOR_RECONCILE_INTERVAL_MS;
  const prevFull = process.env.PAPERLESS_CONNECTOR_FULL_RECONCILE_INTERVAL_MS;
  process.env.PAPERLESS_CONNECTOR_RECONCILE_INTERVAL_MS = '15';
  process.env.PAPERLESS_CONNECTOR_FULL_RECONCILE_INTERVAL_MS = '60000';
  const client = new CountingClient();
  const engine = makeEngine(client);
  try {
    assert.equal(engine.schedulerStats.sweepIntervalMs, 15);
    assert.equal(engine.schedulerStats.dailyIntervalMs, 60000);
    engine.startScheduler();
    assert.equal(await waitUntil(() => client.listCalls >= 2), true, 'env-configured cadence ticks');
  } finally {
    engine.stopScheduler();
    if (prevSweep === undefined) delete process.env.PAPERLESS_CONNECTOR_RECONCILE_INTERVAL_MS;
    else process.env.PAPERLESS_CONNECTOR_RECONCILE_INTERVAL_MS = prevSweep;
    if (prevFull === undefined) delete process.env.PAPERLESS_CONNECTOR_FULL_RECONCILE_INTERVAL_MS;
    else process.env.PAPERLESS_CONNECTOR_FULL_RECONCILE_INTERVAL_MS = prevFull;
  }

  process.env.PAPERLESS_CONNECTOR_RECONCILE_INTERVAL_MS = 'not-a-number';
  try {
    assert.throws(() => makeEngine(new CountingClient()), /PAPERLESS_CONNECTOR_RECONCILE_INTERVAL_MS/);
  } finally {
    delete process.env.PAPERLESS_CONNECTOR_RECONCILE_INTERVAL_MS;
  }
  assert.throws(
    () => makeEngine(new CountingClient(), { reconcileIntervalMs: 0 }),
    /reconcileIntervalMs must be a positive number/
  );
});

test('scheduler: ticks never overlap an in-flight reconcile', async () => {
  const client = new CountingClient({ delayMs: 80 });
  const engine = makeEngine(client, { reconcileIntervalMs: 15, fullReconcileIntervalMs: 60000 });
  try {
    engine.startScheduler();
    await sleep(60);
    assert.equal(engine.schedulerStats.reconcileStarts, 1, 'slow first pass still in flight');
    assert.ok(engine.schedulerStats.skippedTicks >= 1, 'mid-pass ticks are skipped, not queued');
  } finally {
    engine.stopScheduler();
  }
});

test('scheduler: reconcile errors are contained and reported, loop keeps running', async () => {
  const seen = [];
  const client = new CountingClient({ error: new Error('boom-list') });
  const engine = makeEngine(client, {
    reconcileIntervalMs: 15,
    fullReconcileIntervalMs: 60000,
    onSchedulerError: (e) => seen.push(String(e.message))
  });
  try {
    engine.startScheduler();
    assert.equal(await waitUntil(() => engine.schedulerStats.errors >= 2), true);
    assert.equal(engine.schedulerStats.running, true, 'error does not stop the scheduler');
    assert.match(engine.schedulerStats.lastError, /boom-list/);
    assert.ok(seen.length >= 2);
  } finally {
    engine.stopScheduler();
  }
});

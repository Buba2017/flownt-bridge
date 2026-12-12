import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { IngestBody } from '../src/contract.js';
import { Outbox } from '../src/outbox.js';
import { Clock, FakeBackend, tempDir } from './helpers/bridge.js';

const body = (id: string): IngestBody => ({ auth_token: 't', event_type: 'job_complete', source_job_id: id, contract_version: 2 });

test('a failed push is retried with backoff and delivered exactly once', async () => {
  const dir = tempDir(), clock = new Clock(), be = new FakeBackend();
  const ob = new Outbox(join(dir, 'outbox.json'), be.send, clock.now);
  be.respond = () => new Error('ECONNRESET');
  ob.enqueue('p1', 'P1', body('a'));
  await ob.flush();
  assert.deepEqual(ob.stats(), { pending: 1, oldestAgeS: 0, awaitingMaterial: 0, rejected: 0 });
  await ob.flush(); // not due yet (5 s backoff)
  assert.equal(be.attempts('job_complete'), 1);
  clock.t += 5_000;
  be.respond = () => 503;
  await ob.flush();
  assert.equal(be.attempts('job_complete'), 2);
  clock.t += 9_000;
  await ob.flush(); // 10 s backoff after the 2nd failure
  assert.equal(be.attempts('job_complete'), 2);
  clock.t += 1_000;
  be.respond = () => 200;
  await ob.flush();
  clock.t += 60_000;
  await ob.flush();
  assert.equal(be.delivered('job_complete').length, 1);
  assert.equal(be.attempts('job_complete'), 3);
  assert.deepEqual(ob.stats(), { pending: 0, oldestAgeS: null, awaitingMaterial: 0, rejected: 0 });
});

test('the outbox survives a restart', async () => {
  const dir = tempDir(), clock = new Clock(), be = new FakeBackend();
  be.respond = () => 500;
  const first = new Outbox(join(dir, 'outbox.json'), be.send, clock.now);
  first.enqueue('p1', 'P1', body('a'));
  await first.flush();
  clock.t += 120_000;
  be.respond = () => 200;
  const second = new Outbox(join(dir, 'outbox.json'), be.send, clock.now);
  assert.deepEqual(second.stats(), { pending: 1, oldestAgeS: 120, awaitingMaterial: 0, rejected: 0 });
  await second.flush();
  assert.equal(be.delivered().length, 1);
  assert.equal(new Outbox(join(dir, 'outbox.json'), be.send, clock.now).stats().pending, 0);
});

test('400/401/413/422 are final; 403/404 (and 408/429) are retried with backoff', async () => {
  const dir = tempDir(), clock = new Clock(), be = new FakeBackend();
  const ob = new Outbox(join(dir, 'outbox.json'), be.send, clock.now);
  const status: Record<string, number> = { bad: 400, token: 401, big: 413, invalid: 422, plan: 403, gone: 404, busy: 429 };
  be.respond = b => status[b.source_job_id!];
  for (const id of Object.keys(status)) ob.enqueue('p1', 'P1', body(id));
  await ob.flush();
  assert.deepEqual(ob.pending().map(e => e.body.source_job_id), ['plan', 'gone', 'busy']);
  assert.deepEqual(ob.rejected().map(d => [d.body.source_job_id, d.status]), [['bad', 400], ['token', 401], ['big', 413], ['invalid', 422]]);
  await ob.flush();
  assert.equal(be.attempts('job_complete'), 7, 'not due yet (5 s backoff)');
  clock.t += 5_000;
  await ob.flush();
  assert.equal(ob.pending().find(e => e.body.source_job_id === 'plan')?.attempts, 2);
  clock.t += 10_000;
  status.gone = 200; status.busy = 200; // printer re-created, backend no longer busy
  await ob.flush();
  assert.deepEqual(ob.pending().map(e => e.body.source_job_id), ['plan']);
  assert.deepEqual(be.delivered().map(b => b.source_job_id), ['gone', 'busy']);
});

test('a 4xx that keeps coming back is given up after 14 days (dead letter), a plan restored before that delivers', async () => {
  const dir = tempDir(), clock = new Clock(), be = new FakeBackend();
  const ob = new Outbox(join(dir, 'outbox.json'), be.send, clock.now);
  be.respond = () => 403;
  ob.enqueue('p1', 'P1', body('a'));
  ob.enqueue('p1', 'P1', body('b'));
  await ob.flush();
  // Retried for days (backoff capped at 5 min) without being dropped.
  for (let i = 0; i < 20; i++) { clock.t += 5 * 60_000; await ob.flush(); }
  assert.equal(ob.stats().pending, 2);
  assert.equal(ob.stats().rejected, 0);
  clock.t += 3 * 24 * 3_600_000;
  be.respond = b => (b.source_job_id === 'a' ? 200 : 403);
  await ob.flush();
  assert.deepEqual(be.delivered().map(b => b.source_job_id), ['a'], 'plan back after 3 days: the job is booked');
  clock.t += 11 * 24 * 3_600_000; // 14 days since enqueue
  await ob.flush();
  assert.equal(ob.stats().pending, 0);
  assert.deepEqual(ob.rejected().map(d => [d.body.source_job_id, d.status]), [['b', 403]]);
  assert.equal(new Outbox(join(dir, 'outbox.json'), be.send, clock.now).rejected().length, 1, 'kept on disk');
});

test('rejected entries can be re-driven: back in the queue, fresh attempts, dead-letter file cleared', async () => {
  const dir = tempDir(), clock = new Clock(), be = new FakeBackend();
  const ob = new Outbox(join(dir, 'outbox.json'), be.send, clock.now);
  assert.equal(ob.redrive(), 0, 'nothing to re-drive');
  be.respond = () => 401;
  ob.enqueue('p1', 'P1', body('a'));
  ob.enqueue('p1', 'P1', body('b'));
  await ob.flush();
  assert.deepEqual(ob.stats(), { pending: 0, oldestAgeS: null, awaitingMaterial: 0, rejected: 2 });
  ob.setTokenResolver(() => 'rotated-token');
  clock.t += 60_000;
  assert.equal(ob.redrive(), 2);
  assert.deepEqual(ob.stats(), { pending: 2, oldestAgeS: 60, awaitingMaterial: 0, rejected: 0 });
  assert.deepEqual(ob.pending().map(e => [e.body.source_job_id, e.attempts, e.lastError]), [['a', 0, undefined], ['b', 0, undefined]]);
  // Survives a restart on both files.
  const again = new Outbox(join(dir, 'outbox.json'), be.send, clock.now);
  assert.deepEqual(again.stats(), { pending: 2, oldestAgeS: 60, awaitingMaterial: 0, rejected: 0 });
  be.respond = () => 200;
  await ob.flush();
  assert.deepEqual(be.delivered().map(b => [b.source_job_id, b.auth_token]), [['a', 'rotated-token'], ['b', 'rotated-token']]);
  assert.equal(ob.stats().pending, 0);
});

test('concurrent flushes from several printers send each entry once', async () => {
  const dir = tempDir(), clock = new Clock(), be = new FakeBackend();
  const ob = new Outbox(join(dir, 'outbox.json'), be.send, clock.now);
  ob.enqueue('p1', 'P1', body('a'));
  ob.enqueue('p2', 'P2', body('b'));
  await Promise.all([ob.flush(), ob.flush(), ob.flush()]);
  assert.equal(be.calls.length, 2);
});

test('an entry marked `after` another waits until that one is delivered', async () => {
  const dir = tempDir(), clock = new Clock(), be = new FakeBackend();
  const ob = new Outbox(join(dir, 'outbox.json'), be.send, clock.now);
  be.respond = b => (b.event_type === 'job_complete' ? 503 : 200);
  const end = ob.enqueue('p1', 'P1', body('a'));
  ob.enqueue('p1', 'P1', { ...body('a'), event_type: 'job_material', filament_weights: [] }, undefined, { after: end.id });
  await ob.flush();
  assert.equal(be.attempts('job_material'), 0, 'material not sent before its job end');
  clock.t += 5_000;
  be.respond = () => 200;
  await ob.flush();
  assert.deepEqual(be.delivered().map(b => b.event_type), ['job_complete', 'job_material']);
  // Survives a restart (the link is persisted).
  const ob2 = new Outbox(join(dir, 'outbox.json'), be.send, clock.now);
  assert.equal(ob2.stats().pending, 0);
});

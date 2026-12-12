import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { CONTRACT_VERSION } from '../src/contract.js';
import { BambuAdapter } from '../src/adapters/bambu.js';
import type { PrinterSnapshot } from '../src/adapters/types.js';
import { Outbox } from '../src/outbox.js';
import { Clock, FakeBackend, runSteps, tempDir } from './helpers/bridge.js';
import { json, loadFrame } from './helpers/fixtures.js';

// The bridge loop with a scripted adapter, a fake backend and a fake clock (30 s/poll).

const printing = (extra: Partial<PrinterSnapshot> = {}): PrinterSnapshot => ({
  status: 'printing', jobState: 'printing', jobKey: 'task:1', printFile: 'Box', progressPct: 50, ...extra,
});
const finished = (extra: Partial<PrinterSnapshot> = {}): PrinterSnapshot => ({
  status: 'idle', jobState: 'finished', jobResult: 'completed', jobKey: 'task:1', printFile: 'Box', progressPct: 100, ...extra,
});
const repeat = <T>(n: number, f: () => T) => Array.from({ length: n }, () => f);

test('every push carries the contract version', async () => {
  const dir = tempDir(), be = new FakeBackend();
  await runSteps([() => printing()], { dir, backend: be, clock: new Clock() });
  assert.ok(be.calls.length >= 2);
  assert.ok(be.calls.every(c => c.body.contract_version === CONTRACT_VERSION));
});

test('a job end that hangs in the outbox does not hold back status pushes', async () => {
  const dir = tempDir(), be = new FakeBackend();
  const send = be.send;
  // The job end never gets an answer (e.g. a slow material lookup or a hanging backend).
  be.send = async body => (body.event_type === 'job_complete' ? new Promise(() => {}) : send(body));
  await runSteps([() => printing(), () => finished(), ...repeat(3, () => finished())],
    { dir, backend: be, clock: new Clock(), flushWaitMs: 5 });
  const statusAfterEnd = be.calls.filter(c => c.body.event_type === 'status_update' && c.body.printer_status === 'idle');
  assert.ok(statusAfterEnd.length >= 3, `status pushes went on (${statusAfterEnd.length})`);
});

test('job end push fails → stored, resent exactly once after recovery', async () => {
  const dir = tempDir(), be = new FakeBackend();
  let fail = true;
  be.respond = b => (b.event_type === 'job_complete' && fail ? 503 : 200);
  const steps = [() => printing(), () => printing({ progressPct: 99 }), () => finished(),
    ...repeat(3, () => finished()), () => { fail = false; return finished(); }, ...repeat(4, () => finished())];
  await runSteps(steps, { dir, backend: be, clock: new Clock() });
  const done = be.delivered('job_complete');
  assert.equal(done.length, 1);
  assert.ok(be.attempts('job_complete') > 1);
  assert.equal(done[0].source_job_id, `task:1@${Math.round(Date.parse('2026-10-06T12:00:00Z') / 1000)}`);
  assert.equal(be.delivered('job_failed').length, 0);
});

test('restart mid-print keeps start time, mapping and weights', async () => {
  const dir = tempDir(), be = new FakeBackend(), clock = new Clock();
  const t0 = clock.t;
  // Bridge run 1: job starts; mapping and slicer weights are known.
  await runSteps([
    () => printing({ progressPct: 1, filamentMapping: [65535, 259], parsedFilamentWeights: [{ filamentIndex: 2, grams: 12.5, color: '#FFFFFF' }] }),
    () => printing({ progressPct: 5 }),
  ], { dir, backend: be, clock });
  // Bridge down for 2 h; run 2 sees the job without mapping/weights (file not fetched yet).
  clock.t += 2 * 3600_000;
  await runSteps([() => printing({ progressPct: 97 }), () => finished(), () => finished()], { dir, backend: be, clock });
  const [done] = be.delivered('job_complete');
  assert.ok(done, 'job_complete sent');
  assert.equal(done.source_job_id, `task:1@${Math.round(t0 / 1000)}`);
  assert.ok(done.duration_min! >= 120 && done.duration_min! <= 125, `duration ${done.duration_min}`);
  assert.deepEqual(done.filament_weights?.map(l => [l.filamentIndex, l.grams]), [[7, 12.5]]);
});

test('job first seen mid-print: start time estimated from progress, no partial energy', async () => {
  const dir = tempDir(), be = new FakeBackend(), clock = new Clock();
  const t0 = clock.t;
  // H2C after a bridge restart: no gcode_start_time, 73 % done, 84 min left.
  await runSteps([() => printing({ progressPct: 73, etaSec: 84 * 60 }), () => finished()], { dir, backend: be, clock });
  const [done] = be.delivered('job_complete');
  assert.ok(done, 'job_complete sent');
  const startedAt = Date.parse(done.started_at!);
  const expected = t0 - (84 * 60_000 * 73) / 27;
  assert.ok(Math.abs(startedAt - expected) < 1000, `started_at ${done.started_at}`);
  assert.ok(done.duration_min! >= 227 && done.duration_min! <= 229, `duration ${done.duration_min}`);
  assert.equal(done.energy_wh, undefined);
});

test('connection drop mid-print is not a new job', async () => {
  const dir = tempDir(), be = new FakeBackend(), clock = new Clock();
  const t0 = clock.t;
  await runSteps([
    () => printing({ progressPct: 10, filamentMapping: [0], parsedFilamentWeights: [{ filamentIndex: 1, grams: 5 }] }),
    () => ({ ...printing(), status: 'offline', stale: true }),
    () => ({ ...printing(), status: 'idle', jobState: 'idle', stale: true }), // stale garbage must be ignored
    () => printing({ progressPct: 60 }),
    () => finished(),
  ], { dir, backend: be, clock });
  const done = be.delivered('job_complete');
  assert.equal(done.length, 1);
  assert.equal(done[0].duration_min, Math.round((clock.t - t0) / 60_000));
  assert.deepEqual(done[0].filament_weights?.map(l => l.filamentIndex), [0]);
});

test('Bambu partial frames mid-print produce no job event', async () => {
  const dir = tempDir(), be = new FakeBackend();
  const a = new BambuAdapter('192.0.2.1', 'TESTSERIAL', 'code', 'p1', { autoConnect: false, fetchFiles: false });
  const noState = loadFrame('x2d', 'running-mid-print');
  delete noState.print!.gcode_state;
  const frames = [
    json(loadFrame('x2d', 'running-mid-print')),
    JSON.stringify({ print: { command: 'push_status', mc_percent: 53 } }),
    json(noState),
    json(loadFrame('h2c', 'running-truncated-no-gcode-state')),
    json(loadFrame('x2d', 'running-late')),
  ];
  const step = (f: string) => async () => { a.handleMessage(f); return a.getSnapshot(); };
  await runSteps(frames.map(step), { dir, backend: be, clock: new Clock() });
  assert.equal(be.attempts('job_complete') + be.attempts('job_failed'), 0);
  // ... and the real end is reported once.
  await runSteps([step(JSON.stringify({ print: { command: 'push_status', gcode_state: 'FINISH', mc_percent: 100 } })), step('{}')],
    { dir, backend: be, clock: new Clock() });
  assert.equal(be.delivered('job_complete').length, 1);
});

test('PREPARE → FAILED ends as a failed job', async () => {
  const dir = tempDir(), be = new FakeBackend();
  await runSteps([
    () => printing({ jobState: 'preparing', progressPct: 0 }),
    () => ({ status: 'error', jobState: 'failed', jobResult: 'failed', jobKey: 'task:1', printFile: 'Box', progressPct: 0 }),
    () => ({ status: 'error', jobState: 'failed', jobResult: 'failed', jobKey: 'task:1', printFile: 'Box', progressPct: 0 }),
  ], { dir, backend: be, clock: new Clock() });
  assert.equal(be.delivered('job_failed').length, 1);
  assert.equal(be.delivered('job_complete').length, 0);
});

test('a job that ended while the bridge was down is still reported', async () => {
  const dir = tempDir(), be = new FakeBackend(), clock = new Clock();
  await runSteps([() => printing({ progressPct: 99 })], { dir, backend: be, clock });
  clock.t += 3600_000;
  // After the restart the printer already runs the next job.
  await runSteps([() => printing({ jobKey: 'task:2', progressPct: 3 }), () => printing({ jobKey: 'task:2', progressPct: 4 })],
    { dir, backend: be, clock });
  assert.equal(be.delivered('job_complete').length, 1);
  assert.equal(be.delivered('job_complete')[0].source_job_id?.startsWith('task:1@'), true);
});

test('unseen job end: duration capped at the planned time, finished_at = start + duration, flagged', async () => {
  const dir = tempDir(), be = new FakeBackend(), clock = new Clock();
  const t0 = clock.t;
  await runSteps([() => printing({ progressPct: 99, estimatedDurationMin: 60 })], { dir, backend: be, clock });
  clock.t += 8 * 3600_000; // bridge away for 8 h; the printer already runs the next job
  await runSteps([() => printing({ jobKey: 'task:2', progressPct: 3 }), () => printing({ jobKey: 'task:2', progressPct: 4 })],
    { dir, backend: be, clock });
  const [done] = be.delivered('job_complete');
  assert.ok(done, 'the job is still reported');
  assert.equal(done.finished_unseen, true);
  assert.ok(done.duration_min! <= 60, `duration ${done.duration_min}`);
  assert.equal(done.finished_at, new Date(t0 + 60 * 60_000).toISOString());
  assert.equal(done.started_at, new Date(t0).toISOString());
  // Without a planned time the real elapsed time stays (nothing better is known).
  const dir2 = tempDir(), be2 = new FakeBackend(), clock2 = new Clock();
  await runSteps([() => printing({ progressPct: 99 })], { dir: dir2, backend: be2, clock: clock2 });
  clock2.t += 2 * 3600_000;
  await runSteps([() => printing({ jobKey: 'task:2', progressPct: 3 }), () => printing({ jobKey: 'task:2', progressPct: 4 })], { dir: dir2, backend: be2, clock: clock2 });
  const [plain] = be2.delivered('job_complete');
  assert.equal(plain.finished_unseen, true);
  assert.ok(plain.duration_min! >= 120 && plain.duration_min! <= 122, `duration ${plain.duration_min}`);
  // A seen end carries no flag.
  const dir3 = tempDir(), be3 = new FakeBackend();
  await runSteps([() => printing(), () => finished(), () => finished()], { dir: dir3, backend: be3, clock: new Clock() });
  assert.equal(be3.delivered('job_complete')[0].finished_unseen, undefined);
});

test('outbox shared by the bridge is the one passed in', async () => {
  const dir = tempDir(), be = new FakeBackend(), clock = new Clock();
  be.respond = b => (b.event_type === 'job_complete' ? 500 : 200);
  const outbox = new Outbox(join(dir, 'ob.json'), be.send, clock.now);
  await runSteps([() => printing(), () => finished()], { dir, backend: be, clock, outbox });
  assert.equal(outbox.stats().pending, 1);
});

test('restart while the printer already shows FAILED reports that job as failed', async () => {
  const dir = tempDir(), be = new FakeBackend(), clock = new Clock();
  const a1 = new BambuAdapter('192.0.2.1', 'S', 'c', 'p1', { autoConnect: false, fetchFiles: false });
  const run = loadFrame('x2d', 'running-mid-print');
  await runSteps([async () => { a1.handleMessage(json(run)); return a1.getSnapshot(); }], { dir, backend: be, clock });
  // New bridge process: fresh adapter, the printer reports the same job as FAILED.
  const a2 = new BambuAdapter('192.0.2.1', 'S', 'c', 'p1', { autoConnect: false, fetchFiles: false });
  const failed = loadFrame('x2d', 'running-mid-print');
  Object.assign(failed.print!, { gcode_state: 'FAILED', print_error: 0x0500_4004 });
  await runSteps([async () => { a2.handleMessage(json(failed)); return a2.getSnapshot(); }, async () => a2.getSnapshot()],
    { dir, backend: be, clock });
  const [b] = be.delivered('job_failed');
  assert.equal(b.outcome, 'failed');
  assert.equal(b.failure_reason, '0500_4004');
  assert.equal(be.delivered('job_complete').length, 0);
});

test('an adapter fault (refused access code) is shown as the printer error in the UI language', async () => {
  const fault = { kind: 'auth' as const, message: { de: 'Access Code falsch', en: 'Wrong access code' } };
  const de = await runSteps([() => ({ status: 'offline' as const })], { dir: tempDir(), backend: new FakeBackend(), clock: new Clock(), adapter: { getFault: () => fault } });
  assert.equal(de.error, 'Access Code falsch');
  const en = await runSteps([() => ({ status: 'offline' as const })], { dir: tempDir(), backend: new FakeBackend(), clock: new Clock(), adapter: { getFault: () => fault }, language: 'en' });
  assert.equal(en.error, 'Wrong access code');
  const none = await runSteps([() => printing()], { dir: tempDir(), backend: new FakeBackend(), clock: new Clock(), adapter: { getFault: () => null } });
  assert.equal(none.error, null);
});

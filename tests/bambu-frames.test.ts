import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BambuAdapter } from '../src/adapters/bambu.js';
import { json, loadFrame } from './helpers/fixtures.js';

// Frames captured from our printers (X1C, X2D, H2C), fed straight into the adapter.

function adapter() {
  return new BambuAdapter('192.0.2.1', 'TESTSERIAL', 'code', 'p1', { autoConnect: false, fetchFiles: false });
}

test('X1C with AMS units 1+2: slots, active tray, HMS', async () => {
  const a = adapter();
  a.handleMessage(json(loadFrame('x1c', 'running-ams-units-1-2')));
  const s = await a.getSnapshot();
  assert.equal(s.status, 'printing');
  assert.equal(s.progressPct, 77);
  assert.equal(s.activeMqttSlot, 7); // unit 1 slot 3
  assert.deepEqual([...new Set(s.amsSlots!.map(x => x.ams_unit))], [1, 2]);
  assert.equal(s.hms?.length, 3);
  assert.deepEqual(s.filamentMapping, [65535, 65535, 65535, 259]);
});

test('X2D printing from the left/right external spool: tray 254 plus which spool (Issue #2)', async () => {
  for (const [name, extruder, mapping] of [
    ['running-external-left', 0, [65024]],
    ['running-external-right', 1, [65535, 65535, 65280]],
  ] as const) {
    const a = adapter();
    a.handleMessage(json(loadFrame('x2d', name)));
    const s = await a.getSnapshot();
    assert.equal(s.status, 'printing', name);
    assert.equal(s.activeMqttSlot, 254, name);
    assert.equal(s.activeExternalExtruder, extruder, name);
    assert.equal(s.dualNozzle, true, name);
    assert.deepEqual(s.filamentMapping, mapping, name);
  }
});

test('X2D (dual nozzle) mid print: active tray from the active extruder', async () => {
  const a = adapter();
  a.handleMessage(json(loadFrame('x2d', 'running-mid-print')));
  const s = await a.getSnapshot();
  assert.equal(s.status, 'printing');
  assert.equal(s.progressPct, 52);
  assert.equal(s.activeMqttSlot, 0);
  assert.equal(s.printFile, 'Oberschale');
});

test('command echoes from other clients do not change the state', async () => {
  const a = adapter();
  a.handleMessage(json(loadFrame('x2d', 'running-mid-print')));
  for (const f of ['gcode-line-echo', 'gcode-line-reply', 'project-file-echo', 'ignore-reply']) {
    a.handleMessage(json(loadFrame('common', f)));
  }
  assert.equal((await a.getSnapshot()).status, 'printing');
});

test('single nozzle: a partial frame with tray_now 254 (external spool) beats the cached extruder block', async () => {
  // X1C: one extruder entry, snow 259 (= tray 7) stays in the merged state as a cache.
  const a = adapter();
  a.handleMessage(json(loadFrame('x1c', 'running-ams-units-1-2')));
  assert.equal((await a.getSnapshot()).activeMqttSlot, 7);
  a.handleMessage(JSON.stringify({ print: { command: 'push_status', ams: { tray_now: '254' } } }));
  assert.equal((await a.getSnapshot()).activeMqttSlot, 254);
  // Unloaded: "no tray" from tray_now is reported as such (the session keeps the last slot).
  a.handleMessage(JSON.stringify({ print: { command: 'push_status', ams: { tray_now: '255' } } }));
  assert.equal((await a.getSnapshot()).activeMqttSlot, 255);
  // Back to an AMS slot.
  a.handleMessage(JSON.stringify({ print: { command: 'push_status', ams: { tray_now: '5' } } }));
  assert.equal((await a.getSnapshot()).activeMqttSlot, 5);
});

test('single nozzle without an extruder block (P1/A1 style frames): tray_now is the active tray', async () => {
  const a = adapter();
  a.handleMessage(JSON.stringify({ print: { command: 'push_status', gcode_state: 'RUNNING', task_id: '12', ams: { tray_now: '254' } } }));
  assert.equal((await a.getSnapshot()).activeMqttSlot, 254);
});

test('dual nozzle: the extruder block decides; a cached "no tray" does not hide the external spool', async () => {
  const a = adapter();
  a.handleMessage(json(loadFrame('x2d', 'job-start-stale-layer'))); // snow 0xFEFF, tray_now 255
  assert.equal((await a.getSnapshot()).activeMqttSlot, 255);
  a.handleMessage(JSON.stringify({ print: { command: 'push_status', ams: { tray_now: '254' } } }));
  assert.equal((await a.getSnapshot()).activeMqttSlot, 254);
  // tray_now within the unit (H2C "2" for B3) is ambiguous on dual nozzle: the extruder wins.
  const b = adapter();
  b.handleMessage(json(loadFrame('h2c', 'running-truncated-2')));
  assert.equal((await b.getSnapshot()).activeMqttSlot, 6);
  b.handleMessage(JSON.stringify({ print: { command: 'push_status', ams: { tray_now: '2' } } }));
  assert.equal((await b.getSnapshot()).activeMqttSlot, 6);
});

test('layer counter at a job start comes from 3D.layer_num (top-level still holds the previous job)', async () => {
  const a = adapter();
  const frame = loadFrame('x2d', 'job-start-stale-layer');
  assert.equal(frame.print!.layer_num, 29, 'fixture: stale top-level value');
  assert.equal(frame.print!['3D'].layer_num, 0);
  a.handleMessage(json(frame));
  const s = await a.getSnapshot();
  assert.equal(s.layerNum, 0);
  assert.equal(s.totalLayers, 29);
  // Frames without the 3D block (older firmware) still use the top-level counter.
  const b = adapter();
  b.handleMessage(JSON.stringify({ print: { command: 'push_status', gcode_state: 'RUNNING', task_id: '1', layer_num: 12, total_layer_num: 40 } }));
  assert.equal((await b.getSnapshot()).layerNum, 12);
});

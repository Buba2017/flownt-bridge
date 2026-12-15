import assert from 'node:assert/strict';
import { test } from 'node:test';
import { constants, createCipheriv, generateKeyPairSync, publicEncrypt, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BridgeSyncResponse, LinkedPrinterConfig } from '../src/contract.js';

const home = mkdtempSync(join(tmpdir(), 'flownt-sync-test-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const { RemovalGuard, MIN_DURATION_MS } = await import('../src/link/removal-guard.js');
const { addTombstone, pruneTombstones, takeTombstone, TOMBSTONE_TTL_MS } = await import('../src/link/tombstones.js');
const { reconcile, linkStatus, pendingAcks } = await import('../src/link/sync.js');
const { handleAnnouncement, discoveredIp } = await import('../src/link/discovery.js');
const { loadMultiConfig, saveMultiConfig, needsAddress } = await import('../src/config.js');
const { publicKeyPem } = await import('../src/link/keys.js');

test('guard: small removals apply at once, mass removals wait for 3 syncs over 5 minutes', () => {
  let now = 0;
  const guard = new RemovalGuard(() => now);
  assert.deepEqual(guard.decide(['a'], 3), { allowed: ['a'], held: [], confirmed: false });
  // Exactly half is not "more than half".
  assert.deepEqual(guard.decide(['a'], 2), { allowed: ['a'], held: [], confirmed: false });
  // The only printer is "all printers".
  assert.deepEqual(guard.decide(['a'], 1).held, ['a']);
  guard.reset();
  // All three removed: held.
  for (let i = 0; i < 5; i++) {
    const d = guard.decide(['c', 'a', 'b'], 3);
    assert.deepEqual(d.allowed, []);
    assert.equal(d.held.length, 3);
    now += 30_000;
  }
  assert.equal(guard.status()!.confirmations, 5);
  now = MIN_DURATION_MS; // 5 min after the first sighting
  const d = guard.decide(['a', 'b', 'c'], 3);
  assert.equal(d.confirmed, true);
  assert.deepEqual(d.allowed.sort(), ['a', 'b', 'c']);
  assert.equal(guard.status(), null);
});

test('guard: time alone is not enough, and an interruption restarts the count', () => {
  let now = 0;
  const guard = new RemovalGuard(() => now);
  guard.decide(['a', 'b'], 2);
  now += MIN_DURATION_MS * 2;
  assert.deepEqual(guard.decide(['a', 'b'], 2).allowed, [], 'only 2 sightings');
  guard.decide([], 2); // a healthy sync in between
  assert.equal(guard.status(), null);
  guard.decide(['a', 'b'], 2);
  now += MIN_DURATION_MS;
  guard.decide(['a', 'b'], 2);
  guard.decide(['a'], 2); // different set (1 of 2 is not mass) → applies, clears pending
  assert.equal(guard.status(), null);
});

test('tombstones expire after 24 h and match by Flownt id or serial', () => {
  const cfg: import('../src/config.js').MultiConfig = { version: 2, language: 'en', printers: [] };
  addTombstone(cfg, { flowntPrinterId: 'f1', adapterSerial: '00M1', adapterApiKey: 'code1' }, 0);
  addTombstone(cfg, { flowntPrinterId: 'f2', adapterApiKey: '' }, 0); // nothing to keep
  assert.equal(cfg.removedSecrets?.length, 1);
  assert.equal(takeTombstone(cfg, { flowntPrinterId: 'other', adapterSerial: '00m1' }), 'code1');
  assert.equal(cfg.removedSecrets, undefined);
  addTombstone(cfg, { flowntPrinterId: 'f1', adapterApiKey: 'code1' }, 0);
  assert.equal(pruneTombstones(cfg, TOMBSTONE_TTL_MS - 1), false);
  assert.equal(pruneTombstones(cfg, TOMBSTONE_TTL_MS), true);
  assert.equal(cfg.removedSecrets, undefined);
});

// ── reconcile against a real (temporary) config ─────────────────────────────

const remote = (id: string, serial: string): LinkedPrinterConfig => ({
  printer_id: id, name: `P-${id}`, adapter_type: 'bambu', adapter_url: '10.0.0.1', device_serial: serial,
  auth_token: `${id.padEnd(8, '0')}-0000-4000-8000-000000000000`, enabled: true,
});
const PRINTERS = [remote('f1', 'S1'), remote('f2', 'S2'), remote('f3', 'S3')];

function seedConfig() {
  mkdirSync(join(home, '.flownt-bridge'), { recursive: true });
  writeFileSync(join(home, '.flownt-bridge', 'config.json'), JSON.stringify({
    version: 2, language: 'en',
    printers: PRINTERS.map((r, i) => ({
      id: `local-${i + 1}`, name: r.name, flowntAuthToken: r.auth_token, adapterType: 'bambu', adapterUrl: r.adapter_url,
      adapterApiKey: `code-${r.printer_id}`, adapterSerial: r.device_serial, pollingIntervalMs: 30000,
      flowntPrinterId: r.printer_id, managed: true,
    })),
  }));
}
const response = (printers: LinkedPrinterConfig[], secrets: BridgeSyncResponse['secrets'] = []): BridgeSyncResponse =>
  ({ bridge_id: 'b', name: 'bridge', printers, secrets });

function recorder() {
  const calls = { add: [] as string[], update: [] as string[], del: [] as string[] };
  return {
    calls,
    cb: {
      onAdd: (p: { flowntPrinterId?: string }) => { calls.add.push(p.flowntPrinterId!); },
      onUpdate: (p: { flowntPrinterId?: string }) => { calls.update.push(p.flowntPrinterId!); },
      onDelete: (id: string) => { calls.del.push(id); },
      isConnected: () => true,
    },
  };
}

test('an empty printer list (backend glitch) keeps all printers and their codes', () => {
  seedConfig();
  const { calls, cb } = recorder();
  const guard = new RemovalGuard(() => 0);
  for (let i = 0; i < 10; i++) reconcile(response([]), cb, guard);
  const cfg = loadMultiConfig();
  assert.equal(cfg.printers.length, 3);
  assert.deepEqual(cfg.printers.map(p => p.adapterApiKey), ['code-f1', 'code-f2', 'code-f3']);
  assert.deepEqual(calls.del, []);
  // The next healthy sync clears the pending removal.
  reconcile(response(PRINTERS), cb, guard);
  assert.equal(guard.status(), null);
});

test('dropping more than half is held; a single removal applies at once', () => {
  seedConfig();
  const { calls, cb } = recorder();
  reconcile(response([PRINTERS[0]]), cb, new RemovalGuard(() => 0));
  assert.equal(loadMultiConfig().printers.length, 3);
  reconcile(response([PRINTERS[0], PRINTERS[1]]), cb, new RemovalGuard(() => 0));
  assert.deepEqual(loadMultiConfig().printers.map(p => p.flowntPrinterId), ['f1', 'f2']);
  assert.deepEqual(calls.del, ['local-3']);
});

test('a confirmed removal tombstones the codes; re-adding restores them', () => {
  seedConfig();
  const { calls, cb } = recorder();
  let now = 0;
  const guard = new RemovalGuard(() => now);
  reconcile(response([]), cb, guard);
  now += MIN_DURATION_MS / 2;
  reconcile(response([]), cb, guard);
  now += MIN_DURATION_MS / 2;
  reconcile(response([]), cb, guard);
  let cfg = loadMultiConfig();
  assert.equal(cfg.printers.length, 0);
  assert.equal(calls.del.length, 3);
  assert.deepEqual(cfg.removedSecrets!.map(t => t.adapterApiKey).sort(), ['code-f1', 'code-f2', 'code-f3']);

  reconcile(response([PRINTERS[1]]), cb, guard);
  cfg = loadMultiConfig();
  assert.equal(cfg.printers.length, 1);
  assert.equal(cfg.printers[0].flowntPrinterId, 'f2');
  assert.equal(cfg.printers[0].adapterApiKey, 'code-f2', 'code restored from the tombstone');
  assert.equal(cfg.removedSecrets!.length, 2);
});

test('a code delivered before its printer is parked and applied when the printer arrives', () => {
  seedConfig();
  const { cb } = recorder();
  const ciphertext = publicEncrypt(
    { key: publicKeyPem(), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from('newcode9'),
  ).toString('base64');
  const guard = new RemovalGuard(() => 0);
  reconcile(response(PRINTERS, [{ id: 's1', printer_id: 'f4', kind: 'access_code', ciphertext }]), cb, guard);
  assert.equal(loadMultiConfig().removedSecrets?.[0].flowntPrinterId, 'f4');
  reconcile(response([...PRINTERS, remote('f4', 'S4')]), cb, guard);
  const p4 = loadMultiConfig().printers.find(p => p.flowntPrinterId === 'f4')!;
  assert.equal(p4.adapterApiKey, 'newcode9');
});

test('a secret encrypted for another bridge key is counted, not acknowledged, and never applied', async () => {
  seedConfig();
  const { cb } = recorder();
  const encryptFor = (key: string, plain: string) => publicEncrypt(
    { key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(plain),
  ).toString('base64');
  // As after a reinstall: Flownt still holds the public key of the previous bridge-key.pem.
  const { publicKey: strangerKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const secrets: BridgeSyncResponse['secrets'] = [
    { id: 'bad1', printer_id: 'f1', kind: 'access_code', ciphertext: encryptFor(strangerKey, 'stranger1') },
    { id: 'bad2', printer_id: 'f2', kind: 'bambu_cloud_token', ciphertext: 'hyb1:' + Buffer.from('{"k":"AAAA","iv":"AAAA","ct":"AAAA"}').toString('base64') },
    { id: 'good', printer_id: 'f3', kind: 'access_code', ciphertext: encryptFor(publicKeyPem(), 'fresh-f3') },
  ];
  const guard = new RemovalGuard(() => 0);
  reconcile(response(PRINTERS, secrets), cb, guard);
  const cfg = loadMultiConfig();
  assert.equal(cfg.printers.find(p => p.flowntPrinterId === 'f1')!.adapterApiKey, 'code-f1', 'the old code is kept, not blanked');
  assert.equal(cfg.printers.find(p => p.flowntPrinterId === 'f2')!.bambuCloudToken, undefined);
  assert.equal(cfg.printers.find(p => p.flowntPrinterId === 'f3')!.adapterApiKey, 'fresh-f3', 'readable secrets still apply');
  assert.ok(pendingAcks().includes('good'));
  assert.ok(!pendingAcks().includes('bad1') && !pendingAcks().includes('bad2'), 'unreadable secrets are not acknowledged');
  assert.equal(linkStatus().undecryptableSecrets, 2);
  // Same delivery again (Flownt keeps sending un-acked secrets): still 2, logged only once.
  reconcile(response(PRINTERS, secrets.slice(0, 2)), cb, guard);
  assert.equal(linkStatus().undecryptableSecrets, 2);
  // /healthz carries the count and reports degraded while it is > 0.
  const { healthReport } = await import('../src/diagnostics.js');
  const linked = loadMultiConfig();
  linked.link = { bridgeId: 'b', bridgeToken: 'tok', name: 'bridge', pairedAt: new Date(0).toISOString() };
  saveMultiConfig(linked);
  try {
    const health = await healthReport(new Map()) as { status: string; link: { undecryptable_secrets: number } };
    assert.equal(health.link.undecryptable_secrets, 2);
    assert.equal(health.status, 'degraded');
  } finally {
    delete linked.link;
    saveMultiConfig(linked);
  }
  // After re-pairing Flownt re-encrypts for the new key: nothing left to count.
  reconcile(response(PRINTERS, [{ id: 'new1', printer_id: 'f1', kind: 'access_code', ciphertext: encryptFor(publicKeyPem(), 'fresh-f1') }]), cb, guard);
  assert.equal(linkStatus().undecryptableSecrets, 0);
  assert.equal(loadMultiConfig().printers.find(p => p.flowntPrinterId === 'f1')!.adapterApiKey, 'fresh-f1');
});

test('a Bambu Cloud token arrives in the hybrid envelope and is stored on the printer', () => {
  seedConfig();
  const { cb, calls } = recorder();
  const token = JSON.stringify({ access_token: 'a'.repeat(900), refresh_token: 'r'.repeat(300), expires_at: '2027-01-05T00:00:00Z' });
  const key = randomBytes(32), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(token, 'utf-8'), cipher.final(), cipher.getAuthTag()]);
  const k = publicEncrypt({ key: publicKeyPem(), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
  const ciphertext = 'hyb1:' + Buffer.from(JSON.stringify({
    k: k.toString('base64'), iv: iv.toString('base64'), ct: ct.toString('base64'),
  })).toString('base64');
  reconcile(response(PRINTERS, [{ id: 's9', printer_id: PRINTERS[0].printer_id, kind: 'bambu_cloud_token', ciphertext }]), cb, new RemovalGuard(() => 0));
  const p = loadMultiConfig().printers.find(x => x.flowntPrinterId === PRINTERS[0].printer_id)!;
  assert.equal(p.bambuCloudToken?.accessToken, 'a'.repeat(900));
  assert.equal(p.bambuCloudToken?.refreshToken, 'r'.repeat(300));
  assert.equal(p.bambuCloudToken?.expiresAt, Date.parse('2027-01-05T00:00:00Z'));
  assert.equal(p.adapterApiKey, `code-${PRINTERS[0].printer_id}`, 'access code untouched');
  assert.deepEqual(calls.update, [], 'a new cloud session does not reconnect the printer');
});

// ── access codes from the Bambu Cloud device list ──────────────────────────────

const { fillFromCloud, resetCloudLookups, CLOUD_LOOKUP_RETRY_MS } = await import('../src/link/cloud-codes.js');

function seedWithNewPrinter() {
  seedConfig();
  const cfg = loadMultiConfig();
  cfg.printers[0].bambuCloudToken = { accessToken: 'tok', refreshToken: 'ref' };
  cfg.printers.push({
    id: 'local-4', name: 'P-f4', flowntAuthToken: 'f4000000-0000-4000-8000-000000000000', adapterType: 'bambu',
    adapterUrl: '10.0.0.4', adapterApiKey: '', adapterSerial: 's4', pollingIntervalMs: 30000,
    flowntPrinterId: 'f4', managed: true,
  });
  saveMultiConfig(cfg);
  resetCloudLookups();
}

function fakeAccount(devices: Array<{ serial: string; accessCode: string }>) {
  const lister = {
    calls: 0,
    current: { accessToken: 'tok', refreshToken: 'ref' },
    async listDevices() {
      lister.calls++;
      return devices.map(d => ({ ...d, name: d.serial, model: 'H2C', online: true }));
    },
  };
  return lister;
}

test('a printer added after the cloud sign-in gets its code and session from the account', async () => {
  seedWithNewPrinter();
  const account = fakeAccount([{ serial: 'S1', accessCode: 'x' }, { serial: 'S4', accessCode: 'code4' }]);
  const updated: string[] = [];
  const n = await fillFromCloud(p => updated.push(p.flowntPrinterId!), {
    now: () => 0, sessionFor: p => (p.bambuCloudToken ? account : null),
  });
  const cfg = loadMultiConfig();
  const p4 = cfg.printers.find(p => p.flowntPrinterId === 'f4')!;
  assert.equal(p4.adapterApiKey, 'code4');
  assert.equal(p4.bambuCloudToken?.refreshToken, 'ref');
  assert.deepEqual(updated, ['f4'], 'only the printer that got a code reconnects');
  // f2 is not in this account: left alone.
  assert.equal(cfg.printers.find(p => p.flowntPrinterId === 'f2')!.adapterApiKey, 'code-f2');
  assert.equal(n, 1, 'S2/S3 are not in this account');
});

test('a printer the account does not know is looked up again only after the retry interval', async () => {
  seedWithNewPrinter();
  const account = fakeAccount([{ serial: 'S1', accessCode: 'x' }]);
  let now = 0;
  const deps = { now: () => now, sessionFor: (p: import('../src/config.js').PrinterConfig) => (p.bambuCloudToken ? account : null) };
  assert.equal(await fillFromCloud(() => {}, deps), 0);
  assert.equal(await fillFromCloud(() => {}, deps), 0);
  assert.equal(account.calls, 1);
  now += CLOUD_LOOKUP_RETRY_MS;
  await fillFromCloud(() => {}, deps);
  assert.equal(account.calls, 2);
  assert.equal(loadMultiConfig().printers.find(p => p.flowntPrinterId === 'f4')!.adapterApiKey, '');
});

test('without any cloud session nothing is looked up', async () => {
  seedConfig();
  resetCloudLookups();
  const account = fakeAccount([]);
  assert.equal(await fillFromCloud(() => {}, { now: () => 0, sessionFor: () => account }), 0);
  assert.equal(account.calls, 0);
});

test('a LAN announcement never replaces a known printer address', () => {
  seedConfig();
  const { cb } = recorder();
  const notify = (serial: string, location: string) => Buffer.from(
    `NOTIFY * HTTP/1.1\r\nLocation: ${location}\r\nUSN: ${serial}\r\nDevModel.bambu.com: O1C2\r\n\r\n`);
  // Someone on the LAN claims printer S1's serial from its own address.
  handleAnnouncement(notify('S1', '10.0.0.66'), { address: '10.0.0.66' });
  reconcile(response(PRINTERS), cb, new RemovalGuard(() => 0));
  assert.equal(loadMultiConfig().printers.find(p => p.flowntPrinterId === 'f1')?.adapterUrl, '10.0.0.1');
  // Without an address from Flownt the announcement fills it (first setup).
  const fresh = { ...remote('f9', 'S9'), adapter_url: '' };
  handleAnnouncement(notify('S9', '10.0.0.9'), { address: '10.0.0.9' });
  reconcile(response([...PRINTERS, fresh]), cb, new RemovalGuard(() => 0));
  assert.equal(loadMultiConfig().printers.find(p => p.flowntPrinterId === 'f9')?.adapterUrl, '10.0.0.9');
  // An announcement for another host's address is ignored.
  handleAnnouncement(notify('S8', '10.0.0.8'), { address: '10.0.0.66' });
  assert.equal(discoveredIp('S8'), null);
  // A filled address stays when no announcement is cached (restart, or aged out).
  const path = join(home, '.flownt-bridge', 'config.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  saved.printers.push({ ...saved.printers.find((p: { flowntPrinterId: string }) => p.flowntPrinterId === 'f9'),
    id: 'local-7', name: remote('f7', 'S7').name, flowntPrinterId: 'f7', flowntAuthToken: remote('f7', 'S7').auth_token,
    adapterSerial: 'S7', adapterUrl: '10.0.0.7' });
  writeFileSync(path, JSON.stringify(saved));
  reconcile(response([...PRINTERS, fresh, { ...remote('f7', 'S7'), adapter_url: '' }]), cb, new RemovalGuard(() => 0));
  assert.equal(loadMultiConfig().printers.find(p => p.flowntPrinterId === 'f7')?.adapterUrl, '10.0.0.7');
  // A serial changed in Flownt doesn't keep the old printer's address.
  reconcile(response([...PRINTERS, fresh, { ...remote('f7', 'S7'), device_serial: 'S6', adapter_url: '' }]), cb, new RemovalGuard(() => 0));
  assert.equal(loadMultiConfig().printers.find(p => p.flowntPrinterId === 'f7')?.adapterUrl, '');
  // A printer left without an address is not started (it would connect to this computer).
  assert.ok(needsAddress(loadMultiConfig().printers.find(p => p.flowntPrinterId === 'f7')!));
  assert.ok(!needsAddress(loadMultiConfig().printers.find(p => p.flowntPrinterId === 'f1')!));
  reconcile(response([...PRINTERS, fresh, { ...remote('f7', 'S7'), adapter_url: '' }]), cb, new RemovalGuard(() => 0));
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')),
    printers: JSON.parse(readFileSync(path, 'utf8')).printers.map((p: { flowntPrinterId: string }) => (p.flowntPrinterId === 'f7' ? { ...p, adapterUrl: '10.0.0.7' } : p)) }));
  // ... and a later announcement doesn't replace a kept address either.
  handleAnnouncement(notify('S7', '10.0.0.77'), { address: '10.0.0.77' });
  reconcile(response([...PRINTERS, fresh, { ...remote('f7', 'S7'), adapter_url: '' }]), cb, new RemovalGuard(() => 0));
  assert.equal(loadMultiConfig().printers.find(p => p.flowntPrinterId === 'f7')?.adapterUrl, '10.0.0.7');
});

test('an empty serial from Flownt does not wipe the serial of a printer set up before pairing', () => {
  seedConfig();
  const { cb } = recorder();
  // Legacy printer (token-based setup) matched by its auth token: Flownt has no serial yet.
  const path = join(home, '.flownt-bridge', 'config.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  saved.printers.push({ id: 'legacy-x1c', name: 'X1C', flowntAuthToken: remote('f8', '').auth_token, adapterType: 'bambu',
    adapterUrl: '192.168.178.73', adapterApiKey: 'code-x1c', adapterSerial: '00M00A000000001', pollingIntervalMs: 30000 });
  writeFileSync(path, JSON.stringify(saved));
  reconcile(response([...PRINTERS, { ...remote('f8', ''), adapter_url: '192.168.178.73' }]), cb, new RemovalGuard(() => 0));
  const p = loadMultiConfig().printers.find(x => x.flowntPrinterId === 'f8')!;
  assert.equal(p.adapterSerial, '00M00A000000001', 'local serial kept');
  assert.equal(p.adapterApiKey, 'code-x1c', 'access code kept');
  assert.equal(p.managed, true);
  // Once Flownt knows a serial, it wins.
  reconcile(response([...PRINTERS, { ...remote('f8', '00M00A000000002'), adapter_url: '192.168.178.73' }]), cb, new RemovalGuard(() => 0));
  assert.equal(loadMultiConfig().printers.find(x => x.flowntPrinterId === 'f8')!.adapterSerial, '00M00A000000002');
});

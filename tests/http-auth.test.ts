import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AdminAuth, DEFAULT_ALLOWED_ORIGINS, envAllowedOrigins, hostPolicy, isLoopbackAddress, isLoopbackBind, isSameOriginRequest,
  normalizeOrigin, normalizeOriginEntry, originMatches, originPolicy, publicHostName, safeEqual,
} from '../src/http-auth.js';

test('origin policy: defaults, local dev, env (new + legacy var) and saved extras', () => {
  const env = { FLOWNT_ALLOWED_ORIGINS: 'https://flownt.newmatik.com/', FLOWNT_CAMERA_ORIGINS: 'https://cam.example' };
  let saved = ['https://self.example'];
  const allowed = originPolicy(() => saved, env);
  for (const o of ['https://flownt.app', 'https://www.flownt.app', 'capacitor://localhost', 'https://localhost',
    'http://localhost:5173', 'http://127.0.0.1:4173', 'http://localhost:7432', 'https://flownt.newmatik.com',
    'https://cam.example', 'https://self.example']) {
    assert.ok(allowed(o), o);
  }
  for (const o of ['https://evil.example', 'http://flownt.app', 'https://flownt.app.evil.example', 'null', '',
    'http://localhost.evil.example', 'https://localhost:8443']) {
    assert.ok(!allowed(o), o);
  }
  saved = [];
  assert.ok(!allowed('https://self.example'), 'saved origins are read per call');
  assert.deepEqual(envAllowedOrigins({ FLOWNT_CAMERA_ORIGINS: 'https://a.example, bogus, https://b.example/path' }), ['https://a.example']);
  assert.equal(normalizeOrigin('HTTPS://Flownt.Example/'), 'https://flownt.example');
});

test('placeholder origins: https only, one leading *, suffix with its own dot', () => {
  const vercel = 'https://*-buba2017s-projects.vercel.app';
  assert.equal(normalizeOriginEntry(' HTTPS://*-Buba2017s-projects.vercel.app/ '), vercel);
  assert.equal(normalizeOriginEntry('https://*.example.com'), 'https://*.example.com');
  for (const bad of ['http://*.example.com', 'https://*', 'https://*.com', 'https://*com', 'https://*.', 'https://a.*.example.com',
    'https://*.*.example.com', 'https://*.example.com/path', 'https://*.example.com:8443', '*.example.com', 'https://*..example.com']) {
    assert.equal(normalizeOriginEntry(bad), null, bad);
  }
  for (const hit of ['https://flownt-git-develop-buba2017s-projects.vercel.app', 'https://x-buba2017s-projects.vercel.app']) {
    assert.ok(originMatches(vercel, hit), hit);
  }
  for (const miss of ['https://evil.com', 'http://flownt-git-develop-buba2017s-projects.vercel.app', 'https://x.vercel.app',
    'https://-buba2017s-projects.vercel.app', 'https://buba2017s-projects.vercel.app', 'https://x-buba2017s-projects.vercel.app.evil.com']) {
    assert.ok(!originMatches(vercel, miss), miss);
  }
  assert.ok(originMatches('https://*.example.com', 'https://a.b.example.com'));
  assert.ok(!originMatches('https://*.example.com', 'https://example.com'));
  assert.ok(!originMatches('https://*.example.com', 'https://a.example.com:8443'));
  // Exact entries still compare exactly.
  assert.ok(originMatches('https://flownt.example', 'https://flownt.example'));
  assert.ok(!originMatches('https://flownt.example', 'https://x.flownt.example'));
  assert.ok(DEFAULT_ALLOWED_ORIGINS.every(o => !o.includes('*')), 'no placeholder among the defaults');

  // Through the environment and the saved list.
  let saved: string[] = [];
  const allowed = originPolicy(() => saved, { FLOWNT_ALLOWED_ORIGINS: `${vercel}, https://flownt.example` });
  assert.ok(allowed('https://flownt-git-develop-buba2017s-projects.vercel.app'));
  assert.ok(allowed('https://flownt.example'));
  assert.ok(!allowed('https://x.vercel.app'));
  assert.ok(!allowed('https://evil.com'));
  assert.ok(!allowed('http://flownt-git-develop-buba2017s-projects.vercel.app'));
  assert.ok(!allowed('https://preview.example.org'));
  saved = ['https://*.example.org'];
  assert.ok(allowed('https://preview.example.org'));
  assert.ok(!allowed('https://example.org'));
  assert.deepEqual(envAllowedOrigins({ FLOWNT_ALLOWED_ORIGINS: 'https://*.com, https://*.ok.example' }), ['https://*.ok.example']);
});

test('host policy blocks public names (DNS rebinding) but accepts local ones', () => {
  const ok = hostPolicy({ FLOWNT_BRIDGE_ALLOWED_HOSTS: 'bridge.example.com', FLOWNT_PUBLIC_URL: 'https://cam.example.org' });
  for (const h of ['localhost:7432', '127.0.0.1:7432', '[::1]:7432', '10.1.0.5', 'raspberrypi:7432', 'pi.local',
    'printer.lan', 'bridge.example.com:443', 'raspberrypi.fritz.box:7432', 'Pi.FRITZ.box']) assert.ok(ok(h), h);
  for (const h of ['evil.example.com:7432', 'localhost.evil.com', 'fritz.box.evil.com', 'myfritz.box.example', '', undefined]) assert.ok(!ok(h), String(h));
  // The camera tunnel's public name only serves /camera/ (the server exempts that path).
  assert.ok(!ok('cam.example.org'));
  assert.ok(!ok('CAM.example.org:443'));
  assert.equal(publicHostName({ FLOWNT_PUBLIC_URL: 'https://cam.example.org/base/' }), 'cam.example.org');
  assert.equal(publicHostName({}), null);
  // Even when the public name would pass as a LAN-style name or an IP.
  assert.ok(!hostPolicy({ FLOWNT_PUBLIC_URL: 'https://203.0.113.7' })('203.0.113.7'));
});

test('loopback detection', () => {
  for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.1.2.3']) assert.ok(isLoopbackAddress(a), a);
  for (const a of ['10.0.0.1', '::ffff:10.0.0.1', undefined]) assert.ok(!isLoopbackAddress(a), String(a));
  assert.ok(isLoopbackBind('localhost'));
  assert.ok(isLoopbackBind('[::1]'));
  assert.ok(!isLoopbackBind('0.0.0.0'));
  assert.ok(!isLoopbackBind('::'));
});

test('same-origin check compares Origin/Referer with Host and honours Sec-Fetch-Site', () => {
  const h = (headers: Record<string, string>) => ({ headers: { host: 'localhost:9000', ...headers } });
  assert.ok(isSameOriginRequest(h({ origin: 'http://localhost:9000' })));
  assert.ok(isSameOriginRequest(h({ referer: 'http://localhost:9000/setup' })));
  assert.ok(isSameOriginRequest(h({})));
  assert.ok(!isSameOriginRequest(h({ origin: 'http://localhost:7432' })));
  assert.ok(!isSameOriginRequest(h({ origin: 'null' })));
  assert.ok(!isSameOriginRequest(h({ 'sec-fetch-site': 'same-site' })));
});

test('safeEqual and admin sessions', () => {
  assert.ok(safeEqual('abc', 'abc'));
  assert.ok(!safeEqual('abc', 'abcd'));
  let now = 0;
  const admin = new AdminAuth('pw-123456', 7432, () => now);
  assert.equal(admin.login('nope', '1.2.3.4'), null);
  const id = admin.login('pw-123456', '1.2.3.4')!;
  assert.ok(admin.check({ headers: { cookie: `other=1; ${admin.cookieName}=${id}` } }));
  now += 13 * 60 * 60 * 1000;
  assert.ok(!admin.check({ headers: { cookie: `${admin.cookieName}=${id}` } }), 'session expires');
  for (let i = 0; i < 10; i++) admin.login('wrong', '5.6.7.8');
  assert.ok(admin.locked('5.6.7.8'));
  assert.equal(admin.login('pw-123456', '5.6.7.8'), null, 'locked out after repeated failures');
  assert.ok(new AdminAuth(undefined, 1).check({ headers: {} }), 'no password = open');
});

test('a wrong Bearer admin password counts as a failed login', () => {
  const admin = new AdminAuth('pw-123456', 7432, () => 0);
  const bearer = (pw: string, address: string) => ({ headers: { authorization: `Bearer ${pw}` }, socket: { remoteAddress: address } });
  assert.ok(admin.check(bearer('pw-123456', '9.9.9.9')));
  for (let i = 0; i < 10; i++) assert.ok(!admin.check(bearer(`guess-${i}`, '9.9.9.9')));
  assert.ok(admin.locked('9.9.9.9'), 'guessing by Bearer locks the address');
  assert.ok(!admin.check(bearer('pw-123456', '9.9.9.9')), 'no Bearer login while locked');
  assert.ok(admin.check(bearer('pw-123456', '8.8.8.8')), 'other addresses are not affected');
});

test('printer tokens never lock the admin login', () => {
  const admin = new AdminAuth('pw-123456', 7432, () => 0, t => t === 'printer-token');
  const bearer = (pw: string, address: string) => ({ headers: { authorization: `Bearer ${pw}` }, socket: { remoteAddress: address } });
  for (let i = 0; i < 20; i++) assert.ok(!admin.check(bearer('printer-token', '9.9.9.9')));
  assert.ok(!admin.locked('9.9.9.9'), 'a printer token is not a guess');
  assert.ok(admin.check(bearer('pw-123456', '9.9.9.9')));
  // Guesses through a tunnel or proxy (loopback) count, as they do for login().
  for (let i = 0; i < 10; i++) admin.check(bearer(`guess-${i}`, '127.0.0.1'));
  assert.ok(admin.locked('127.0.0.1'));
});

test('lockout lasts 10 minutes from the miss that completed it, not from the first miss', () => {
  const MIN = 60_000;
  let now = 0;
  const admin = new AdminAuth('pw-123456', 7432, () => now);
  for (let i = 0; i < 9; i++) admin.login('wrong', '5.6.7.8');
  now = 9 * MIN;
  assert.ok(!admin.locked('5.6.7.8'), '9 misses are not a lockout');
  admin.login('wrong', '5.6.7.8'); // 10th miss at 9:00
  assert.ok(admin.locked('5.6.7.8'));
  now = 10 * MIN + 1_000; // 10:01 — the old code unlocked here (10 min after the first miss)
  assert.ok(admin.locked('5.6.7.8'), 'still locked 10:01 after the first miss');
  assert.equal(admin.login('pw-123456', '5.6.7.8'), null);
  now = 18 * MIN + 59_000;
  assert.ok(admin.locked('5.6.7.8'));
  now = 19 * MIN + 1_000; // 10:01 after the lockout began
  assert.ok(!admin.locked('5.6.7.8'));
  assert.ok(admin.login('pw-123456', '5.6.7.8'), 'the right password works again');
  // Misses spread over more than the window do not add up.
  now = 30 * MIN;
  for (let i = 0; i < 9; i++) admin.login('wrong', '9.9.9.9');
  now = 40 * MIN + 1_000;
  admin.login('wrong', '9.9.9.9');
  assert.ok(!admin.locked('9.9.9.9'), 'the window restarted');
});

test('50 misses from any number of addresses lock everyone, with escalating duration', () => {
  const MIN = 60_000;
  let now = 0;
  const admin = new AdminAuth('pw-123456', 7432, () => now);
  const spray = (n: number, prefix: string) => { for (let i = 0; i < n; i++) admin.login('wrong', `${prefix}::${i}`); };
  spray(49, '2001:db8:1');
  assert.ok(!admin.locked('203.0.113.9'));
  spray(1, '2001:db8:2');
  assert.ok(admin.globalLocked());
  assert.ok(admin.locked('203.0.113.9'), 'an address that never failed is locked too');
  assert.equal(admin.login('pw-123456', '203.0.113.9'), null);
  now = 10 * MIN + 1_000;
  assert.ok(!admin.locked('203.0.113.9'), 'first global lockout: 10 min');
  // Straight on: the second lockout lasts 20 min.
  spray(50, '2001:db8:3');
  assert.ok(admin.globalLocked());
  now += 19 * MIN;
  assert.ok(admin.globalLocked());
  now += 1 * MIN + 1_000;
  assert.ok(!admin.globalLocked());
  assert.ok(admin.login('pw-123456', '203.0.113.9'));
  // A quiet window ends the escalation: back to 10 min.
  now += 11 * MIN;
  spray(50, '2001:db8:4');
  assert.ok(admin.globalLocked());
  now += 10 * MIN + 1_000;
  assert.ok(!admin.globalLocked());
  // Bearer guesses count as well, and are refused while locked.
  const bearer = (pw: string, address: string) => ({ headers: { authorization: `Bearer ${pw}` }, socket: { remoteAddress: address } });
  for (let i = 0; i < 50; i++) admin.check(bearer('guess', `10.0.${i}.1`));
  assert.ok(!admin.check(bearer('pw-123456', '10.9.9.9')));
});

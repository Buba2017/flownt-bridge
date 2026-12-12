import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { isIP } from 'net';
import { hostname as osHostname } from 'os';
import type { Request } from 'express';

// Building blocks for the local HTTP API's access control:
//   - which browser origins may call the bridge (CORS allowlist),
//   - which Host headers the bridge answers to (DNS-rebinding defence),
//   - loopback detection, constant-time token comparison,
//   - CSRF protection and the optional admin password for the setup UI.

// ── Origins ───────────────────────────────────────────────────────────────────

/** Browser origins of the hosted Flownt app and its native shells. */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = [
  'https://flownt.app',
  'https://www.flownt.app',
  // Capacitor shells (iOS: capacitor://localhost, Android with androidScheme https).
  'capacitor://localhost',
  'https://localhost',
];

// Local development servers and the bridge's own UI on any port.
const LOCAL_HTTP_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;

export function normalizeOrigin(value: string): string | null {
  const v = value.trim().toLowerCase().replace(/\/+$/, '');
  if (!v || v === 'null') return null;
  if (/^capacitor:\/\/[a-z0-9.-]+$/.test(v)) return v;
  try {
    const url = new URL(v);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

const PATTERN_PREFIX = 'https://*';
/**
 * A placeholder origin for hosts that change per deployment, e.g. Vercel previews
 * (`https://*-buba2017s-projects.vercel.app`) or a wildcard subdomain (`https://*.example.com`).
 * Only https, exactly one `*` right after the scheme, and the suffix starts with `.` or `-`
 * and carries a dot of its own, so a pattern can never cover a whole top-level domain
 * (`https://*.com`) or the bare scheme. Placeholders are never part of
 * DEFAULT_ALLOWED_ORIGINS; they only come from the environment or the setup UI.
 */
const ORIGIN_PATTERN = /^https:\/\/\*([.-][a-z0-9-]*(?:\.[a-z0-9-]+)+)$/;

/** An exact origin or a placeholder pattern in canonical form, or null if neither. */
export function normalizeOriginEntry(value: string): string | null {
  const v = value.trim().toLowerCase().replace(/\/+$/, '');
  if (v.includes('*')) return ORIGIN_PATTERN.test(v) && !v.includes('..') ? v : null;
  return normalizeOrigin(v);
}

export function isOriginPattern(entry: string): boolean {
  return entry.startsWith(PATTERN_PREFIX);
}

/**
 * Whether a normalized origin is covered by an entry: equal to an exact origin, or (for a
 * placeholder) an https origin that ends with the suffix with at least one character in
 * front of it.
 */
export function originMatches(entry: string, origin: string): boolean {
  if (!isOriginPattern(entry)) return entry === origin;
  const suffix = entry.slice(PATTERN_PREFIX.length);
  return origin.startsWith('https://') && origin.endsWith(suffix) && origin.length > 'https://'.length + suffix.length;
}

/** Extra origins (exact or placeholder) from FLOWNT_ALLOWED_ORIGINS and the older FLOWNT_CAMERA_ORIGINS (comma-separated). */
export function envAllowedOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  return [env.FLOWNT_ALLOWED_ORIGINS, env.FLOWNT_CAMERA_ORIGINS]
    .flatMap(v => (v ?? '').split(','))
    .map(normalizeOriginEntry)
    .filter((o): o is string => !!o);
}

/**
 * Origin policy: built-in defaults + local dev origins + environment + `extra()`
 * (origins saved in the setup UI). `extra` is read per call, so UI changes apply at once.
 */
export function originPolicy(extra: () => string[] = () => [], env: NodeJS.ProcessEnv = process.env) {
  const fixed = [...DEFAULT_ALLOWED_ORIGINS, ...envAllowedOrigins(env)];
  return (origin: string | undefined): boolean => {
    if (!origin) return false;
    const o = normalizeOrigin(origin);
    if (!o) return false;
    if (LOCAL_HTTP_ORIGIN.test(o) || fixed.some(e => originMatches(e, o))) return true;
    return extra().some(e => { const entry = normalizeOriginEntry(e); return !!entry && originMatches(entry, o); });
  };
}

// ── Hosts (DNS rebinding) ─────────────────────────────────────────────────────

/** Host name (lower case, no port, no brackets) from a Host header value. */
export function hostName(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(1, end) : null;
  }
  return h.replace(/:\d+$/, '') || null;
}

/**
 * A DNS-rebinding page reaches the bridge under an attacker-controlled public domain.
 * Only names that cannot be such a domain are answered: IP literals, localhost,
 * single-label LAN names, mDNS/private suffixes (including `fritz.box`, the local name
 * space of AVM routers, which never resolves on the public internet), this machine's host
 * name and the names listed in FLOWNT_BRIDGE_ALLOWED_HOSTS. Never the host of FLOWNT_PUBLIC_URL: that name is
 * for the camera tunnel only (the caller lets /camera/ through), and through a tunnel on
 * this computer every request looks local, so the setup UI must not answer under it.
 */
/** The host name of FLOWNT_PUBLIC_URL, or null. */
export function publicHostName(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const url = env.FLOWNT_PUBLIC_URL?.trim();
    return url ? hostName(new URL(url).host) : null;
  } catch {
    return null;
  }
}

export function hostPolicy(env: NodeJS.ProcessEnv = process.env) {
  const extra = new Set<string>();
  for (const h of (env.FLOWNT_BRIDGE_ALLOWED_HOSTS ?? '').split(',')) {
    const name = hostName(h);
    if (name) extra.add(name);
  }
  const own = osHostname().toLowerCase();
  if (own) { extra.add(own); extra.add(own.split('.')[0]); }
  const publicHost = publicHostName(env);
  return (hostHeader: string | undefined): boolean => {
    const name = hostName(hostHeader);
    if (!name || name === publicHost) return false;
    if (isIP(name)) return true;
    if (name === 'localhost' || name.endsWith('.localhost')) return true;
    if (!name.includes('.')) return true;
    if (/\.(local|lan|internal|home\.arpa|fritz\.box)$/.test(name)) return true;
    return extra.has(name);
  };
}

// ── Loopback ──────────────────────────────────────────────────────────────────

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const a = address.toLowerCase();
  return a === '::1' || /^127\./.test(a) || /^::ffff:127\./.test(a);
}

/** Whether a bind address only accepts connections from this machine. */
export function isLoopbackBind(host: string | undefined): boolean {
  if (!host) return false;
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || isLoopbackAddress(h);
}

// ── Tokens ────────────────────────────────────────────────────────────────────

export function bearerToken(req: Pick<Request, 'headers'>): string | null {
  return /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;
}

/** Constant-time string comparison that does not leak the length either. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

// ── Same-origin / CSRF ────────────────────────────────────────────────────────

export const CSRF_FIELD = '_csrf';

/**
 * Whether a browser request comes from the bridge's own pages. Compares Origin (or
 * Referer) with the Host the browser used — so it works under any address, including
 * an SSH tunnel to localhost:<any port>. Requests without these headers (curl) pass;
 * state-changing forms additionally need the CSRF token.
 */
export function isSameOriginRequest(req: Pick<Request, 'headers'>): boolean {
  const host = req.headers.host?.toLowerCase();
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (origin === 'null') return false;
    try { return new URL(origin).host.toLowerCase() === host; } catch { return false; }
  }
  const referer = req.headers.referer;
  if (referer) {
    try { return new URL(referer).host.toLowerCase() === host; } catch { return false; }
  }
  return true;
}

export function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

// ── Admin password + sessions ─────────────────────────────────────────────────

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip malformed */ }
  }
  return out;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
// Brute-force protection. Per address: MAX_FAILS misses within FAIL_WINDOW_MS lock the
// address for LOCK_MS, counted from the miss that completed the lockout (not from the
// first miss, which let a steady guesser continue 10 min after its first try). Across
// all addresses: GLOBAL_MAX_FAILS misses within the window lock everyone, because an
// attacker with an IPv6 /64 or a botnet has as many addresses as it likes. Each further
// global lockout without a quiet window in between doubles the duration.
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS = 10;
const LOCK_MS = 10 * 60 * 1000;
const GLOBAL_MAX_FAILS = 50;
const GLOBAL_LOCK_MAX_MS = 6 * 60 * 60 * 1000;
const MAX_TRACKED_ADDRESSES = 1000;

interface FailRecord { count: number; since: number; lockedUntil: number }

/** Optional password for the setup UI (FLOWNT_BRIDGE_ADMIN_PASSWORD), with in-memory sessions. */
export class AdminAuth {
  readonly cookieName: string;
  private sessions = new Map<string, number>();
  private fails = new Map<string, FailRecord>();
  private global: FailRecord = { count: 0, since: 0, lockedUntil: 0 };
  /** Consecutive global lockouts (escalation); reset after a quiet window. */
  private globalLockouts = 0;
  private lastGlobalLockEnd = 0;

  constructor(
    private readonly password: string | undefined,
    port: number,
    private readonly now = () => Date.now(),
    /** Tokens that are valid elsewhere (printer tokens): not a password guess. */
    private readonly isOtherToken: (token: string) => boolean = () => false,
  ) {
    this.cookieName = `flownt_bridge_session_${port}`;
  }

  get enabled(): boolean { return !!this.password; }

  /** Whether this address, or everyone, is locked out after too many failed logins. */
  locked(remote: string): boolean {
    return this.globalLocked() || this.addressLocked(remote);
  }

  /** Whether all addresses are locked out (global miss counter); unlocks when the time is up. */
  globalLocked(): boolean {
    const g = this.global;
    if (!g.lockedUntil) return false;
    if (this.now() < g.lockedUntil) return true;
    g.lockedUntil = 0;
    g.count = 0;
    return false;
  }

  private addressLocked(remote: string): boolean {
    const f = this.fails.get(remote);
    if (!f) return false;
    const now = this.now();
    if (f.lockedUntil) {
      if (now < f.lockedUntil) return true;
      this.fails.delete(remote); // the lock is over: a fresh count
      return false;
    }
    if (now - f.since > FAIL_WINDOW_MS) this.fails.delete(remote);
    return false;
  }

  private fail(remote: string): void {
    const now = this.now();
    let f = this.fails.get(remote);
    if (!f || now - f.since > FAIL_WINDOW_MS) f = { count: 0, since: now, lockedUntil: 0 };
    f.count++;
    if (f.count >= MAX_FAILS && !f.lockedUntil) f.lockedUntil = now + LOCK_MS;
    this.fails.set(remote, f);
    if (this.fails.size > MAX_TRACKED_ADDRESSES) {
      for (const [addr, r] of this.fails) {
        if (now - r.since > FAIL_WINDOW_MS && now >= r.lockedUntil) this.fails.delete(addr);
      }
    }

    const g = this.global;
    // A quiet window after the last global lockout ends the escalation.
    if (this.lastGlobalLockEnd && now - this.lastGlobalLockEnd > FAIL_WINDOW_MS) {
      this.globalLockouts = 0;
      this.lastGlobalLockEnd = 0;
    }
    if (now - g.since > FAIL_WINDOW_MS) { g.count = 0; g.since = now; }
    g.count++;
    if (g.count >= GLOBAL_MAX_FAILS) {
      this.globalLockouts++;
      g.lockedUntil = now + Math.min(LOCK_MS * 2 ** (this.globalLockouts - 1), GLOBAL_LOCK_MAX_MS);
      this.lastGlobalLockEnd = g.lockedUntil;
    }
  }

  /** Returns a new session id, or null for a wrong password. */
  login(password: string, remote: string): string | null {
    if (!this.password || this.locked(remote)) return null;
    if (!safeEqual(password, this.password)) {
      this.fail(remote);
      return null;
    }
    this.fails.delete(remote);
    const id = newSecret();
    this.sessions.set(id, this.now() + SESSION_TTL_MS);
    return id;
  }

  logout(req: Pick<Request, 'headers'>): void {
    const id = parseCookies(req.headers.cookie)[this.cookieName];
    if (id) this.sessions.delete(id);
  }

  /**
   * Valid session cookie, or `Authorization: Bearer <admin password>` for scripts. A wrong
   * Bearer password counts as a failed login, as in login(), and a locked-out address
   * can't use Bearer. Printer tokens are not counted: they aren't password guesses.
   */
  check(req: Pick<Request, 'headers'> & { socket?: { remoteAddress?: string } }): boolean {
    if (!this.password) return true;
    const bearer = bearerToken(req);
    if (bearer) {
      const remote = req.socket?.remoteAddress ?? '';
      if (!this.locked(remote)) {
        if (safeEqual(bearer, this.password)) return true;
        if (!this.isOtherToken(bearer)) this.fail(remote);
      }
    }
    const id = parseCookies(req.headers.cookie)[this.cookieName];
    if (!id) return false;
    const expires = this.sessions.get(id);
    if (!expires) return false;
    if (expires < this.now()) { this.sessions.delete(id); return false; }
    this.sessions.set(id, this.now() + SESSION_TTL_MS); // sliding expiry
    return true;
  }

  cookie(id: string): string {
    return `${this.cookieName}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`;
  }

  clearCookie(): string {
    return `${this.cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  }
}

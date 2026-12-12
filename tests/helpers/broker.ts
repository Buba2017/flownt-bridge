import net from 'node:net';
import { Aedes } from 'aedes';

// In-process MQTT broker standing in for a printer: the test publishes report frames
// and sees what the adapter sends on the request topic.
export interface TestBroker {
  url: string;
  /** Requests the adapter published (parsed JSON), in order. */
  requests: any[];
  /** Number of MQTT client sessions opened so far. */
  connects(): number;
  /** CONNECT packets checked against `accept` (with and without success). */
  authAttempts(): number;
  publishReport(serial: string, payload: unknown): Promise<void>;
  /** Drops all client connections (simulates a WiFi drop / printer reboot). */
  dropClients(): void;
  clientCount(): number;
  close(): Promise<void>;
}

export interface BrokerOptions {
  /** Credential check; a refusal answers connack rc 5 ("Not authorized") like a printer
   *  with another access code. Default: everything is accepted. */
  accept?: (username: string, password: string) => boolean;
}

export async function startBroker(opts: BrokerOptions = {}): Promise<TestBroker> {
  const broker = await Aedes.createBroker();
  let authAttempts = 0;
  if (opts.accept) {
    const accept = opts.accept;
    broker.authenticate = (_client, username, password, done) => {
      authAttempts++;
      if (accept(username ?? '', password?.toString() ?? '')) return done(null, true);
      const err = Object.assign(new Error('Not authorized'), { returnCode: 5 as const });
      done(err, false);
    };
  }
  const server = net.createServer(broker.handle);
  const sockets = new Set<net.Socket>();
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  const requests: any[] = [];
  let connects = 0;
  broker.on('client', () => { connects++; });
  broker.on('publish', (packet, client) => {
    if (!client || !packet.topic.endsWith('/request')) return;
    try { requests.push(JSON.parse(packet.payload.toString())); } catch { /* ignore */ }
  });
  return {
    url: `mqtt://127.0.0.1:${port}`,
    requests,
    connects: () => connects,
    authAttempts: () => authAttempts,
    publishReport: (serial, payload) => new Promise<void>((resolve, reject) => {
      broker.publish({
        cmd: 'publish', topic: `device/${serial}/report`, qos: 0, dup: false, retain: false,
        payload: Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)),
      }, err => (err ? reject(err) : resolve()));
    }),
    dropClients: () => { for (const s of sockets) s.destroy(); },
    clientCount: () => sockets.size,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>(r => broker.close(() => r()));
      await new Promise<void>(r => server.close(() => r()));
    },
  };
}

/** Polls until `fn` returns truthy (or throws after `ms`). */
export async function waitFor<T>(fn: () => T | Promise<T>, ms = 3_000, what = 'condition'): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 20));
  }
}

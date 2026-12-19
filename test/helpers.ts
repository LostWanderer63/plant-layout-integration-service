// Starts the mocks and the service on free ports, with fast and reliable mocks
// unless a test asks otherwise, and gives each test its own fresh copy.
//
// With REDIS_URL set, every stack keeps its shared state in that Redis (under
// a prefix of its own), so the whole suite runs against Redis too. replica()
// starts another copy of the service on the same state: in memory, the same
// object; in Redis, its own connections to the same keys, as a second
// replica in production would.
import { randomBytes, randomUUID } from 'node:crypto';
import { type AddressInfo, connect as netConnect, createServer, type Socket } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { FastifyInstance } from 'fastify';
import { startCatalogue } from '../mocks/catalogue.ts';
import type { Behaviour, Mock } from '../mocks/common.ts';
import { startDocuments } from '../mocks/documents.ts';
import { type IssuerClient, startIssuer, type MockIssuer } from '../mocks/issuer.ts';
import { type PricingBehaviour, type PricingMock, startPricing } from '../mocks/pricing.ts';
import { startSizing } from '../mocks/sizing.ts';
import { buildApp } from '../src/app.ts';
import { type Config, loadConfig } from '../src/config.ts';
import { createDeps, type Deps } from '../src/deps.ts';
import { ADAPTERS_DIR, loadAdapters } from '../src/registry.ts';
import { createMemoryState, createSharedState, type SharedState } from '../src/state/index.ts';

export const REDIS_URL = process.env.REDIS_URL || undefined;
export const WEBHOOK_SECRET = 'test-webhook-secret';

export interface StackOptions {
  catalogue?: Partial<Behaviour>;
  sizing?: Partial<Behaviour>;
  pricing?: Partial<PricingBehaviour>;
  documents?: Partial<Behaviour>;
  config?: (config: Config) => void;
  adapterDirs?: URL[];          // more adapter folders, next to src/adapters/
  env?: Record<string, string>; // more environment, for those adapters
  redisUrl?: string;            // in place of REDIS_URL, e.g. a proxy or a Redis that isn't there
}

export interface Response {
  status: number;
  body: any;
  headers: Record<string, unknown>;
  raw: string;
  ms: number;
}

// One copy of the service.
export interface Replica {
  app: FastifyInstance;
  deps: Deps;
  get(path: string, token?: string): Promise<Response>;
  post(path: string, token: string | undefined, body: unknown): Promise<Response>;
  delete(path: string, token?: string): Promise<Response>;
  url(): Promise<string>; // the service on a real port, for WebSockets and MCP clients
  close(): Promise<void>;
}

export interface Stack extends Replica {
  issuer: MockIssuer;
  client: IssuerClient; // the service's client at the identity provider
  catalogue: Mock;
  sizing: Mock;
  pricing: PricingMock;
  documents: Mock;
  tokens: { sales: string; salesUS: string; partner: string; admin: string };
  prefix: string; // of this stack's keys, when its state is in Redis
  newState(): Promise<SharedState>; // another handle on this stack's shared state
  replica(): Promise<Replica>;      // another copy of the service, on the same shared state
}

export const PROJECT = '/api/projects/P-24117';

export async function startStack(options: StackOptions = {}): Promise<Stack> {
  const apiKey = 'test-api-key';
  const client: IssuerClient = {
    id: 'integration-service',
    secret: randomBytes(16).toString('hex'),
    audiences: ['sizing-api', 'documents-api'],
  };
  const issuer = await startIssuer({ clients: [client] });
  const catalogue = await startCatalogue({ behaviour: { latencyMs: [1, 5], ...options.catalogue } });
  const sizing = await startSizing({ issuer: issuer.url, behaviour: { latencyMs: [20, 40], failureRate: 0, ...options.sizing } });
  const pricing = await startPricing({ apiKey, behaviour: { latencyMs: [1, 5], ...options.pricing } });
  const documents = await startDocuments({ issuer: issuer.url, behaviour: { latencyMs: [1, 5], ...options.documents } });
  const adapters = await loadAdapters([ADAPTERS_DIR, ...(options.adapterDirs ?? [])]);
  const config = loadConfig(
    {
      OIDC_ISSUER: issuer.url,
      OIDC_CLIENT_ID: client.id,
      OIDC_CLIENT_SECRET: client.secret,
      CATALOGUE_URL: catalogue.url,
      SIZING_URL: sizing.url,
      PRICING_URL: pricing.url,
      PRICING_API_KEY: apiKey,
      DOCUMENTS_URL: documents.url,
      HOST_WEBHOOK_SECRET: WEBHOOK_SECRET,
      ...options.env,
    },
    adapters,
  );
  options.config?.(config);

  const prefix = `test:${randomUUID()}:`;
  let memory: SharedState | undefined;
  const redisUrl = options.redisUrl ?? REDIS_URL;
  const newState = async () =>
    redisUrl ? createSharedState({ redisUrl, prefix, connectTimeoutMs: 1000 }) : (memory ??= createMemoryState());

  const replicas: Replica[] = [];
  const startReplica = async (): Promise<Replica> => {
    const state = await newState();
    const deps = await createDeps(config, adapters, { state });
    const app = buildApp(deps);
    await app.ready();
    const request = async (method: 'GET' | 'POST' | 'DELETE', url: string, token?: string, body?: unknown): Promise<Response> => {
      const started = Date.now();
      const res = await app.inject({
        method,
        url,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(body === undefined ? {} : { payload: body as object }),
      });
      return {
        status: res.statusCode,
        body: res.body ? res.json() : undefined,
        headers: res.headers,
        raw: res.body,
        ms: Date.now() - started,
      };
    };
    let listening: Promise<string> | undefined;
    let closing: Promise<void> | undefined;
    const replica: Replica = {
      app,
      deps,
      get: (path, token) => request('GET', path, token),
      post: (path, token, body) => request('POST', path, token, body),
      delete: (path, token) => request('DELETE', path, token),
      url: () => (listening ??= app.listen({ port: 0, host: '127.0.0.1' })),
      close: () =>
        (closing ??= (async () => {
          const appClosed = app.close();
          // Don't wait for clients' spare sockets: after an aborted fetch, Node 22's
          // fetch opens a new connection it never uses, which would hold close() for ~70 s.
          app.server.closeAllConnections();
          await appClosed;
          await state.close();
        })()),
    };
    replicas.push(replica);
    return replica;
  };

  const main = await startReplica();
  const tokens = {
    sales: await issuer.issue({ sub: 'u-sales-de', name: 'Sales DE', role: 'sales_engineer', country: 'DE' }),
    salesUS: await issuer.issue({ sub: 'u-sales-us', name: 'Sales US', role: 'sales_engineer', country: 'US' }),
    partner: await issuer.issue({ sub: 'u-partner', name: 'Partner DE', role: 'channel_partner', country: 'DE' }),
    admin: await issuer.issue({ sub: 'u-admin', name: 'Admin GB', role: 'administrator', country: 'GB' }),
  };

  return {
    ...main,
    issuer,
    client,
    catalogue,
    sizing,
    pricing,
    documents,
    tokens,
    prefix,
    newState,
    replica: startReplica,
    async close() {
      await Promise.all(replicas.map((replica) => replica.close()));
      await Promise.all([issuer.close(), catalogue.close(), sizing.close(), pricing.close(), documents.close()]);
    },
  };
}

// A TCP proxy in front of Redis that a test can cut and restore, to take Redis
// away from the service mid-run without stopping it for other tests.
export interface Proxy {
  url: string;
  cut(): Promise<void>;
  restore(): Promise<void>;
  close(): Promise<void>;
}

export async function startProxy(target: string): Promise<Proxy> {
  const to = new URL(target);
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = netConnect(Number(to.port || 6379), to.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  const listen = (port: number) =>
    new Promise<number>((resolve) => server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  const port = await listen(0);
  const url = new URL(target);
  url.hostname = '127.0.0.1';
  url.port = String(port);
  const cut = () =>
    new Promise<void>((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    });
  return { url: url.toString(), cut, restore: async () => void (await listen(port)), close: cut };
}

// Polls until `check` passes or `timeoutMs` runs out.
export async function eventually(check: () => Promise<boolean>, timeoutMs = 8000, what = 'the condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await sleep(100);
  }
}

// The official MCP client, signed in as the token's user.
export async function mcpClient(replica: Replica, token: string): Promise<Client> {
  const client = new Client({ name: 'test-assistant', version: '1.0.0' });
  const url = new URL(`${await replica.url()}/api/mcp`);
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

export async function callTool(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[])[0]!.text;
  return { isError: result.isError === true, data: result.structuredContent as any, text };
}

// A workspace's end of the live channel.
export class LiveClient {
  readonly messages: { message: any; ms: number }[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  readonly #socket: WebSocket;
  readonly #started = Date.now();
  readonly #waiters = new Set<() => void>();

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener('message', (event) => {
      this.messages.push({ message: JSON.parse(String(event.data)), ms: Date.now() - this.#started });
      for (const wake of [...this.#waiters]) wake();
    });
    this.closed = new Promise((resolve) => {
      socket.addEventListener('close', (event) => {
        resolve({ code: event.code, reason: event.reason });
        for (const wake of [...this.#waiters]) wake();
      });
    });
  }

  // Connected, and signed in if a token is given (after its "ready").
  static async open(replica: Replica, token?: string): Promise<LiveClient> {
    const socket = new WebSocket(`${(await replica.url()).replace(/^http/, 'ws')}/live`);
    const client = new LiveClient(socket);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('the live channel did not open')), { once: true });
    });
    if (token) {
      client.send({ type: 'auth', token });
      await client.next((m) => m.type === 'ready');
    }
    return client;
  }

  send(message: unknown): void {
    this.#socket.send(JSON.stringify(message));
  }

  // The first message (from `after` on) that matches, waiting up to `timeoutMs` for it.
  async next(match: (message: any) => boolean, timeoutMs = 3000, after = 0): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.slice(after).find((m) => match(m.message));
      if (found) return found.message;
      if (this.#socket.readyState === WebSocket.CLOSED) throw new Error('the live channel closed');
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no matching message within ${timeoutMs} ms`);
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.#waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        this.#waiters.add(wake);
      });
    }
  }

  // ms since the client opened, on the same clock as `messages[].ms`.
  elapsed(): number {
    return Date.now() - this.#started;
  }

  of(type: string): any[] {
    return this.messages.filter((m) => m.message.type === type).map((m) => m.message);
  }

  close(): void {
    this.#socket.close();
  }
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Every key anywhere in a JSON value, to prove a field is absent at any depth.
export function allKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) allKeys(v, keys);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      keys.add(k);
      allKeys(v, keys);
    }
  }
  return keys;
}

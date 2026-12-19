// The live channel: one WebSocket per open workspace, at /live. It carries the
// two things the workspace can't get by asking once: the sidebar sections that
// arrive after the 1 s budget, and changes to the project made by someone else.
//
// Messages are JSON objects with a "type".
//
// From the workspace:
//   auth     { token }                 first, within 5 s; again with a fresh token before it expires
//   select   { projectId, itemId }     the user selected an item
//   watch    { projectId }             send me changes to this project
//   unwatch  { projectId }
//   ping                               for clients that can't send WebSocket pings (browsers)
//
// From the service:
//   ready           { user, expiresAt }            the token was accepted
//   item            { selection, projectId, item }
//   section         { selection, id, section }     each section as soon as it's ready; a section whose
//                                                  system missed the budget comes twice: first as it
//                                                  stood (stale or unavailable, "pending": true), then
//                                                  when the system answers
//   selection_done  { selection }                  nothing more is coming for it
//   watching        { projectId, version }
//   unwatched       { projectId }
//   project_changed { projectId, version, itemIds, source, by, at }
//   pong
//   error           { code, message, selection? }
//
// Each select gets the next selection number. A new select replaces the last
// one: late sections of an old selection aren't sent (their calls still fill
// the cache). project_changed says what changed, never the data, so it carries
// nothing a watcher may not see: each workspace reloads with its own user.
//
// The token goes in the first message, not the URL: URLs end up in logs, and
// browsers can't set headers on a WebSocket. Since nothing is sent before it,
// a page on another site that opens this socket gets nothing. The connection
// closes with 4401 when the token expires, unless a fresh one came before.
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { User } from './auth/user.ts';
import type { Deps } from './deps.ts';
import { findItem, itemSummary } from './projects.ts';
import { id as idSchema } from './schemas.ts';
import { type Section, startSections } from './sidebar.ts';
import type { ProjectEvent } from './state/index.ts';

export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_OTHER_USER = 4403;

const SIDEBAR_MARGIN_MS = 50;
const MAX_BUFFERED_BYTES = 1024 * 1024; // a client that reads slower than this is dropped
const MAX_TIMER_MS = 2 ** 31 - 1;
const ID = new RegExp(idSchema.pattern);

const GAVE_UP: Section = {
  status: 'unavailable',
  reason: 'timeout',
  message: 'No answer in time; select the item again to retry.',
};

type Watchers = Map<string, Set<Connection>>;

export function registerLive(app: FastifyInstance, deps: Deps): void {
  const watchers: Watchers = new Map();
  // One subscription per replica; events from every replica (and the host) come through it.
  const unsubscribe = deps.state.events.subscribe((event) => {
    for (const connection of watchers.get(event.projectId) ?? []) connection.send(event);
  });
  app.addHook('onClose', async () => unsubscribe());

  app.get('/live', { websocket: true }, (socket, req) => {
    new Connection(socket, deps, watchers, req.log);
  });
}

class Connection {
  readonly #socket: WebSocket;
  readonly #deps: Deps;
  readonly #watchers: Watchers;
  readonly #log: FastifyBaseLogger;
  readonly #watching = new Set<string>();
  #user: User | undefined;
  #token = '';
  #selection = 0;
  #alive = true;
  #closed = false;
  #queue: Promise<void> = Promise.resolve();
  #authTimer: NodeJS.Timeout;
  #expiryTimer: NodeJS.Timeout | undefined;
  #pingTimer: NodeJS.Timeout;

  constructor(socket: WebSocket, deps: Deps, watchers: Watchers, log: FastifyBaseLogger) {
    this.#socket = socket;
    this.#deps = deps;
    this.#watchers = watchers;
    this.#log = log;
    const { authTimeoutMs, pingMs } = deps.config.live;
    this.#authTimer = setTimeout(() => this.#close(CLOSE_UNAUTHORIZED, 'no token in time'), authTimeoutMs);
    this.#pingTimer = setInterval(() => {
      if (!this.#alive) return socket.terminate();
      this.#alive = false;
      socket.ping();
    }, pingMs);
    socket.on('pong', () => (this.#alive = true));
    // In order: a select sent right after auth waits for the token check.
    socket.on('message', (data, isBinary) => {
      this.#queue = this.#queue.then(() => this.#receive(data.toString(), isBinary)).catch((err: unknown) => {
        this.#log.error({ err }, 'live channel message failed');
        this.send({ type: 'error', code: 'internal', message: 'Something went wrong.' });
      });
    });
    socket.on('close', () => this.#cleanUp());
    socket.on('error', (err) => this.#log.warn({ err }, 'live channel socket error'));
  }

  send(message: Record<string, unknown> | ProjectEvent): void {
    if (this.#closed || this.#socket.readyState !== this.#socket.OPEN) return;
    if (this.#socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.#socket.terminate();
      return;
    }
    this.#socket.send(JSON.stringify(message));
  }

  async #receive(text: string, isBinary: boolean): Promise<void> {
    if (this.#closed) return;
    let message: Record<string, unknown>;
    try {
      if (isBinary) throw new Error('binary');
      message = JSON.parse(text) as Record<string, unknown>;
      if (typeof message !== 'object' || message === null || Array.isArray(message)) throw new Error('not an object');
    } catch {
      return this.#error('bad_message', 'Messages are JSON objects with a "type".');
    }

    if (message.type === 'auth') return this.#auth(message.token);
    if (message.type === 'ping') return this.send({ type: 'pong' });
    if (!this.#user) {
      this.#close(CLOSE_UNAUTHORIZED, 'send your token first');
      return;
    }
    switch (message.type) {
      case 'select':
        return this.#select(message.projectId, message.itemId);
      case 'watch':
        return this.#watch(message.projectId);
      case 'unwatch':
        return this.#unwatch(message.projectId);
      default:
        return this.#error('bad_message', `Unknown message type: ${JSON.stringify(message.type)}.`);
    }
  }

  async #auth(token: unknown): Promise<void> {
    if (typeof token !== 'string' || token.length === 0 || token.length > 8192) {
      return this.#close(CLOSE_UNAUTHORIZED, 'a token is required');
    }
    let verified;
    try {
      verified = await this.#deps.verify(token);
    } catch {
      return this.#close(CLOSE_UNAUTHORIZED, 'the token is not valid');
    }
    if (this.#user && verified.user.id !== this.#user.id) return this.#close(CLOSE_OTHER_USER, 'a token for another user');
    clearTimeout(this.#authTimer);
    clearTimeout(this.#expiryTimer);
    this.#user = verified.user;
    this.#token = token;
    this.#expiryTimer = setTimeout(
      () => this.#close(CLOSE_UNAUTHORIZED, 'the token has expired'),
      Math.min(Math.max(0, verified.expiresAt - Date.now()), MAX_TIMER_MS),
    );
    const { id, name, role } = verified.user;
    this.send({ type: 'ready', user: { id, name, role }, expiresAt: new Date(verified.expiresAt).toISOString() });
  }

  // Not awaited past the item lookup, so the connection keeps reading messages
  // (a new select, a watch) while the sections load.
  async #select(projectId: unknown, itemId: unknown): Promise<void> {
    const selection = ++this.#selection;
    if (!isId(projectId) || !isId(itemId)) return this.#error('bad_message', 'select needs a projectId and an itemId.', selection);
    const started = Date.now();
    const found = await findItem(this.#deps.store, projectId, itemId);
    if (typeof found === 'string') return this.#error('not_found', found, selection);
    const { config, systems, tokens } = this.#deps;
    const current = () => selection === this.#selection && !this.#closed;
    this.send({ type: 'item', selection, projectId, item: itemSummary(found.item) });

    const sections = startSections({
      ...found,
      user: this.#user!,
      tokens: tokens.for(this.#token),
      deadline: started + config.sidebarBudgetMs - SIDEBAR_MARGIN_MS,
      systems,
    });
    let timer: NodeJS.Timeout | undefined;
    const giveUp = new Promise<Section>((resolve) => {
      timer = setTimeout(() => resolve(GAVE_UP), config.lateSectionMaxMs);
    });
    void Promise.all(
      sections.map(async ({ id, loaded }) => {
        const { section, later } = await loaded;
        if (current()) this.send({ type: 'section', selection, id, section });
        if (!later) return;
        const final = await Promise.race([later, giveUp]);
        if (current()) this.send({ type: 'section', selection, id, section: final });
      }),
    ).finally(() => {
      clearTimeout(timer);
      if (current()) this.send({ type: 'selection_done', selection });
    });
  }

  async #watch(projectId: unknown): Promise<void> {
    if (!isId(projectId)) return this.#error('bad_message', 'watch needs a projectId.');
    // The demo lets any signed-in user open any project, as GET /api/projects/{id} does.
    // In production both ask the host whether this user may open it.
    const project = await this.#deps.store.get(projectId);
    if (!project) return this.#error('not_found', `No project ${projectId}.`);
    if (!this.#watching.has(projectId) && this.#watching.size >= this.#deps.config.live.maxWatched) {
      return this.#error('too_many', `At most ${this.#deps.config.live.maxWatched} projects at once.`);
    }
    this.#watching.add(projectId);
    let set = this.#watchers.get(projectId);
    if (!set) this.#watchers.set(projectId, (set = new Set()));
    set.add(this);
    this.send({ type: 'watching', projectId, version: project.version });
  }

  #unwatch(projectId: unknown): void {
    if (!isId(projectId)) return this.#error('bad_message', 'unwatch needs a projectId.');
    this.#stopWatching(projectId);
    this.send({ type: 'unwatched', projectId });
  }

  #stopWatching(projectId: string): void {
    this.#watching.delete(projectId);
    const set = this.#watchers.get(projectId);
    set?.delete(this);
    if (set?.size === 0) this.#watchers.delete(projectId);
  }

  #error(code: string, message: string, selection?: number): void {
    this.send({ type: 'error', code, message, ...(selection === undefined ? {} : { selection }) });
  }

  #close(code: number, reason: string): void {
    if (this.#closed) return;
    this.#socket.close(code, reason);
    this.#cleanUp();
  }

  #cleanUp(): void {
    this.#closed = true;
    clearTimeout(this.#authTimer);
    clearTimeout(this.#expiryTimer);
    clearInterval(this.#pingTimer);
    for (const projectId of [...this.#watching]) this.#stopWatching(projectId);
  }
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

// The service's HTTP side: the REST routes the workspace frontend calls, the
// live channel (a WebSocket, see live.ts), the host's change notices (see
// webhook.ts) and the MCP endpoint for the assistant's tools.
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { AuditEntry } from './assistant/audit.ts';
import { authInfoFor, createAssistant } from './assistant/mcp.ts';
import { confirmProposal, isTemporary, type Proposal } from './assistant/proposals.ts';
import { InvalidToken, type User } from './auth/user.ts';
import { buildBom } from './bom.ts';
import type { Deps } from './deps.ts';
import { registerLive } from './live.ts';
import { findItem, type Item, itemSummary, type Project } from './projects.ts';
import { resizeItem, type ResizeRequest } from './resize.ts';
import { itemParams, projectParams, proposalParams, resizeBody } from './schemas.ts';
import { loadSidebar } from './sidebar.ts';
import { registerHostWebhook } from './webhook.ts';

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
    token: string;
  }
}

// Kept back from the sidebar budget for our own work and the response.
const SIDEBAR_MARGIN_MS = 50;

interface ProjectParams {
  projectId: string;
}
interface ItemParams extends ProjectParams {
  itemId: string;
}
interface ProposalParams {
  proposalId: string;
}

export function buildApp(deps: Deps, options: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger ? { level: 'info' } : false,
    ajv: { customOptions: { removeAdditional: false } }, // unknown fields are an error, not silently dropped
  });
  app.decorateRequest('user', null);
  app.decorateRequest('token', '');

  app.setErrorHandler((err: { validation?: unknown; statusCode?: number; message: string }, req, reply) => {
    if (err.validation) return reply.code(400).send({ error: 'bad_request', message: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: 'bad_request', message: err.message });
    req.log.error(err);
    return reply.code(500).send({ error: 'internal', message: 'Something went wrong.' });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found', message: 'No such route.' }));

  // "degraded": Redis can't be reached, and this replica runs on its memory backup.
  app.get('/health', async () => ({
    status: deps.state.connected() ? 'ok' : 'degraded',
    state: deps.state.kind === 'redis' ? (deps.state.connected() ? 'redis' : 'memory backup (Redis unreachable)') : 'memory',
    systems: await deps.systems.health(),
  }));

  const assistant = createAssistant(deps, app.log);
  app.addHook('onClose', () => assistant.close());

  app.register(websocket, {
    options: { maxPayload: 64 * 1024 },
    // Tell open workspaces to reconnect (to another replica) rather than just dropping them.
    preClose(done) {
      for (const client of this.websocketServer.clients) client.close(1001, 'the service is restarting');
      this.websocketServer.close(() => done());
    },
  });
  app.register(async (live) => registerLive(live, deps));
  registerHostWebhook(app, deps);

  app.register(
    async (api) => {
      // Every /api route needs a valid token from the identity provider.
      api.addHook('onRequest', async (req, reply) => {
        const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
        if (!match) return unauthorized(reply, 'A bearer token is required.');
        try {
          req.user = (await deps.verify(match[1]!)).user;
          req.token = match[1]!;
        } catch (err) {
          if (err instanceof InvalidToken) return unauthorized(reply, `${capitalise(err.message)}.`);
          throw err;
        }
      });

      api.get<{ Params: ProjectParams }>('/projects/:projectId', { schema: { params: projectParams } }, async (req, reply) => {
        const project = await deps.store.get(req.params.projectId);
        return project ?? notFound(reply, `No project ${req.params.projectId}.`);
      });

      // Every section as it stands within the 1 s budget. Sections still
      // loading say "pending": the live channel delivers them when they come.
      api.get<{ Params: ItemParams }>(
        '/projects/:projectId/items/:itemId/sidebar',
        { schema: { params: itemParams } },
        async (req, reply) => {
          const started = Date.now();
          const found = await findItem(deps.store, req.params.projectId, req.params.itemId);
          if (typeof found === 'string') return notFound(reply, found);
          const { project, item } = found;
          const sections = await loadSidebar({
            project,
            item,
            user: req.user!,
            tokens: deps.tokens.for(req.token),
            deadline: started + deps.config.sidebarBudgetMs - SIDEBAR_MARGIN_MS,
            systems: deps.systems,
          });
          return { projectId: project.id, item: itemSummary(item), sections, tookMs: Date.now() - started };
        },
      );

      api.post<{ Params: ItemParams; Body: ResizeRequest }>(
        '/projects/:projectId/items/:itemId/resize',
        { schema: { params: itemParams, body: resizeBody } },
        async (req, reply) => {
          const found = await findItem(deps.store, req.params.projectId, req.params.itemId);
          if (typeof found === 'string') return notFound(reply, found);
          const result = await resizeItem(resizeContext(deps, req, found, deps.config.resizeBudgetMs), req.body);
          if (!result.ok) return failure(reply, result);
          await announceChange(deps, req.user!, found.project.id, result.body);
          return result.body;
        },
      );

      api.get<{ Params: ProjectParams }>('/projects/:projectId/bom', { schema: { params: projectParams } }, async (req, reply) => {
        const project = await deps.store.get(req.params.projectId);
        if (!project) return notFound(reply, `No project ${req.params.projectId}.`);
        return buildBom(project, req.user!, deps.systems, Date.now() + deps.config.bomBudgetMs);
      });

      // An assistant's proposal, as the workspace shows it to the user who asked.
      api.get<{ Params: ProposalParams }>('/proposals/:proposalId', { schema: { params: proposalParams } }, async (req, reply) => {
        const proposal = await deps.proposals.get(req.params.proposalId, req.user!.id);
        if (!proposal) return notFound(reply, 'No such proposal, or it has expired.');
        const { id, projectId, itemId, preview, expiresAt } = proposal;
        return { proposalId: id, projectId, itemId, expiresAt: new Date(expiresAt).toISOString(), ...preview };
      });

      // The user's click on "Confirm". The only way a proposal is ever applied.
      api.post<{ Params: ProposalParams }>(
        '/proposals/:proposalId/confirm',
        { schema: { params: proposalParams } },
        async (req, reply) => {
          // Taken, not read: of two clicks, even on two replicas, only one goes on.
          const proposal = await deps.proposals.take(req.params.proposalId, req.user!.id);
          if (!proposal) return notFound(reply, 'No such proposal, or it has expired.');
          const audit = (outcome: AuditEntry['outcome'], detail?: string) =>
            recordProposal(deps, req.user!, proposal, 'proposal_confirmed', outcome, detail);

          const found = await findItem(deps.store, proposal.projectId, proposal.itemId);
          if (typeof found === 'string') {
            audit('refused', 'not_found');
            return notFound(reply, found);
          }
          const result = await confirmProposal(proposal, resizeContext(deps, req, found, deps.config.resizeBudgetMs));
          if (result.ok) {
            audit('ok');
            await announceChange(deps, req.user!, found.project.id, result.body);
            return { proposalId: proposal.id, ...result.body };
          }
          // A system that didn't answer may answer next time: the user can click again.
          if (isTemporary(result)) {
            await deps.proposals.putBack(proposal);
            audit('failed', result.error);
          } else audit('refused', result.error);
          return failure(reply, result);
        },
      );

      api.delete<{ Params: ProposalParams }>('/proposals/:proposalId', { schema: { params: proposalParams } }, async (req, reply) => {
        const proposal = await deps.proposals.take(req.params.proposalId, req.user!.id);
        if (!proposal) return notFound(reply, 'No such proposal, or it has expired.');
        recordProposal(deps, req.user!, proposal, 'proposal_declined', 'ok');
        return reply.code(204).send();
      });

      // The assistant's tools (see assistant/mcp.ts), for the signed-in user.
      api.route({
        method: ['GET', 'POST', 'DELETE'],
        url: '/mcp',
        handler: async (req, reply) => {
          const response = await assistant.fetch(toWebRequest(req), {
            authInfo: authInfoFor(req.user!, req.token),
            parsedBody: req.body,
          });
          reply.code(response.status);
          response.headers.forEach((value, name) => reply.header(name, value));
          return reply.send(response.body ?? undefined);
        },
      });
    },
    { prefix: '/api' },
  );

  return app;
}

function resizeContext(deps: Deps, req: FastifyRequest, found: { project: Project; item: Item }, budgetMs: number) {
  return {
    ...found,
    user: req.user!,
    tokens: deps.tokens.for(req.token),
    systems: deps.systems,
    store: deps.store,
    deadline: Date.now() + budgetMs,
  };
}

// Tells every workspace watching the project, on every replica.
async function announceChange(deps: Deps, user: User, projectId: string, body: Record<string, unknown>) {
  const item = body.item as Item;
  await deps.state.events.publish({
    type: 'project_changed',
    projectId,
    version: body.projectVersion as number,
    itemIds: [item.id],
    source: 'workspace',
    by: { id: user.id, name: user.name },
    at: new Date().toISOString(),
  });
}

function recordProposal(
  deps: Deps,
  user: User,
  proposal: Proposal,
  action: string,
  outcome: AuditEntry['outcome'],
  detail?: string,
) {
  const { projectId, itemId, id: proposalId } = proposal;
  deps.audit.record({ userId: user.id, role: user.role, action, projectId, itemId, proposalId, outcome, detail });
}

function failure(reply: FastifyReply, result: { status: number; error: string; message: string; retryAfterMs?: number }) {
  if (result.retryAfterMs !== undefined) reply.header('retry-after', Math.max(1, Math.ceil(result.retryAfterMs / 1000)));
  return reply.code(result.status).send({ error: result.error, message: result.message });
}

// The MCP SDK serves web-standard requests; Fastify has already parsed the body.
const NOT_FORWARDED = new Set(['connection', 'content-length', 'transfer-encoding', 'keep-alive']);
function toWebRequest(req: FastifyRequest): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined && !NOT_FORWARDED.has(name)) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return new Request(new URL(req.url, 'http://localhost'), { method: req.method, headers }); // the Host header isn't trusted for anything
}

function unauthorized(reply: FastifyReply, message: string) {
  return reply.code(401).header('www-authenticate', 'Bearer').send({ error: 'unauthorized', message });
}

function notFound(reply: FastifyReply, message: string) {
  return reply.code(404).send({ error: 'not_found', message });
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

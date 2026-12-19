// Change notices from the host: a project changed outside the workspace (in
// another editor, by an import). The host signs each one, and the service
// passes it to the workspaces watching that project, through the live channel
// of whichever replica they're connected to.
//
//   POST /webhooks/host
//   x-host-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with HOST_WEBHOOK_SECRET>
//   { "id": "evt-123", "projectId": "P-24117", "version": 8, "itemIds": ["D-01"] }
//
// A notice older than 5 minutes is refused, so a captured one can't be replayed
// later; one already seen (the same id, from a retry) is acknowledged and dropped.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Deps } from './deps.ts';
import { DAY } from './lib/time.ts';
import { id as idSchema } from './schemas.ts';

const TOLERANCE_S = 5 * 60;
const ID = new RegExp(idSchema.pattern);

export interface HostNotice {
  id: string;
  projectId: string;
  version?: number;
  itemIds: string[];
}

export function signHostNotice(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${hmac(secret, `${t}.${body}`)}`;
}

export function registerHostWebhook(app: FastifyInstance, deps: Deps): void {
  const secret = deps.config.hostWebhookSecret;
  if (!secret) return;
  const seen = deps.state.keyValue('host-notice');

  app.register(async (scope) => {
    // The signature covers the exact bytes, so the body is checked before it's parsed.
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scope.post('/webhooks/host', { bodyLimit: 64 * 1024 }, async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const problem = checkSignature(secret, req.headers['x-host-signature'], raw);
      if (problem) return reply.code(401).send({ error: 'unauthorized', message: problem });

      const notice = parseNotice(raw);
      if (!notice) return reply.code(400).send({ error: 'bad_request', message: 'Expected { id, projectId, version?, itemIds }.' });
      if (!(await seen.setIfAbsent(notice.id, '1', 1 * DAY))) return reply.code(200).send({ received: true, duplicate: true });

      await deps.state.events.publish({
        type: 'project_changed',
        projectId: notice.projectId,
        version: notice.version,
        itemIds: notice.itemIds,
        source: 'host',
        at: new Date().toISOString(),
      });
      return reply.code(202).send({ received: true });
    });
  });
}

function checkSignature(secret: string, header: string | string[] | undefined, raw: Buffer): string | undefined {
  if (typeof header !== 'string') return 'The x-host-signature header is missing.';
  const parts = header.split(',').map((part) => part.trim().split('='));
  const t = Number(parts.find(([k]) => k === 't')?.[1]);
  const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v ?? '');
  if (!Number.isInteger(t) || signatures.length === 0) return 'The x-host-signature header is malformed.';
  if (Math.abs(Date.now() / 1000 - t) > TOLERANCE_S) return 'The notice is too old, or its clock is wrong.';
  const expected = Buffer.from(hmac(secret, `${t}.${raw.toString('utf8')}`));
  // Several v1 values are allowed, so the host can sign with an old and a new secret while it changes them.
  const valid = signatures.some((given) => {
    const g = Buffer.from(given);
    return g.length === expected.length && timingSafeEqual(g, expected);
  });
  return valid ? undefined : 'The signature does not match.';
}

function parseNotice(raw: Buffer): HostNotice | undefined {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const { id, projectId, version, itemIds } = body ?? {};
  if (typeof id !== 'string' || id.length === 0 || id.length > 200) return undefined;
  if (typeof projectId !== 'string' || !ID.test(projectId)) return undefined;
  if (version !== undefined && !Number.isInteger(version)) return undefined;
  const items = itemIds ?? [];
  if (!Array.isArray(items) || items.length > 1000 || !items.every((i) => typeof i === 'string' && ID.test(i))) return undefined;
  return { id, projectId, version: version as number | undefined, itemIds: items as string[] };
}

function hmac(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}

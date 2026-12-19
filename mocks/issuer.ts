// A mock OpenID Connect issuer: discovery, a key set, signed tokens, and token
// exchange (RFC 8693). Stands in for the customer's identity provider (the host
// signs users in there).
import { timingSafeEqual } from 'node:crypto';
import { exportJWK, generateKeyPair, type JWTPayload, jwtVerify, SignJWT } from 'jose';
import { listen, mockServer } from './common.ts';

export interface Claims {
  sub: string;
  name: string;
  role: string;
  country: string;
}

export interface TokenOptions {
  audience?: string;
  issuer?: string;            // to forge a token that claims another issuer
  expiresAt?: number | string; // seconds since 1970, or a span such as '8h'
}

// A client allowed to exchange users' tokens: the integration service.
export interface IssuerClient {
  id: string;
  secret: string;
  audiences: string[]; // the systems it may get tokens for
}

export interface MockIssuer {
  url: string;
  issue(claims: Claims, options?: TokenOptions): Promise<string>;
  exchanges: number; // tokens handed out by exchange, for tests
  close(): Promise<void>;
}

const KEY_ID = 'mock-key-1';
const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN = 'urn:ietf:params:oauth:token-type:access_token';
const EXCHANGED_TOKEN_SECONDS = 5 * 60;

export async function startIssuer(
  options: { port?: number; host?: string; clients?: IssuerClient[]; userAudience?: string } = {},
): Promise<MockIssuer> {
  const clients = options.clients ?? [];
  const userAudience = options.userAudience ?? 'workspace-api';
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: KEY_ID, alg: 'ES256', use: 'sig' };
  const app = mockServer();
  let url = '';

  const issue = (claims: Claims, opts: TokenOptions = {}) =>
    new SignJWT({ name: claims.name, role: claims.role, country: claims.country })
      .setProtectedHeader({ alg: 'ES256', kid: KEY_ID, typ: 'at+jwt' })
      .setIssuer(opts.issuer ?? url)
      .setSubject(claims.sub)
      .setAudience(opts.audience ?? 'workspace-api')
      .setIssuedAt()
      .setExpirationTime(opts.expiresAt ?? '8h')
      .sign(privateKey);

  app.get('/.well-known/openid-configuration', async () => ({
    issuer: url,
    jwks_uri: `${url}/jwks.json`,
    token_endpoint: `${url}/token`,
    grant_types_supported: [TOKEN_EXCHANGE],
    token_endpoint_auth_methods_supported: ['client_secret_basic'],
    id_token_signing_alg_values_supported: ['ES256'],
  }));
  app.get('/jwks.json', async () => ({ keys: [jwk] }));

  // Token exchange: a user's token in, a token for one of the client's systems
  // out. Same user and claims, the system's audience, the client as actor.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });
  app.post<{ Body: Record<string, string> | undefined }>('/token', async (req, reply) => {
    const client = authenticate(clients, req.headers.authorization);
    if (!client) return reply.code(401).header('www-authenticate', 'Basic').send({ error: 'invalid_client' });
    const form = req.body ?? {};
    if (form.grant_type !== TOKEN_EXCHANGE) return reply.code(400).send({ error: 'unsupported_grant_type' });
    if (!form.subject_token || form.subject_token_type !== ACCESS_TOKEN || !form.audience) {
      return reply.code(400).send({ error: 'invalid_request' });
    }
    if (!client.audiences.includes(form.audience)) return reply.code(400).send({ error: 'invalid_target' });
    let subject: JWTPayload;
    try {
      ({ payload: subject } = await jwtVerify(form.subject_token, publicKey, { issuer: url, audience: userAudience }));
    } catch {
      return reply.code(400).send({ error: 'invalid_grant', error_description: 'the subject token is not valid' });
    }
    const now = Math.floor(Date.now() / 1000);
    const exp = Math.min(now + EXCHANGED_TOKEN_SECONDS, subject.exp!);
    const { name, role, country } = subject as JWTPayload & Record<string, unknown>;
    const token = await new SignJWT({ name, role, country, act: { sub: client.id } })
      .setProtectedHeader({ alg: 'ES256', kid: KEY_ID, typ: 'at+jwt' })
      .setIssuer(url)
      .setSubject(subject.sub!)
      .setAudience(form.audience)
      .setIssuedAt(now)
      .setExpirationTime(exp)
      .sign(privateKey);
    mock.exchanges++;
    return reply.header('cache-control', 'no-store').send({
      access_token: token,
      issued_token_type: ACCESS_TOKEN,
      token_type: 'Bearer',
      expires_in: exp - now,
    });
  });

  // Mock only: a token for any user, in place of a sign-in page.
  app.get<{ Querystring: { role?: string; country?: string; name?: string } }>('/dev/token', async (req) => {
    const role = req.query.role ?? 'sales_engineer';
    const country = (req.query.country ?? 'DE').toUpperCase();
    const name = req.query.name ?? `Demo ${role.replace('_', ' ')} (${country})`;
    return { access_token: await issue({ sub: `demo-${role}-${country}`.toLowerCase(), name, role, country }), token_type: 'Bearer' };
  });

  const mock: MockIssuer = { url: '', issue, exchanges: 0, close: () => app.close() };
  url = await listen(app, options.port, options.host);
  mock.url = url;
  return mock;
}

function authenticate(clients: IssuerClient[], header: string | undefined): IssuerClient | undefined {
  const encoded = /^Basic (\S+)$/.exec(header ?? '')?.[1];
  if (!encoded) return undefined;
  const [id, secret] = Buffer.from(encoded, 'base64').toString().split(':').map(decodeURIComponent);
  const client = clients.find((c) => c.id === id);
  if (!client || secret === undefined) return undefined;
  const given = Buffer.from(secret);
  const expected = Buffer.from(client.secret);
  return given.length === expected.length && timingSafeEqual(given, expected) ? client : undefined;
}

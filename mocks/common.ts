// Shared by the mock systems: how they misbehave, and starting them.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import { createRemoteJWKSet, type JWTPayload, jwtVerify } from 'jose';

export interface Behaviour {
  latencyMs: [min: number, max: number];
  failureRate: number; // share of requests answered with 503, 0 to 1
  down: boolean;       // every request gets 503 at once, as in a maintenance window
}

export interface Mock<B extends Behaviour = Behaviour> {
  url: string;
  behaviour: B; // change it while running, e.g. in tests
  calls: number;
  lastCaller?: JWTPayload; // the claims of the last accepted token, for systems called on a user's behalf
  close(): Promise<void>;
}

// How a system that acts for the user checks its callers: a token signed by
// the identity provider, for this system's audience. A token for another
// audience (such as the workspace's own) is refused.
export function tokenChecker(issuer: string, audience: string) {
  const keys = createRemoteJWKSet(new URL(`${issuer}/jwks.json`));
  return async (authorization: string | undefined): Promise<JWTPayload | undefined> => {
    const token = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
    if (!token) return undefined;
    try {
      return (await jwtVerify(token, keys, { issuer, audience })).payload;
    } catch {
      return undefined;
    }
  };
}

export function readData<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../data/${name}`, import.meta.url), 'utf8')) as T;
}

// Wait a random time within the latency range, then say whether to fail.
export async function misbehave(behaviour: Behaviour, random: () => number): Promise<'down' | 'fail' | 'ok'> {
  if (behaviour.down) return 'down';
  const [min, max] = behaviour.latencyMs;
  await sleep(min + random() * (max - min));
  return random() < behaviour.failureRate ? 'fail' : 'ok';
}

export async function listen(app: FastifyInstance, port = 0, host = '127.0.0.1'): Promise<string> {
  return app.listen({ port, host });
}

// Closing a mock drops its open connections at once; otherwise a request
// still running at close keeps it waiting for the keep-alive timeout (72 s).
export function mockServer(): FastifyInstance {
  return Fastify({ logger: false, forceCloseConnections: true });
}

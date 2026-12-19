// The service's own numbers. Each system's numbers (timeouts, retries, cache
// TTLs, rate limits) live in its file in src/adapters/. Tests override parts.
import type { Env } from './lib/env.ts';
import { requireEnv } from './lib/env.ts';
import { MINUTE, SECOND } from './lib/time.ts';
import type { AdapterModule } from './registry.ts';

export interface Config {
  issuer: string;   // OpenID Connect issuer whose tokens we accept
  audience: string; // our own audience in those tokens
  clientId: string; // this service's client at the issuer, for token exchange
  clientSecret: string;
  sidebarBudgetMs: number;
  resizeBudgetMs: number;
  bomBudgetMs: number;
  toolBudgetMs: number;      // one assistant tool call
  lateSectionMaxMs: number;  // the longest the live channel waits for a late sidebar section
  proposalTtlMs: number;     // how long the user has to confirm an assistant's proposal
  live: {
    authTimeoutMs: number;   // a new connection must send its token within this
    pingMs: number;          // a connection that misses a ping's pong by the next one is dropped
    maxWatched: number;      // projects one connection may watch at once
  };
  hostWebhookSecret?: string; // signs the host's change notices; without it the webhook is off
  systems: Record<string, unknown>; // each adapter's settings, by its id
}

export function loadConfig(env: Env, adapters: AdapterModule[]): Config {
  return {
    issuer: requireEnv(env, 'OIDC_ISSUER'),
    audience: env.OIDC_AUDIENCE ?? 'workspace-api',
    clientId: requireEnv(env, 'OIDC_CLIENT_ID'),
    clientSecret: requireEnv(env, 'OIDC_CLIENT_SECRET'),
    sidebarBudgetMs: 1 * SECOND, // the brief's target: useful content within 1 s
    resizeBudgetMs: 10 * SECOND, // a re-size is an explicit action: worth waiting for one sizing run and a retry
    bomBudgetMs: 3 * SECOND,
    toolBudgetMs: 3 * SECOND,    // the assistant isn't held to the sidebar's 1 s
    lateSectionMaxMs: 15 * SECOND, // late calls end well before: no attempt starts after the 1 s deadline, and one lasts 5 s at most
    proposalTtlMs: 10 * MINUTE,
    live: { authTimeoutMs: 5 * SECOND, pingMs: 30 * SECOND, maxWatched: 20 },
    hostWebhookSecret: env.HOST_WEBHOOK_SECRET || undefined,
    systems: Object.fromEntries(adapters.map((adapter) => [adapter.id, adapter.settings(env)])),
  };
}

// One system's settings, typed: settingsFor(config, sizingSystem).breaker.
export function settingsFor<S>(config: Config, adapter: AdapterModule<unknown, S>): S {
  return config.systems[adapter.id] as S;
}

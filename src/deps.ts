// Everything the routes, the live channel and the assistant's tools share,
// built once at start-up.
import { AuditLog } from './assistant/audit.ts';
import { ProposalStore } from './assistant/proposals.ts';
import { TokenExchanger } from './auth/token-exchange.ts';
import { createVerifier, discover, type Verifier } from './auth/user.ts';
import type { Config } from './config.ts';
import { loadProjects, type Project, type ProjectStore } from './projects.ts';
import { type AdapterModule, Systems } from './registry.ts';
import { createMemoryState, type SharedState } from './state/index.ts';

export interface Deps {
  config: Config;
  verify: Verifier;
  tokens: TokenExchanger;
  state: SharedState; // owned by whoever made it: closing the app doesn't close it
  store: ProjectStore;
  systems: Systems;
  proposals: ProposalStore;
  audit: AuditLog;
}

export async function createDeps(
  config: Config,
  adapters: AdapterModule[],
  options: { state?: SharedState; projects?: Project[]; audit?: AuditLog } = {},
): Promise<Deps> {
  const state = options.state ?? createMemoryState();
  const discovery = await discover(config.issuer);
  if (!discovery.tokenEndpoint) throw new Error(`The issuer at ${config.issuer} has no token_endpoint, which token exchange needs`);
  return {
    config,
    verify: createVerifier(discovery, config.audience),
    tokens: new TokenExchanger({ tokenEndpoint: discovery.tokenEndpoint, clientId: config.clientId, clientSecret: config.clientSecret }),
    state,
    store: await state.projects(options.projects ?? loadProjects()),
    systems: new Systems(adapters, config.systems, state),
    proposals: new ProposalStore(state.keyValue('proposal'), config.proposalTtlMs),
    audit: options.audit ?? new AuditLog(),
  };
}

// Re-sizes the assistant has proposed and the user hasn't confirmed yet. A
// proposal belongs to the user it was made for, is used once, and expires.
// Kept in shared state, so the user can confirm it on any replica.
import { randomUUID } from 'node:crypto';
import type { SizingInput } from '../adapters/sizing.ts';
import { applyResize, planResize, type ResizeContext, type ResizeResult } from '../resize.ts';
import type { KeyValueStore } from '../state/index.ts';

export interface Proposal {
  id: string;
  userId: string;
  projectId: string;
  itemId: string;
  itemRev: number;     // the item as it was when proposed; any change since voids the proposal
  input: SizingInput;  // the motor data to apply
  variantCode: string; // what sizing recommended
  preview: Record<string, unknown>; // what the user is shown and confirms
  expiresAt: number;
}

// Stored under the user's id and the proposal's, so one user can't find, take
// or delete another's: someone else's proposal is missing, like an unknown id.
export class ProposalStore {
  readonly #kv: KeyValueStore;
  readonly #ttlMs: number;

  constructor(kv: KeyValueStore, ttlMs: number) {
    this.#kv = kv;
    this.#ttlMs = ttlMs;
  }

  async create(fields: Omit<Proposal, 'id' | 'expiresAt'>): Promise<Proposal> {
    const proposal = { ...fields, id: randomUUID(), expiresAt: Date.now() + this.#ttlMs };
    await this.#kv.set(key(proposal.userId, proposal.id), JSON.stringify(proposal), this.#ttlMs);
    return proposal;
  }

  async get(id: string, userId: string): Promise<Proposal | undefined> {
    return parse(await this.#kv.get(key(userId, id)));
  }

  // Removes it and returns it, in one step: of two clicks on "Confirm", even on
  // two replicas, only one gets the proposal.
  async take(id: string, userId: string): Promise<Proposal | undefined> {
    return parse(await this.#kv.take(key(userId, id)));
  }

  // Back after a confirm that failed for a reason that may pass, for the time it had left.
  async putBack(proposal: Proposal): Promise<void> {
    const left = proposal.expiresAt - Date.now();
    if (left > 0) await this.#kv.set(key(proposal.userId, proposal.id), JSON.stringify(proposal), left);
  }
}

const key = (userId: string, id: string) => `${userId}:${id}`;

function parse(raw: string | undefined): Proposal | undefined {
  if (!raw) return undefined;
  const proposal = JSON.parse(raw) as Proposal;
  return proposal.expiresAt > Date.now() ? proposal : undefined;
}

// Apply a proposal exactly as the user saw it. If the item changed since, or
// sizing now recommends something else, it's refused, not applied differently.
export async function confirmProposal(proposal: Proposal, ctx: ResizeContext): Promise<ResizeResult> {
  const planned = await planResize(ctx, { ...proposal.input, itemRev: proposal.itemRev });
  if (!planned.ok) return planned;
  if (planned.plan.sizing.variantCode !== proposal.variantCode) {
    return {
      ok: false,
      status: 409,
      error: 'proposal_outdated',
      message: `Sizing now recommends ${planned.plan.sizing.variantCode}, not ${proposal.variantCode}; nothing was changed.`,
    };
  }
  return applyResize(ctx, planned.plan);
}

// Worth trying again later (the system may answer then), so the proposal is kept.
export function isTemporary(result: ResizeResult): boolean {
  return !result.ok && (result.status === 503 || result.status === 504);
}

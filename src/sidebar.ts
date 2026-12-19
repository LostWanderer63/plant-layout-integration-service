// The sidebar for one selected item: one section per panel, each loaded on its
// own and each with its own status, so the frontend can show whatever arrived.
// The sections themselves are defined next to their adapters, in src/adapters/.
import type { TokenSource } from './auth/token-exchange.ts';
import type { User } from './auth/user.ts';
import type { Outcome } from './lib/cache.ts';
import type { Item, Project } from './projects.ts';
import type { Systems } from './registry.ts';

export type SectionStatus = 'ok' | 'stale' | 'unavailable' | 'not_permitted';

export interface Section {
  status: SectionStatus;
  data?: unknown;
  asOf?: string;          // when the data came from the system (stale data is older)
  reason?: string;        // why it's stale or unavailable, as a code
  message?: string;       // the same for people
  retryAfterMs?: number;  // when it's worth asking again, if known
  pending?: true;         // the system is still working on it; the live channel sends the answer when it comes
}

// What loading a section gives: the section as it stands at the deadline and,
// if the system was too slow but is still working, the section it will bring.
export interface LoadedSection {
  section: Section;
  later?: Promise<Section>;
}

export interface SectionContext {
  project: Project;
  item: Item;
  user: User;
  tokens: TokenSource; // tokens for systems that act as the user, got in exchange for theirs
  deadline: number; // Date.now() time by which the section must be ready
  systems: Systems;
}

// One sidebar panel, fed by one adapter.
export interface SectionDefinition<A> {
  appliesTo(item: Item): boolean;
  load(adapter: A, ctx: SectionContext): Promise<LoadedSection>;
}

const FAILED: Section = { status: 'unavailable', reason: 'internal', message: 'This panel failed to load.' };

// Starts every section that applies to the item, all at once. Each settles by
// the deadline. A bug in one section must not take the others down.
export function startSections(ctx: SectionContext): { id: string; loaded: Promise<LoadedSection> }[] {
  return ctx.systems.sections
    .filter((section) => section.appliesTo(ctx.item))
    .map((section) => ({ id: section.id, loaded: settle(() => section.load(ctx)) }));
}

async function settle(load: () => Promise<LoadedSection>): Promise<LoadedSection> {
  try {
    const { section, later } = await load();
    if (!later) return { section };
    return { section: { ...section, pending: true }, later: later.catch(() => FAILED) };
  } catch {
    return { section: FAILED };
  }
}

// Every section as it stands at the deadline: the REST sidebar.
export async function loadSidebar(ctx: SectionContext): Promise<Record<string, Section>> {
  const started = startSections(ctx);
  return Object.fromEntries(await Promise.all(started.map(async ({ id, loaded }) => [id, (await loaded).section])));
}

export function fromOutcome<T>(outcome: Outcome<T>, toData: (value: T) => unknown): LoadedSection {
  const section = toSection(outcome, toData);
  if (outcome.status === 'ok' || !outcome.later) return { section };
  return { section, later: outcome.later.then((final) => toSection(final, toData)) };
}

function toSection<T>(outcome: Outcome<T>, toData: (value: T) => unknown): Section {
  switch (outcome.status) {
    case 'ok':
      return { status: 'ok', data: toData(outcome.value), asOf: new Date(outcome.asOf).toISOString() };
    case 'stale':
      return {
        status: 'stale',
        data: toData(outcome.value),
        asOf: new Date(outcome.asOf).toISOString(),
        reason: outcome.reason,
        message: outcome.message,
      };
    case 'unavailable':
      return {
        status: 'unavailable',
        reason: outcome.reason,
        message: outcome.message,
        ...(outcome.retryAfterMs === undefined ? {} : { retryAfterMs: Math.ceil(outcome.retryAfterMs) }),
      };
  }
}

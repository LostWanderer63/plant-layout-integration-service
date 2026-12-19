// What the assistant was asked to do for whom, and what came of it. Separate
// from the application log, and it never holds prices or tokens: arguments
// are ids and motor data, results are summarised to a status and a count.
export interface AuditEntry {
  at: string;
  userId: string;
  role: string;
  action: string; // a tool name, or proposal_confirmed / proposal_declined
  projectId?: string;
  itemId?: string;
  input?: Record<string, unknown>;
  proposalId?: string;
  outcome: 'ok' | 'refused' | 'failed';
  detail?: string;
}

export class AuditLog {
  readonly entries: AuditEntry[] = []; // the latest ones, for tests and a quick look
  readonly #write: ((entry: AuditEntry) => void) | undefined;
  readonly #keep: number;

  // In production `write` sends each entry to an append-only store.
  constructor(write?: (entry: AuditEntry) => void, keep = 1000) {
    this.#write = write;
    this.#keep = keep;
  }

  record(entry: Omit<AuditEntry, 'at'>): void {
    const full = { at: new Date().toISOString(), ...entry };
    this.entries.push(full);
    if (this.entries.length > this.#keep) this.entries.shift();
    this.#write?.(full);
  }
}

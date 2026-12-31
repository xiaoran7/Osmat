import { estimateSessionEntryBytes, type PersistentChatSession, type SessionContextSummary } from '@osmat/protocol';

const MAX_HISTORIES = 32;
const MAX_HISTORY_BYTES = 16 * 1024 * 1024;
const IDLE_MS = 60_000;

export class SessionHistoryCache {
  readonly sessions = new Map<string, PersistentChatSession>();
  readonly indexes = new Map<string, Map<string, number>>();
  readonly summaries = new Map<string, SessionContextSummary>();
  private readonly usage = new Map<string, { bytes: number; timer: NodeJS.Timeout }>();
  private totalBytes = 0;

  constructor(
    private readonly isRunning: (id: string) => boolean,
    private readonly hasPendingWrites: () => boolean,
  ) {}

  evict(id: string): void {
    const current = this.usage.get(id);
    if (current) {
      clearTimeout(current.timer);
      this.totalBytes -= current.bytes;
      this.usage.delete(id);
    }
    this.sessions.delete(id);
    this.indexes.delete(id);
    this.summaries.delete(id);
  }

  touch(session: PersistentChatSession): void {
    const id = session.sessionId;
    this.sessions.delete(id);
    this.sessions.set(id, session);
    const current = this.usage.get(id);
    if (current) {
      current.timer.refresh();
      return;
    }
    const timer = setTimeout(() => {
      if (this.hasPendingWrites() || this.isRunning(id)) timer.refresh();
      else this.evict(id);
    }, IDLE_MS);
    this.usage.set(id, { bytes: 0, timer: timer.unref() });
    this.resize(id, session.entries.reduce((bytes, entry) => bytes + estimateSessionEntryBytes(entry), 0));
  }

  resize(id: string, delta: number): void {
    const current = this.usage.get(id);
    if (!current) return;
    current.bytes += delta;
    this.totalBytes += delta;
    this.trim(id);
  }

  trim(keepId?: string): void {
    for (const id of this.sessions.keys()) {
      if (this.sessions.size <= MAX_HISTORIES && this.totalBytes <= MAX_HISTORY_BYTES) break;
      if (id !== keepId && !this.isRunning(id)) this.evict(id);
    }
  }

  close(): void {
    for (const id of this.usage.keys()) this.evict(id);
  }
}

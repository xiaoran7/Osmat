import { createHash, randomUUID } from 'node:crypto';
import type {
  ExecutionPlane,
  HardwareApprovalRequest,
  HarnessDecision,
  HarnessMode,
  InducedMobileSkill,
  MagpieRouteTelemetry,
  OsmatDiyProfile,
  ParkedRunTicket,
  SessionSummaryItem,
  SessionTreeEntry,
  TaskProfile,
} from '@osmat/protocol';
import { DEFAULT_DIY_PROFILE, cloneDiyProfile, validateAndPruneDiyProfile } from '@osmat/plugins';
import type { OsmatDiskPersistence, PersistedHubSnapshot } from './persistence.js';

export interface StoredRunRecord {
  runId: string;
  sessionId: string;
  clientId?: string;
  clientRunId?: string;
  payloadSha256: string;
  status: 'running' | 'parked' | 'completed' | 'failed';
  createdAt: string;
  updatedAt: string;
  prompt: string;
  modelId: string;
  taskProfile: TaskProfile;
  decision: HarnessDecision;
  magpieRoute: MagpieRouteTelemetry;
  entries: SessionTreeEntry[];
}

export interface NormalizedCreateRunInput {
  prompt: string;
  requestedModelId: string;
  targetSurface: 'desktop' | 'android' | 'web';
  harnessMode?: HarnessMode;
  executionPlane?: ExecutionPlane;
  sessionId: string;
  clientId?: string;
  clientRunId?: string;
  hasVisualInput: boolean;
  semanticPayload: Record<string, unknown>;
}

export type IdempotencyCheckResult =
  | { kind: 'fresh'; payloadSha256: string }
  | { kind: 'replay'; record: StoredRunRecord; payloadSha256: string }
  | {
      kind: 'conflict';
      record: StoredRunRecord;
      expectedSha256: string;
      actualSha256: string;
    };

export interface OsmatHubEvent {
  seq: number;
  type: string;
  timestamp: string;
  data: unknown;
  /** Pre-serialized SSE wire frame cached on demand to avoid N redundant JSON.stringify calls across subscribers. */
  sseFrame?: string;
}

const MAX_EVENT_LOG = 256;
const MAX_STORED_RUNS = 256;

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    for (const [key, val] of entries) {
      if (val !== undefined) sorted[key] = canonicalizeJsonValue(val);
    }
    return sorted;
  }
  return value;
}

/**
 * Computes a canonical SHA-256 hex digest over any JSON-serializable payload
 * so key reordering never triggers false conflicts while any semantic mutation is caught.
 */
export function computeCanonicalSha256(payload: unknown): string {
  const canonicalJson = JSON.stringify(canonicalizeJsonValue(payload));
  return createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
}

export function normalizeCreateRunInput(
  body: Record<string, unknown>,
  fallbackModelId: string,
): NormalizedCreateRunInput | null {
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) return null;

  const requestedModelId =
    typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : fallbackModelId;
  const targetSurface =
    body.targetSurface === 'desktop' || body.targetSurface === 'android' || body.targetSurface === 'web'
      ? body.targetSurface
      : 'web';
  const harnessMode = typeof body.harnessMode === 'string' ? (body.harnessMode as HarnessMode) : undefined;
  const executionPlane =
    typeof body.executionPlane === 'string' ? (body.executionPlane as ExecutionPlane) : undefined;
  const sessionId =
    typeof body.sessionId === 'string' && body.sessionId.trim()
      ? body.sessionId.trim()
      : 'osmat_sess_default';
  const clientId = typeof body.clientId === 'string' ? body.clientId : undefined;
  const clientRunId = typeof body.clientRunId === 'string' ? body.clientRunId : undefined;
  const hasVisualInput = Boolean(body.hasVisualInput);

  return {
    prompt,
    requestedModelId,
    targetSurface,
    harnessMode,
    executionPlane,
    sessionId,
    clientId,
    clientRunId,
    hasVisualInput,
    semanticPayload: {
      prompt,
      modelId: requestedModelId,
      harnessMode: harnessMode ?? null,
      executionPlane: executionPlane ?? null,
      targetSurface,
      hasVisualInput,
      sessionId,
    },
  };
}

function makeLedgerKey(clientId: string, clientRunId: string): string {
  return `${clientId.trim()}::${clientRunId.trim()}`;
}

export class OsmatHubStore {
  private readonly startedAtMs = Date.now();
  private readonly runsById = new Map<string, StoredRunRecord>();
  private readonly parksById = new Map<string, ParkedRunTicket>();
  private readonly idempotencyLedger = new Map<string, string>();
  private readonly approvals = new Map<string, HardwareApprovalRequest>();
  private readonly skills = new Map<string, InducedMobileSkill>();
  private readonly eventRing = new Array<OsmatHubEvent | undefined>(MAX_EVENT_LOG);
  private eventHead = 0;
  private eventCount = 0;
  private readonly subscribers = new Set<(event: OsmatHubEvent) => void>();

  private nextSeq = 1;
  private revision = 1;
  private diyProfile: OsmatDiyProfile = cloneDiyProfile(DEFAULT_DIY_PROFILE);
  private shizukuArmed = false;
  private termuxPaired = false;

  constructor(private readonly persistence?: OsmatDiskPersistence) {
    if (this.persistence) {
      const restored = this.persistence.loadSnapshot();
      if (restored) this.applySnapshot(restored);
      this.persistence.bindSnapshotProvider(() => this.toSnapshot());
    }
  }

  private applySnapshot(snap: PersistedHubSnapshot): void {
    if (snap.diyProfile !== undefined) {
      const { profile, diagnostics } = validateAndPruneDiyProfile(snap.diyProfile, DEFAULT_DIY_PROFILE);
      this.diyProfile = profile;
      if (diagnostics.length > 0) {
        const summary = diagnostics.map((d) => `${d.path}: ${d.message}`).join('; ');
        console.warn(`[osmat-store] Pruned invalid diyProfile snapshot field(s): ${summary}`);
      }
    }
    this.shizukuArmed = Boolean(snap.shizukuArmed);
    this.termuxPaired = Boolean(snap.termuxPaired);
    if (typeof snap.nextSeq === 'number' && Number.isFinite(snap.nextSeq) && snap.nextSeq >= 1) {
      this.nextSeq = Math.floor(snap.nextSeq);
    }
    if (Array.isArray(snap.runs)) {
      for (const run of snap.runs) {
        if (!run?.runId) continue;
        this.runsById.set(run.runId, run);
        if (run.clientRunId?.trim()) {
          this.idempotencyLedger.set(makeLedgerKey(run.clientId || 'anon-client', run.clientRunId), run.runId);
        }
      }
    }
    if (Array.isArray(snap.parkedRuns)) {
      for (const ticket of snap.parkedRuns) {
        if (ticket?.parkId) this.parksById.set(ticket.parkId, ticket);
      }
    }
    if (Array.isArray(snap.approvals) && snap.approvals.length > 0) {
      this.approvals.clear();
      for (const approval of snap.approvals) {
        if (approval?.approvalId) this.approvals.set(approval.approvalId, approval);
      }
    }
    if (Array.isArray(snap.skills)) {
      for (const skill of snap.skills) {
        if (skill?.skillId) this.skills.set(skill.skillId, skill);
      }
    }
  }

  toSnapshot(): PersistedHubSnapshot {
    return {
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      nextSeq: this.nextSeq,
      shizukuArmed: this.shizukuArmed,
      termuxPaired: this.termuxPaired,
      diyProfile: this.getDiyProfile(),
      runs: this.listRuns(),
      parkedRuns: this.listParkedRuns(),
      approvals: this.listApprovals(),
      skills: this.listSkills(),
    };
  }

  async flush(): Promise<void> {
    if (this.persistence) await this.persistence.flush();
  }

  getUptimeSec(): number {
    return Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000));
  }

  getRevision(): number {
    return this.revision;
  }

  getDiyProfile(): OsmatDiyProfile {
    return cloneDiyProfile(this.diyProfile);
  }

  setDiyProfile(nextProfile: OsmatDiyProfile): OsmatDiyProfile {
    this.diyProfile = cloneDiyProfile(nextProfile);
    this.persistence?.scheduleSave();
    this.publishEvent('diy.profile_updated', {
      profileName: this.diyProfile.profileName,
      defaultHarnessMode: this.diyProfile.defaultHarnessMode,
      defaultExecutionPlane: this.diyProfile.defaultExecutionPlane,
    });
    return this.getDiyProfile();
  }

  getMobileArmState(): { shizukuArmed: boolean; termuxPaired: boolean } {
    return { shizukuArmed: this.shizukuArmed, termuxPaired: this.termuxPaired };
  }

  createRunId(): string {
    return `osmat_run_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }

  checkRunIdempotency(
    clientId: string | undefined,
    clientRunId: string | undefined,
    semanticPayload: unknown,
  ): IdempotencyCheckResult {
    const payloadSha256 = computeCanonicalSha256(semanticPayload);
    const cleanClientId = clientId?.trim() || 'anon-client';
    const cleanClientRunId = clientRunId?.trim();
    if (!cleanClientRunId) return { kind: 'fresh', payloadSha256 };

    const key = makeLedgerKey(cleanClientId, cleanClientRunId);
    const existingRunId = this.idempotencyLedger.get(key);
    const existingRecord = existingRunId ? this.runsById.get(existingRunId) : undefined;
    if (!existingRecord) return { kind: 'fresh', payloadSha256 };

    if (existingRecord.payloadSha256 === payloadSha256) {
      return { kind: 'replay', record: existingRecord, payloadSha256 };
    }
    return {
      kind: 'conflict',
      record: existingRecord,
      expectedSha256: existingRecord.payloadSha256,
      actualSha256: payloadSha256,
    };
  }

  saveRun(record: StoredRunRecord): StoredRunRecord {
    this.runsById.delete(record.runId);
    this.runsById.set(record.runId, record);
    if (record.clientRunId?.trim()) {
      const key = makeLedgerKey(record.clientId || 'anon-client', record.clientRunId);
      this.idempotencyLedger.set(key, record.runId);
    }
    while (this.runsById.size > MAX_STORED_RUNS) {
      const oldestRunId = this.runsById.keys().next().value;
      if (oldestRunId === undefined) break;
      const evicted = this.runsById.get(oldestRunId);
      this.runsById.delete(oldestRunId);
      if (evicted?.clientRunId?.trim()) {
        const oldKey = makeLedgerKey(evicted.clientId || 'anon-client', evicted.clientRunId);
        if (this.idempotencyLedger.get(oldKey) === oldestRunId) this.idempotencyLedger.delete(oldKey);
      }
    }
    this.revision += 1;
    this.persistence?.scheduleSave();
    this.publishEvent('run.completed', {
      runId: record.runId,
      sessionId: record.sessionId,
      status: record.status,
      modelId: record.modelId,
      resolvedMode: record.decision.resolvedMode,
      entryCount: record.entries.length,
    });
    return record;
  }

  getRun(runId: string): StoredRunRecord | undefined {
    return this.runsById.get(runId);
  }

  listRuns(): StoredRunRecord[] {
    return [...this.runsById.values()];
  }

  listSessionSummaries(): SessionSummaryItem[] {
    const bySession = new Map<string, SessionSummaryItem>();
    for (const run of this.runsById.values()) {
      const existing = bySession.get(run.sessionId);
      const entryCount = (existing?.entryCount ?? 0) + run.entries.length;
      if (!existing || run.updatedAt >= existing.updatedAt) {
        bySession.set(run.sessionId, {
          sessionId: run.sessionId,
          title: run.prompt.slice(0, 72),
          modelId: run.modelId,
          resolvedMode: run.decision.resolvedMode,
          entryCount,
          updatedAt: run.updatedAt,
        });
      } else {
        existing.entryCount = entryCount;
      }
    }
    return [...bySession.values()].sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0));
  }

  saveParkedRun(ticket: ParkedRunTicket): ParkedRunTicket {
    this.parksById.set(ticket.parkId, ticket);
    const run = this.runsById.get(ticket.runId);
    const transition =
      ticket.status === 'parked'
        ? { runStatus: 'parked' as const, eventType: 'run.parked' }
        : ticket.status === 'resumed'
          ? { runStatus: 'completed' as const, eventType: 'run.resumed' }
          : { runStatus: 'failed' as const, eventType: 'run.expired' };
    if (run) {
      run.status = transition.runStatus;
      run.updatedAt = ticket.resumedAt ?? ticket.parkedAt;
    }
    this.persistence?.scheduleSave();
    this.publishEvent(transition.eventType, ticket);
    return ticket;
  }

  getParkedRun(parkId: string): ParkedRunTicket | undefined {
    return this.parksById.get(parkId);
  }

  listParkedRuns(): ParkedRunTicket[] {
    return [...this.parksById.values()];
  }

  upsertApproval(approval: HardwareApprovalRequest): HardwareApprovalRequest {
    this.approvals.set(approval.approvalId, approval);
    if (approval.status === 'approved') {
      if (approval.action === 'vscreen.arm') this.shizukuArmed = true;
      else if (approval.action === 'termux.exec') this.termuxPaired = true;
    }
    this.persistence?.scheduleSave();
    this.publishEvent('approval.updated', approval);
    return approval;
  }

  getApproval(approvalId: string): HardwareApprovalRequest | undefined {
    return this.approvals.get(approvalId);
  }

  listApprovals(): HardwareApprovalRequest[] {
    return [...this.approvals.values()];
  }

  saveInducedSkill(skill: InducedMobileSkill): InducedMobileSkill {
    this.skills.set(skill.skillId, skill);
    this.persistence?.scheduleSave();
    this.publishEvent('mobile.skill_induced', {
      skillId: skill.skillId,
      scenarioId: skill.scenarioId,
      name: skill.name,
    });
    return skill;
  }

  listSkills(): InducedMobileSkill[] {
    return [...this.skills.values()];
  }

  publishEvent(type: string, data: unknown): OsmatHubEvent {
    const event: OsmatHubEvent = {
      seq: this.nextSeq++,
      type,
      timestamp: new Date().toISOString(),
      data,
    };
    this.revision += 1;
    if (this.eventCount < MAX_EVENT_LOG) {
      this.eventRing[(this.eventHead + this.eventCount) % MAX_EVENT_LOG] = event;
      this.eventCount += 1;
    } else {
      this.eventRing[this.eventHead] = event;
      this.eventHead = (this.eventHead + 1) % MAX_EVENT_LOG;
    }
    this.persistence?.appendEvent(event);
    if (this.subscribers.size > 0) {
      for (const sub of this.subscribers) sub(event);
    }
    return event;
  }

  /** High-frequency transient stream fan-out (e.g. token deltas) that skips disk `events.jsonl` amplification and ring-buffer eviction. */
  publishTransientEvent(type: string, data: unknown): void {
    if (this.subscribers.size === 0) return;
    const event: OsmatHubEvent = {
      seq: this.nextSeq++,
      type,
      timestamp: new Date().toISOString(),
      data,
    };
    for (const sub of this.subscribers) sub(event);
  }

  getEventsAfter(afterSeq: number): OsmatHubEvent[] {
    if (this.eventCount === 0) return [];
    const floor = Number.isFinite(afterSeq) ? afterSeq : 0;
    const newest = this.eventRing[(this.eventHead + this.eventCount - 1) % MAX_EVENT_LOG]!;
    if (newest.seq <= floor) return [];
    const oldest = this.eventRing[this.eventHead]!;
    let startOffset = 0;
    if (floor >= oldest.seq) {
      // Binary search monotonic seq inside ring buffer
      let lo = 0;
      let hi = this.eventCount;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const ev = this.eventRing[(this.eventHead + mid) % MAX_EVENT_LOG]!;
        if (ev.seq <= floor) lo = mid + 1;
        else hi = mid;
      }
      startOffset = lo;
    }
    const out: OsmatHubEvent[] = [];
    for (let i = startOffset; i < this.eventCount; i += 1) {
      out.push(this.eventRing[(this.eventHead + i) % MAX_EVENT_LOG]!);
    }
    return out;
  }

  subscribe(listener: (event: OsmatHubEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }
}

/**
 * Debounced single-flight async atomic disk persistence for `ProductStore`.
 * - Stores sessions incrementally in `sessions/<id>.json` (with legacy `product-sessions.json` read fallback)
 * - Externalizes large checkpoint file contents into `checkpoints/<id>.json` blobs so metadata writes stay tiny
 * - Keeps `MEMORY.md` / `USER.md` immediate atomic writes with `.bak` backups for instant visibility
 * Author: Tanner
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FileCheckpointRecord, PersistentChatSession, SkillDocument } from '@osmat/protocol';
import {
  AsyncDrainScheduler,
  readJsonFileStrict,
  renameWithRetry,
  validatePlainJsonObject,
  type StrictJsonValidator,
} from './disk-persistence-helpers.js';

export {
  CorruptJsonFileError,
  preserveCorruptJsonBackup,
  readJsonFileStrict,
  validatePlainJsonObject,
  type StrictJsonValidator,
} from './disk-persistence-helpers.js';

const toPureLf = (text: string): string => (text.indexOf('\r') === -1 ? text : text.replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
const legacyFileSlug = (id: string): string => id.replace(/[^a-zA-Z0-9._-]/g, '_');

export function safeFileSlug(id: string): string {
  const prefix =
    id
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'item';
  const hash = createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 10);
  return `${prefix}-${hash}`;
}

export function readJsonFileSafe<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function writeAtomicUtf8Sync(filePath: string, rawContent: string, writeBackup = false): void {
  const lf = toPureLf(rawContent);
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    if (writeBackup && existsSync(filePath)) {
      copyFileSync(filePath, `${filePath}.bak`);
      try { chmodSync(`${filePath}.bak`, 0o600); } catch { /* ignore */ }
    }
    writeFileSync(tmpPath, lf, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
    try { chmodSync(filePath, 0o600); } catch { /* ignore */ }
  } catch {
    try {
      writeFileSync(filePath, lf, { encoding: 'utf8', mode: 0o600 });
      try { chmodSync(filePath, 0o600); } catch { /* ignore */ }
    } finally {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    }
  }
}

async function writeAtomicAsync(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    await renameWithRetry(tmpPath, filePath, 10);
    await chmod(filePath, 0o600).catch(() => undefined);
  } catch {
    try {
      await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
      await chmod(filePath, 0o600).catch(() => undefined);
    } finally {
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }
}

export function quarantineCorruptJsonFile(filePath: string, reason: string, label?: string): string | null {
  const baseBackupPath = `${filePath}.corrupt.${Date.now()}.bak`;
  const backupPath = existsSync(baseBackupPath)
    ? `${filePath}.corrupt.${Date.now()}.${randomUUID().slice(0, 8)}.bak`
    : baseBackupPath;
  const tag = label || filePath;
  try {
    renameSync(filePath, backupPath);
    try { chmodSync(backupPath, 0o600); } catch { /* ignore */ }
    console.warn(`[product-store-io] Preserved corrupt ${tag} (${reason}) at ${backupPath}`);
    return backupPath;
  } catch {
    // Fall back to copy-and-remove when renameSync fails (e.g., cross-device or transient lock)
  }
  try {
    copyFileSync(filePath, backupPath);
    try { chmodSync(backupPath, 0o600); } catch { /* ignore */ }
    rmSync(filePath, { force: true });
    console.warn(`[product-store-io] Preserved corrupt ${tag} (${reason}) at ${backupPath}`);
    return backupPath;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`[product-store-io] Failed to back up corrupt ${tag} (${reason}); leaving original intact: ${detail}`);
    return null;
  }
}

export const validateJsonArray = <T>(parsed: unknown): { ok: true; value: T[] } | { ok: false; reason: string } =>
  Array.isArray(parsed)
    ? { ok: true, value: parsed as T[] }
    : { ok: false, reason: 'expected JSON array' };

export const validateSessionJsonObject: StrictJsonValidator<PersistentChatSession> = (parsed) => {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'expected JSON object' };
  }
  const sessionId = (parsed as { sessionId?: unknown }).sessionId;
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    return { ok: false, reason: 'missing non-empty sessionId' };
  }
  return { ok: true, value: parsed as PersistentChatSession };
};

function readJsonFileOrQuarantine<T>(
  filePath: string,
  validate: StrictJsonValidator<T>,
  label: string,
): T | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
    quarantineCorruptJsonFile(filePath, 'malformed JSON or unreadable file', label);
    return null;
  }
  if (!raw) {
    quarantineCorruptJsonFile(filePath, 'empty file', label);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    quarantineCorruptJsonFile(filePath, 'malformed JSON or unreadable file', label);
    return null;
  }
  const checked = validate(parsed);
  if (!checked.ok) {
    quarantineCorruptJsonFile(filePath, checked.reason, label);
    return null;
  }
  return checked.value;
}

export function loadPersistedSessions(
  dataDir: string,
  options?: { cleanupLegacy?: boolean; strictSessionFiles?: boolean },
): PersistentChatSession[] {
  const cleanupLegacy = options?.cleanupLegacy ?? true;
  const strictSessionFiles = options?.strictSessionFiles ?? false;
  const byId = new Map<string, PersistentChatSession>();
  const legacyPath = join(dataDir, 'product-sessions.json');
  const hadLegacyFile = existsSync(legacyPath);
  let hasValidLegacyArray = false;
  if (hadLegacyFile) {
    const parsed = strictSessionFiles
      ? readJsonFileStrict(legacyPath, validateJsonArray<PersistentChatSession>, 'legacy product-sessions.json')
      : readJsonFileOrQuarantine(legacyPath, validateJsonArray<PersistentChatSession>, 'legacy product-sessions.json');
    if (parsed) {
      hasValidLegacyArray = true;
      for (const s of parsed) {
        if (typeof s?.sessionId === 'string' && s.sessionId.trim()) byId.set(s.sessionId, s);
      }
    }
  }
  const sessionsDir = join(dataDir, 'sessions');
  if (existsSync(sessionsDir)) {
    let files: string[] = [];
    try {
      files = readdirSync(sessionsDir).sort();
    } catch { /* ignore */ }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const sessionPath = join(sessionsDir, file);
      const s = strictSessionFiles
        ? readJsonFileStrict(sessionPath, validateSessionJsonObject, `sessions/${file}`)
        : readJsonFileOrQuarantine(sessionPath, validateSessionJsonObject, `sessions/${file}`);
      if (!s?.sessionId?.trim()) continue;
      const prev = byId.get(s.sessionId);
      if (!prev || (s.updatedAt ?? '') >= (prev.updatedAt ?? '')) {
        byId.set(s.sessionId, s);
      }
    }
  }
  if (hasValidLegacyArray && cleanupLegacy) {
    try {
      mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
      for (const s of byId.values()) {
        const targetFile = join(sessionsDir, `${safeFileSlug(s.sessionId)}.json`);
        if (!existsSync(targetFile)) {
          writeAtomicUtf8Sync(targetFile, JSON.stringify(s));
        }
      }
      rmSync(legacyPath, { force: true });
    } catch { /* ignore migration I/O error */ }
  }
  return Array.from(byId.values());
}

export type PersistedCheckpointRecord = FileCheckpointRecord & { blobCorrupt?: boolean };

export function loadPersistedCheckpoints(
  dataDir: string,
  maxCheckpoints: number,
  options?: { strict?: boolean },
): PersistedCheckpointRecord[] {
  const checkpointsPath = join(dataDir, 'product-checkpoints.json');
  const loaded = options?.strict
    ? readJsonFileStrict(
      checkpointsPath,
      validateJsonArray<FileCheckpointRecord & { blobExternalized?: boolean; truncated?: boolean }>,
      'legacy product-checkpoints.json',
    )
    : readJsonFileSafe<Array<FileCheckpointRecord & { blobExternalized?: boolean; truncated?: boolean }>>(
      checkpointsPath,
    );
  if (!Array.isArray(loaded)) return [];
  const blobsDir = join(dataDir, 'checkpoints');
  return loaded.slice(-maxCheckpoints).map((raw) => {
    if (!raw.blobExternalized) return raw;
    const blob =
      readJsonFileSafe<{ beforeContent?: unknown; afterContent?: unknown }>(
        join(blobsDir, `${safeFileSlug(raw.checkpointId)}.json`),
      ) ??
      readJsonFileSafe<{ beforeContent?: unknown; afterContent?: unknown }>(
        join(blobsDir, `${legacyFileSlug(raw.checkpointId)}.json`),
      );
    const { blobExternalized: _ignored, ...rest } = raw;
    const isValidBlob =
      blob !== null &&
      typeof blob === 'object' &&
      !Array.isArray(blob) &&
      typeof blob.beforeContent === 'string';
    if (!isValidBlob) {
      return {
        ...rest,
        beforeContent: '',
        afterContent: '',
        ...(rest.truncated === true ? {} : { blobCorrupt: true }),
      };
    }
    return {
      ...rest,
      beforeContent: blob.beforeContent as string,
      afterContent: typeof blob.afterContent === 'string' ? blob.afterContent : (rest.afterContent ?? ''),
    };
  });
}

export interface JsonFallbackBootSnapshot<TSettings = Record<string, unknown>> {
  settings: TSettings | null;
  skills: SkillDocument[] | null;
  sessions: PersistentChatSession[];
  checkpoints: PersistedCheckpointRecord[];
}

export function loadJsonFallbackBootSnapshot<TSettings = Record<string, unknown>>(
  dataDir: string,
  maxCheckpoints: number,
): JsonFallbackBootSnapshot<TSettings> {
  const settings = readJsonFileStrict(
    join(dataDir, 'product-settings.json'),
    validatePlainJsonObject,
    'product-settings.json',
  ) as TSettings | null;
  const skills = readJsonFileStrict(
    join(dataDir, 'product-skills.json'),
    validateJsonArray<SkillDocument>,
    'product-skills.json',
  );
  const checkpoints = loadPersistedCheckpoints(dataDir, maxCheckpoints, { strict: true });
  const sessions = loadPersistedSessions(dataDir, { strictSessionFiles: true });
  return { settings, skills, sessions, checkpoints };
}

export interface ProductStorePersistProviders {
  getSession: (id: string) => PersistentChatSession | undefined;
  getCheckpoint: (id: string) => FileCheckpointRecord | undefined;
  getAllCheckpoints: () => readonly FileCheckpointRecord[];
  getSettings: () => unknown;
  getSkills: () => SkillDocument[];
}

/** Do not permit a retry until every write in the failed batch has settled. */
export async function waitForWrites(tasks: readonly Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(tasks)).find(result => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
}

export class ProductStoreAsyncWriter {
  private readonly dirtySessionIds = new Set<string>();
  private readonly deletedSessionIds = new Set<string>();
  private readonly dirtyCheckpointBlobs = new Set<string>();
  private readonly deletedCheckpointBlobs = new Set<string>();
  private readonly writtenCheckpointBlobs = new Set<string>();
  private readonly scheduler: AsyncDrainScheduler;
  private dirtyCheckpointsMeta = false;
  private dirtySettings = false;
  private dirtySkills = false;
  private dirsEnsured = false;

  constructor(
    private readonly dataDir: string | null,
    private readonly providers: ProductStorePersistProviders,
    debounceMs = 30,
  ) {
    this.scheduler = new AsyncDrainScheduler({
      debounceMs,
      logPrefix: '[osmat] Product store async write failed',
      hasPending: () => this.hasPending(),
      drain: () => this.drainLoop(),
    });
  }

  markSessionDirty(sessionId: string): void {
    if (!this.dataDir) return;
    this.deletedSessionIds.delete(sessionId);
    this.dirtySessionIds.add(sessionId);
    this.scheduler.schedule();
  }

  markSessionDeleted(sessionId: string): void {
    if (!this.dataDir) return;
    this.dirtySessionIds.delete(sessionId);
    this.deletedSessionIds.add(sessionId);
    this.scheduler.schedule();
  }

  markCheckpointDirty(changedBlobId?: string): void {
    if (!this.dataDir) return;
    if (changedBlobId) {
      this.deletedCheckpointBlobs.delete(changedBlobId);
      this.dirtyCheckpointBlobs.add(changedBlobId);
    }
    this.dirtyCheckpointsMeta = true;
    this.scheduler.schedule();
  }

  markCheckpointDeleted(checkpointId: string): void {
    if (!this.dataDir) return;
    this.dirtyCheckpointBlobs.delete(checkpointId);
    this.writtenCheckpointBlobs.delete(checkpointId);
    this.deletedCheckpointBlobs.add(checkpointId);
    this.dirtyCheckpointsMeta = true;
    this.scheduler.schedule();
  }

  markSettingsDirty(): void {
    if (!this.dataDir) return;
    this.dirtySettings = true;
    this.scheduler.schedule();
  }

  markSkillsDirty(): void {
    if (!this.dataDir) return;
    this.dirtySkills = true;
    this.scheduler.schedule();
  }

  async flush(): Promise<void> {
    await this.scheduler.flush();
  }

  private hasPending(): boolean {
    return (
      this.dirtySessionIds.size > 0 ||
      this.deletedSessionIds.size > 0 ||
      this.dirtyCheckpointBlobs.size > 0 ||
      this.deletedCheckpointBlobs.size > 0 ||
      this.dirtyCheckpointsMeta ||
      this.dirtySettings ||
      this.dirtySkills
    );
  }

  private async drainLoop(): Promise<void> {
    if (!this.dataDir) return;
    const dataDir = this.dataDir;
    const sessionsDir = join(dataDir, 'sessions');
    const blobsDir = join(dataDir, 'checkpoints');

    while (this.hasPending()) {
      if (!this.dirsEnsured) {
        await Promise.all([
          mkdir(sessionsDir, { recursive: true, mode: 0o700 }),
          mkdir(blobsDir, { recursive: true, mode: 0o700 }),
        ]);
        this.dirsEnsured = true;
      }

      const batchDirtySessions = Array.from(this.dirtySessionIds);
      const batchDeletedSessions = Array.from(this.deletedSessionIds);
      const batchDirtyBlobs = Array.from(this.dirtyCheckpointBlobs);
      const batchDeletedBlobs = Array.from(this.deletedCheckpointBlobs);
      const writeCpMeta = this.dirtyCheckpointsMeta;
      const writeSettings = this.dirtySettings;
      const writeSkills = this.dirtySkills;

      this.dirtySessionIds.clear();
      this.deletedSessionIds.clear();
      this.dirtyCheckpointBlobs.clear();
      this.deletedCheckpointBlobs.clear();
      this.dirtyCheckpointsMeta = false;
      this.dirtySettings = false;
      this.dirtySkills = false;

      try {
        // If writing checkpoint metadata, ensure every checkpoint's external blob exists on disk first
        // so legacy inline checkpoints never lose beforeContent/afterContent when stripped in metadata!
        if (writeCpMeta) {
          for (const cp of this.providers.getAllCheckpoints()) {
            if ((cp as PersistedCheckpointRecord).blobCorrupt === true) continue;
            const cid = cp.checkpointId;
            if (!this.writtenCheckpointBlobs.has(cid) && !batchDirtyBlobs.includes(cid)) {
              const newBlobPath = join(blobsDir, `${safeFileSlug(cid)}.json`);
              const oldBlobPath = join(blobsDir, `${legacyFileSlug(cid)}.json`);
              if (existsSync(newBlobPath) || existsSync(oldBlobPath)) {
                this.writtenCheckpointBlobs.add(cid);
              } else {
                batchDirtyBlobs.push(cid);
              }
            }
          }
        }

        const blobTasks: Array<Promise<void>> = [];
        for (const cid of batchDirtyBlobs) {
          const cp = this.providers.getCheckpoint(cid);
          if (cp && (cp as PersistedCheckpointRecord).blobCorrupt !== true) {
            blobTasks.push(
              writeAtomicAsync(
                join(blobsDir, `${safeFileSlug(cid)}.json`),
                JSON.stringify({ beforeContent: cp.beforeContent, afterContent: cp.afterContent }),
              ).then(() => {
                this.writtenCheckpointBlobs.add(cid);
              }),
            );
          }
        }
        await waitForWrites(blobTasks);

        const tasks: Array<Promise<void>> = [];

        for (const sid of batchDirtySessions) {
          const session = this.providers.getSession(sid);
          if (session) {
            const newSlug = safeFileSlug(sid);
            const oldSlug = legacyFileSlug(sid);
            tasks.push(
              writeAtomicAsync(join(sessionsDir, `${newSlug}.json`), JSON.stringify(session)).then(async () => {
                if (oldSlug !== newSlug && oldSlug.toLowerCase() !== newSlug.toLowerCase()) {
                  await rm(join(sessionsDir, `${oldSlug}.json`), { force: true }).catch(() => undefined);
                }
              }),
            );
          }
        }

        for (const sid of batchDeletedSessions) {
          const newSlug = safeFileSlug(sid);
          const oldSlug = legacyFileSlug(sid);
          tasks.push(rm(join(sessionsDir, `${newSlug}.json`), { force: true }).catch(() => undefined));
          if (oldSlug !== newSlug) {
            tasks.push(rm(join(sessionsDir, `${oldSlug}.json`), { force: true }).catch(() => undefined));
          }
        }

        for (const cid of batchDeletedBlobs) {
          const newSlug = safeFileSlug(cid);
          const oldSlug = legacyFileSlug(cid);
          tasks.push(rm(join(blobsDir, `${newSlug}.json`), { force: true }).catch(() => undefined));
          if (oldSlug !== newSlug) {
            tasks.push(rm(join(blobsDir, `${oldSlug}.json`), { force: true }).catch(() => undefined));
          }
        }

        if (writeCpMeta) {
          const meta = this.providers.getAllCheckpoints().map((cp) => {
            const { blobCorrupt: _ignoredCorrupt, ...clean } = cp as PersistedCheckpointRecord;
            return {
              ...clean,
              beforeContent: '',
              afterContent: '',
              blobExternalized: true,
            };
          });
          tasks.push(writeAtomicAsync(join(dataDir, 'product-checkpoints.json'), JSON.stringify(meta)));
        }

        if (writeSettings) {
          tasks.push(writeAtomicAsync(join(dataDir, 'product-settings.json'), JSON.stringify(this.providers.getSettings())));
        }

        if (writeSkills) {
          tasks.push(writeAtomicAsync(join(dataDir, 'product-skills.json'), JSON.stringify(this.providers.getSkills())));
        }

        await waitForWrites(tasks);
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
          this.dirsEnsured = false;
        }
        for (const sid of batchDirtySessions) {
          if (!this.deletedSessionIds.has(sid)) this.dirtySessionIds.add(sid);
        }
        for (const sid of batchDeletedSessions) {
          if (!this.dirtySessionIds.has(sid)) this.deletedSessionIds.add(sid);
        }
        for (const cid of batchDirtyBlobs) {
          if (!this.deletedCheckpointBlobs.has(cid) && !this.writtenCheckpointBlobs.has(cid)) {
            this.dirtyCheckpointBlobs.add(cid);
          }
        }
        for (const cid of batchDeletedBlobs) {
          if (!this.dirtyCheckpointBlobs.has(cid)) this.deletedCheckpointBlobs.add(cid);
        }
        if (writeCpMeta) this.dirtyCheckpointsMeta = true;
        if (writeSettings) this.dirtySettings = true;
        if (writeSkills) this.dirtySkills = true;
        throw err;
      }
    }
  }
}

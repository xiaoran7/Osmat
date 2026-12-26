/**
 * Debounced single-flight async atomic disk persistence for `ProductStore`.
 * - Stores sessions incrementally in `sessions/<id>.json` (with legacy `product-sessions.json` read fallback)
 * - Externalizes large checkpoint file contents into `checkpoints/<id>.json` blobs so metadata writes stay tiny
 * - Keeps `MEMORY.md` / `USER.md` immediate atomic writes with `.bak` backups for instant visibility
 * Author: Tanner
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { FileCheckpointRecord, PersistentChatSession, SkillDocument } from '@osmat/protocol';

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
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await rename(tmpPath, filePath);
        await chmod(filePath, 0o600).catch(() => undefined);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && attempt < 3) {
          await new Promise((r) => setTimeout(r, 10 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
  } catch {
    try {
      await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
      await chmod(filePath, 0o600).catch(() => undefined);
    } finally {
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }
}

export class CorruptJsonFileError extends Error {
  readonly filePath: string;
  readonly backupPath: string | null;
  readonly reason: string;

  constructor(filePath: string, reason: string, backupPath: string | null) {
    const location = backupPath
      ? `backup preserved at ${backupPath}; repair or remove ${filePath} before restarting`
      : `backup failed; original file left intact; repair or remove ${filePath} before restarting`;
    super(`Corrupt JSON file ${filePath} (${reason}); ${location}`);
    this.name = 'CorruptJsonFileError';
    this.filePath = filePath;
    this.backupPath = backupPath;
    this.reason = reason;
  }
}

function findMatchingCorruptBackup(filePath: string, srcBuf: Buffer): string | null {
  const dir = dirname(filePath);
  const prefix = `${basename(filePath)}.corrupt.`;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const candidates = entries
    .filter((name) => name.startsWith(prefix) && name.endsWith('.bak'))
    .sort()
    .reverse();
  for (const name of candidates) {
    const candidatePath = join(dir, name);
    try {
      const st = statSync(candidatePath);
      if (!st.isFile() || st.size !== srcBuf.length) continue;
      if (Buffer.compare(readFileSync(candidatePath), srcBuf) === 0) {
        return candidatePath;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function preserveCorruptJsonBackup(filePath: string, reason: string, label?: string): string | null {
  const tag = label || filePath;
  let srcBuf: Buffer;
  try {
    srcBuf = readFileSync(filePath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`[product-store-io] Failed to back up corrupt ${tag} (${reason}); leaving original intact: ${detail}`);
    return null;
  }
  const existingBackup = findMatchingCorruptBackup(filePath, srcBuf);
  if (existingBackup) {
    try { chmodSync(existingBackup, 0o600); } catch { /* ignore */ }
    console.warn(`[product-store-io] Corrupt ${tag} (${reason}) still pending recovery; existing backup at ${existingBackup}`);
    return existingBackup;
  }
  const baseBackupPath = `${filePath}.corrupt.${Date.now()}.bak`;
  const backupPath = existsSync(baseBackupPath)
    ? `${filePath}.corrupt.${Date.now()}.${randomUUID().slice(0, 8)}.bak`
    : baseBackupPath;
  try {
    writeFileSync(backupPath, srcBuf, { mode: 0o600, flag: 'wx' });
    try { chmodSync(backupPath, 0o600); } catch { /* ignore */ }
    console.warn(`[product-store-io] Preserved backup of corrupt ${tag} (${reason}) at ${backupPath}; original kept until repaired or removed`);
    return backupPath;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`[product-store-io] Failed to back up corrupt ${tag} (${reason}); leaving original intact: ${detail}`);
    return null;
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

export type StrictJsonValidator<T> = (parsed: unknown) => { ok: true; value: T } | { ok: false; reason: string };

export const validatePlainJsonObject: StrictJsonValidator<Record<string, unknown>> = (parsed) =>
  parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? { ok: true, value: parsed as Record<string, unknown> }
    : { ok: false, reason: 'expected JSON object' };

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

export function readJsonFileStrict<T>(
  filePath: string,
  validate: StrictJsonValidator<T>,
  label?: string,
): T | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
    const detail = err instanceof Error ? err.message : String(err);
    const reason = `unreadable file: ${detail}`;
    const backupPath = preserveCorruptJsonBackup(filePath, reason, label);
    throw new CorruptJsonFileError(filePath, reason, backupPath);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    const backupPath = preserveCorruptJsonBackup(filePath, 'empty file', label);
    throw new CorruptJsonFileError(filePath, 'empty file', backupPath);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const reason = `malformed JSON: ${detail}`;
    const backupPath = preserveCorruptJsonBackup(filePath, reason, label);
    throw new CorruptJsonFileError(filePath, reason, backupPath);
  }
  const checked = validate(parsed);
  if (!checked.ok) {
    const backupPath = preserveCorruptJsonBackup(filePath, checked.reason, label);
    throw new CorruptJsonFileError(filePath, checked.reason, backupPath);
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
    if (strictSessionFiles) {
      const parsed = readJsonFileStrict(
        legacyPath,
        validateJsonArray<PersistentChatSession>,
        'legacy product-sessions.json',
      );
      if (parsed) {
        hasValidLegacyArray = true;
        for (const s of parsed) {
          if (typeof s?.sessionId === 'string' && s.sessionId.trim()) byId.set(s.sessionId, s);
        }
      }
    } else {
      try {
        const raw = readFileSync(legacyPath, 'utf8').trim();
        if (!raw) {
          quarantineCorruptJsonFile(legacyPath, 'empty file', 'legacy product-sessions.json');
        } else {
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            hasValidLegacyArray = true;
            for (const s of parsed as PersistentChatSession[]) {
              if (typeof s?.sessionId === 'string' && s.sessionId.trim()) byId.set(s.sessionId, s);
            }
          } else {
            quarantineCorruptJsonFile(legacyPath, 'expected JSON array', 'legacy product-sessions.json');
          }
        }
      } catch {
        quarantineCorruptJsonFile(legacyPath, 'malformed JSON or unreadable file', 'legacy product-sessions.json');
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
        ? readJsonFileStrict(sessionPath, validateSessionJsonObject, `legacy sessions/${file}`)
        : readJsonFileSafe<PersistentChatSession>(sessionPath);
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
  private dirtyCheckpointsMeta = false;
  private dirtySettings = false;
  private dirtySkills = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private drainPromise: Promise<void> | null = null;
  private dirsEnsured = false;

  constructor(
    private readonly dataDir: string | null,
    private readonly providers: ProductStorePersistProviders,
    private readonly debounceMs = 30,
  ) {}

  markSessionDirty(sessionId: string): void {
    if (!this.dataDir) return;
    this.deletedSessionIds.delete(sessionId);
    this.dirtySessionIds.add(sessionId);
    this.schedule();
  }

  markSessionDeleted(sessionId: string): void {
    if (!this.dataDir) return;
    this.dirtySessionIds.delete(sessionId);
    this.deletedSessionIds.add(sessionId);
    this.schedule();
  }

  markCheckpointDirty(changedBlobId?: string): void {
    if (!this.dataDir) return;
    if (changedBlobId) {
      this.deletedCheckpointBlobs.delete(changedBlobId);
      this.dirtyCheckpointBlobs.add(changedBlobId);
    }
    this.dirtyCheckpointsMeta = true;
    this.schedule();
  }

  markCheckpointDeleted(checkpointId: string): void {
    if (!this.dataDir) return;
    this.dirtyCheckpointBlobs.delete(checkpointId);
    this.writtenCheckpointBlobs.delete(checkpointId);
    this.deletedCheckpointBlobs.add(checkpointId);
    this.dirtyCheckpointsMeta = true;
    this.schedule();
  }

  markSettingsDirty(): void {
    if (!this.dataDir) return;
    this.dirtySettings = true;
    this.schedule();
  }

  markSkillsDirty(): void {
    if (!this.dataDir) return;
    this.dirtySkills = true;
    this.schedule();
  }

  async flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    while (this.drainPromise !== null || this.hasPending()) {
      await this.startDrain();
    }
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

  private schedule(): void {
    if (!this.dataDir || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.startDrain().catch(() => undefined);
    }, this.debounceMs);
    this.timer.unref?.();
  }

  private startDrain(): Promise<void> {
    if (this.drainPromise === null) {
      this.drainPromise = this.drainLoop().finally(() => {
        this.drainPromise = null;
      });
    }
    return this.drainPromise;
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

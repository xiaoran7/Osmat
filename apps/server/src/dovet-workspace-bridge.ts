/**
 * Osmat Dovet Workspace Bridge (`dovet-workspace-bridge.ts`).
 * - Strictly confines Dovet workspace delivery & file pull within `realpathSync(workspaceRoot)`
 * - Prevents symlink/junction jail escapes, NTFS ADS `:`, trailing-dot/space bypasses,
 *   and `.git` / `.osmat-data` / `.ssh` / `protectedDataDir` overwrites
 * Author: Tanner
 */
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import type { DovetMessageMeta, DovetPullWorkspaceResult } from '@osmat/protocol';
import {
  DOVET_DEFAULT_ROOM,
  DOVET_MAX_FILE_BYTES,
  DovetRelayClient,
  DovetRelayError,
  checkDovetSecurityFence,
  checkDovetSidecarNoise,
  normalizeDovetRoom,
  sanitizeDovetFileName,
} from '@osmat/plugins';

import type { ArbiterWorkspaceOps } from './arbiter-workspace-ops.js';

export interface DovetWorkspaceWriteGuard {
  preflight?: (relPath: string) => Promise<void>;
  write: <T>(
    relPath: string,
    writeFn: () => Promise<{ bytes: Uint8Array; result: T }>,
    changedSummary?: string,
  ) => Promise<T>;
}

export function createArbiterDovetWriteGuard(ops: ArbiterWorkspaceOps): DovetWorkspaceWriteGuard {
  return {
    async preflight(relPath) {
      const check = await ops.checkBinaryWrite(relPath);
      if (!check.allowed) {
        throw new DovetRelayError(check.code, check.error, check.status);
      }
    },
    async write(relPath, writeFn, changedSummary) {
      const outcome = await ops.writeBinaryGuarded({ path: relPath, changedSummary, write: writeFn });
      if (!outcome.ok) {
        throw new DovetRelayError(outcome.code, outcome.error, outcome.status);
      }
      return outcome.result;
    },
  };
}

const MAX_TEXT_PREVIEW_BYTES = 32 * 1024;
const FORBIDDEN_WORKSPACE_PULL_SEGMENTS = new Set(['.git', '.osmat-data', '.ssh']);
const TEXT_PREVIEW_EXTS = new Set([
  '.txt', '.md', '.json', '.yaml', '.yml', '.toml', '.csv', '.ts', '.tsx', '.js', '.mjs',
  '.py', '.rs', '.kt', '.go', '.java', '.css', '.html', '.xml', '.sql', '.sh', '.log',
]);

function isInsideOrEqualPath(baseDir: string, targetPath: string): boolean {
  const normBase = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
  const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const rel = relative(normBase, normTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isStrictlyInsidePath(baseDir: string, targetPath: string): boolean {
  const normBase = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
  const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const rel = relative(normBase, normTarget);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function assertSafeDovetRelativeSegments(rawPath: string): void {
  if (!rawPath) return;
  if (rawPath.includes('\0')) {
    throw new DovetRelayError('DOVET_INVALID_PATH', '目标路径包含非法空字节。', 400);
  }
  const trimmed = rawPath.trim();
  const parts = trimmed.split(/[/\\]+/).filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!;
    const isWinDrive = i === 0 && /^[a-zA-Z]:$/.test(seg) && /^[a-zA-Z]:(?:[/\\]|$)/.test(trimmed);
    if (!isWinDrive && seg.includes(':')) {
      throw new DovetRelayError('DOVET_FORBIDDEN_PATH', `保存目标路径包含非法备用数据流标识符 (":"): "${seg}"。`, 403);
    }
    const canon = seg.trim().replace(/[. ]+$/, '').toLowerCase();
    if (FORBIDDEN_WORKSPACE_PULL_SEGMENTS.has(canon)) {
      throw new DovetRelayError('DOVET_FORBIDDEN_PATH', `禁止写入受保护目录 "${canon}"。`, 403);
    }
  }
}

function assertNotInProtectedDataDir(candidatePath: string, dataDir?: string | null): void {
  if (!dataDir?.trim()) return;
  const protectedAbs = resolve(dataDir.trim());
  if (isInsideOrEqualPath(protectedAbs, candidatePath)) {
    throw new DovetRelayError('DOVET_FORBIDDEN_PATH', '禁止覆盖 Osmat 受保护数据目录。', 403);
  }
  try {
    if (existsSync(protectedAbs)) {
      const protectedReal = realpathSync(protectedAbs);
      if (isInsideOrEqualPath(protectedReal, candidatePath)) {
        throw new DovetRelayError('DOVET_FORBIDDEN_PATH', '禁止覆盖 Osmat 受保护数据目录。', 403);
      }
      if (existsSync(candidatePath) && isInsideOrEqualPath(protectedReal, realpathSync(candidatePath))) {
        throw new DovetRelayError('DOVET_FORBIDDEN_PATH', '禁止覆盖 Osmat 受保护数据目录。', 403);
      }
    }
  } catch (err) {
    if (err instanceof DovetRelayError) throw err;
  }
}

function assertDestIsNotSymlinkOrDir(destAbs: string): void {
  try {
    const st = lstatSync(destAbs, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      throw new DovetRelayError('DOVET_SYMLINK_ESCAPE', '目标路径为符号链接，已拒绝覆盖写入。', 403);
    }
    if (st?.isDirectory()) {
      throw new DovetRelayError('DOVET_INVALID_DEST_PATH', '目标保存路径是目录而非文件。', 400);
    }
  } catch (err) {
    if (err instanceof DovetRelayError) throw err;
  }
}

export function resolveJailedWorkspaceFile(workspaceRoot: string, inputPath: string): { absPath: string; relPath: string } {
  const trimmed = String(inputPath ?? '').trim();
  if (!trimmed) throw new DovetRelayError('DOVET_INVALID_PATH', '请提供工作区内的文件路径。', 400);
  assertSafeDovetRelativeSegments(trimmed);
  const rootReal = existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : resolve(workspaceRoot);
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(rootReal, trimmed);
  if (!isStrictlyInsidePath(rootReal, candidate)) {
    throw new DovetRelayError('DOVET_PATH_OUTSIDE_WORKSPACE', `路径 "${trimmed}" 超出当前工作区边界，已拦截。`, 403);
  }
  const relRaw = relative(rootReal, candidate);
  if (!existsSync(candidate)) {
    throw new DovetRelayError('DOVET_FILE_NOT_FOUND', `未在工作区找到文件: ${relRaw.replaceAll('\\', '/')}`, 404);
  }
  const realTarget = realpathSync(candidate);
  if (!isStrictlyInsidePath(rootReal, realTarget)) {
    throw new DovetRelayError('DOVET_SYMLINK_ESCAPE', '符号链接指向工作区外部，已拦截。', 403);
  }
  const relReal = relative(rootReal, realTarget);
  return { absPath: realTarget, relPath: relReal.replaceAll('\\', '/') };
}

export function validateWorkspaceFileForDovet(
  workspaceRoot: string,
  filePath: string,
  allowSidecar = false,
): { absPath: string; relPath: string; fileName: string; size: number } {
  const { absPath, relPath } = resolveJailedWorkspaceFile(workspaceRoot, filePath);
  const fenceErr = checkDovetSecurityFence(absPath);
  if (fenceErr) throw new DovetRelayError('DOVET_SENSITIVE_FILE_BLOCKED', fenceErr, 403);
  const fileName = basename(absPath);
  if (!allowSidecar) {
    const noiseErr = checkDovetSidecarNoise(fileName);
    if (noiseErr) throw new DovetRelayError('DOVET_SIDECAR_BLOCKED', noiseErr, 400);
  }
  const st = statSync(absPath);
  if (!st.isFile()) throw new DovetRelayError('DOVET_NOT_A_FILE', `"${relPath}" 不是普通文件。`, 400);
  if (st.size === 0) throw new DovetRelayError('DOVET_EMPTY_FILE', `"${relPath}" 为空文件。`, 400);
  if (st.size > DOVET_MAX_FILE_BYTES) {
    throw new DovetRelayError('DOVET_FILE_TOO_LARGE', `"${fileName}" 超过 256 MB 限制，请改用 LocalSend。`, 413);
  }
  return { absPath, relPath, fileName, size: st.size };
}

export async function deliverWorkspaceFileViaDovet(params: {
  client: DovetRelayClient;
  workspaceRoot: string;
  filePath: string;
  room?: string;
  summary?: string;
  meeting?: Pick<DovetMessageMeta, 'role' | 'round' | 'replyTo'>;
  sessionId?: string;
  clientMessageId?: string;
  allowSidecar?: boolean;
  sender?: string;
  senderName?: string;
  signal?: AbortSignal;
}) {
  const { absPath, fileName } = validateWorkspaceFileForDovet(params.workspaceRoot, params.filePath, params.allowSidecar);
  const bytes = new Uint8Array(await readFile(absPath));
  const meta: DovetMessageMeta = {
    ...params.meeting,
    kind: 'delivery',
    source: 'osmat',
    workspace: basename(params.workspaceRoot) || 'workspace',
    ...(params.summary?.trim() ? { summary: params.summary.trim().slice(0, 64) } : {}),
    ...(params.sessionId?.trim() ? { sessionId: params.sessionId.trim().slice(0, 64) } : {}),
    ...(params.clientMessageId?.trim() ? { clientMessageId: params.clientMessageId.trim().slice(0, 128) } : {}),
  };
  return params.client.uploadFileBytes({
    fileName,
    bytes,
    room: params.room,
    sender: params.sender,
    senderName: params.senderName,
    meta,
    allowSidecar: params.allowSidecar,
    sourcePathForFence: absPath,
    signal: params.signal,
  });
}

export async function pullDovetFileToWorkspace(params: {
  client: DovetRelayClient;
  workspaceRoot: string;
  messageId: number;
  room?: string;
  targetPath?: string;
  dataDir?: string | null;
  writeGuard?: DovetWorkspaceWriteGuard;
}): Promise<DovetPullWorkspaceResult> {
  if (!Number.isFinite(params.messageId) || params.messageId < 0) {
    throw new DovetRelayError('DOVET_INVALID_MESSAGE_ID', '请提供有效的消息 ID。', 400);
  }
  if (params.targetPath?.trim()) {
    assertSafeDovetRelativeSegments(params.targetPath);
  }
  const room = normalizeDovetRoom(params.room, DOVET_DEFAULT_ROOM);
  const cleanId = Math.floor(params.messageId);
  const page = await params.client.listMessages({
    room,
    limit: 100,
    ...(cleanId < Number.MAX_SAFE_INTEGER ? { beforeId: cleanId + 1 } : {}),
  });
  const item = page.items.find((m) => m.id === cleanId);
  if (!item) {
    throw new DovetRelayError('DOVET_MESSAGE_NOT_FOUND', `在频道 "${room || '设备互传'}" 未找到消息 #${params.messageId}。`, 404);
  }
  if (item.type !== 'file' || !item.cache) {
    throw new DovetRelayError('DOVET_NOT_A_FILE', `消息 #${params.messageId} 不是文件类型。`, 400);
  }
  const safeName = sanitizeDovetFileName(item.name, `dovet-${item.id}.bin`);
  const rootReal = existsSync(params.workspaceRoot) ? realpathSync(params.workspaceRoot) : resolve(params.workspaceRoot);

  let destAbs: string;
  if (params.targetPath?.trim()) {
    const cleanRel = params.targetPath.trim().replace(/^[/\\]+/, '');
    if (!cleanRel || cleanRel.startsWith('\\\\')) {
      throw new DovetRelayError('DOVET_PATH_OUTSIDE_WORKSPACE', '保存目标路径超出工作区边界。', 403);
    }
    destAbs = resolve(rootReal, cleanRel);
  } else {
    destAbs = resolve(rootReal, '.dovet-inbox', safeName);
  }
  if (!isStrictlyInsidePath(rootReal, destAbs)) {
    throw new DovetRelayError('DOVET_PATH_OUTSIDE_WORKSPACE', '保存目标路径超出工作区边界。', 403);
  }
  const relDest = relative(rootReal, destAbs);
  assertSafeDovetRelativeSegments(relDest);
  assertNotInProtectedDataDir(destAbs, params.dataDir);
  assertDestIsNotSymlinkOrDir(destAbs);

  // Verify closest existing ancestor before mkdir so a pre-existing symlink/junction directory cannot create folders outside rootReal.
  let probe = dirname(destAbs);
  while (!existsSync(probe)) {
    try {
      if (lstatSync(probe, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new DovetRelayError('DOVET_SYMLINK_ESCAPE', '目标父目录包含悬空符号链接，已拦截。', 403);
      }
    } catch (err) {
      if (err instanceof DovetRelayError) throw err;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    const probeReal = realpathSync(probe);
    if (!isInsideOrEqualPath(rootReal, probeReal)) {
      throw new DovetRelayError('DOVET_SYMLINK_ESCAPE', '目标父目录符号链接指向工作区外部，已拦截。', 403);
    }
    assertSafeDovetRelativeSegments(relative(rootReal, probeReal));
    assertNotInProtectedDataDir(probeReal, params.dataDir);
  }

  const relDestPosix = relDest.replaceAll('\\', '/');
  if (params.writeGuard?.preflight) {
    await params.writeGuard.preflight(relDestPosix);
  }

  const downloaded = await params.client.downloadFileBytes(item.cache, item.name);

  const commitWrite = async (): Promise<{ bytes: Uint8Array; result: string }> => {
    await mkdir(dirname(destAbs), { recursive: true });
    const parentReal = realpathSync(dirname(destAbs));
    if (!isInsideOrEqualPath(rootReal, parentReal)) {
      throw new DovetRelayError('DOVET_SYMLINK_ESCAPE', '目标目录符号链接越界，已拒绝写入。', 403);
    }
    const relRealParent = relative(rootReal, parentReal);
    assertSafeDovetRelativeSegments(relRealParent);
    assertNotInProtectedDataDir(parentReal, params.dataDir);
    const resolvedDestReal = resolve(parentReal, basename(destAbs));
    if (!isStrictlyInsidePath(rootReal, resolvedDestReal)) {
      throw new DovetRelayError('DOVET_PATH_OUTSIDE_WORKSPACE', '保存目标路径超出工作区边界。', 403);
    }
    assertSafeDovetRelativeSegments(relative(rootReal, resolvedDestReal));
    assertNotInProtectedDataDir(resolvedDestReal, params.dataDir);
    assertDestIsNotSymlinkOrDir(destAbs);
    assertDestIsNotSymlinkOrDir(resolvedDestReal);

    const tmp = `${resolvedDestReal}.dovet.tmp-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    try {
      await writeFile(tmp, downloaded.bytes);
      assertDestIsNotSymlinkOrDir(resolvedDestReal);
      await rename(tmp, resolvedDestReal);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    return { bytes: downloaded.bytes, result: resolvedDestReal };
  };

  const resolvedDestReal = params.writeGuard
    ? await params.writeGuard.write(
        relDestPosix,
        commitWrite,
        `dovet_pull #${item.id} (${safeName}, ${downloaded.bytes.byteLength} bytes)`,
      )
    : (await commitWrite()).result;

  const ext = extname(safeName).toLowerCase();
  let textPreview: string | undefined;
  let textTruncated = false;
  if (TEXT_PREVIEW_EXTS.has(ext) || downloaded.contentType.startsWith('text/')) {
    const slice = downloaded.bytes.subarray(0, Math.min(downloaded.bytes.byteLength, MAX_TEXT_PREVIEW_BYTES));
    textPreview = new TextDecoder('utf-8', { fatal: false }).decode(slice);
    textTruncated = downloaded.bytes.byteLength > MAX_TEXT_PREVIEW_BYTES;
  }

  return {
    ok: true,
    room,
    messageId: item.id,
    fileName: safeName,
    relativePath: relative(rootReal, resolvedDestReal).replaceAll('\\', '/'),
    bytesWritten: downloaded.bytes.byteLength,
    mimeHint: downloaded.contentType,
    ...(textPreview !== undefined ? { textPreview, textTruncated } : {}),
  };
}

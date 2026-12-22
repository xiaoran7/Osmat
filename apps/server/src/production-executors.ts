/**
 * Osmat v2.0.0 Production Host Tool Executors (`production-executors.ts`).
 * - Jailed `globFiles` & `grepSearch` (`<= 512 KB` non-binary files)
 * - Persistent-CWD interactive terminal (`host-shell`, `builtin-shell`, `shizuku-shell`, `termux`)
 *   with `windowsHide: true` and `taskkill /T /F` process-tree cleanup
 * - Real ADB phone/media bridge (`createAdbPhoneHandlers`), Windows `desktopInspect`, and SSRF-safe `webFetch`
 * Author: Tanner
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import type {
  DesktopInspectAction,
  ExtendedHostToolHandlers,
  GrepSearchMatch,
  TerminalEngineKind,
  TerminalExecRequest,
  TerminalExecResult,
  WireStreamFn,
} from '@osmat/protocol';
import { globToRegExp } from '@osmat/harness';
import { streamWireModelTurn } from '@osmat/plugins';
import type { AdbCommandRunner } from './android-apk-inspector.js';
import {
  NO_ADB_TERMINAL_STDERR,
  createAdbPhoneHandlers,
  isSafeAdbShellCommand,
  resolveOnlineAdbSerial,
  runAdbCommand,
} from './adb-screen-executor.js';
import type { DesktopNativeBridge } from './desktop-bridge.js';
import { extractCodeOutlineFromText, searchWorkspaceSymbols } from './code-intel-and-edit.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import { executeSafeWebFetch, executeSafeWebSearch, stripHtmlToCleanText, validateSafePublicUrl } from './ssrf-fetch.js';
import type { NodeWorkspaceOperations } from './workspace-ops.js';

export { executeSafeWebFetch, executeSafeWebSearch, stripHtmlToCleanText, validateSafePublicUrl };

const MAX_GREP_FILE_BYTES = 512 * 1024;
const MAX_TERMINAL_OUTPUT_BYTES = 256 * 1024;
const PWD_SENTINEL = '__OSMAT_PWD_SENTINEL__=';
const BINARY_SKIP_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif',
  '.mp4', '.webm', '.mov', '.avi', '.mp3', '.wav', '.ogg', '.flac',
  '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar', '.jar', '.apk', '.aab',
  '.pdf', '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.node', '.o', '.a', '.lib',
  '.db', '.sqlite', '.sqlite3', '.db-wal', '.db-shm', '.pyc', '.class',
]);

class TerminalByteRing {
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;
  constructor(private readonly maxBytes: number) {}
  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.maxBytes) {
      this.chunks.length = 0;
      this.chunks.push(chunk.subarray(chunk.length - this.maxBytes));
      this.totalBytes = this.maxBytes;
      return;
    }
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift()!;
      this.totalBytes -= dropped.length;
    }
  }
  toUtf8(): string {
    if (this.chunks.length === 0) return '';
    const joined = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.totalBytes);
    const slice = joined.length > this.maxBytes ? joined.subarray(joined.length - this.maxBytes) : joined;
    return slice.toString('utf8');
  }
}

export function createMultiProtocolWireStreamer(override?: WireStreamFn, fetchImpl?: typeof fetch): WireStreamFn {
  if (override) return override;
  const serverFetch = createProxyAwareServerFetch(fetchImpl);
  return (req) => streamWireModelTurn({ ...req, fetchImpl: req.fetchImpl ?? serverFetch });
}

const PNG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i += 1) crc = PNG_CRC_TABLE[(crc ^ out[i]!) & 0xff]! ^ (crc >>> 8);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
  return out;
}

interface ConvertedPngCapture {
  base64: string;
  sourceWidth: number;
  sourceHeight: number;
  imageWidth: number;
  imageHeight: number;
  scaleFactor: number;
}

/** Zero-dependency 32-bit/24-bit BMP -> compact PNG converter (downscales if > 1280px wide for multimodal LLM budgets). */
function convertBmpBufferToPngInfo(bmp: Buffer): ConvertedPngCapture | null {
  if (bmp.length < 54 || bmp[0] !== 0x42 || bmp[1] !== 0x4d) return null;
  const pixelOffset = bmp.readUInt32LE(10);
  const srcW = bmp.readInt32LE(18);
  const rawH = bmp.readInt32LE(22);
  const bpp = bmp.readUInt16LE(28);
  if (srcW <= 0 || rawH === 0 || (bpp !== 32 && bpp !== 24)) return null;
  const topDown = rawH < 0;
  const srcH = Math.abs(rawH);
  const bytesPerPx = bpp / 8;
  const srcStride = (srcW * bytesPerPx + 3) & ~3;
  if (pixelOffset + srcStride * srcH > bmp.length) return null;
  const step = srcW > 1280 ? Math.ceil(srcW / 1280) : 1;
  const dstW = Math.max(1, Math.floor(srcW / step));
  const dstH = Math.max(1, Math.floor(srcH / step));
  const rawScanlines = Buffer.allocUnsafe(dstH * (1 + dstW * 3));
  for (let y = 0; y < dstH; y += 1) {
    const sy = topDown ? y * step : srcH - 1 - y * step;
    const srcRow = pixelOffset + sy * srcStride;
    const dstRow = y * (1 + dstW * 3);
    rawScanlines[dstRow] = 0; // filter None
    for (let x = 0; x < dstW; x += 1) {
      const sp = srcRow + x * step * bytesPerPx;
      const dp = dstRow + 1 + x * 3;
      rawScanlines[dp] = bmp[sp + 2]!;
      rawScanlines[dp + 1] = bmp[sp + 1]!;
      rawScanlines[dp + 2] = bmp[sp]!;
    }
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(dstW, 0);
  ihdr.writeUInt32BE(dstH, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(rawScanlines, { level: 6 })), pngChunk('IEND', Buffer.alloc(0))]);
  if (png.length > 4 * 1024 * 1024) return null;
  return {
    base64: png.toString('base64'),
    sourceWidth: srcW,
    sourceHeight: srcH,
    imageWidth: dstW,
    imageHeight: dstH,
    scaleFactor: step,
  };
}

const CAPTURE_FILE_RE = /^osmat-win-capture-\d+\.(?:bmp|png)$/i;
const FORBIDDEN_CWD_SEGMENTS = new Set(['.git', '.osmat', '.osmat-data', '.ssh']);

function pruneCapturesDir(capturesDir: string, maxKeep = 16): void {
  try {
    const items = readdirSync(capturesDir)
      .filter((f) => CAPTURE_FILE_RE.test(f))
      .map((name) => {
        const full = join(capturesDir, name);
        return { full, mtimeMs: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = maxKeep; i < items.length; i += 1) {
      try { rmSync(items[i]!.full, { force: true }); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    await new Promise<void>((done) => {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      const guard = setTimeout(() => {
        try { killer.kill(); } catch { /* ignore */ }
        done();
      }, 3_000);
      guard.unref();
      const finish = () => { clearTimeout(guard); done(); };
      killer.once('close', finish);
      killer.once('error', finish);
    });
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
}

function clampCwdToWorkspace(workspaceRoot: string, candidateDir: string): string {
  try {
    if (!existsSync(candidateDir)) return workspaceRoot;
    const real = realpathSync(candidateDir);
    const rel = relative(workspaceRoot, real);
    if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) return workspaceRoot;
    if (rel) {
      for (const seg of rel.split(/[/\\]+/)) {
        const clean = seg.trim().replace(/[. ]+$/, '').toLowerCase();
        if (FORBIDDEN_CWD_SEGMENTS.has(clean)) return workspaceRoot;
      }
    }
    return real;
  } catch {
    return workspaceRoot;
  }
}

function resolveInitialSessionCwd(
  workspaceRoot: string,
  sessionCwds: Map<string, string>,
  sessionKey: string,
  requestedCwd?: string,
): string {
  const prior = sessionCwds.get(sessionKey) ?? workspaceRoot;
  if (!requestedCwd?.trim()) return clampCwdToWorkspace(workspaceRoot, prior);
  const raw = requestedCwd.trim();
  const target = isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) ? resolve(raw) : resolve(prior, raw);
  return clampCwdToWorkspace(workspaceRoot, target);
}

export type ShellCommandGuard = (command: string) => {
  allowed: boolean;
  code?: string;
  reason?: string;
  recoveryInstruction?: string;
};

export interface InteractiveTerminalContext {
  workspace: NodeWorkspaceOperations;
  sessionCwds: Map<string, string>;
  skipAdbProbe?: boolean;
  adbBinPath?: string;
  adbRunner?: AdbCommandRunner;
  signal?: AbortSignal;
  checkShellCommand?: ShellCommandGuard;
}

export async function executeInteractiveTerminal(
  req: TerminalExecRequest & { sessionId?: string },
  ctx: InteractiveTerminalContext,
): Promise<TerminalExecResult> {
  const engine: TerminalEngineKind =
    req.engine === 'builtin-shell' || req.engine === 'shizuku-shell' || req.engine === 'termux'
      ? req.engine
      : 'host-shell';
  const sessionKey = req.sessionId?.trim() || 'default';
  const command = String(req.command ?? '');
  const activeCwd = resolveInitialSessionCwd(ctx.workspace.rootDir, ctx.sessionCwds, sessionKey, req.cwd);

  if (!command.trim()) {
    return {
      ok: false,
      engine,
      cwd: activeCwd,
      exitCode: 1,
      stdout: '',
      stderr: 'Command cannot be empty.',
      durationMs: 0,
      timedOut: false,
    };
  }

  if (ctx.checkShellCommand) {
    const gate = ctx.checkShellCommand(command);
    if (!gate.allowed) {
      const detail = gate.recoveryInstruction || gate.reason || 'Command blocked by RepoArbiter.';
      const stderr = gate.code && !detail.includes(gate.code) ? `BLOCKED (${gate.code}): ${detail}` : detail;
      return {
        ok: false,
        engine,
        cwd: activeCwd,
        exitCode: 126,
        stdout: '',
        stderr,
        durationMs: 0,
        timedOut: false,
      };
    }
  }

  const startedAt = performance.now();
  const timeoutMs = Math.max(50, Math.min(120_000, Math.floor(req.timeoutMs ?? 15_000)));

  if (engine === 'shizuku-shell' || engine === 'termux') {
    const adbOpts = { skipAdbProbe: ctx.skipAdbProbe, adbBinPath: ctx.adbBinPath, adbRunner: ctx.adbRunner };
    const serial = await resolveOnlineAdbSerial(adbOpts);
    if (!serial) {
      return {
        ok: false,
        engine,
        cwd: activeCwd,
        exitCode: 1,
        stdout: '',
        stderr: NO_ADB_TERMINAL_STDERR,
        durationMs: Math.round(performance.now() - startedAt),
        timedOut: false,
      };
    }
    const safety = isSafeAdbShellCommand(command);
    if (!safety.safe) {
      return {
        ok: false,
        engine,
        cwd: activeCwd,
        exitCode: 126,
        stdout: '',
        stderr: safety.reason ?? 'Blocked ADB command.',
        durationMs: Math.round(performance.now() - startedAt),
        timedOut: false,
      };
    }
    const adbRes = await runAdbCommand(['-s', serial, 'shell', command], adbOpts, timeoutMs);
    return {
      ok: adbRes.exitCode === 0,
      engine,
      cwd: req.cwd?.trim() || '/data/local/tmp',
      exitCode: adbRes.exitCode,
      stdout: adbRes.stdout.replace(/\r\n/g, '\n').trimEnd(),
      stderr: adbRes.stderr.replace(/\r\n/g, '\n').trimEnd(),
      durationMs: Math.round(performance.now() - startedAt),
      timedOut: false,
    };
  }

  const isWin = process.platform === 'win32';
  const wrappedScript = isWin
    ? `$global:LASTEXITCODE = 0\n${command}\n$__osmat_ec = if ($global:LASTEXITCODE -ne 0) { [int]$global:LASTEXITCODE } elseif ($?) { 0 } else { 1 }\n[Console]::Out.WriteLine("${PWD_SENTINEL}$((Get-Location).Path)")\nexit $__osmat_ec`
    : `${command}\n__osmat_ec=$?\nprintf '\\n${PWD_SENTINEL}%s\\n' "$(pwd)"\nexit $__osmat_ec`;

  const child = spawn(
    isWin ? 'powershell.exe' : '/bin/sh',
    isWin ? ['-NoProfile', '-NonInteractive', '-Command', wrappedScript] : ['-lc', wrappedScript],
    { cwd: activeCwd, windowsHide: true, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  return new Promise<TerminalExecResult>((resolveExec) => {
    const stdoutRing = new TerminalByteRing(MAX_TERMINAL_OUTPUT_BYTES);
    const stderrRing = new TerminalByteRing(MAX_TERMINAL_OUTPUT_BYTES);
    let timedOut = false;
    let settled = false;
    let killed = false;

    child.stdout?.on('data', (c: Buffer) => { stdoutRing.push(c); });
    child.stderr?.on('data', (c: Buffer) => { stderrRing.push(c); });

    const finalize = (exitCode: number, extraStderr?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);

      let cleanStdout = stdoutRing.toUtf8().replace(/\r\n/g, '\n');
      let nextCwd = activeCwd;
      const sentinelIdx = cleanStdout.lastIndexOf(PWD_SENTINEL);
      if (sentinelIdx !== -1) {
        const after = cleanStdout.slice(sentinelIdx + PWD_SENTINEL.length);
        const nl = after.indexOf('\n');
        const reportedPwd = (nl === -1 ? after : after.slice(0, nl)).trim();
        cleanStdout = cleanStdout.slice(0, sentinelIdx).replace(/\n$/, '');
        if (reportedPwd) {
          nextCwd = clampCwdToWorkspace(ctx.workspace.rootDir, reportedPwd);
        }
      }
      ctx.sessionCwds.set(sessionKey, nextCwd);

      const cleanStderr = [stderrRing.toUtf8().replace(/\r\n/g, '\n').trimEnd(), extraStderr ?? ''].filter(Boolean).join('\n');
      resolveExec({
        ok: exitCode === 0 && !timedOut && !killed,
        engine,
        cwd: nextCwd,
        exitCode,
        stdout: cleanStdout.trimEnd(),
        stderr: cleanStderr,
        durationMs: Math.round(performance.now() - startedAt),
        timedOut,
      });
    };

    const killTree = (isTimeout: boolean): void => {
      if (settled || killed) return;
      if (isTimeout) timedOut = true;
      killed = true;
      void killProcessTree(child.pid).finally(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finalize(isTimeout ? 124 : 130, isTimeout ? `Command timed out after ${timeoutMs}ms` : 'Command aborted');
      });
    };

    const onAbort = () => killTree(false);
    if (ctx.signal?.aborted) {
      killTree(false);
      return;
    }
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => killTree(true), timeoutMs);
    timer.unref();

    child.once('error', (err) => finalize(1, err.message));
    child.once('close', (code) => {
      if (!killed) finalize(code ?? 1);
    });
  });
}

export interface ServerHostToolHandlerOptions extends Partial<ExtendedHostToolHandlers> {
  workspace: NodeWorkspaceOperations;
  desktopBridge?: DesktopNativeBridge;
  sessionId?: string;
  sessionCwds?: Map<string, string>;
  skipAdbProbe?: boolean;
  adbBinPath?: string;
  adbRunner?: AdbCommandRunner;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  checkShellCommand?: ShellCommandGuard;
}

export function createDesktopHandlers(desktopBridge?: DesktopNativeBridge): ExtendedHostToolHandlers {
  return {
    async desktopInspect({ action, hwnd }: { action: DesktopInspectAction; hwnd?: string }) {
      if (!desktopBridge) {
        return { ok: false, action, driverAvailable: false, error: 'DesktopNativeBridge is not attached.' };
      }
      if (action === 'list_windows') {
        return { ...(await desktopBridge.listWindows()), action };
      }
      const hwndNum = Number(hwnd);
      if (!Number.isInteger(hwndNum) || hwndNum <= 0) {
        return { ok: false, action, error: 'Valid positive integer hwnd is required.' };
      }
      if (action === 'inspect_uia') {
        return { ...(await desktopBridge.inspectUia(hwndNum)), action };
      }
      // Store transient window screenshots outside user workspace so we never pollute or prune user `captures/` files!
      const capturesDir = join(tmpdir(), 'osmat-captures');
      mkdirSync(capturesDir, { recursive: true });
      const absBmp = join(capturesDir, `osmat-win-capture-${hwndNum}.bmp`);
      const cap = await desktopBridge.captureWindow(hwndNum, absBmp);
      let pngInfo: ConvertedPngCapture | null = null;
      let capturePath = absBmp;
      let windowRect: { left: number; top: number; right: number; bottom: number } | undefined;
      if (cap.ok && existsSync(absBmp)) {
        try {
          pngInfo = convertBmpBufferToPngInfo(readFileSync(absBmp));
          if (pngInfo) {
            const absPng = join(capturesDir, `osmat-win-capture-${hwndNum}.png`);
            writeFileSync(absPng, Buffer.from(pngInfo.base64, 'base64'));
            capturePath = absPng;
          }
        } catch { /* keep BMP fallback */ }
        try {
          const listed = await desktopBridge.listWindows();
          const matched = listed.windows?.find((w) => w.hwnd === hwndNum);
          if (matched?.rect) windowRect = matched.rect;
        } catch { /* optional coordinate metadata */ }
        pruneCapturesDir(capturesDir, 16);
      }
      const scaleFactor = pngInfo?.scaleFactor ?? 1;
      const coordinateHint = windowRect
        ? `Screen physical coordinates: x = ${windowRect.left} + imgX * ${scaleFactor}, y = ${windowRect.top} + imgY * ${scaleFactor}`
        : `Screenshot scaleFactor=${scaleFactor} (multiply image coordinates by ${scaleFactor} and add window left/top offset).`;
      return {
        ...cap,
        action,
        capturePath,
        ...(windowRect ? { windowRect } : {}),
        ...(pngInfo
          ? {
              screenshotPngBase64: pngInfo.base64,
              sourceWidth: pngInfo.sourceWidth,
              sourceHeight: pngInfo.sourceHeight,
              imageWidth: pngInfo.imageWidth,
              imageHeight: pngInfo.imageHeight,
              scaleFactor: pngInfo.scaleFactor,
              coordinateHint,
            }
          : {}),
      };
    },

    async desktopAct(params) {
      if (!desktopBridge) {
        return { ok: false, action: params.action, driverAvailable: false, error: 'DesktopNativeBridge is not attached.' };
      }
      const hwndNum = Number(params.hwnd);
      if (!Number.isSafeInteger(hwndNum) || hwndNum <= 0) {
        return { ok: false, action: params.action, error: 'Valid positive integer hwnd is required.' };
      }
      const session = await desktopBridge.desktopSession();
      if (!session.ok) return session;
      return desktopBridge.actuateWindow({ ...params, hwnd: hwndNum });
    },
  };
}

export function createServerHostToolHandlers(options: ServerHostToolHandlerOptions): ExtendedHostToolHandlers {
  const sessionCwds = options.sessionCwds ?? new Map<string, string>();
  const adbHandlers = createAdbPhoneHandlers({
    skipAdbProbe: options.skipAdbProbe,
    adbBinPath: options.adbBinPath,
    adbRunner: options.adbRunner,
  });

  return {
    async globFiles({ pattern, subPath }) {
      const relPaths = await options.workspace.listFilePaths(subPath);
      const cleanSub = subPath?.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') ?? '';
      const subPrefix = cleanSub ? `${cleanSub}/` : '';
      const re = globToRegExp(pattern || '**/*');
      const files: string[] = [];
      for (let i = 0; i < relPaths.length; i += 1) {
        const p = relPaths[i]!;
        if (re.test(p) || (subPrefix && p.startsWith(subPrefix) && re.test(p.slice(subPrefix.length)))) {
          files.push(p);
        }
      }
      return { files };
    },

    async grepSearch({ query, isRegex = false, subPath, maxResults = 50 }) {
      const cap = Math.max(1, Math.min(500, Math.floor(maxResults || 50)));
      if (!isRegex && query.indexOf('\n') !== -1) return { matches: [], truncated: false };
      const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      let matcher: RegExp;
      let preFilter: RegExp;
      try {
        matcher = isRegex ? new RegExp(query) : new RegExp(escaped, 'i');
        preFilter = isRegex ? new RegExp(query, 'm') : matcher;
      } catch {
        matcher = new RegExp(escaped, 'i');
        preFilter = matcher;
      }

      const relPaths = await options.workspace.listFilePaths(subPath);
      const matches: GrepSearchMatch[] = [];
      let truncated = false;
      const BATCH_SIZE = 32;
      // Fast raw-Buffer pre-check for plain ASCII queries (case-insensitive via checking first byte's upper/lower or exact UTF-8 for non-ASCII)
      const asciiPlainQuery = !isRegex && /^[\x20-\x7e]+$/.test(query);
      const exactNeedleBuf = asciiPlainQuery ? Buffer.from(query, 'ascii') : null;
      const lowerNeedleBuf = asciiPlainQuery ? Buffer.from(query.toLowerCase(), 'ascii') : null;
      const firstLo = lowerNeedleBuf ? lowerNeedleBuf[0]! : 0;
      const firstHi = asciiPlainQuery ? query.toUpperCase().charCodeAt(0) : 0;

      const bufferMayMatchPlainAscii = (buf: Buffer): boolean => {
        if (!exactNeedleBuf || !lowerNeedleBuf) return true;
        if (buf.indexOf(exactNeedleBuf) !== -1) return true;
        const nLen = lowerNeedleBuf.length;
        const limit = buf.length - nLen;
        for (let i = 0; i <= limit; i += 1) {
          const b0 = buf[i]!;
          if (b0 !== firstLo && b0 !== firstHi) continue;
          let matched = true;
          for (let j = 1; j < nLen; j += 1) {
            let bj = buf[i + j]!;
            if (bj >= 65 && bj <= 90) bj += 32;
            if (bj !== lowerNeedleBuf[j]!) { matched = false; break; }
          }
          if (matched) return true;
        }
        return false;
      };

      for (let base = 0; base < relPaths.length; base += BATCH_SIZE) {
        if (matches.length >= cap) {
          truncated = true;
          break;
        }
        const slice = relPaths.slice(base, Math.min(relPaths.length, base + BATCH_SIZE));
        const loaded = await Promise.all(
          slice.map(async (relPath) => {
            if (BINARY_SKIP_EXTS.has(extname(relPath).toLowerCase())) return null;
            const full = join(options.workspace.rootDir, relPath);
            try {
              const st = await stat(full);
              if (!st.isFile() || st.size === 0 || st.size > MAX_GREP_FILE_BYTES) return null;
              const buf = await readFile(full);
              if (buf.subarray(0, Math.min(8192, buf.length)).includes(0)) return null;
              if (asciiPlainQuery && !bufferMayMatchPlainAscii(buf)) return null;
              return { relPath, text: buf.toString('utf8') };
            } catch {
              return null;
            }
          }),
        );

        for (let r = 0; r < loaded.length; r += 1) {
          if (matches.length >= cap) {
            truncated = true;
            break;
          }
          const item = loaded[r];
          if (!item) continue;
          const text = item.text.indexOf('\r') === -1 ? item.text : item.text.replace(/\r\n/g, '\n');
          if (!preFilter.test(text)) continue;
          let lineNum = 1;
          let pos = 0;
          while (pos <= text.length) {
            const nl = text.indexOf('\n', pos);
            const lineText = nl === -1 ? text.slice(pos) : text.slice(pos, nl);
            if (matcher.test(lineText)) {
              matches.push({ path: item.relPath, line: lineNum, text: lineText.slice(0, 240) });
              if (matches.length >= cap) {
                truncated = true;
                break;
              }
            }
            if (nl === -1) break;
            pos = nl + 1;
            lineNum += 1;
          }
        }
      }
      return { matches, truncated };
    },

    async codeOutline({ path }) {
      const readRes = await options.workspace.readFile({
        path,
        offsetLine: 1,
        limitLines: 1_000_000,
        withHashlines: false,
        forCheckpoint: true,
      });
      if (!readRes.ok) {
        return { ok: false, path, symbols: [], error: readRes.error ?? `Failed to read "${path}".` };
      }
      const outlined = extractCodeOutlineFromText(readRes.path, readRes.content);
      return { ok: true, path: readRes.path, language: outlined.language, totalLines: outlined.totalLines, symbols: outlined.symbols };
    },

    async symbolSearch({ query, subPath, maxResults }) {
      const relPaths = await options.workspace.listFilePaths(subPath);
      const { hits, truncated } = await searchWorkspaceSymbols({
        rootDir: options.workspace.rootDir,
        relPaths,
        query,
        maxResults,
        signal: options.signal,
      });
      return { ok: true, query, hits, truncated };
    },

    async execTermux(req) {
      return executeInteractiveTerminal(
        { ...req, sessionId: options.sessionId },
        {
          workspace: options.workspace,
          sessionCwds,
          skipAdbProbe: options.skipAdbProbe,
          adbBinPath: options.adbBinPath,
          adbRunner: options.adbRunner,
          signal: options.signal,
          checkShellCommand: options.checkShellCommand,
        },
      );
    },

    phoneScreenLaunch: options.phoneScreenLaunch ?? adbHandlers.phoneScreenLaunch,
    phoneScreenObserve: options.phoneScreenObserve ?? adbHandlers.phoneScreenObserve,
    phoneScreenAct: options.phoneScreenAct ?? adbHandlers.phoneScreenAct,
    androidMediaControl: options.androidMediaControl ?? adbHandlers.androidMediaControl,

    ...createDesktopHandlers(options.desktopBridge),

    async webFetch({ url, maxChars }) {
      return executeSafeWebFetch({
        url,
        maxChars,
        signal: options.signal,
        fetchImpl: options.fetchImpl,
      });
    },

    async webSearch({ query, maxResults }) {
      return executeSafeWebSearch({
        query,
        maxResults,
        signal: options.signal,
        fetchImpl: options.fetchImpl,
      });
    },

    onTodoUpdate: options.onTodoUpdate,
    onCheckpointCreated: options.onCheckpointCreated,
    onMemoryMutated: options.onMemoryMutated,
    onSkillMutated: options.onSkillMutated,
    drainSteerMessages: options.drainSteerMessages,
  };
}

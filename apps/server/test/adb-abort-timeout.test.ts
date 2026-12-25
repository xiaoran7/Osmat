import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  execAdbFile,
  listConnectedAdbDevicesFast,
  redactAdbSerial,
  type AdbCommandRunner,
  type AdbExecInvocation,
} from '../src/android-apk-inspector.js';
import { createLocalPhoneExecutorAdapter } from '../src/cross-device-local-phone-adapter.js';
import {
  createAdbPhoneHandlers,
  resolveOnlineAdbSerial,
  runAdbCommand,
} from '../src/adb-screen-executor.js';
import {
  createServerHostToolHandlers,
  executeInteractiveTerminal,
} from '../src/production-executors.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'osmat-adb-abort-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/**
 * Creates an `adbRunner` backed by real `execAdbFile` invoking `process.execPath` directly.
 * Avoids `.cmd` wrappers on Windows (Node >= 20.12.2 / 24 throws synchronous `EINVAL` without
 * `shell: true`, and `shell: true` risks orphan child `node.exe` processes on abort).
 */
function createNodeAdbRunner(dir: string, scriptBody: string): AdbCommandRunner {
  const jsPath = join(dir, 'fake-adb.mjs');
  writeFileSync(jsPath, scriptBody, 'utf8');
  return (inv) =>
    execAdbFile(
      { ...inv, command: process.execPath, args: [jsPath, ...inv.args] },
      1024 * 1024,
    );
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('ADB AbortSignal propagation and timeout classification', () => {
  it('short-circuits pre-aborted termux and shizuku-shell requests with exitCode 130 and zero ADB calls', async () => {
    const dir = makeTmpDir();
    const ws = new NodeWorkspaceOperations(dir);
    let calls = 0;
    const adbRunner = async (_inv: AdbExecInvocation) => {
      calls += 1;
      return { stdout: 'List of devices attached\nSERIAL-1\tdevice\n', stderr: '', exitCode: 0 };
    };

    for (const engine of ['termux', 'shizuku-shell'] as const) {
      const ac = new AbortController();
      ac.abort();
      const res = await executeInteractiveTerminal(
        { command: 'echo hello', engine },
        { workspace: ws, sessionCwds: new Map(), adbRunner, signal: ac.signal },
      );
      expect(res).toEqual({
        ok: false,
        engine,
        cwd: ws.rootDir,
        exitCode: 130,
        stdout: '',
        stderr: 'Command aborted',
        durationMs: 0,
        timedOut: false,
      });
    }
    expect(calls).toBe(0);
  });

  it('aborts in-flight real execFile during resolveOnlineAdbSerial and runAdbCommand promptly with exitCode 130', async () => {
    const dir = makeTmpDir();
    const ws = new NodeWorkspaceOperations(dir);

    // Case 1: slow `adb devices` aborted mid-flight
    const slowDevicesDir = join(dir, 'slow-devices');
    mkdirSync(slowDevicesDir, { recursive: true });
    const slowDevicesRunner = createNodeAdbRunner(
      slowDevicesDir,
      `setTimeout(() => { console.log('List of devices attached\\nEMU-1\\tdevice'); }, 10_000);\n`,
    );
    const ac1 = new AbortController();
    setTimeout(() => ac1.abort(), 120);
    const t0 = performance.now();
    const res1 = await executeInteractiveTerminal(
      { command: 'echo hi', engine: 'termux', timeoutMs: 5_000 },
      { workspace: ws, sessionCwds: new Map(), adbRunner: slowDevicesRunner, signal: ac1.signal },
    );
    expect(performance.now() - t0).toBeLessThan(3_000);
    expect(res1.ok).toBe(false);
    expect(res1.exitCode).toBe(130);
    expect(res1.timedOut).toBe(false);
    expect(res1.stderr).toContain('Command aborted');

    // Case 2: fast `adb devices`, slow `adb shell` aborted mid-flight
    const slowShellDir = join(dir, 'slow-shell');
    mkdirSync(slowShellDir, { recursive: true });
    const slowShellRunner = createNodeAdbRunner(
      slowShellDir,
      `const args = process.argv.slice(2);
if (args[0] === 'devices') {
  console.log('List of devices attached\\nEMU-2\\tdevice');
  process.exit(0);
}
setTimeout(() => { console.log('too late'); }, 10_000);
`,
    );
    const ac2 = new AbortController();
    setTimeout(() => ac2.abort(), 150);
    const t1 = performance.now();
    const res2 = await executeInteractiveTerminal(
      { command: 'sleep 10', engine: 'shizuku-shell', timeoutMs: 5_000 },
      { workspace: ws, sessionCwds: new Map(), adbRunner: slowShellRunner, signal: ac2.signal },
    );
    expect(performance.now() - t1).toBeLessThan(3_000);
    expect(res2.ok).toBe(false);
    expect(res2.exitCode).toBe(130);
    expect(res2.timedOut).toBe(false);
    expect(res2.stderr).toContain('Command aborted');
  });

  it('reports timedOut: true and exitCode: 124 when termux or shizuku-shell exceeds timeoutMs', async () => {
    const dir = makeTmpDir();
    const ws = new NodeWorkspaceOperations(dir);
    const slowRunner = createNodeAdbRunner(
      dir,
      `const args = process.argv.slice(2);
if (args[0] === 'devices') {
  console.log('List of devices attached\\nEMU-TIMEOUT\\tdevice');
  process.exit(0);
}
setTimeout(() => { console.log('never'); }, 10_000);
`,
    );

    for (const engine of ['termux', 'shizuku-shell'] as const) {
      const res = await executeInteractiveTerminal(
        { command: 'sleep 10', engine, timeoutMs: 200 },
        { workspace: ws, sessionCwds: new Map(), adbRunner: slowRunner },
      );
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(124);
      expect(res.timedOut).toBe(true);
      expect(res.stderr).toContain('Command timed out after 200ms');
    }
  });

  it('halts multi-step phoneScreenAct mid-sequence on abort and forwards options.signal from createServerHostToolHandlers', async () => {
    const dir = makeTmpDir();
    const ws = new NodeWorkspaceOperations(dir);

    // Mid-sequence abort in phoneScreenAct
    const midAbort = new AbortController();
    const invokedShellArgs: string[][] = [];
    const adbRunner = async (inv: AdbExecInvocation) => {
      if (inv.args[0] === 'devices') {
        return { stdout: 'List of devices attached\nPHONE-1\tdevice\n', stderr: '', exitCode: 0 };
      }
      invokedShellArgs.push(inv.args);
      if (invokedShellArgs.length === 1) {
        midAbort.abort();
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    const handlers = createAdbPhoneHandlers({ adbRunner, signal: midAbort.signal });
    const actRes = await handlers.phoneScreenAct({
      actions: ['tap 100 200', 'tap 300 400', 'key back'],
    });
    expect(actRes.ok).toBe(false);
    expect(actRes.code).toBe('ABORTED');
    expect(actRes.executedActions).toEqual(['tap 100 200']);
    expect(invokedShellArgs).toHaveLength(1);

    // Pre-aborted createServerHostToolHandlers forwards signal to all 4 ADB phone tools with zero ADB calls
    const preAbort = new AbortController();
    preAbort.abort();
    let preAbortCalls = 0;
    const hostHandlers = createServerHostToolHandlers({
      workspace: ws,
      signal: preAbort.signal,
      adbRunner: async () => {
        preAbortCalls += 1;
        return { stdout: 'List of devices attached\nPHONE-1\tdevice\n', stderr: '', exitCode: 0 };
      },
    });
    const launchRes = await hostHandlers.phoneScreenLaunch!({ packageName: 'com.example.app' });
    const observeRes = await hostHandlers.phoneScreenObserve!({});
    const actPreRes = await hostHandlers.phoneScreenAct!({ actions: ['tap 10 20'] });
    const mediaRes = await hostHandlers.androidMediaControl!({ action: 'status' });

    expect(launchRes.ok).toBe(false);
    expect(launchRes.code).toBe('ABORTED');
    expect(observeRes.ok).toBe(false);
    expect(observeRes.code).toBe('ABORTED');
    expect(actPreRes.ok).toBe(false);
    expect(actPreRes.code).toBe('ABORTED');
    expect(actPreRes.executedActions).toEqual([]);
    expect(mediaRes.ok).toBe(false);
    expect(mediaRes.code).toBe('ABORTED');
    expect(preAbortCalls).toBe(0);
  });

  it('does not poison fastAdbDevicesCache when listConnectedAdbDevicesFast is aborted', async () => {
    const dir = makeTmpDir();
    const markerFile = join(dir, 'called-once.txt');
    const scriptBody = `import { existsSync, writeFileSync } from 'node:fs';
const marker = ${JSON.stringify(markerFile)};
if (!existsSync(marker)) {
  writeFileSync(marker, '1');
  setTimeout(() => { console.log('List of devices attached\\nLATE\\tdevice'); }, 10_000);
} else {
  console.log('List of devices attached\\nFRESH-SERIAL\\tdevice');
  process.exit(0);
}
`;

    const waitForFile = async (filePath: string, timeoutMs = 2_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!existsSync(filePath) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    // Cross-platform real `execFile` path via `process.execPath` (no `.cmd` wrapper on Windows)
    const runner = createNodeAdbRunner(dir, scriptBody);
    const preAc = new AbortController();
    preAc.abort();
    expect(await listConnectedAdbDevicesFast({ adbRunner: runner, signal: preAc.signal })).toEqual([]);
    expect(existsSync(markerFile)).toBe(false);

    const midAc = new AbortController();
    const midPromise = listConnectedAdbDevicesFast({ adbRunner: runner, signal: midAc.signal });
    await waitForFile(markerFile);
    midAc.abort();
    expect(await midPromise).toEqual([]);

    const fresh = await listConnectedAdbDevicesFast({ adbRunner: runner });
    expect(fresh).toEqual([{ serial: 'FRESH-SERIAL', state: 'device' }]);

    // On POSIX, also verify the host `adbBinPath` path does not write aborted results into `fastAdbDevicesCache`
    if (process.platform !== 'win32') {
      const cacheDir = join(dir, 'posix-cache');
      mkdirSync(cacheDir, { recursive: true });
      const cacheMarker = join(cacheDir, 'called-once.txt');
      const jsPath = join(cacheDir, 'fake-adb.mjs');
      writeFileSync(
        jsPath,
        scriptBody.replace(JSON.stringify(markerFile), JSON.stringify(cacheMarker)),
        'utf8',
      );
      const shPath = join(cacheDir, 'fake-adb.sh');
      writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
      chmodSync(shPath, 0o755);

      const preCacheAc = new AbortController();
      preCacheAc.abort();
      expect(await listConnectedAdbDevicesFast({ adbBinPath: shPath, signal: preCacheAc.signal })).toEqual([]);
      expect(existsSync(cacheMarker)).toBe(false);

      const midCacheAc = new AbortController();
      const midCachePromise = listConnectedAdbDevicesFast({ adbBinPath: shPath, signal: midCacheAc.signal });
      await waitForFile(cacheMarker);
      midCacheAc.abort();
      expect(await midCachePromise).toEqual([]);

      const freshCached = await listConnectedAdbDevicesFast({ adbBinPath: shPath });
      expect(freshCached).toEqual([{ serial: 'FRESH-SERIAL', state: 'device' }]);
    }
  });

  it('converts synchronous execFile spawn errors into structured AdbExecResult instead of rejecting', async () => {
    const invalidArgRes = await execAdbFile(
      { command: process.execPath, args: ['invalid\0arg'], windowsHide: true, timeoutMs: 2_000 },
      1024 * 1024,
    );
    expect(invalidArgRes.stdout).toBe('');
    expect(invalidArgRes.exitCode).toBe(1);
    expect(invalidArgRes.timedOut).toBe(false);
    expect(invalidArgRes.aborted).toBe(false);
    expect(invalidArgRes.stderr.length).toBeGreaterThan(0);

    if (process.platform === 'win32') {
      const dir = makeTmpDir();
      const cmdPath = join(dir, 'fake.cmd');
      writeFileSync(cmdPath, '@echo off\r\necho hi\r\n', 'utf8');
      const cmdRes = await execAdbFile(
        { command: cmdPath, args: [], windowsHide: true, timeoutMs: 2_000 },
        1024 * 1024,
      );
      expect(cmdRes.stdout).toBe('');
      expect(cmdRes.exitCode).toBe(1);
      expect(cmdRes.timedOut).toBe(false);
      expect(cmdRes.aborted).toBe(false);
      expect(cmdRes.stderr.length).toBeGreaterThan(0);
    }
  });

  it('preserves backward compatibility with custom adbRunner returning { stdout, stderr, exitCode }', async () => {
    const dir = makeTmpDir();
    const ws = new NodeWorkspaceOperations(dir);
    const seenSignals: Array<AbortSignal | undefined> = [];
    const ac = new AbortController();

    const legacyRunner = async (inv: AdbExecInvocation) => {
      seenSignals.push(inv.signal);
      if (inv.args[0] === 'devices') {
        return { stdout: 'List of devices attached\nLEGACY-1\tdevice\n', stderr: '', exitCode: 0 };
      }
      return { stdout: 'legacy-ok\n', stderr: '', exitCode: 0 };
    };

    const res = await executeInteractiveTerminal(
      { command: 'echo legacy-ok', engine: 'termux' },
      { workspace: ws, sessionCwds: new Map(), adbRunner: legacyRunner, signal: ac.signal },
    );
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('legacy-ok');
    expect(res.timedOut).toBe(false);
    expect(seenSignals).toEqual([ac.signal, ac.signal]);

    // Direct runAdbCommand / resolveOnlineAdbSerial pre-abort check
    ac.abort();
    expect(await resolveOnlineAdbSerial({ adbRunner: legacyRunner, signal: ac.signal })).toBeNull();
    const directRes = await runAdbCommand(['devices'], { adbRunner: legacyRunner, signal: ac.signal });
    expect(directRes).toMatchObject({ exitCode: 130, aborted: true, timedOut: false, stderr: 'Command aborted' });
  });

  it('does not cache empty device lists when adb devices exits non-zero', async () => {
    if (process.platform === 'win32') return;
    const dir = makeTmpDir('osmat-adb-nonzero-');
    const markerFile = join(dir, 'failed-once.txt');
    const jsPath = join(dir, 'fake-adb-nonzero.mjs');
    writeFileSync(
      jsPath,
      `import { existsSync, writeFileSync } from 'node:fs';
const marker = ${JSON.stringify(markerFile)};
if (!existsSync(marker)) {
  writeFileSync(marker, '1');
  console.error('adb server offline');
  process.exit(1);
}
console.log('List of devices attached\\nRECOVERED-SERIAL\\tdevice');
process.exit(0);
`,
      'utf8',
    );
    const shPath = join(dir, 'fake-adb-nonzero.sh');
    writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
    chmodSync(shPath, 0o755);

    const first = await listConnectedAdbDevicesFast({ adbBinPath: shPath });
    expect(first).toEqual([]);

    const second = await listConnectedAdbDevicesFast({ adbBinPath: shPath });
    expect(second).toEqual([{ serial: 'RECOVERED-SERIAL', state: 'device' }]);
  });

  it('redacts raw USB serial in statusBanner and media detail and forwards per-request AbortSignal from LocalPhoneExecutorAdapter', async () => {
    const rawSerial = 'RAW_USB_SERIAL_987654';
    const expectedRedacted = redactAdbSerial(rawSerial);
    const seenSignals: Array<AbortSignal | undefined> = [];

    const adbRunner: AdbCommandRunner = async (inv) => {
      seenSignals.push(inv.signal);
      const joined = inv.args.join(' ');
      if (joined === 'devices') {
        return { exitCode: 0, stdout: `List of devices attached\n${rawSerial}\tdevice\n`, stderr: '' };
      }
      if (joined.includes('uiautomator dump')) {
        return {
          exitCode: 0,
          stdout: '<hierarchy><node text="Home" class="android.widget.Button" package="com.demo" clickable="true" enabled="true" bounds="[0,0][100,100]" /></hierarchy>',
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'state=PlaybackState {state=3}', stderr: '' };
    };

    const adapter = createLocalPhoneExecutorAdapter({ adbRunner });
    const liveAc = new AbortController();
    expect(await adapter.isAvailable({ signal: liveAc.signal })).toBe(true);

    const obs = await adapter.invoke('observe', {}, { signal: liveAc.signal });
    expect(obs.ok).toBe(true);
    const obsData = obs.data as { statusBanner?: string };
    expect(obsData.statusBanner).toContain(expectedRedacted);
    expect(obsData.statusBanner).not.toContain(rawSerial);

    const media = await adapter.invoke('media', { mediaAction: 'status' }, { signal: liveAc.signal });
    expect(media.ok).toBe(true);
    const mediaData = media.data as { detail?: string };
    expect(mediaData.detail).toContain(expectedRedacted);
    expect(mediaData.detail).not.toContain(rawSerial);
    expect(seenSignals.every((s) => s === liveAc.signal)).toBe(true);

    // Pre-aborted call executes zero additional ADB commands
    const callsBeforeAbort = seenSignals.length;
    const abortedAc = new AbortController();
    abortedAc.abort();
    expect(await adapter.isAvailable({ signal: abortedAc.signal })).toBe(false);
    const abortedInvoke = await adapter.invoke('observe', {}, { signal: abortedAc.signal });
    expect(abortedInvoke).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    expect(seenSignals).toHaveLength(callsBeforeAbort);
  });
});

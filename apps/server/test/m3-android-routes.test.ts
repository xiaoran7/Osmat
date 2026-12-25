/**
 * Osmat v0.6.0 (Milestone M3) Android APK Byte Inspector & ADB Coexistence Route Tests:
 * - Pure-Node ZIP EOCD (`0x06054b50`) + Central Directory (`0x02014b50`) byte inspection across v2/v3 signing blocks
 * - Clean `<= 6 MB` dual-ABI (`arm64-v8a` + `x86_64`) verification vs bloated `libpython3.11.so` Chaquopy negative fixture
 * - Read-only `probeConnectedAdbDevices` coexistence check (`windowsHide: true`, `timeout: 2500`, zero installs)
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { AndroidEdgeBuildReport } from '@osmat/protocol';
import {
  PURIFIED_ANDROID_EDGE_MODULES, createAdbPhoneHandlers, createOsmatServer, inspectApkZipFile,
  parseUiAutomatorXml, probeConnectedAdbDevices, type AdbExecInvocation, type OsmatServerHandle,
} from '../src/index.js';
import { isSafeAdbShellCommand } from '../src/adb-screen-executor.js';
import {
  inspectAndroidEdgeBuild, inspectApkZipFileAsync, listConnectedAdbDevicesFast, redactAdbSerial,
} from '../src/android-apk-inspector.js';

interface SyntheticZipEntry { name: string; data: Buffer | string; storeOnly?: boolean }

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ buf[i]!) & 0xff]!;
  return (crc ^ 0xffffffff) >>> 0;
}

function buildSyntheticApkZip(
  entries: SyntheticZipEntry[],
  opts: { signingBlockBytes?: number; comment?: string } = {},
): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let localOffset = 0;

  for (const item of entries) {
    const raw = typeof item.data === 'string' ? Buffer.from(item.data, 'utf8') : item.data;
    const compressed = item.storeOnly ? raw : deflateRawSync(raw);
    const method = item.storeOnly ? 0 : 8;
    const checksum = crc32(raw);
    const nameBuf = Buffer.from(item.name, 'utf8');

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt32LE(checksum, 14);
    localHdr.writeUInt32LE(compressed.length, 18);
    localHdr.writeUInt32LE(raw.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(localHdr, nameBuf, compressed);

    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(method, 10);
    cdHdr.writeUInt32LE(checksum, 16);
    cdHdr.writeUInt32LE(compressed.length, 20);
    cdHdr.writeUInt32LE(raw.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt32LE(localOffset, 42);
    cdChunks.push(cdHdr, nameBuf);

    localOffset += localHdr.length + nameBuf.length + compressed.length;
  }

  if (opts.signingBlockBytes && opts.signingBlockBytes > 0) {
    const sigBlock = Buffer.alloc(opts.signingBlockBytes, 0x42);
    localChunks.push(sigBlock);
    localOffset += sigBlock.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const commentBuf = Buffer.from(opts.comment ?? '', 'utf8');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(commentBuf.length, 20);
  return Buffer.concat([...localChunks, cdBuf, eocd, commentBuf]);
}

describe('@osmat/server v0.6.0 M3 Android APK byte inspector & coexistence route', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('inspects valid APK Central Directory entries accurately across APK Signature v2 blocks', async () => {
    const dir = await makeTempDir('osmat-m3-clean-zip-');
    const dex1 = 'dex\n039\0' + 'OsmatKeepAliveService;GatewayStreamHub;'.repeat(24);
    const dex2 = 'dex\n039\0' + 'ShizukuVirtualDisplay;BiometricGuard;'.repeat(16);
    const apkBuf = buildSyntheticApkZip(
      [
        { name: 'AndroidManifest.xml', data: '<manifest package="dev.tanner.osmat"/>' },
        { name: 'classes.dex', data: dex1 },
        { name: 'classes2.dex', data: dex2 },
        { name: 'assets/web/', data: '', storeOnly: true },
        { name: 'assets/web/index.html', data: '<!doctype html><title>Osmat</title>' },
        { name: 'assets/web/assets/index.js', data: 'console.log("osmat-web");' },
        { name: 'lib/arm64-v8a/libosmat_bridge.so', data: '\x7fELF-arm64-stub' },
      ],
      { signingBlockBytes: 256, comment: 'APK Sig Block 42' },
    );

    const apkPath = join(dir, 'osmat-arm64-v8a-release.apk');
    await writeFile(apkPath, apkBuf);

    const breakdown = inspectApkZipFile(apkPath, 'arm64-v8a');
    const expectedDexBytes = deflateRawSync(Buffer.from(dex1)).length + deflateRawSync(Buffer.from(dex2)).length;
    expect(breakdown.variant).toBe('arm64-v8a');
    expect(breakdown.fileName).toBe('osmat-arm64-v8a-release.apk');
    expect(breakdown.sizeBytes).toBe(apkBuf.length);
    expect(breakdown.sizeMb).toBeGreaterThan(0);
    expect(breakdown.sizeMb).toBeLessThan(6);
    expect(breakdown.sha256).toBe(createHash('sha256').update(apkBuf).digest('hex'));
    expect(breakdown.dexCount).toBe(2);
    expect(breakdown.dexCompressedBytes).toBe(expectedDexBytes);
    expect(breakdown.webAssetCount).toBe(2);
    expect(breakdown.nativeSoEntries).toEqual(['lib/arm64-v8a/libosmat_bridge.so']);
    expect(breakdown.hasChaquopyPayload).toBe(false);
  });

  it('serves GET /v1/mobile/apk-status for clean <= 6 MB dual-ABI builds and empty unbuilt directories', async () => {
    const emptyDir = await makeTempDir('osmat-m3-empty-');
    const wsDir = await makeTempDir('osmat-m3-ws-');
    const unbuiltSrv = createOsmatServer({ port: 0, workspaceDir: wsDir, apkSearchDir: emptyDir, skipAdbProbe: true });
    activeServers.push(unbuiltSrv);
    const unbuiltStarted = await unbuiltSrv.start(0, '127.0.0.1');

    const unbuiltRes = await fetch(`${unbuiltStarted.url}/v1/mobile/apk-status`);
    expect(unbuiltRes.status).toBe(200);
    const unbuiltBody = (await unbuiltRes.json()) as AndroidEdgeBuildReport & { report: AndroidEdgeBuildReport };
    expect(unbuiltBody).toMatchObject({
      ok: true, built: false, under6MbBudget: false, zeroChaquopyVerified: false, connectedDevices: [],
    });
    expect(unbuiltBody.sampledAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(unbuiltBody.report.sampledAt).toBe(unbuiltBody.sampledAt);

    const buildDir = await makeTempDir('osmat-m3-dual-abi-');
    const arm64Out = join(buildDir, 'arm64/release');
    const x64Out = join(buildDir, 'x86_64/release');
    mkdirSync(arm64Out, { recursive: true });
    mkdirSync(x64Out, { recursive: true });

    const cleanEntries: SyntheticZipEntry[] = [
      { name: 'classes.dex', data: 'dex\n039\0OsmatKeepAliveService' },
      { name: 'assets/web/index.html', data: '<!doctype html><html><body>Osmat</body></html>' },
      { name: 'assets/web/app.css', data: ':root { color-scheme: light dark; }' },
      { name: 'assets/termux/bootstrap-aarch64.zip', data: 'PK-embedded-termux-bootstrap', storeOnly: true },
    ];
    await writeFile(join(arm64Out, 'app-arm64-release.apk'), buildSyntheticApkZip(cleanEntries));
    await writeFile(join(x64Out, 'app-x86_64-release.apk'), buildSyntheticApkZip(cleanEntries));

    const srv = createOsmatServer({ port: 0, workspaceDir: wsDir, apkSearchDir: buildDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const res = await fetch(`${url}/v1/mobile/apk-status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as AndroidEdgeBuildReport & { report: AndroidEdgeBuildReport };
    expect(body).toMatchObject({
      ok: true, applicationId: 'dev.tanner.osmat', coexistsWithPackage: 'dev.tanner.hermesmobile',
      built: true, budgetLimitMb: null, legacyHermesApkMb: 38.03,
      under6MbBudget: true, zeroChaquopyVerified: true, embeddedTermuxBundled: true,
    });
    expect(body.versionCode).toBeGreaterThan(0);
    expect(body.versionName).toMatch(/^\d+\.\d+\.\d+/);
    expect(body.purifiedModules).toEqual([...PURIFIED_ANDROID_EDGE_MODULES]);
    expect(body.purifiedModules).toHaveLength(11);
    expect(body.arm64Apk?.dexCount).toBe(1);
    expect(body.arm64Apk?.webAssetCount).toBe(2);
    expect(body.arm64Apk?.hasEmbeddedTermuxBootstrap).toBe(true);
    expect(body.x86_64Apk?.variant).toBe('x86_64');
    expect(body.report.embeddedTermuxBundled).toBe(true);
    expect(body.sampledAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(body.report.sampledAt).toBe(body.sampledAt);
  });

  it('flags bloated > 6 MB Chaquopy libpython3.11.so negative fixtures via inspectApkZipFile and HTTP route', async () => {
    const bloatedDir = await makeTempDir('osmat-m3-bloated-');
    const bloatedPythonSo = Buffer.alloc(6 * 1024 * 1024 + 16_384, 0x7f);
    const bloatedApk = buildSyntheticApkZip([
      { name: 'classes.dex', data: 'dex\n039\0LegacyBloat' },
      { name: 'assets/web/index.html', data: '<html></html>' },
      { name: 'lib/arm64-v8a/libpython3.11.so', data: bloatedPythonSo, storeOnly: true },
      { name: 'assets/chaquopy/bootstrap.pyc', data: 'pyc-bytecode', storeOnly: true },
    ]);
    const bloatedPath = join(bloatedDir, 'osmat-arm64-bloated.apk');
    await writeFile(bloatedPath, bloatedApk);

    const direct = inspectApkZipFile(bloatedPath, 'arm64-v8a');
    expect(direct.hasChaquopyPayload).toBe(true);
    expect(direct.nativeSoEntries).toContain('lib/arm64-v8a/libpython3.11.so');
    expect(direct.sizeMb).toBeGreaterThan(6);

    const wsDir = await makeTempDir('osmat-m3-bloated-ws-');
    const srv = createOsmatServer({ port: 0, workspaceDir: wsDir, apkSearchDir: bloatedDir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const res = await fetch(`${url}/v1/mobile/apk-status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as AndroidEdgeBuildReport;
    expect(body).toMatchObject({ ok: true, built: true, under6MbBudget: false, zeroChaquopyVerified: false });
    expect(body.arm64Apk?.hasChaquopyPayload).toBe(true);
  });

  it('probes connected adb devices strictly read-only, redacts serials to usb-<8hex>, keeps listConnectedAdbDevicesFast raw, and emits sampledAt', async () => {
    const recorded: AdbExecInvocation[] = [];
    const runner = async (inv: AdbExecInvocation) => {
      recorded.push(inv);
      const key = inv.args.join(' ');
      if (key === 'devices') {
        const stdout = [
          'List of devices attached',
          '* daemon started',
          'V2405A_SERIAL\tdevice',
          'UNAUTH_RAW_999\tunauthorized',
          'emulator-5554\toffline',
          '',
        ].join('\n');
        return { exitCode: 0, stderr: '', stdout };
      }
      if (key === '-s V2405A_SERIAL shell getprop ro.product.model') return { exitCode: 0, stderr: '', stdout: 'V2405A\r\n' };
      if (key === '-s V2405A_SERIAL shell getprop ro.build.version.release') return { exitCode: 0, stderr: '', stdout: '17\r\n' };
      if (key === '-s V2405A_SERIAL shell pm list packages dev.tanner') {
        return { exitCode: 0, stderr: '', stdout: 'package:dev.tanner.hermesmobile\npackage:dev.tanner.osmat\n' };
      }
      return { exitCode: 1, stderr: 'unexpected command', stdout: '' };
    };

    const devices = await probeConnectedAdbDevices({ adbBinPath: 'adb', adbRunner: runner });

    expect(devices).toEqual([
      {
        serial: redactAdbSerial('V2405A_SERIAL'),
        state: 'device',
        model: 'V2405A',
        androidRelease: '17',
        hermesMobileInstalled: true,
        osmatInstalled: true,
      },
      { serial: redactAdbSerial('UNAUTH_RAW_999'), state: 'unauthorized' },
      { serial: redactAdbSerial('emulator-5554'), state: 'offline' },
    ]);
    for (const dev of devices) {
      expect(dev.serial).toMatch(/^usb-[0-9a-f]{8}$/);
    }
    const serialized = JSON.stringify(devices);
    expect(serialized).not.toContain('V2405A_SERIAL');
    expect(serialized).not.toContain('UNAUTH_RAW_999');
    expect(serialized).not.toContain('emulator-5554');

    expect(recorded).toHaveLength(4);
    expect(recorded.every((r) => r.windowsHide === true && r.timeoutMs === 2500)).toBe(true);
    expect(recorded.some((r) => r.args.includes('install') || r.args.includes('uninstall'))).toBe(false);

    // Internal fast listing MUST preserve raw serials for adb-screen-executor.ts
    const fastDevices = await listConnectedAdbDevicesFast({ adbBinPath: 'adb', adbRunner: runner });
    expect(fastDevices).toEqual([
      { serial: 'V2405A_SERIAL', state: 'device' },
      { serial: 'UNAUTH_RAW_999', state: 'unauthorized' },
      { serial: 'emulator-5554', state: 'offline' },
    ]);

    // inspectAndroidEdgeBuild emits ISO 8601 sampledAt and redacted device serials
    const emptyDir = await makeTempDir('osmat-m3-sampled-');
    const report = await inspectAndroidEdgeBuild({ apkSearchDir: emptyDir, adbBinPath: 'adb', adbRunner: runner });
    expect(report.sampledAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const reportJson = JSON.stringify(report);
    expect(reportJson).not.toContain('V2405A_SERIAL');
    expect(reportJson).not.toContain('UNAUTH_RAW_999');
    expect(reportJson).not.toContain('emulator-5554');
  });

  it('enforces ADB shell command allowlist, strips type-action control chars, cleans uiautomator dump, and decodes UI XML entities', async () => {
    for (const badAdb of [
      'id; whoami',
      'id\nreboot',
      'echo $(id)',
      'echo `id`',
      'sh -c id',
      'su -c id',
      'toybox rm -rf /sdcard/DCIM',
      'busybox sh -c id',
      'env rm /sdcard/a',
      'nice -n 10 sh',
      'nohup sh',
      'find /sdcard -delete',
      'find /sdcard -name "*.jpg" -exec rm {} +',
    ]) {
      expect(isSafeAdbShellCommand(badAdb).safe).toBe(false);
    }
    expect(isSafeAdbShellCommand('getprop ro.build.version.release').safe).toBe(true);
    expect(isSafeAdbShellCommand('find /data/local/tmp -maxdepth 1').safe).toBe(true);

    const recordedArgs: string[][] = [];
    const adbHandlers = createAdbPhoneHandlers({
      adbBinPath: 'adb',
      adbRunner: async (inv) => {
        recordedArgs.push(inv.args);
        const joined = inv.args.join(' ');
        if (joined === 'devices') return { exitCode: 0, stdout: 'List of devices attached\nSER1\tdevice\n', stderr: '' };
        if (joined.includes('uiautomator dump')) return { exitCode: 0, stdout: '<hierarchy rotation="0"></hierarchy>', stderr: '' };
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });

    await adbHandlers.phoneScreenObserve({});
    expect(recordedArgs.some((a) => a.join(' ').includes('rm -f /data/local/tmp/osmat_ui.xml && uiautomator dump'))).toBe(true);

    const actRes = await adbHandlers.phoneScreenAct({ actions: ['type "hello\nrm -rf /\r\0world"'] });
    expect(actRes.ok).toBe(true);
    const inputCall = recordedArgs.find((a) => a.includes('text'))!;
    expect(inputCall.every((tok) => !/[\r\n\0;|&`$]/.test(tok))).toBe(true);

    const xml = '<hierarchy><node text="OK &amp; Go" class="android.widget.Button" package="com.demo" clickable="true" enabled="true" bounds="[10,20][110,80]" /></hierarchy>';
    const parsed = parseUiAutomatorXml(xml);
    expect(parsed.nodes).toHaveLength(1);
    expect(parsed.nodes[0]!.label).toBe('OK & Go');
  });

  it('caches inspectApkZipFileAsync results and invalidates on mtimeMs or size changes', async () => {
    const dir = await makeTempDir('osmat-m3-async-cache-');
    const apkPath = join(dir, 'osmat-arm64-cache.apk');
    const apkV1 = buildSyntheticApkZip(
      [
        { name: 'classes.dex', data: 'dex\n039\0VersionOne' },
        { name: 'assets/web/index.html', data: '<html>v1</html>' },
      ],
      { signingBlockBytes: 128, comment: 'v1' },
    );
    await writeFile(apkPath, apkV1);

    const first = await inspectApkZipFileAsync(apkPath, 'arm64-v8a');
    expect(first.sha256).toBe(createHash('sha256').update(apkV1).digest('hex'));
    expect(first.dexCount).toBe(1);
    expect(first.webAssetCount).toBe(1);

    // Identical size + mtimeMs returns cached breakdown instance
    const cached = await inspectApkZipFileAsync(apkPath, 'arm64-v8a');
    expect(cached).toBe(first);

    // Updating mtimeMs invalidates cache even when size is unchanged
    const futureSec = Math.floor(Date.now() / 1000) + 60;
    await utimes(apkPath, futureSec, futureSec);
    const afterTouch = await inspectApkZipFileAsync(apkPath, 'arm64-v8a');
    expect(afterTouch).not.toBe(first);
    expect(afterTouch.sha256).toBe(first.sha256);

    // Changing size/content invalidates cache and reflects updated ZIP metadata
    const apkV2 = buildSyntheticApkZip([
      { name: 'classes.dex', data: 'dex\n039\0VersionTwo' },
      { name: 'classes2.dex', data: 'dex\n039\0SecondDex' },
      { name: 'assets/web/index.html', data: '<html>v2-longer-content</html>' },
    ]);
    await writeFile(apkPath, apkV2);
    const afterRewrite = await inspectApkZipFileAsync(apkPath, 'arm64-v8a');
    expect(afterRewrite).not.toBe(afterTouch);
    expect(afterRewrite.sizeBytes).toBe(apkV2.length);
    expect(afterRewrite.sha256).toBe(createHash('sha256').update(apkV2).digest('hex'));
    expect(afterRewrite.dexCount).toBe(2);
  });

  it('deduplicates concurrent in-flight APK inspections without cancelling shared work on caller abort', async () => {
    const dir = await makeTempDir('osmat-m3-inflight-');
    const arm64Out = join(dir, 'arm64/release');
    mkdirSync(arm64Out, { recursive: true });
    const payload = Buffer.alloc(8 * 1024 * 1024, 0x3c);
    const apkBuf = buildSyntheticApkZip([
      { name: 'classes.dex', data: 'dex\n039\0Concurrent' },
      { name: 'lib/arm64-v8a/libpayload.so', data: payload, storeOnly: true },
    ]);
    const apkPath = join(arm64Out, 'app-arm64-release.apk');
    await writeFile(apkPath, apkBuf);
    const expectedSha = createHash('sha256').update(apkBuf).digest('hex');

    // Concurrent cold calls share the exact same in-flight breakdown instance
    const [r1, r2, r3] = await Promise.all([
      inspectApkZipFileAsync(apkPath, 'arm64-v8a'),
      inspectApkZipFileAsync(apkPath, 'arm64-v8a'),
      inspectApkZipFileAsync(apkPath, 'arm64-v8a'),
    ]);
    expect(r1.sha256).toBe(expectedSha);
    expect(r2).toBe(r1);
    expect(r3).toBe(r1);

    // Touch mtime to force a fresh cold read over HTTP where caller 1 aborts immediately
    const nextSec = Math.floor(Date.now() / 1000) + 120;
    await utimes(apkPath, nextSec, nextSec);

    const wsDir = await makeTempDir('osmat-m3-inflight-ws-');
    const srv = createOsmatServer({ port: 0, workspaceDir: wsDir, apkSearchDir: dir, skipAdbProbe: true });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const abortCtrl = new AbortController();
    const abortedReq = fetch(`${url}/v1/mobile/apk-status`, { signal: abortCtrl.signal }).catch(() => null);
    const survivingReq = fetch(`${url}/v1/mobile/apk-status`);
    setTimeout(() => abortCtrl.abort(), 1);

    const [, okRes] = await Promise.all([abortedReq, survivingReq]);
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as AndroidEdgeBuildReport;
    expect(body.built).toBe(true);
    expect(body.arm64Apk?.sha256).toBe(expectedSha);
  });

  it('cleans up failed in-flight reads and falls back to the next valid APK candidate', async () => {
    const dir = await makeTempDir('osmat-m3-fallback-');
    const arm64Out = join(dir, 'arm64/release');
    mkdirSync(arm64Out, { recursive: true });

    const validPath = join(arm64Out, 'app-arm64-valid.apk');
    const corruptPath = join(arm64Out, 'app-arm64-corrupt.apk');
    const validApk = buildSyntheticApkZip([
      { name: 'classes.dex', data: 'dex\n039\0FallbackValid' },
      { name: 'assets/web/index.html', data: '<html>ok</html>' },
    ]);
    await writeFile(validPath, validApk);
    await writeFile(corruptPath, Buffer.from('not-a-valid-zip-file'));

    // Make corrupt candidate newer so it is tried first
    const baseSec = Math.floor(Date.now() / 1000);
    await utimes(validPath, baseSec - 60, baseSec - 60);
    await utimes(corruptPath, baseSec + 60, baseSec + 60);

    await expect(inspectApkZipFileAsync(corruptPath, 'arm64-v8a')).rejects.toThrow(/Invalid APK\/ZIP/);
    // Second attempt must still reject cleanly (in-flight entry removed)
    await expect(inspectApkZipFileAsync(corruptPath, 'arm64-v8a')).rejects.toThrow(/Invalid APK\/ZIP/);

    const report = await inspectAndroidEdgeBuild({ apkSearchDir: dir, skipAdbProbe: true });
    expect(report.built).toBe(true);
    expect(report.arm64Apk?.fileName).toBe('app-arm64-valid.apk');
    expect(report.arm64Apk?.sha256).toBe(createHash('sha256').update(validApk).digest('hex'));
  });

  it('keeps 1 ms event-loop timer lag low while inspecting large synthetic dual-ABI APKs', async () => {
    const dir = await makeTempDir('osmat-m3-lag-');
    const arm64Out = join(dir, 'arm64/release');
    const x64Out = join(dir, 'x86_64/release');
    mkdirSync(arm64Out, { recursive: true });
    mkdirSync(x64Out, { recursive: true });

    const payload = Buffer.alloc(10 * 1024 * 1024, 0x5a);
    const arm64Apk = buildSyntheticApkZip([
      { name: 'classes.dex', data: 'dex\n039\0Arm64Lag' },
      { name: 'lib/arm64-v8a/libblob.so', data: payload, storeOnly: true },
    ]);
    const x64Apk = buildSyntheticApkZip([
      { name: 'classes.dex', data: 'dex\n039\0X64Lag' },
      { name: 'lib/x86_64/libblob.so', data: payload, storeOnly: true },
    ]);
    await writeFile(join(arm64Out, 'app-arm64-release.apk'), arm64Apk);
    await writeFile(join(x64Out, 'app-x86_64-release.apk'), x64Apk);

    let ticks = 0;
    let maxLagMs = 0;
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 1;
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
      ticks += 1;
    }, 1);

    try {
      const report = await inspectAndroidEdgeBuild({ apkSearchDir: dir, skipAdbProbe: true });
      const tailLag = performance.now() - lastTick - 1;
      if (tailLag > maxLagMs) maxLagMs = tailLag;

      expect(report.built).toBe(true);
      expect(report.arm64Apk?.sha256).toBe(createHash('sha256').update(arm64Apk).digest('hex'));
      expect(report.x86_64Apk?.sha256).toBe(createHash('sha256').update(x64Apk).digest('hex'));
      expect(ticks).toBeGreaterThan(0);
      expect(maxLagMs).toBeLessThan(50);
    } finally {
      clearInterval(timer);
    }
  });

  it('propagates client abort through GET /v1/mobile/apk-status and probeConnectedAdbDevices', async () => {
    // Pre-aborted probeConnectedAdbDevices executes zero ADB commands
    let preAbortCalls = 0;
    const preAc = new AbortController();
    preAc.abort();
    expect(
      await probeConnectedAdbDevices({
        adbBinPath: 'adb',
        adbRunner: async () => {
          preAbortCalls += 1;
          return { exitCode: 0, stdout: 'List of devices attached\nSER1\tdevice\n', stderr: '' };
        },
        signal: preAc.signal,
      }),
    ).toEqual([]);
    expect(preAbortCalls).toBe(0);

    // Mid-flight HTTP disconnect on GET /v1/mobile/apk-status aborts the ADB probe signal promptly
    const emptyDir = await makeTempDir('osmat-m3-abort-empty-');
    const wsDir = await makeTempDir('osmat-m3-abort-ws-');
    let observedSignal: AbortSignal | undefined;
    let runnerCalls = 0;
    let resolveAborted!: () => void;
    const abortedSeen = new Promise<void>((r) => { resolveAborted = r; });

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      apkSearchDir: emptyDir,
      skipAdbProbe: false,
      adbBinPath: 'adb',
      adbRunner: async (inv) => {
        runnerCalls += 1;
        observedSignal = inv.signal;
        return new Promise((resolve) => {
          const onAbort = () => {
            resolveAborted();
            resolve({ exitCode: 130, stdout: '', stderr: 'Command aborted', aborted: true, timedOut: false });
          };
          if (inv.signal?.aborted) {
            onAbort();
            return;
          }
          inv.signal?.addEventListener('abort', onAbort, { once: true });
          const timer = setTimeout(() => {
            inv.signal?.removeEventListener('abort', onAbort);
            resolve({ exitCode: 0, stdout: 'List of devices attached\nSER1\tdevice\n', stderr: '' });
          }, 2_000);
          inv.signal?.addEventListener('abort', () => clearTimeout(timer), { once: true });
        });
      },
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const reqAc = new AbortController();
    const timer = setTimeout(() => reqAc.abort(), 80);
    await expect(fetch(`${url}/v1/mobile/apk-status`, { signal: reqAc.signal })).rejects.toThrow();
    clearTimeout(timer);

    await abortedSeen;
    expect(observedSignal?.aborted).toBe(true);
    // Must not proceed to per-device getprop/pm calls after devices probe aborted
    expect(runnerCalls).toBe(1);
  });
});

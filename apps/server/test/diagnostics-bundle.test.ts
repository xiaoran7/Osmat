/**
 * Unit & HTTP integration tests for Osmat redacted diagnostics bundle (`diagnostics-bundle.test.ts`).
 * Covers mandatory secret/IP/home-path redaction, ring buffer bounds (200 entries, 512 chars),
 * honest `null`/`unavailable` reporting for offline/missing subsystems, and `GET /v1/diagnostics/bundle`.
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DiagnosticsErrorRingBuffer,
  MAX_DIAGNOSTICS_ERROR_MESSAGE_CHARS,
  MAX_DIAGNOSTICS_ERRORS,
  OSMAT_DIAGNOSTICS_SCHEMA,
  OSMAT_DIAGNOSTICS_SCHEMA_VERSION,
  REDACTED_HOST_PLACEHOLDER,
  REDACTED_IP_PLACEHOLDER,
  buildDiagnosticsBundle,
  normalizeHomePaths,
  redactDiagnosticsText,
  redactDiagnosticsValue,
} from '../src/diagnostics-bundle.js';
import { REDACTED_SECRET_PLACEHOLDER } from '../src/config-backup-validation.js';
import { DesktopNativeBridge } from '../src/desktop-bridge.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';
import { OsmatHubStore } from '../src/store.js';

const tempDirs: string[] = [];
const servers: OsmatServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await srv.shutdown();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('diagnostics redaction pipeline', () => {
  it('redacts API keys, bearer/basic tokens, cookies, PEM keys, basic auth URLs, and query secrets', () => {
    const samples = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456',
      'Authorization: Basic dXNlcjpzZWNyZXQ=',
      'api_key=sk-proj-secret1234567890abcdef',
      'token="ghp_1234567890abcdef1234567890"',
      'Cookie: session=abc999xyz',
      'https://alice:supersecret@gateway.example.com/v1?api_key=AIzaSyDummyKey1234567890&ok=1',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----',
    ];

    const joined = redactDiagnosticsText(samples.join('\n'));
    expect(joined).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(joined).not.toContain('dXNlcjpzZWNyZXQ=');
    expect(joined).not.toContain('sk-proj-secret1234567890abcdef');
    expect(joined).not.toContain('ghp_1234567890abcdef1234567890');
    expect(joined).not.toContain('abc999xyz');
    expect(joined).not.toContain('alice:supersecret');
    expect(joined).not.toContain('AIzaSyDummyKey1234567890');
    expect(joined).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC');
    expect(joined).toContain(REDACTED_SECRET_PLACEHOLDER);
    expect(joined).toContain('ok=1');
  });

  it('redacts multi-item Cookie/Set-Cookie headers across case variants, preserves following lines, and is idempotent', async () => {
    const markerA = 'synth_alpha_111';
    const markerB = 'synth_beta_222';
    const markerC = 'synth_gamma_333';
    const markerSet = 'synth_set_444';

    const multiline = [
      'Upstream request failed',
      `Cookie: alpha=${markerA}; beta=${markerB}; gamma=${markerC}`,
      'status=502 route=/v1/chat timeoutMs=15000',
      `cookie: first=${markerA}; second=${markerB}`,
      `COOKIE: x=${markerA}; y=${markerB}; z=${markerC}`,
      `Set-Cookie: sid=${markerSet}; Path=/; HttpOnly; SameSite=Lax`,
      'Cookie:   ',
      'next_line_ok=true',
    ].join('\r\n');

    const once = redactDiagnosticsText(multiline);
    const twice = redactDiagnosticsText(once);
    expect(twice).toBe(once);
    for (const marker of [markerA, markerB, markerC, markerSet]) {
      expect(once).not.toContain(marker);
    }
    expect(once).toContain(`Cookie: ${REDACTED_SECRET_PLACEHOLDER}\nstatus=502 route=/v1/chat timeoutMs=15000`);
    expect(once).toContain(`cookie: ${REDACTED_SECRET_PLACEHOLDER}`);
    expect(once).toContain(`COOKIE: ${REDACTED_SECRET_PLACEHOLDER}`);
    expect(once).toContain(`Set-Cookie: ${REDACTED_SECRET_PLACEHOLDER}`);
    expect(once).toContain('next_line_ok=true');

    // Quoted JSON and literal null values remain structurally valid.
    expect(redactDiagnosticsText(`{"cookie":"alpha=${markerA}; beta=${markerB}"}`)).toBe(
      `{"cookie":"${REDACTED_SECRET_PLACEHOLDER}"}`,
    );
    expect(redactDiagnosticsText('{cookie: null, ok: true}')).toBe('{cookie: null, ok: true}');

    // Verify DiagnosticsErrorRingBuffer -> snapshot -> redactDiagnosticsValue -> exported JSON bundle.
    const errorBuffer = new DiagnosticsErrorRingBuffer();
    errorBuffer.record({
      level: 'error',
      source: 'hub',
      code: 'COOKIE_LEAK_CHECK',
      message: `Cookie: alpha=${markerA}; beta=${markerB}; gamma=${markerC}\nstatus=502 upstream timeout`,
    });

    const redactedSnapshot = redactDiagnosticsValue(errorBuffer.snapshot());
    const snapshotJson = JSON.stringify(redactedSnapshot);
    expect(snapshotJson).not.toContain(markerA);
    expect(snapshotJson).not.toContain(markerB);
    expect(snapshotJson).not.toContain(markerC);
    expect(redactedSnapshot[0]?.message).toBe(`Cookie: ${REDACTED_SECRET_PLACEHOLDER}\nstatus=502 upstream timeout`);

    const dataDir = makeTempDir('osmat-diag-cookie-data-');
    const wsDir = makeTempDir('osmat-diag-cookie-ws-');
    const store = new OsmatHubStore();
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsDir });
    const desktopBridge = new DesktopNativeBridge({ driverBinPath: join(dataDir, 'missing-driver.exe') });
    vi.spyOn(desktopBridge, 'resolveDriverBinaryPath').mockReturnValue(null);

    const bundle = await buildDiagnosticsBundle({
      store,
      productStore,
      desktopBridge,
      workspaceRoot: wsDir,
      errorBuffer,
    });
    const exportedJson = JSON.stringify(bundle);
    expect(exportedJson).not.toContain(markerA);
    expect(exportedJson).not.toContain(markerB);
    expect(exportedJson).not.toContain(markerC);
    expect(bundle.recentErrors.entries[0]?.message).toBe(
      `Cookie: ${REDACTED_SECRET_PLACEHOLDER}\nstatus=502 upstream timeout`,
    );
  });

  it('scrubs private IPv4 ranges and Tailscale CGNAT (100.64.0.0/10) without clobbering public IPs or versions', () => {
    const input = [
      'lan1=10.0.0.42',
      'lan2=172.16.5.9',
      'lan3=172.31.255.1',
      'lan4=192.168.1.105',
      'tailscale1=100.64.0.1',
      'tailscale2=100.100.100.100',
      'tailscale3=100.127.255.254',
      'public1=100.63.1.1',
      'public2=100.128.1.1',
      'public3=172.15.0.1',
      'public4=172.32.0.1',
      'loopback=127.0.0.1',
      'version=2.11.7',
    ].join(' ');

    const redacted = redactDiagnosticsText(input);
    expect(redacted).toContain(`lan1=${REDACTED_IP_PLACEHOLDER}`);
    expect(redacted).toContain(`lan2=${REDACTED_IP_PLACEHOLDER}`);
    expect(redacted).toContain(`lan3=${REDACTED_IP_PLACEHOLDER}`);
    expect(redacted).toContain(`lan4=${REDACTED_IP_PLACEHOLDER}`);
    expect(redacted).toContain(`tailscale1=${REDACTED_IP_PLACEHOLDER}`);
    expect(redacted).toContain(`tailscale2=${REDACTED_IP_PLACEHOLDER}`);
    expect(redacted).toContain(`tailscale3=${REDACTED_IP_PLACEHOLDER}`);

    expect(redacted).toContain('public1=100.63.1.1');
    expect(redacted).toContain('public2=100.128.1.1');
    expect(redacted).toContain('public3=172.15.0.1');
    expect(redacted).toContain('public4=172.32.0.1');
    expect(redacted).toContain('loopback=127.0.0.1');
    expect(redacted).toContain('version=2.11.7');
  });

  it('normalizes user home directory prefixes across POSIX, Windows, and current os.homedir()', () => {
    const currentHome = homedir();
    expect(normalizeHomePaths('/Users/alice/.Osmat/config.json')).toBe('~/.Osmat/config.json');
    expect(normalizeHomePaths('/home/bob/work/project')).toBe('~/work/project');
    expect(normalizeHomePaths('C:\\Users\\Alice\\.Osmat\\mcp.json')).toBe('~/.Osmat\\mcp.json');
    expect(normalizeHomePaths(`${currentHome}/.Osmat/runner`)).toBe('~/.Osmat/runner');
  });

  it('recursively redacts sensitive object keys and nested string values', () => {
    const cleaned = redactDiagnosticsValue({
      safe: 'ok',
      apiKey: 'raw-unprefixed-value',
      nested: {
        message: 'failed connecting to 192.168.10.22 at /Users/tanner/.Osmat/mcp.json',
      },
    });
    expect(cleaned.safe).toBe('ok');
    expect(cleaned.apiKey).toBe(REDACTED_SECRET_PLACEHOLDER);
    expect(cleaned.nested.message).toBe(
      `failed connecting to ${REDACTED_IP_PLACEHOLDER} at ~/.Osmat/mcp.json`,
    );
  });

  it('scrubs Tailscale MagicDNS, local mDNS, private/link-local IPv6, file:// home URLs, and spaced Windows paths idempotently without over-redacting public hosts or IPs', () => {
    const samples = [
      'ts=https://dev-box.tail9f2a.ts.net:4200/v1',
      'tsUpper=Node-1.Tail9F2A.TS.NET',
      'mdns=http://studio-box.local:8787/mcp',
      'ipv6Bracket=https://[fd7a:115c:a1e0::1]:4200/v1',
      'ipv6Bare=fd7a:115c:a1e0::1: connection refused',
      'ipv6UlaFull=fc00:1234:5678:0001:0000:0000:0000:0001',
      'ipv6LinkLocal=fe80::1ff:fe23:4567:890a%eth0',
      'ipv6LinkLocalBracket=http://[fe80::1%25en0]:8080/health',
      'filePosix=file:///Users/alice/.Osmat/config.json',
      'fileLinux=file:///home/bob/work/project',
      'fileWin=file:///C:/Users/Jane Doe/.Osmat/mcp.json',
      'winSpaced=C:\\Users\\Jane Doe\\.Osmat\\mcp.json',
      'winSpacedSlash=C:/Users/Jane Marie Doe/.Osmat/config.json',
      'winTrailingError=Failed reading C:\\Users\\Alice because permission denied',
      'winTrailingSlashText=Failed reading C:\\Users\\Alice see path/to/file',
      'publicApi=https://api.openai.com/v1',
      'publicExample=https://example.com/status',
      'localLoopback=http://localhost:3420/v1',
      'localDotfile=.env.local settings.local.json',
      'publicIpv6=https://[2606:4700:4700::1111]:443',
      'docIpv6=2001:db8::1',
      'embeddedUlaPublic=2001:fd7a::1',
      'loopbackIpv6=::1',
    ].join('\n');

    const once = redactDiagnosticsText(samples);
    const twice = redactDiagnosticsText(once);
    expect(twice).toBe(once);

    expect(once).toContain(`ts=https://${REDACTED_HOST_PLACEHOLDER}:4200/v1`);
    expect(once).toContain(`tsUpper=${REDACTED_HOST_PLACEHOLDER}`);
    expect(once).toContain(`mdns=http://${REDACTED_HOST_PLACEHOLDER}:8787/mcp`);
    expect(once).toContain(`ipv6Bracket=https://${REDACTED_IP_PLACEHOLDER}:4200/v1`);
    expect(once).toContain(`ipv6Bare=${REDACTED_IP_PLACEHOLDER}: connection refused`);
    expect(once).toContain(`ipv6UlaFull=${REDACTED_IP_PLACEHOLDER}`);
    expect(once).toContain(`ipv6LinkLocal=${REDACTED_IP_PLACEHOLDER}`);
    expect(once).toContain(`ipv6LinkLocalBracket=http://${REDACTED_IP_PLACEHOLDER}:8080/health`);
    expect(once).toContain('filePosix=file://~/.Osmat/config.json');
    expect(once).toContain('fileLinux=file://~/work/project');
    expect(once).toContain('fileWin=file:///~/.Osmat/mcp.json');
    expect(once).toContain('winSpaced=~/.Osmat\\mcp.json');
    expect(once).toContain('winSpacedSlash=~/.Osmat/config.json');
    expect(once).toContain('winTrailingError=Failed reading ~ because permission denied');
    expect(once).toContain('winTrailingSlashText=Failed reading ~ see path/to/file');

    expect(once).not.toContain('dev-box.tail9f2a.ts.net');
    expect(once).not.toContain('studio-box.local');
    expect(once).not.toContain('fd7a:115c:a1e0::1');
    expect(once).not.toContain('fe80::1');
    expect(once).not.toContain('Jane Doe');
    expect(once).not.toContain('Jane Marie Doe');

    expect(once).toContain('publicApi=https://api.openai.com/v1');
    expect(once).toContain('publicExample=https://example.com/status');
    expect(once).toContain('localLoopback=http://localhost:3420/v1');
    expect(once).toContain('localDotfile=.env.local settings.local.json');
    expect(once).toContain('publicIpv6=https://[2606:4700:4700::1111]:443');
    expect(once).toContain('docIpv6=2001:db8::1');
    expect(once).toContain('embeddedUlaPublic=2001:fd7a::1');
    expect(once).toContain('loopbackIpv6=::1');
  });
});

describe('DiagnosticsErrorRingBuffer', () => {
  it('enforces max 200 entries and max 512 chars per message with mandatory redaction', () => {
    const buffer = new DiagnosticsErrorRingBuffer();
    for (let i = 0; i < MAX_DIAGNOSTICS_ERRORS + 25; i += 1) {
      buffer.record({
        level: i % 2 === 0 ? 'error' : 'warn',
        source: 'hub',
        code: `ERR_${i}`,
        message: `Event ${i}: token=sk-live-secret-${i} host=100.88.1.2 ${'x'.repeat(600)}`,
      });
    }

    const snap = buffer.snapshot();
    expect(snap).toHaveLength(MAX_DIAGNOSTICS_ERRORS);
    expect(snap[0]?.code).toBe('ERR_25');
    expect(snap[snap.length - 1]?.code).toBe(`ERR_${MAX_DIAGNOSTICS_ERRORS + 24}`);
    for (const entry of snap) {
      expect(entry.message.length).toBeLessThanOrEqual(MAX_DIAGNOSTICS_ERROR_MESSAGE_CHARS);
      expect(entry.message).not.toContain('sk-live-secret');
      expect(entry.message).not.toContain('100.88.1.2');
    }
  });
});

describe('buildDiagnosticsBundle unavailable subsystem handling', () => {
  it('serializes absent runner and missing host driver as null / unavailable without throwing', async () => {
    const dataDir = makeTempDir('osmat-diag-data-');
    const wsDir = makeTempDir('osmat-diag-ws-');
    const store = new OsmatHubStore();
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsDir });
    const desktopBridge = new DesktopNativeBridge({ driverBinPath: join(dataDir, 'missing-driver.exe') });
    vi.spyOn(desktopBridge, 'resolveDriverBinaryPath').mockReturnValue(null);

    const bundle = await buildDiagnosticsBundle({
      store,
      productStore,
      desktopBridge,
      runnerSidecar: undefined,
      workspaceRoot: wsDir,
    });

    expect(bundle.$schema).toBe(OSMAT_DIAGNOSTICS_SCHEMA);
    expect(bundle.schemaVersion).toBe(OSMAT_DIAGNOSTICS_SCHEMA_VERSION);
    expect(bundle.redacted).toBe(true);
    expect(bundle.runner.status).toBe('unavailable');
    expect(bundle.runner.running).toBe(false);
    expect(bundle.runner.state).toBeNull();
    expect(bundle.runner.port).toBeNull();
    expect(bundle.runner.remoteConnected).toBeNull();

    expect(bundle.hostDriver.status).toBe('unavailable');
    expect(bundle.hostDriver.driverAvailable).toBe(false);
    expect(bundle.hostDriver.floorJobKernelVerified).toBeNull();
    expect(bundle.hostDriver.dpiAwareness).toBeNull();
    expect(bundle.hostDriver.integrityLevel).toBeNull();
    expect(bundle.hostDriver.error).toContain('DRIVER_BINARY_NOT_FOUND');
  });
});

describe('GET /v1/diagnostics/bundle HTTP route', () => {
  it('returns HTTP 200, Cache-Control: no-store, osmat.diagnostics.v1, and scrubs secrets, IPs, and paths', async () => {
    const dataDir = makeTempDir('osmat-diag-http-data-');
    const wsDir = makeTempDir('osmat-diag-http-ws-');
    // Seed a broken global mcp.json to verify MCP config error redaction without leaking credentials
    writeFileSync(
      join(dataDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          demoHttp: {
            url: 'http://192.168.50.12:8787/mcp?api_key=sk-secret-mcp-key-9999',
            headers: { Authorization: 'Bearer sk-header-secret-8888' },
            disabled: true,
          },
        },
      }),
      'utf8',
    );

    const server = createOsmatServer({
      dataDir,
      workspaceDir: wsDir,
      agentHubRunnerBin: join(dataDir, 'nonexistent-runner'),
      agentHubRunnerPort: 59991,
      winDriverBin: join(dataDir, 'nonexistent-driver.exe'),
    });
    servers.push(server);

    server.productStore.updateSettings({
      upstreamBaseUrl: 'https://100.90.12.34:8443/v1',
      upstreamApiKey: 'sk-upstream-secret-token-123456',
      agentHubBaseUrl: 'https://10.20.30.40:4200',
      agentHubToken: 'tok_gateway_secret_777777',
      agentHubCookie: 'osmat_sess=cookie_secret_999999',
    });

    const { url } = await server.start(0, '127.0.0.1');
    const res = await fetch(`${url}/v1/diagnostics/bundle`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');

    const bodyText = await res.text();
    expect(bodyText).not.toContain('sk-upstream-secret-token-123456');
    expect(bodyText).not.toContain('tok_gateway_secret_777777');
    expect(bodyText).not.toContain('cookie_secret_999999');
    expect(bodyText).not.toContain('sk-secret-mcp-key-9999');
    expect(bodyText).not.toContain('sk-header-secret-8888');
    expect(bodyText).not.toContain('100.90.12.34');
    expect(bodyText).not.toContain('10.20.30.40');
    expect(bodyText).not.toContain('192.168.50.12');

    const json = JSON.parse(bodyText) as Record<string, unknown>;
    expect(json.$schema).toBe(OSMAT_DIAGNOSTICS_SCHEMA);
    expect(json.schemaVersion).toBe(OSMAT_DIAGNOSTICS_SCHEMA_VERSION);
    expect(json.redacted).toBe(true);

    const runtime = json.runtime as Record<string, unknown>;
    expect(typeof runtime.serverVersion).toBe('string');
    expect(typeof runtime.protocolVersion).toBe('string');
    expect(runtime.nodeVersion).toBe(process.version);
    expect(typeof runtime.uptimeSec).toBe('number');

    const providers = json.providers as Record<string, unknown>;
    expect(providers.upstreamConfigured).toBe(true);
    expect(providers.upstreamHost).toBe(`${REDACTED_IP_PLACEHOLDER}:8443`);
    expect(providers.agentHubConfigured).toBe(true);
    expect(providers.agentHubHost).toBe(`${REDACTED_IP_PLACEHOLDER}:4200`);

    const mcp = json.mcp as { status: string; servers: Array<{ name: string; status: string; transport: string }> };
    expect(mcp.status).toBe('ok');
    expect(mcp.servers.some((s) => s.name === 'demoHttp' && s.status === 'disabled' && s.transport === 'http')).toBe(true);

    const runner = json.runner as Record<string, unknown>;
    expect(runner.status).toBe('unavailable');
    expect(runner.running).toBe(false);

    const recentErrors = json.recentErrors as { maxEntries: number; count: number; entries: unknown[] };
    expect(recentErrors.maxEntries).toBe(MAX_DIAGNOSTICS_ERRORS);
    expect(Array.isArray(recentErrors.entries)).toBe(true);
  });

  it('redacts private hosts and bracketed IPv6 in extractSafeHost while keeping GET strictly read-only on errorBuffer and silent on abort', async () => {
    const dataDir = makeTempDir('osmat-diag-readonly-data-');
    const wsDir = makeTempDir('osmat-diag-readonly-ws-');
    writeFileSync(
      join(dataDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          failingHttp: {
            url: 'http://studio-box.local:8787/mcp',
          },
        },
      }),
      'utf8',
    );

    const store = new OsmatHubStore();
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsDir });
    productStore.updateSettings({
      activeModelProfileId: 'prof_ts',
      agentHubBaseUrl: 'https://[fd7a:115c:a1e0::1]:4200',
      modelProfilePatches: [
        {
          id: 'prof_ts',
          name: 'Tailscale',
          presetId: 'custom',
          baseUrl: 'https://dev-box.tail9f2a.ts.net:8443/v1',
          apiKey: '',
          defaultModelId: 'ts-1',
        },
        {
          id: 'prof_public',
          name: 'Public',
          presetId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: '',
          defaultModelId: 'gpt-4o',
        },
        {
          id: 'prof_local',
          name: 'Local',
          presetId: 'custom',
          baseUrl: 'http://mac-studio.local:9000/v1',
          apiKey: '',
          defaultModelId: 'local-1',
        },
      ],
    });

    const desktopBridge = new DesktopNativeBridge({ driverBinPath: join(dataDir, 'missing-driver.exe') });
    vi.spyOn(desktopBridge, 'doctor').mockRejectedValue(new Error('DRIVER_CRASH at C:\\Users\\Jane Doe\\bin\\driver.exe'));

    const runnerSidecar = {
      getStatus: vi.fn().mockResolvedValue({
        state: 'stopped',
        running: false,
        managedByOsmat: true,
        supervisedBy: 'hub',
        binaryFound: true,
        binaryName: 'osmat-runner',
        port: 4399,
        configDir: 'C:\\Users\\Jane Doe\\.Osmat\\runner',
        configSource: 'osmat-home',
        unifiedHomeActive: true,
        boundGateway: 'https://[fd7a:115c:a1e0::1]:4200',
        lastError: 'ECONNREFUSED https://dev-box.tail9f2a.ts.net:4200',
      }),
    } as unknown as Parameters<typeof buildDiagnosticsBundle>[0]['runnerSidecar'];

    const errorBuffer = new DiagnosticsErrorRingBuffer();
    errorBuffer.record({
      level: 'error',
      source: 'hub',
      code: 'SEED_ERR',
      message: 'Initial hub error before diagnostics reads',
    });

    const failingFetch: typeof fetch = vi.fn().mockRejectedValue(
      new Error('ECONNREFUSED http://studio-box.local:8787/mcp'),
    );

    let lastBundle: Awaited<ReturnType<typeof buildDiagnosticsBundle>> | null = null;
    for (let i = 0; i < 5; i += 1) {
      lastBundle = await buildDiagnosticsBundle({
        store,
        productStore,
        desktopBridge,
        runnerSidecar,
        workspaceRoot: wsDir,
        fetchImpl: failingFetch,
        errorBuffer,
      });
    }

    // Zero errorBuffer growth across 5 repeated reads.
    expect(errorBuffer.size()).toBe(1);
    expect(lastBundle?.recentErrors.count).toBe(1);
    expect(lastBundle?.recentErrors.entries[0]?.code).toBe('SEED_ERR');

    // Probe errors remain honestly reported in the returned JSON snapshot with redaction.
    expect(lastBundle?.providers.upstreamHost).toBe(`${REDACTED_HOST_PLACEHOLDER}:8443`);
    expect(lastBundle?.providers.agentHubHost).toBe(`${REDACTED_IP_PLACEHOLDER}:4200`);
    expect(lastBundle?.providers.profiles.find((p) => p.id === 'prof_ts')?.host).toBe(`${REDACTED_HOST_PLACEHOLDER}:8443`);
    expect(lastBundle?.providers.profiles.find((p) => p.id === 'prof_public')?.host).toBe('api.openai.com');
    expect(lastBundle?.providers.profiles.find((p) => p.id === 'prof_local')?.host).toBe(`${REDACTED_HOST_PLACEHOLDER}:9000`);
    expect(lastBundle?.runner.boundGatewayHost).toBe(`${REDACTED_IP_PLACEHOLDER}:4200`);
    expect(lastBundle?.runner.lastError).toContain(REDACTED_HOST_PLACEHOLDER);
    expect(lastBundle?.runner.configDir).toBe('~/.Osmat\\runner');
    expect(lastBundle?.hostDriver.error).toContain('DRIVER_CRASH');
    expect(lastBundle?.hostDriver.error).not.toContain('Jane Doe');
    expect(lastBundle?.mcp.servers?.[0]?.status).toBe('failed');
    expect(lastBundle?.mcp.servers?.[0]?.error).toContain(REDACTED_HOST_PLACEHOLDER);
    expect(lastBundle?.mcp.servers?.[0]?.error).not.toContain('studio-box.local');

    // Aborted signal must never record entries into errorBuffer.
    const abortCtrl = new AbortController();
    abortCtrl.abort(new Error('client disconnected'));
    const abortFetch: typeof fetch = vi.fn().mockImplementation((_url, init) => {
      if (init?.signal?.aborted) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }
      return Promise.reject(new Error('unexpected'));
    });
    await buildDiagnosticsBundle({
      store,
      productStore,
      desktopBridge,
      runnerSidecar: {
        getStatus: vi.fn().mockRejectedValue(new DOMException('Aborted', 'AbortError')),
      } as unknown as Parameters<typeof buildDiagnosticsBundle>[0]['runnerSidecar'],
      workspaceRoot: wsDir,
      fetchImpl: abortFetch,
      errorBuffer,
      signal: abortCtrl.signal,
    });
    expect(errorBuffer.size()).toBe(1);
  });
});

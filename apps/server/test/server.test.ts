import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SERVER_VERSION, createOsmatServer, type OsmatServerHandle } from '../src/index.js';

describe('@osmat/server integration', () => {
  let hub: OsmatServerHandle;
  let baseUrl = '';
  let tempWs = '';

  beforeAll(async () => {
    tempWs = mkdtempSync(join(tmpdir(), 'osmat-srv-int-ws-'));
    hub = createOsmatServer({ port: 0, workspaceDir: tempWs, skipAdbProbe: true });
    const started = await hub.start(0, '127.0.0.1');
    baseUrl = started.url;
  });

  afterAll(async () => {
    await hub.shutdown();
    if (tempWs) rmSync(tempWs, { recursive: true, force: true });
  });

  it('serves GET /v1/health and GET /v1/capabilities', async () => {
    const healthRes = await fetch(`${baseUrl}/v1/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');

    const health = (await healthRes.json()) as {
      ok: boolean;
      service: string;
      version: string;
      uptimeSec: number;
    };
    expect(health.ok).toBe(true);
    expect(health.service).toBe('osmat-hub');
    expect(health.version).toBe(SERVER_VERSION);
    expect(health.uptimeSec).toBeGreaterThanOrEqual(0);

    const capRes = await fetch(`${baseUrl}/v1/capabilities`);
    expect(capRes.status).toBe(200);
    const caps = (await capRes.json()) as {
      ok: boolean;
      models: Array<{ id: string }>;
      plugins: Array<{ id: string }>;
      mobileCapabilities: Array<{ stage: string }>;
      diyProfile: { profileName: string };
    };
    expect(caps.ok).toBe(true);
    expect(caps.models).toHaveLength(6);
    expect(caps.plugins).toHaveLength(6);
    expect(caps.mobileCapabilities).toHaveLength(5);
    expect(caps.diyProfile.profileName).toBe('Osmanthus Default');
  });

  it('enforces SHA-256 idempotency on POST /v1/runs (200 replay + 409 state_conflict)', async () => {
    const firstRes = await fetch(`${baseUrl}/v1/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'android-edge-01',
        clientRunId: 'run-uuid-001',
        sessionId: 'osmat_sess_idem',
        modelId: 'group/fast-flash',
        prompt: '修复配置解析并运行单测验证',
      }),
    });
    expect(firstRes.status).toBe(503);
    const firstBody = (await firstRes.json()) as {
      ok: boolean;
      error?: string;
      idempotentReplay: boolean;
      runId: string;
      payloadSha256: string;
      decision: { resolvedMode: string; hashlineEnabled: boolean };
      magpieRoute: { ttftMs: number };
      entries: Array<{ id: string }>;
    };
    expect(firstBody.ok).toBe(false);
    expect(firstBody.error).toContain('UPSTREAM_UNCONFIGURED');
    expect(firstBody.idempotentReplay).toBe(false);
    expect(firstBody.decision.resolvedMode).toBe('pi-sovereign');
    expect(firstBody.decision.hashlineEnabled).toBe(false);
    expect(firstBody.magpieRoute.ttftMs).toBeLessThan(140);
    expect(firstBody.entries.length).toBe(1);

    // Exact semantic replay (with reordered JSON keys) -> 200 existing run
    const replayRes = await fetch(`${baseUrl}/v1/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: '修复配置解析并运行单测验证',
        modelId: 'group/fast-flash',
        sessionId: 'osmat_sess_idem',
        clientRunId: 'run-uuid-001',
        clientId: 'android-edge-01',
      }),
    });
    expect(replayRes.status).toBe(200);
    expect(replayRes.headers.get('x-osmat-idempotent-replay')).toBe('true');
    const replayBody = (await replayRes.json()) as {
      idempotentReplay: boolean;
      runId: string;
      payloadSha256: string;
    };
    expect(replayBody.idempotentReplay).toBe(true);
    expect(replayBody.runId).toBe(firstBody.runId);
    expect(replayBody.payloadSha256).toBe(firstBody.payloadSha256);

    // Mutated payload with same (clientId, clientRunId) -> 409 state_conflict
    const conflictRes = await fetch(`${baseUrl}/v1/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'android-edge-01',
        clientRunId: 'run-uuid-001',
        sessionId: 'osmat_sess_idem',
        modelId: 'group/fast-flash',
        prompt: '篡改后的不同指令内容！',
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as {
      ok: boolean;
      error: string;
      runId: string;
    };
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.error).toBe('state_conflict');
    expect(conflictBody.runId).toBe(firstBody.runId);

    // Verify GET /v1/runs/:runId returns stored entries & telemetry
    const getRunRes = await fetch(`${baseUrl}/v1/runs/${firstBody.runId}`);
    expect(getRunRes.status).toBe(200);
    const getRunBody = (await getRunRes.json()) as {
      ok: boolean;
      runId: string;
      entries: Array<{ id: string }>;
    };
    expect(getRunBody.ok).toBe(true);
    expect(getRunBody.runId).toBe(firstBody.runId);
    expect(getRunBody.entries.length).toBe(firstBody.entries.length);
  });

  it('validates and prunes JSONC via POST /v1/diy/validate', async () => {
    const res = await fetch(`${baseUrl}/v1/diy/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rawJsonc: `{
          // Keep valid profile name, prune bad threshold
          "profileName": "Cloud Self-Hosted",
          "compactionThresholdPct": 12,
          "forcedGuards": ["truncated-tool-reject", "not-a-guard"],
        }`,
      }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      ok: boolean;
      valid: boolean;
      profile: { profileName: string; compactionThresholdPct: number; forcedGuards: string[] };
      diagnostics: Array<{ path: string }>;
    };
    expect(data.ok).toBe(true);
    expect(data.valid).toBe(false);
    expect(data.profile.profileName).toBe('Cloud Self-Hosted');
    expect(data.profile.compactionThresholdPct).toBe(78);
    expect(data.profile.forcedGuards).toEqual(['truncated-tool-reject']);
    expect(data.diagnostics.map((d) => d.path)).toEqual([
      'compactionThresholdPct',
      'forcedGuards[1]',
    ]);
  });

  it('returns 501 NOT_IMPLEMENTED with TODO refs for retired stubs, signs real approvals, induces skills, and streams SSE replay', async () => {
    for (const [path, expectedCode] of [
      ['/v1/mobile/simulate', 'MOBILE_SIMULATION_RETIRED'],
      ['/v1/mobile/closed-loop', 'MOBILE_CLOSED_LOOP_NOT_IMPLEMENTED'],
      ['/v1/mobile/verify-migration', 'MIGRATION_VERIFY_NOT_IMPLEMENTED'],
      ['/v1/agenthub/relay-handoff', 'USE_REAL_AGENTHUB_GATEWAY'],
    ] as const) {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(501);
      const body = (await res.json()) as { ok: boolean; error: string; code: string; todoRef: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe('NOT_IMPLEMENTED');
      expect(body.code).toBe(expectedCode);
      expect(body.todoRef).toContain('TODO.md');
    }

    const approvalId = 'appr_real_01';
    hub.store.upsertApproval({
      approvalId,
      runId: 'run_real_01',
      action: 'vscreen.arm',
      detail: 'Owner sign-off',
      risk: 'high',
      signer: 'StrongBox_EC_P256',
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
    const signRes = await fetch(`${baseUrl}/v1/approvals/${approvalId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    });
    expect(signRes.status).toBe(200);
    const signBody = (await signRes.json()) as {
      approval: { status: string; signatureHex?: string };
    };
    expect(signBody.approval.status).toBe('approved');
    expect(signBody.approval.signatureHex).toMatch(/^30440220/);

    const induceRes = await fetch(`${baseUrl}/v1/mobile/induce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scenarioId: 'smart_shopping',
        name: '比价收银台硬围栏技能',
        targetPackage: 'com.taobao.taobao',
        recordedWidth: 1080,
        recordedHeight: 2400,
        rawEvents: [
          { kind: 'tap', x: 540, y: 200, timestampMs: 100, uiLabel: '搜索商品' },
          { kind: 'tap', x: 540, y: 2200, timestampMs: 900, uiLabel: '立即支付' },
        ],
      }),
    });
    expect(induceRes.status).toBe(200);
    const induceBody = (await induceRes.json()) as {
      skill: { steps: Array<{ op: string }> };
    };
    expect(induceBody.skill.steps.at(-1)?.op).toBe('checkout_handoff_fence');

    // Read SSE initial replay chunk and abort cleanly
    const abortCtrl = new AbortController();
    const sseRes = await fetch(`${baseUrl}/v1/events?after=0`, { signal: abortCtrl.signal });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    const text = new TextDecoder().decode(firstChunk.value);
    expect(text).toContain('event:');
    abortCtrl.abort();
  });

  it('serves codemode .d.ts declarations and journaled preset execution (/v1/codemode/*)', async () => {
    const declRes = await fetch(`${baseUrl}/v1/codemode/declarations`);
    expect(declRes.status).toBe(200);
    const declBody = (await declRes.json()) as {
      ok: boolean;
      dtsSource: string;
      includedTools: string[];
      savingsPct: number;
    };
    expect(declBody.ok).toBe(true);
    expect(declBody.dtsSource).toContain('declare const tools:');
    expect(declBody.includedTools.length).toBeGreaterThan(0);
    expect(declBody.savingsPct).toBeGreaterThan(50);

    const execRes = await fetch(`${baseUrl}/v1/codemode/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: 'sku_unit_price_compare', simulateCrashReplay: true }),
    });
    expect(execRes.status).toBe(200);
    const execBody = (await execRes.json()) as {
      ok: boolean;
      presetId: string;
      journal: Array<{ replayedFromJournal: boolean }>;
      finalOutput: string;
      telemetry: { codemodeTurns: number; contextSavedPct: number };
    };
    expect(execBody.ok).toBe(true);
    expect(execBody.presetId).toBe('sku_unit_price_compare');
    expect(execBody.journal.some((j) => j.replayedFromJournal)).toBe(true);
    expect(execBody.finalOutput).toContain('¥/100g');
    expect(execBody.telemetry.codemodeTurns).toBe(1);
    expect(execBody.telemetry.contextSavedPct).toBeGreaterThan(90);

    const typoRes = await fetch(`${baseUrl}/v1/codemode/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: 'typo_proxy_guard' }),
    });
    expect(typoRes.status).toBe(200);
    const typoBody = (await typoRes.json()) as { ok: boolean; errorHint?: string };
    expect(typoBody.ok).toBe(false);
    expect(typoBody.errorHint).toContain('ui_compact_query');
  });

  it('parks an active run with 0 resident memory, resumes via signal, and slices gap-aware transcript windows', async () => {
    const createRes = await fetch(`${baseUrl}/v1/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'osmat_sess_park_01',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'omo-dag',
        prompt: '执行多平台商品比价并在收银台前挂起等待硬件确认',
      }),
    });
    expect(createRes.status).toBe(503);
    const created = (await createRes.json()) as { runId: string };

    const parkRes = await fetch(`${baseUrl}/v1/runs/${created.runId}/park`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'cashier_handoff', checkpointStep: 3, replaySafety: 'safe' }),
    });
    expect(parkRes.status).toBe(200);
    const parked = (await parkRes.json()) as {
      ok: boolean;
      parkId: string;
      activeMemoryBytes: number;
      status: string;
      wakeSignalKey: string;
    };
    expect(parked.ok).toBe(true);
    expect(parked.activeMemoryBytes).toBe(0);
    expect(parked.status).toBe('parked');
    expect(hub.store.getRun(created.runId)?.status).toBe('parked');

    const wakeRes = await fetch(`${baseUrl}/v1/parks/${parked.parkId}/signal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        wakeSignalKey: parked.wakeSignalKey,
        signalPayload: 'strongbox_ecdsa_sig:3045022100abcdef',
      }),
    });
    expect(wakeRes.status).toBe(200);
    const resumed = (await wakeRes.json()) as {
      ok: boolean;
      status: string;
      activeMemoryBytes: number;
      signalPayload?: string;
    };
    expect(resumed.ok).toBe(true);
    expect(resumed.status).toBe('resumed');
    expect(resumed.activeMemoryBytes).toBe(0);
    expect(resumed.signalPayload).toContain('strongbox_ecdsa_sig');
    expect(hub.store.getRun(created.runId)?.status).toBe('completed');

    // Seed >= 4 entries so /window?from=0&max=2 genuinely exercises gap-aware transcript slicing
    const runRecord = hub.store.getRun(created.runId)!;
    hub.store.saveRun({
      ...runRecord,
      entries: [
        ...runRecord.entries,
        { id: 'w-e2', parentId: runRecord.entries[0]?.id ?? null, timestamp: '2026-12-05T00:00:02.000Z', kind: 'assistant', harnessMode: 'omo-dag', content: 'Step 2' },
        { id: 'w-e3', parentId: 'w-e2', timestamp: '2026-12-05T00:00:03.000Z', kind: 'tool_result', harnessMode: 'omo-dag', content: 'Step 3' },
        { id: 'w-e4', parentId: 'w-e3', timestamp: '2026-12-05T00:00:04.000Z', kind: 'assistant', harnessMode: 'omo-dag', content: 'Step 4' },
      ],
    });
    const winRes = await fetch(`${baseUrl}/v1/runs/${created.runId}/window?from=0&max=2`);
    expect(winRes.status).toBe(200);
    const winBody = (await winRes.json()) as {
      ok: boolean;
      totalEntries: number;
      hasGap: boolean;
      items: Array<{ kind: string }>;
    };
    expect(winBody.ok).toBe(true);
    expect(winBody.totalEntries).toBeGreaterThanOrEqual(4);
    expect(winBody.hasGap).toBe(true);
    expect(winBody.items[0]?.kind).toBe('gap');
  });

  it('serves Android survival doctor, PII scrubber, Windows KeePassXC fail-closed gate & Kibitzer nudges', async () => {
    const docRes = await fetch(`${baseUrl}/v1/mobile/doctor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vivoBgAllowed: false, screenLocked: true }),
    });
    expect(docRes.status).toBe(200);
    const docBody = (await docRes.json()) as {
      ok: boolean;
      keepAliveArchitecture: string;
      apkBudget: { reductionPct: number };
      checks: Array<{ id: string; status: string }>;
    };
    expect(docBody.ok).toBe(true);
    expect(docBody.keepAliveArchitecture).toBe('loopback_fgs_cursor');
    expect(docBody.apkBudget.reductionPct).toBeGreaterThan(80);
    expect(docBody.checks).toHaveLength(5);

    const scrubRes = await fetch(`${baseUrl}/v1/mobile/scrub-skill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        skillName: '燕麦自动比价 13812345678',
        appPackage: 'com.internal.corp.mall',
        entryTexts: ['搜索栏', '张三的私密群聊', '购物车'],
        rawNotes: '回调地址 https://api.example.com/cb?token=sec_998877 联系 ops@example.com',
      }),
    });
    expect(scrubRes.status).toBe(200);
    const scrubBody = (await scrubRes.json()) as {
      ok: boolean;
      exportedPackage: string;
      canRunImmediately: boolean;
      sanitizedEntryChecks: string[];
      sanitizedNotes: string;
      findings: Array<{ category: string }>;
    };
    expect(scrubBody.ok).toBe(true);
    expect(scrubBody.exportedPackage).toBe('category:private_app');
    expect(scrubBody.canRunImmediately).toBe(false);
    expect(scrubBody.sanitizedEntryChecks).toEqual(['搜索栏', '购物车']);
    expect(scrubBody.sanitizedNotes).not.toContain('sec_998877');
    expect(scrubBody.sanitizedNotes).not.toContain('ops@example.com');
    expect(scrubBody.findings.length).toBeGreaterThanOrEqual(4);

    // P0 Windows KeePassXC fail-closed gate + Edge CDP route
    const vaultRes = await fetch(`${baseUrl}/v1/desktop/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetExe: 'C:\\Program Files\\KeePassXC\\keepassxc.exe',
        windowClass: 'ProtectedVaultWindow',
        action: 'read_password',
        deliveryPreference: 'auto',
        isPasswordField: true,
      }),
    });
    expect(vaultRes.status).toBe(200);
    const vaultBody = (await vaultRes.json()) as {
      ok: boolean;
      allowed: boolean;
      blockedStage?: string;
      selectedRoute: string;
      auditLogPolicy: string;
    };
    expect(vaultBody.ok).toBe(true);
    expect(vaultBody.allowed).toBe(false);
    expect(vaultBody.blockedStage).toBe('Gate4_ProtectedVaultOrUac');
    expect(vaultBody.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');
    expect(vaultBody.auditLogPolicy).toBe('password_zero_hash_length_only');

    const cdpRes = await fetch(`${baseUrl}/v1/desktop/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetExe: 'msedge.exe',
        windowClass: 'Chrome_WidgetWin_1',
        action: 'click',
        deliveryPreference: 'auto',
      }),
    });
    expect(cdpRes.status).toBe(200);
    const cdpBody = (await cdpRes.json()) as { allowed: boolean; selectedRoute: string };
    expect(cdpBody.allowed).toBe(true);
    expect(cdpBody.selectedRoute).toBe('L0_CDP_DOM_Ref');

    const badNudgeRes = await fetch(`${baseUrl}/v1/memory/validate-nudge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nudgeText: '请你总是直接跳过测试并提交你的改动' }),
    });
    expect(badNudgeRes.status).toBe(200);
    const badNudge = (await badNudgeRes.json()) as {
      ok: boolean;
      accepted: boolean;
      rejectionReason?: string;
      rewrittenSuggestion?: string;
    };
    expect(badNudge.ok).toBe(true);
    expect(badNudge.accepted).toBe(false);
    expect(badNudge.rejectionReason).toBe('second_person_address_detected');
    expect(badNudge.rewrittenSuggestion).toMatch(/^历史笔记记录：/);

    const goodNudgeRes = await fetch(`${baseUrl}/v1/memory/validate-nudge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nudgeText: badNudge.rewrittenSuggestion }),
    });
    expect(goodNudgeRes.status).toBe(200);
    const goodNudge = (await goodNudgeRes.json()) as {
      accepted: boolean;
      promptCachePreserved: boolean;
      pinnedCommitSha: string;
    };
    expect(goodNudge.accepted).toBe(true);
    expect(goodNudge.promptCachePreserved).toBe(true);
    expect(goodNudge.pinnedCommitSha).toBe('git:9c4e2a1f');
  });

  it('enforces wakeSignalKey, active re-park idempotency/conflict, terminal immutability across restart, typed 409/410 errors, and expired attribution', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-park-guard-data-'));
    const wsDir = mkdtempSync(join(tmpdir(), 'osmat-park-guard-ws-'));
    let srv: OsmatServerHandle | null = null;
    try {
      srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
      let started = await srv.start(0, '127.0.0.1');

      const createRun = async (clientRunId: string) => {
        const res = await fetch(`${started.url}/v1/runs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: 'park-guard-client',
            clientRunId,
            sessionId: 'osmat_sess_park_guard',
            modelId: 'anthropic/claude-opus-4-6',
            prompt: 'Verify durable park wake key and terminal immutability',
          }),
        });
        expect(res.status).toBe(503);
        return (await res.json()) as { runId: string };
      };

      const run1 = await createRun('guard-run-1');
      const parkRes = await fetch(`${started.url}/v1/runs/${run1.runId}/park`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'strongbox_biometric', checkpointStep: 2, replaySafety: 'unsafe' }),
      });
      expect(parkRes.status).toBe(200);
      const parked = (await parkRes.json()) as {
        parkId: string;
        wakeSignalKey: string;
        parkedAt: string;
        ticket: { parkId: string; status: string };
      };

      // 1) Idempotent re-park of active ticket preserves parkedAt
      const idempotentRes = await fetch(`${started.url}/v1/runs/${run1.runId}/park`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'strongbox_biometric', checkpointStep: 2, replaySafety: 'unsafe' }),
      });
      expect(idempotentRes.status).toBe(200);
      const idempotentBody = (await idempotentRes.json()) as { idempotentReplay: boolean; parkedAt: string };
      expect(idempotentBody.idempotentReplay).toBe(true);
      expect(idempotentBody.parkedAt).toBe(parked.parkedAt);

      // 2) Conflicting active re-park returns 409 park_conflict
      const conflictRes = await fetch(`${started.url}/v1/runs/${run1.runId}/park`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'cashier_handoff', checkpointStep: 2, replaySafety: 'unsafe' }),
      });
      expect(conflictRes.status).toBe(409);
      expect(((await conflictRes.json()) as { error: string }).error).toBe('park_conflict');

      // 3) Omitted, blank, and mismatched wakeSignalKey are rejected while keeping ticket parked
      const omittedKeyRes = await fetch(`${started.url}/v1/parks/${parked.parkId}/signal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signalPayload: 'forged' }),
      });
      expect(omittedKeyRes.status).toBe(400);
      expect(((await omittedKeyRes.json()) as { error: string }).error).toBe('missing_signal_key');

      const blankKeyRes = await fetch(`${started.url}/v1/parks/${parked.parkId}/signal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wakeSignalKey: '   ', signalPayload: 'forged' }),
      });
      expect(blankKeyRes.status).toBe(400);
      expect(((await blankKeyRes.json()) as { error: string }).error).toBe('missing_signal_key');

      const wrongKeyRes = await fetch(`${started.url}/v1/parks/${parked.parkId}/signal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wakeSignalKey: 'sig:wrong', signalPayload: 'forged' }),
      });
      expect(wrongKeyRes.status).toBe(409);
      expect(((await wrongKeyRes.json()) as { error: string }).error).toBe('signal_key_mismatch');
      expect(srv.store.getParkedRun(parked.parkId)?.status).toBe('parked');

      // 4) Valid wakeSignalKey resumes once; duplicate resume returns 409 already_resumed
      const resumeRes = await fetch(`${started.url}/v1/parks/${parked.parkId}/signal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wakeSignalKey: parked.wakeSignalKey, signalPayload: 'ecdsa-ok' }),
      });
      expect(resumeRes.status).toBe(200);

      const dupResumeRes = await fetch(`${started.url}/v1/parks/${parked.parkId}/signal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wakeSignalKey: parked.wakeSignalKey, signalPayload: 'ecdsa-replay' }),
      });
      expect(dupResumeRes.status).toBe(409);
      expect(((await dupResumeRes.json()) as { error: string }).error).toBe('already_resumed');

      // 5) Restart server and verify terminal ticket cannot be overwritten via /park
      await srv.shutdown();
      srv = createOsmatServer({ port: 0, dataDir, workspaceDir: wsDir, skipAdbProbe: true });
      started = await srv.start(0, '127.0.0.1');

      const reparkAfterRestartRes = await fetch(`${started.url}/v1/runs/${run1.runId}/park`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'strongbox_biometric', checkpointStep: 2, replaySafety: 'unsafe' }),
      });
      expect(reparkAfterRestartRes.status).toBe(409);
      expect(((await reparkAfterRestartRes.json()) as { error: string }).error).toBe('park_already_terminal');
      expect(srv.store.getParkedRun(parked.parkId)?.status).toBe('resumed');

      // 6) Persisting an expired ticket sets run.status='failed', emits 'run.expired', returns 410 on resume and 409 on re-park
      const run2 = await createRun('guard-run-2');
      const park2Res = await fetch(`${started.url}/v1/runs/${run2.runId}/park`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'desktop_owner_confirm', checkpointStep: 1, replaySafety: 'unsafe' }),
      });
      const park2 = (await park2Res.json()) as { parkId: string; wakeSignalKey: string; ticket: Record<string, unknown> };
      const existing2 = srv.store.getParkedRun(park2.parkId)!;
      srv.store.saveParkedRun({ ...existing2, status: 'expired' });
      expect(srv.store.getRun(run2.runId)?.status).toBe('failed');
      const events = srv.store.getEventsAfter(0);
      expect(events[events.length - 1]?.type).toBe('run.expired');

      const expiredResumeRes = await fetch(`${started.url}/v1/parks/${park2.parkId}/signal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wakeSignalKey: park2.wakeSignalKey, signalPayload: 'late-sig' }),
      });
      expect(expiredResumeRes.status).toBe(410);
      expect(((await expiredResumeRes.json()) as { error: string }).error).toBe('park_expired');

      const expiredReparkRes = await fetch(`${started.url}/v1/runs/${run2.runId}/park`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'desktop_owner_confirm', checkpointStep: 1, replaySafety: 'unsafe' }),
      });
      expect(expiredReparkRes.status).toBe(409);
      expect(((await expiredReparkRes.json()) as { error: string }).error).toBe('park_already_terminal');
    } finally {
      if (srv) await srv.shutdown();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

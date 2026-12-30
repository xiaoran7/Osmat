import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

interface DesktopEvaluateResponse {
  ok: boolean;
  allowed: boolean;
  blockedStage?: string;
  selectedRoute: string;
}

describe('@osmat/server POST /v1/desktop/evaluate Gate-4 fail-closed parity', () => {
  let hub: OsmatServerHandle;
  let baseUrl = '';
  let tempWs = '';

  beforeAll(async () => {
    tempWs = mkdtempSync(join(tmpdir(), 'osmat-desktop-eval-'));
    hub = createOsmatServer({ port: 0, workspaceDir: tempWs, skipAdbProbe: true });
    const started = await hub.start(0, '127.0.0.1');
    baseUrl = started.url;
  });

  afterAll(async () => {
    await hub.shutdown();
    if (tempWs) rmSync(tempWs, { recursive: true, force: true });
  });

  async function postEvaluate(payload: Record<string, unknown>): Promise<DesktopEvaluateResponse> {
    const res = await fetch(`${baseUrl}/v1/desktop/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as DesktopEvaluateResponse;
  }

  it('fails closed with Gate4_UnverifiedProcessIdentity when targetExe is omitted, blank, or unknown', async () => {
    const payloads: Array<Record<string, unknown>> = [
      { windowClass: 'Chrome_WidgetWin_1', action: 'click', deliveryPreference: 'auto' },
      { targetExe: '', windowClass: 'Chrome_WidgetWin_1', action: 'click', deliveryPreference: 'auto' },
      { targetExe: '   ', windowClass: 'Chrome_WidgetWin_1', action: 'click', deliveryPreference: 'auto' },
      { targetExe: 'unknown', windowClass: 'Chrome_WidgetWin_1', action: 'click', deliveryPreference: 'auto' },
      { targetExe: 'unknown.exe', windowClass: 'Chrome_WidgetWin_1', action: 'click', deliveryPreference: 'auto' },
    ];

    for (const payload of payloads) {
      const body = await postEvaluate(payload);
      expect(body.ok).toBe(true);
      expect(body.allowed).toBe(false);
      expect(body.blockedStage).toBe('Gate4_UnverifiedProcessIdentity');
      expect(body.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');
    }
  });

  it('blocks synced credential/security executables and runner SelfSet binaries fail-closed', async () => {
    for (const targetExe of [
      'keeper.exe',
      'pinentry.exe',
      'git-credential-manager.exe',
      'securityhealthui.exe',
      'lsass.exe',
    ]) {
      const body = await postEvaluate({
        targetExe,
        windowClass: 'Win32ClassicDialog',
        action: 'click',
        deliveryPreference: 'auto',
      });
      expect(body.ok).toBe(true);
      expect(body.allowed).toBe(false);
      expect(body.blockedStage).toBe('Gate4_ProtectedVaultOrUac');
      expect(body.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');
    }

    for (const targetExe of ['osmat.exe', 'osmat-runner.exe', 'agenthub-runner.exe']) {
      const body = await postEvaluate({
        targetExe,
        windowClass: 'Chrome_WidgetWin_1',
        action: 'click',
        deliveryPreference: 'auto',
      });
      expect(body.ok).toBe(true);
      expect(body.allowed).toBe(false);
      expect(body.blockedStage).toBe('Gate4_SelfSetPromptInjection');
      expect(body.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');
    }
  });

  it('continues to allow explicitly identified non-protected desktop targets', async () => {
    const body = await postEvaluate({
      targetExe: 'chrome.exe',
      windowClass: 'Chrome_WidgetWin_1',
      action: 'click',
      deliveryPreference: 'auto',
    });
    expect(body.ok).toBe(true);
    expect(body.allowed).toBe(true);
    expect(body.selectedRoute).toBe('L0_CDP_DOM_Ref');
  });
});

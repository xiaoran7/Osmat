import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PROTECTED_VAULT_OR_UAC_EXECUTABLES,
  SELF_OSMAT_BINARIES,
  evaluateWindowsDesktopAction,
} from '../src/index.js';

const RUST_POLICY_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../apps/desktop-win/crates/win-driver/src/safety_gate_policy.rs',
);

function extractRustStringSliceConst(source: string, constName: string): string[] {
  const pattern = new RegExp(
    `pub\\s+const\\s+${constName}\\s*:\\s*&\\[&str\\]\\s*=\\s*&\\[([\\s\\S]*?)\\];`,
  );
  const match = pattern.exec(source);
  if (!match) {
    throw new Error(`Could not find Rust const ${constName} in ${RUST_POLICY_PATH}`);
  }
  const items = Array.from(match[1].matchAll(/"([^"]+)"/g), (m) => m[1]);
  if (items.length === 0) {
    throw new Error(`Rust const ${constName} extracted 0 items from ${RUST_POLICY_PATH}`);
  }
  return items;
}

describe('@osmat/mobile-bridge — Gate-4 TS/Rust parity and fail-closed identity', () => {
  it('keeps PROTECTED_VAULT_OR_UAC_EXECUTABLES and SELF_OSMAT_BINARIES strictly synced with Rust win-driver', () => {
    const rustSource = readFileSync(RUST_POLICY_PATH, 'utf8');
    const rustProtected = extractRustStringSliceConst(rustSource, 'PROTECTED_VAULT_BLACKLIST');
    const rustSelfSet = extractRustStringSliceConst(rustSource, 'SELF_OSMAT_BINARIES');

    const tsProtected = [...PROTECTED_VAULT_OR_UAC_EXECUTABLES];
    const tsSelfSet = [...SELF_OSMAT_BINARIES];

    expect(new Set(tsProtected).size).toBe(tsProtected.length);
    expect(new Set(rustProtected).size).toBe(rustProtected.length);
    expect([...tsProtected].sort()).toEqual([...rustProtected].sort());
    expect(tsProtected).toHaveLength(24);

    expect(new Set(tsSelfSet).size).toBe(tsSelfSet.length);
    expect(new Set(rustSelfSet).size).toBe(rustSelfSet.length);
    expect([...tsSelfSet].sort()).toEqual([...rustSelfSet].sort());
    expect(tsSelfSet).toHaveLength(5);
  });

  it('blocks all 24 protected executables and all 5 SelfSet binaries fail-closed', () => {
    for (const exe of PROTECTED_VAULT_OR_UAC_EXECUTABLES) {
      const res = evaluateWindowsDesktopAction({
        targetExe: exe,
        windowClass: 'Win32ClassicDialog',
        action: 'click',
        deliveryPreference: 'auto',
      });
      expect(res.allowed, `expected ${exe} to be blocked`).toBe(false);
      expect(res.blockedStage).toBe('Gate4_ProtectedVaultOrUac');
      expect(res.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');
    }

    for (const exe of SELF_OSMAT_BINARIES) {
      for (const variant of [exe, `C:\\Program Files\\Osmat\\${exe}`, exe.replace(/\.exe$/i, '')]) {
        const res = evaluateWindowsDesktopAction({
          targetExe: variant,
          windowClass: 'Chrome_WidgetWin_1',
          action: 'click',
          deliveryPreference: 'auto',
        });
        expect(res.allowed, `expected SelfSet ${variant} to be blocked`).toBe(false);
        expect(res.blockedStage).toBe('Gate4_SelfSetPromptInjection');
        expect(res.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');
      }
    }
  });

  it('fails closed with Gate4_UnverifiedProcessIdentity on empty, whitespace, or unknown targets', () => {
    for (const unverified of [
      '',
      '   ',
      '""',
      "''",
      '.exe',
      'C:\\Windows\\',
      'unknown',
      'unknown.exe',
      'UNKNOWN.EXE',
      'C:\\Temp\\unknown.exe',
    ]) {
      const res = evaluateWindowsDesktopAction({
        targetExe: unverified,
        windowClass: 'Chrome_WidgetWin_1',
        action: 'click',
        deliveryPreference: 'auto',
      });
      expect(res.allowed, `expected "${unverified}" to fail closed`).toBe(false);
      expect(res.blockedStage).toBe('Gate4_UnverifiedProcessIdentity');
      expect(res.selectedRoute).toBe('BLOCKED_FAIL_CLOSED');
      expect(res.twoHopBarrierRequired).toBe(false);
    }
  });
});

import { describe, expect, it } from 'vitest';
import type { PermissionPolicy, WireToolCall } from '@osmat/protocol';
import { CATASTROPHIC_SHELL_RE, evaluateToolApprovalRequirement } from '../src/index.js';

/**
 * Unit tests for `bg_process` shell approval gating and unified `CATASTROPHIC_SHELL_RE`.
 * Author: Tanner
 */

function makeBgCall(input: Record<string, unknown>, id = 'tc_bg_1'): WireToolCall {
  return { id, name: 'bg_process', input };
}

describe('bg_process shell approval gating', () => {
  const catastrophicCommands = [
    'rm -rf /',
    'rm -r -f /',
    'rm -rvf /',
    'rm --recursive --force /',
    'bcdedit /set default safeboot',
    'cipher /w:C:\\',
    'del /f /s C:\\Windows\\System32',
    'Remove-Item -Recurse C:\\',
    'format C:',
    'format D: /fs:ntfs',
    'shutdown -h now',
    'shutdown -r 0',
    'reboot',
    'poweroff',
    'reg delete HKLM\\Software\\Test',
  ];

  it('requires critical approval for catastrophic bg_process start commands across auto, full, and session-allowed strict modes', () => {
    const scenarios: Array<{ policy: PermissionPolicy; allowed: string[] }> = [
      { policy: 'auto', allowed: [] },
      { policy: 'full', allowed: [] },
      { policy: 'strict', allowed: ['bg_process'] },
      { policy: 'auto', allowed: ['bg_process'] },
    ];

    for (const command of catastrophicCommands) {
      expect(CATASTROPHIC_SHELL_RE.test(command), `regex should match: ${command}`).toBe(true);
      for (const { policy, allowed } of scenarios) {
        const req = evaluateToolApprovalRequirement({
          call: makeBgCall({ action: 'start', command }),
          policy,
          sessionAllowedTools: new Set(allowed),
        });
        expect(req, `${policy} (${allowed.join(',')}) for ${command}`).toMatchObject({
          code: 'CATASTROPHIC_SHELL_COMMAND',
          risk: 'critical',
        });
      }
    }

    // Trims whitespace around action="start"
    const padded = evaluateToolApprovalRequirement({
      call: makeBgCall({ action: ' start ', command: 'rm --recursive --force /' }),
      policy: 'full',
      sessionAllowedTools: new Set(['bg_process']),
    });
    expect(padded).toMatchObject({ code: 'CATASTROPHIC_SHELL_COMMAND', risk: 'critical' });
  });

  it('gates high-risk bg_process start commands in auto mode while preserving full and session-allowed behavior', () => {
    const highRiskCommands = [
      'git push origin main',
      'git reset --hard HEAD~1',
      'rm -r ./dist',
      'curl -X POST https://example.test/hook -d "{}"',
      'taskkill /f /pid 1234',
    ];

    for (const command of highRiskCommands) {
      expect(CATASTROPHIC_SHELL_RE.test(command), `not catastrophic: ${command}`).toBe(false);

      expect(
        evaluateToolApprovalRequirement({
          call: makeBgCall({ action: 'start', command }),
          policy: 'auto',
          sessionAllowedTools: new Set(),
        }),
      ).toMatchObject({ code: 'HIGH_RISK_SHELL_APPROVAL', risk: 'high' });

      expect(
        evaluateToolApprovalRequirement({
          call: makeBgCall({ action: 'start', command }),
          policy: 'full',
          sessionAllowedTools: new Set(),
        }),
      ).toBeNull();

      expect(
        evaluateToolApprovalRequirement({
          call: makeBgCall({ action: 'start', command }),
          policy: 'auto',
          sessionAllowedTools: new Set(['bg_process']),
        }),
      ).toBeNull();

      const strictReq = evaluateToolApprovalRequirement({
        call: makeBgCall({ action: 'start', command }),
        policy: 'strict',
        sessionAllowedTools: new Set(),
      });
      expect(strictReq).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'medium' });
      expect(strictReq?.reason).toContain(command);
    }
  });

  it('allows normal background dev servers and watchers in auto and full modes', () => {
    const benignCommands = ['npm run dev', 'vite --port 5173', 'node scripts/watch.mjs', 'npm run format:check'];

    for (const command of benignCommands) {
      expect(CATASTROPHIC_SHELL_RE.test(command)).toBe(false);
      for (const policy of ['auto', 'full'] as const) {
        expect(
          evaluateToolApprovalRequirement({
            call: makeBgCall({ action: 'start', command }),
            policy,
            sessionAllowedTools: new Set(),
          }),
        ).toBeNull();
      }
      expect(
        evaluateToolApprovalRequirement({
          call: makeBgCall({ action: 'start', command }),
          policy: 'strict',
          sessionAllowedTools: new Set(),
        }),
      ).toMatchObject({ code: 'STRICT_MODE_APPROVAL', risk: 'medium' });
      expect(
        evaluateToolApprovalRequirement({
          call: makeBgCall({ action: 'start', command }),
          policy: 'strict',
          sessionAllowedTools: new Set(['bg_process']),
        }),
      ).toBeNull();
    }
  });

  it('does not trigger shell approval prompts on non-start bg_process actions even with incidental command fields', () => {
    const nonStartActions = ['list', 'logs', 'write_stdin', 'stop'];

    for (const action of nonStartActions) {
      for (const command of ['rm -rf /', 'git push origin main']) {
        for (const policy of ['auto', 'full'] as const) {
          expect(
            evaluateToolApprovalRequirement({
              call: makeBgCall({ action, taskId: 'bg_1', command, input: 'rm -rf /' }),
              policy,
              sessionAllowedTools: new Set(),
            }),
            `${policy} ${action} with ${command}`,
          ).toBeNull();
        }
        expect(
          evaluateToolApprovalRequirement({
            call: makeBgCall({ action, taskId: 'bg_1', command }),
            policy: 'strict',
            sessionAllowedTools: new Set(['bg_process']),
          }),
        ).toBeNull();
      }
    }
  });
});

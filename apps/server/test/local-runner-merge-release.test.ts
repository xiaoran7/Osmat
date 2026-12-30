/**
 * Regression tests for clearing stale Cloud `desktop_active` on `releasing_control` bindings
 * in `local-runner-merge.ts` (`resolveMergedDesktopActive` / `normalizeLocalSessionBinding`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  buildLocalSessionEnvelope,
  mergeDedupedRemoteSessions,
  normalizeLocalSessionBinding,
} from '../src/local-runner-merge.js';

describe('local-runner-merge releasing_control occupancy guards', () => {
  it('clears stale Cloud desktop_active: true when a live local releasing_control binding omits desktop_active and last_activity_at_ms (0/20 leaks)', () => {
    let leaks = 0;
    for (let i = 0; i < 20; i++) {
      const pid = `01950000-0000-7000-8000-${String(i).padStart(12, '0')}`;
      const hid = `hub-release-guard-${i}`;
      const merged = mergeDedupedRemoteSessions(
        [{
          runner_id: 'dev_1',
          hub_session_id: hid,
          provider_session_id: pid,
          provider: 'codex',
          online: true,
          host_generation: 'gen-1',
          desktop_active: true,
          control_connected: false,
          execution_state: 'running',
          last_activity_at_ms: 1_700_000_010_000 + i,
          binding: {
            hub_session_id: hid,
            provider_session_id: pid,
            host_generation: 'gen-1',
            desktop_active: true,
            control_connected: false,
            execution_state: 'running',
            last_activity_at_ms: 1_700_000_010_000 + i,
          },
        }],
        'dev_1',
        'gen-1',
        [{
          hub_session_id: hid,
          provider_session_id: pid,
          provider: 'codex',
          host_generation: 'gen-1',
          control_connected: false,
          execution_state: 'releasing_control',
        }],
        new Map(),
      );
      expect(merged).toHaveLength(1);
      const row = merged[0]!;
      const binding = row.binding as Record<string, unknown>;
      expect(row.execution_state).toBe('releasing_control');
      expect(binding.execution_state).toBe('releasing_control');
      expect(row.desktop_active).toBe(false);
      expect(binding.desktop_active).toBe(false);
      if (row.desktop_active === true || binding.desktop_active === true) {
        leaks += 1;
      }
    }
    expect(leaks).toBe(0);
  });

  it('forces desktop_active: false in normalizeLocalSessionBinding and buildLocalSessionEnvelope for releasing_control', () => {
    const omitted = normalizeLocalSessionBinding(
      {
        hub_session_id: 'hub-rel-1',
        provider_session_id: '01950000-0000-7000-8000-000000000001',
        control_connected: false,
        execution_state: 'releasing_control',
      },
      'gen-1',
    );
    expect(omitted.desktop_active).toBe(false);

    const staleTrue = buildLocalSessionEnvelope(
      'dev_1',
      'gen-1',
      {
        hub_session_id: 'hub-rel-2',
        provider_session_id: '01950000-0000-7000-8000-000000000002',
        control_connected: false,
        execution_state: 'RELEASING_CONTROL',
        desktop_active: true,
      },
      new Map(),
    );
    expect(staleTrue.desktop_active).toBe(false);
    expect((staleTrue.binding as Record<string, unknown>).desktop_active).toBe(false);
  });

  it('preserves newer Cloud desktop_active: true when an incoming releasing_control local binding has an explicitly older timestamp', () => {
    const merged = mergeDedupedRemoteSessions(
      [{
        runner_id: 'dev_1',
        hub_session_id: 'hub-stale-rel',
        provider_session_id: '01950000-0000-7000-8000-000000000099',
        provider: 'codex',
        online: true,
        host_generation: 'gen-1',
        desktop_active: true,
        control_connected: false,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_050_000,
        binding: {
          hub_session_id: 'hub-stale-rel',
          provider_session_id: '01950000-0000-7000-8000-000000000099',
          host_generation: 'gen-1',
          desktop_active: true,
          control_connected: false,
          execution_state: 'running',
          last_activity_at_ms: 1_700_000_050_000,
        },
      }],
      'dev_1',
      'gen-1',
      [{
        hub_session_id: 'hub-stale-rel',
        provider_session_id: '01950000-0000-7000-8000-000000000099',
        provider: 'codex',
        host_generation: 'gen-1',
        control_connected: false,
        execution_state: 'releasing_control',
        last_activity_at_ms: 1_700_000_010_000,
      }],
      new Map(),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.execution_state).toBe('running');
    expect(merged[0]?.desktop_active).toBe(true);
    expect((merged[0]?.binding as Record<string, unknown>).desktop_active).toBe(true);
  });
});

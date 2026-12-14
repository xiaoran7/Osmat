/**
 * Regression tests for Cloud + Local remote session deduplication (`v279-session-dedup.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { mergeDedupedRemoteSessions } from '../src/local-runner-merge.js';

describe('mergeDedupedRemoteSessions', () => {
  it('deduplicates Cloud + Local sessions sharing either hub_session_id or provider_session_id', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-1',
        provider_session_id: 'conv-abc',
        provider: 'antigravity',
        title: 'Verify AgentHub Dovet',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_000_000,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-dup',
        provider_session_id: 'conv-abc',
        provider: 'antigravity',
        title: 'Verify AgentHub Dovet',
        control_connected: true,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_020_000,
      },
    ];
    const localSessions = [
      {
        hub_session_id: 'hub-local-3',
        provider_session_id: 'conv-abc',
        provider: 'antigravity',
        title: 'Verify AgentHub Dovet',
        control_connected: true,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_050_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(
      cloudSessions,
      'dev_1',
      'gen-local',
      localSessions,
      new Map(),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.hub_session_id).toBe('hub-local-3');
    expect(merged[0]?.execution_state).toBe('running');
  });
});

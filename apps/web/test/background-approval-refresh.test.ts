/**
 * Background native approvals must disappear once another device resolves them.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingRuntimeApproval } from '../src/types/product';

const h = vi.hoisted(() => ({ cleanup: undefined as void | (() => void) }));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: (effect: () => void | (() => void)) => {
    h.cleanup?.();
    h.cleanup = effect();
  },
}));

import { useBackgroundApprovalRefresh } from '../src/state/nativeApprovalStore';

const approval = (sessionId: string): PendingRuntimeApproval => ({
  id: `apr_${sessionId}`, runId: `run_${sessionId}`, sessionId, toolName: 'exec_shell', title: 'Confirm', detail: '', risk: 'high',
});

describe('background approval refresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('document', { hidden: false });
  });

  afterEach(() => {
    h.cleanup?.();
    h.cleanup = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('re-checks only sessions that are not open and stops once their approvals are gone', () => {
    const refresh = vi.fn(async () => false);
    useBackgroundApprovalRefresh(true, [approval('sess_a'), approval('sess_b')], 'sess_a', refresh);
    vi.advanceTimersByTime(4_000);
    expect(refresh.mock.calls).toEqual([['sess_b']]);

    useBackgroundApprovalRefresh(true, [approval('sess_a')], 'sess_a', refresh);
    vi.advanceTimersByTime(12_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('still re-checks from the welcome page and pauses while the page is hidden', () => {
    const refresh = vi.fn(async () => false);
    useBackgroundApprovalRefresh(true, [approval('sess_b')], '', refresh);
    vi.stubGlobal('document', { hidden: true });
    vi.advanceTimersByTime(4_000);
    expect(refresh).not.toHaveBeenCalled();
    vi.stubGlobal('document', { hidden: false });
    vi.advanceTimersByTime(4_000);
    expect(refresh.mock.calls).toEqual([['sess_b']]);
  });
});

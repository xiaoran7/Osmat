/**
 * Behavioral regression tests for remote timestamps (`showTimestamps` inline vs menu alignment),
 * second-level Unix timestamp normalization, `copyTextUniversal` fallbacks, and copy timer cleanup.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubMainStage } from '../src/components/AgentHubMainStage';
import { AgentHubMessageCard, createCopyFeedbackController } from '../src/components/AgentHubMessageCard';
import { copyTextUniversal } from '../src/components/MarkdownView';
import { formatEntryTime } from '../src/components/TimelineToolGroupCard';
import { I18nProvider } from '../src/i18n/messages';
import { foldRemoteEvents, type RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { readRemoteTimestamp } from '../src/lib/remoteHistoryIds';
import { mergeOptimisticTranscript } from '../src/state/agentHubFsm';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Remote message timestamps & universal clipboard feedback', () => {
  it('normalizes second-level Unix timestamps to milliseconds and keeps ISO/ms timestamps intact', () => {
    const secTs = 1_766_395_000;
    const msTs = 1_766_395_000_000;
    expect(readRemoteTimestamp({ timestamp: secTs })).toBe(msTs);
    expect(readRemoteTimestamp({ created_at: '1766395000' })).toBe(msTs);
    expect(readRemoteTimestamp({ ts: 1_766_395_000.25 })).toBe(1_766_395_000_250);
    expect(readRemoteTimestamp({ timestamp_ms: msTs })).toBe(msTs);
    expect(readRemoteTimestamp({ createdAt: '2026-12-22T09:15:00.000Z' })).toBe('2026-12-22T09:15:00.000Z');
    expect(readRemoteTimestamp({ timestamp: '  ' })).toBeUndefined();
    expect(readRemoteTimestamp({ timestamp: 0 })).toBeUndefined();
    expect(readRemoteTimestamp({ timestamp: Number.NaN })).toBeUndefined();
    expect(readRemoteTimestamp(null)).toBeUndefined();

    // Normalized second-level timestamp formats to the same 2025/2026 wall-clock time as ms, not 1970.
    expect(formatEntryTime(readRemoteTimestamp({ timestamp: secTs }))).toBe(formatEntryTime(msTs));
    expect(new Date(readRemoteTimestamp({ timestamp: secTs }) as number).getUTCFullYear()).toBeGreaterThanOrEqual(2025);
  });

  it('propagates real optional timestamps and aligns showTimestamps inline toggle with native timeline', () => {
    const isoTs = '2026-12-22T09:15:00.000Z';
    const secTs = 1_766_395_000;
    const expectedIsoLabel = formatEntryTime(isoTs);
    const expectedSecLabel = formatEntryTime(secTs * 1000);
    expect(expectedIsoLabel).not.toBe('');

    const folded = foldRemoteEvents(
      [{
        cursor: 1,
        runner_id: 'r1',
        payload: {
          type: 'event',
          event: {
            kind: 'history/snapshot',
            binding: { hub_session_id: 's1' },
            raw: {
              params: {
                items: [
                  { id: 'u1', kind: 'message', role: 'user', text: 'Check logs', timestamp: isoTs },
                  { id: 'a1', kind: 'message', role: 'assistant', text: 'Logs look clean.', timestamp: secTs },
                  { id: 'a2', kind: 'message', role: 'assistant', text: 'No timestamp here.' },
                ],
              },
            },
          },
        },
      }],
      's1',
    );
    expect(folded.items.find((it) => it.id.endsWith('u1'))?.timestamp).toBe(isoTs);
    expect(folded.items.find((it) => it.id.endsWith('a1'))?.timestamp).toBe(secTs * 1000);
    expect(folded.items.find((it) => it.id.endsWith('a2'))?.timestamp).toBeUndefined();

    const frame = (cursor: number, kind: string, params: Record<string, unknown>) => ({
      cursor, runner_id: 'r1', payload: { type: 'event', event: { kind, hub_session_id: 's1', raw: { params } } },
    });
    const entry = (id: string, text: string, timestamp: string | number) =>
      ({ id, kind: 'message', role: 'assistant', text, timestamp });
    const repeated = foldRemoteEvents([frame(1, 'history/snapshot', { items: [
      entry('same-2', 'First', isoTs), entry('same', 'Second', secTs), entry('same', 'Third', secTs + 60),
    ] })], 's1').items;
    expect(new Set(repeated.map((it) => it.id)).size).toBe(3);
    expect(repeated.map((it) => it.timestamp)).toEqual([isoTs, secTs * 1000, (secTs + 60) * 1000]);

    const history = frame(1, 'history/snapshot', { items: [entry('a1', 'Logs', isoTs)] });
    const delta = frame(2, 'item/agentMessage/delta', { itemId: 'a1', delta: ' look' });
    const completed = frame(3, 'item/completed', { item: { type: 'agentMessage', id: 'a1', text: 'Logs look clean.' } });
    const continued = [[history, delta], [history, delta, completed]].map((events) => foldRemoteEvents(events, 's1').items);
    expect(continued.map((items) => items.map((it) => [it.id, it.text, it.timestamp]))).toEqual([
      [['r1::s1::a1', 'Logs look', isoTs]], [['r1::s1::a1', 'Logs look clean.', isoTs]],
    ]);

    const optimisticTs = 1_766_395_000_000;
    const merged = mergeOptimisticTranscript([], [{
      id: 'opt-1', runnerId: 'r1', hubSessionId: 's1', text: 'Queued prompt', createdAt: optimisticTs, status: 'sending',
    }], 'r1', 's1');
    expect(merged[0]?.timestamp).toBe(optimisticTs);

    const hub = {
      configured: true, browserOnline: true, streamState: 'connected', controlPhase: 'controlled',
      cmdBusy: false, loadingHistory: false, hasPendingOptimisticPrompt: false,
      activeRunner: { id: 'r1', deviceName: 'demo-pc', online: true },
      activeItems: [
        { id: 'u1', kind: 'user', text: 'Hello', timestamp: isoTs },
        { id: 'a1', kind: 'assistant', text: 'Timestamped reply.', timestamp: secTs * 1000 },
        { id: 'u2', kind: 'user', text: 'No time' },
        { id: 'a2', kind: 'assistant', text: 'Untimestamped reply.' },
      ],
      activePlanSteps: [], activePendingApprovals: [], activePendingQuestions: [],
      queue: { items: [], attachments: [], setAttachments: () => {} },
      resolvingIds: new Set<string>(), pendingCountForSession: () => 0,
      runners: [{ id: 'r1', deviceName: 'demo-pc', online: true }], sessions: [],
      refreshActiveHistory: async () => {}, sendOptimisticPrompt: async () => true, sendSessionCommand: async () => true,
      resolveApproval: async () => true, answerQuestion: async () => true, retryOptimisticPrompt: async () => true, dismissOptimisticPrompt: () => {},
    } as unknown as AgentHubGlobalStore;
    const session: RemoteSessionInfo = {
      runnerId: 'r1', hubSessionId: 's1', title: 'Timestamp Test', agent: 'codex',
      workspacePath: 'D:/DemoSpace', executionState: 'idle', controlConnected: true, hostGeneration: 'g1', online: true,
    };
    const renderStage = (showTimestamps: boolean) => renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubMainStage, { agentHub: hub, session, isMobile: false, chatPrefs: { ...DEFAULT_UI_PREFS.chat, showTimestamps } })),
    );
    const stageOn = renderStage(true);
    const escapedSec = expectedSecLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(stageOn).toContain(`<span class="tabular">${expectedSecLabel}</span>`);
    expect(stageOn.match(new RegExp(`<span class="tabular">${escapedSec}</span>`, 'g'))).toHaveLength(1);
    expect(renderStage(false)).not.toContain(`<span class="tabular">${expectedSecLabel}</span>`);

    // Card respects showTimestamp for inline header while keeping timestampLabel available for menu
    const cardShown = renderToStaticMarkup(createElement(AgentHubMessageCard, {
      item: { id: 'a1', kind: 'assistant', text: 'Done' }, agent: 'codex', runnerLabel: 'demo-pc', timestampLabel: expectedIsoLabel, showTimestamp: true,
    }));
    const cardHiddenInline = renderToStaticMarkup(createElement(AgentHubMessageCard, {
      item: { id: 'a1', kind: 'assistant', text: 'Done' }, agent: 'codex', runnerLabel: 'demo-pc', timestampLabel: expectedIsoLabel, showTimestamp: false,
    }));
    expect(cardShown).toContain(`<span class="tabular">${expectedIsoLabel}</span>`);
    expect(cardHiddenInline).not.toContain('<span class="tabular">');
  });

  it('uses copyTextUniversal fallback chain (Android bridge -> clipboard -> execCommand)', async () => {
    const bridgeCopy = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const writeText = vi.fn().mockRejectedValue(new Error('insecure context'));
    const execCommand = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    vi.stubGlobal('window', { OsmatAndroidBridge: { copyToClipboard: bridgeCopy } });
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('document', {
      createElement: () => ({ style: {}, select() {}, value: '' }),
      body: { appendChild() {}, removeChild() {} },
      execCommand,
    });

    await expect(copyTextUniversal('Copy me', '回复')).resolves.toBe(true);
    expect(bridgeCopy).toHaveBeenCalledWith('回复', 'Copy me');

    // When Android bridge declines & clipboard rejects (HTTP LAN), falls back to execCommand
    await expect(copyTextUniversal('Copy via LAN', 'Reply')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('Copy via LAN');
    expect(execCommand).toHaveBeenCalledWith('copy');

    // When all fallbacks fail, returns false cleanly
    await expect(copyTextUniversal('Failing copy', 'Reply')).resolves.toBe(false);
  });

  it('resets copied state after 1500ms, debounces rapid clicks, and cancels timers/in-flight copies on dispose', async () => {
    vi.useFakeTimers();
    const states: boolean[] = [];
    const copyFn = vi.fn<(_text: string, _label: string) => Promise<boolean>>();
    const ctrl = createCopyFeedbackController((v) => states.push(v), copyFn, 1500);

    // 1. Failed copy does not toggle copied or schedule timer
    copyFn.mockResolvedValueOnce(false);
    await expect(ctrl.copy('Hello', 'Reply')).resolves.toBe(false);
    expect(states).toEqual([]);

    // 2. Successful copy sets true then resets after 1500ms
    copyFn.mockResolvedValueOnce(true);
    await expect(ctrl.copy('Hello', 'Reply')).resolves.toBe(true);
    expect(states).toEqual([true]);

    // 3. Rapid click at 1000ms resets the 1500ms window
    await vi.advanceTimersByTimeAsync(1000);
    copyFn.mockResolvedValueOnce(true);
    await expect(ctrl.copy('Hello', 'Reply')).resolves.toBe(true);
    expect(states).toEqual([true, true]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(states).toEqual([true, true]);
    await vi.advanceTimersByTimeAsync(500);
    expect(states).toEqual([true, true, false]);

    // 4. Dispose cancels pending 1500ms reset timer (unmount cleanup)
    copyFn.mockResolvedValueOnce(true);
    await expect(ctrl.copy('Hello', 'Reply')).resolves.toBe(true);
    const countBeforeDispose = states.length;
    ctrl.dispose();
    await vi.advanceTimersByTimeAsync(2000);
    expect(states).toHaveLength(countBeforeDispose);

    // 5. Dispose while async copy is still pending suppresses late state transition
    let resolvePending!: (ok: boolean) => void;
    const pendingCopy = new Promise<boolean>((r) => { resolvePending = r; });
    const states2: boolean[] = [];
    const ctrl2 = createCopyFeedbackController((v) => states2.push(v), () => pendingCopy, 1500);
    const run = ctrl2.copy('In-flight', 'Reply');
    ctrl2.dispose();
    resolvePending(true);
    await expect(run).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(states2).toEqual([]);
  });
});

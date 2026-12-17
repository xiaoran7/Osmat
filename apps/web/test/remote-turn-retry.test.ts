import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { LiveTurnProgress } from '../src/components/LiveTurnProgress';
import { I18nProvider } from '../src/i18n/messages';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import { firstPromptTitle } from '../src/lib/codexTranscript';
import { collectTurnRetries, reconnectLabel } from '../src/lib/remoteTurnRetry';
import { clearCachedRemoteSessionEvents, peekRemoteSession, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import { promptTitleFromEvents } from '../src/state/remoteSessionTitles';

const target = { runnerId: 'pc', hubSessionId: 'hub' };
const frame = (cursor: number, kind: string, params: object, hub = 'hub') => ({
  cursor, runner_id: 'pc', payload: { type: 'event', event: {
    kind, hub_session_id: hub, raw: { emittedAtMs: cursor * 1000, params: { turnId: 'turn', ...params } },
  } },
});
const first = frame(2, 'error', { willRetry: true, error: { message: 'Reconnecting... 1/5' } });
const second = frame(3, 'error', { error: { message: 'Reconnecting… 2/5' } });
const answer = frame(7, 'item/completed', { item: { id: 'reply', type: 'agentMessage', text: '恢复输出' } });

afterEach(clearCachedRemoteSessionEvents);

describe('Remote turn retry timing', () => {
  it('suspends the working label and elapsed time through repeated retries and background output', () => {
    const events = [first, second, frame(4, 'item/commandExecution/outputDelta', { delta: 'progress' }),
      frame(5, 'item/agentMessage/delta', {}, 'other')];
    const { items, retry } = foldRemoteEvents(events, 'hub', [], 'turn');
    expect(items.some(item => item.kind === 'system')).toBe(false);
    expect(retry).toMatchObject({ sinceMs: 2000, pausedMs: 0, attempt: '2/5' });
    const retryingText = reconnectLabel({ browserOnline: true, streamState: 'connected', activeRetry: retry }, false);
    const html = renderToStaticMarkup(createElement(I18nProvider, { locale: 'zh', setLocale: () => {} },
      createElement(LiveTurnProgress, { items: [], isTurnExecuting: true, startedAtMs: Date.now() - 50000, retryingText })));
    expect(html).toContain('正在重连 2/5');
    expect(html).not.toMatch(/remote-live-elapsed|正在处理|正在思考/);
    expect(foldRemoteEvents(events, 'hub', [], 'next').retry).toBeUndefined();
  });

  it('resumes on real output, subtracts a retry interval once and retains it across snapshot compaction', () => {
    const events = [first, second, answer];
    setCachedRemoteSessionEvents('pc', 'hub', events, 7);
    const retries = peekRemoteSession(target)?.retries;
    expect(collectTurnRetries(events, 'hub', retries).get('turn')).toEqual({ cursor: 7, pausedMs: 5000 });
    const completed = frame(12, 'turn/completed', { turn: { id: 'turn', status: 'completed', durationMs: 12000 } });
    expect(foldRemoteEvents([...events, completed], 'hub').items.at(-1)).toMatchObject({ durationMs: 7000 });
    const snapshot = frame(13, 'history/snapshot', { items: [
      { id: 'reply', kind: 'message', role: 'assistant', text: '恢复输出', turn_id: 'turn', duration_ms: 12000 },
    ] });
    setCachedRemoteSessionEvents('pc', 'hub', [snapshot], 13);
    expect(foldRemoteEvents([snapshot], 'hub', [], null, peekRemoteSession(target)?.retries).items.at(-1)?.durationMs).toBe(7000);
    expect(foldRemoteEvents([snapshot], 'hub').items.at(-1)?.durationMs).toBe(12000);
  });

  it('keeps terminal errors even if the final message repeats an earlier retry', () => {
    for (const last of [
      frame(4, 'error', { willRetry: false, error: { message: 'Reconnecting... 1/5' } }),
      frame(4, 'turn/completed', { turn: { id: 'turn', status: 'failed' } }),
      frame(4, 'error', { error: { message: 'Request failed' } }),
    ]) {
      const folded = foldRemoteEvents([first, last], 'hub', [], 'turn');
      expect(folded.retry?.sinceMs).toBeUndefined();
      expect(folded.items.at(-1)?.kind).toBe('system');
    }
  });

  it('handles a delayed turn binding and clears anonymous retries when the next turn starts', () => {
    expect(foldRemoteEvents([first], 'hub').retry?.attempt).toBe('1/5');
    const missing = frame(2, 'error', { turnId: undefined, willRetry: true, error: { message: 'retrying' } });
    expect(foldRemoteEvents([missing], 'hub', [], 'turn').retry?.sinceMs).toBe(2000);
    expect(collectTurnRetries([missing, answer], 'hub').get('turn')?.pausedMs).toBe(5000);
    expect(collectTurnRetries([missing, frame(4, 'turn/started', { turnId: 'next' })], 'hub').size).toBe(0);
  });
});

describe('First prompt titles', () => {
  it('uses the same request from a native image prompt, live message and redacted snapshot', () => {
    const prompt = 'Osmat问题\n这个session加载不出来是为什么啊，排查原因修复\n然后处理其他问题';
    const text = `[附件 example.jpg: image/jpeg (已保存至本地临时路径: [local_path_redacted])]\n\n${prompt}`;
    const title = 'Osmat 会话加载失败';
    expect(firstPromptTitle(`# Files mentioned by the user:\n## x.png\nImage attachment: true\n## My request for Codex:\n${prompt}`)).toBe(title);
    expect(promptTitleFromEvents([frame(1, 'history/snapshot', { items: [{ role: 'user', text }] })])).toBe(title);
    expect(promptTitleFromEvents([frame(2, 'item/completed', { item: { type: 'userMessage', content: [{ text }] } })])).toBe(title);
    expect(firstPromptTitle('[附件 secret.jpg: image/jpeg')).toBe('');
    expect(firstPromptTitle('请帮我优化图库滚动。还有别的事情')).toBe('优化图库滚动');
  });
});

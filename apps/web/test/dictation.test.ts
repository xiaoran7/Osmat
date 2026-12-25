import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { canFinishDictation, visibilityDictationAction } from '../src/components/ComposerToolbar';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';
import type { OsmatProductStore } from '../src/types/product';
import { dictationLanguage, insertDictation, startDictation } from '../src/utils/dictation';

let mockedVoiceActive: boolean | null = null;
const observedVoiceScopes: Array<string | null> = [];

vi.mock('../src/components/ComposerToolbar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/ComposerToolbar')>();
  return {
    ...actual,
    useComposerVoice: (...args: Parameters<typeof actual.useComposerVoice>) => {
      observedVoiceScopes.push(args[0]);
      if (mockedVoiceActive === null) return actual.useComposerVoice(...args);
      return {
        active: mockedVoiceActive,
        controls: createElement('div', { className: mockedVoiceActive ? 'composer-dictation' : 'composer-mic' }),
      };
    },
  };
});

class TestRecognizer {
  lang = '';
  interimResults = false;
  start = vi.fn();
  stop = vi.fn();
  abort = vi.fn();
  onstart!: () => void;
  onspeechend!: () => void;
  onresult!: (event: { results: { isFinal: boolean; 0: { transcript: string } }[] }) => void;
  onerror!: (event: { error: string }) => void;
  onend!: () => void;

  result(transcript: string, isFinal: boolean) {
    this.onresult({ results: [{ isFinal, 0: { transcript } }] });
  }
}

function browserVoice() {
  const recognizer = new TestRecognizer();
  vi.stubGlobal('window', { webkitSpeechRecognition: function () { return recognizer; } });
  const notify = vi.fn();
  const session = startDictation('zh-CN', notify);
  return { session, recognizer, notify };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('composer dictation', () => {
  it('uses the first matching regional preference and keeps script information', () => {
    const languages = ['fr-CA', 'en-GB', 'zh-Hant-HK', 'en-AU'];
    expect(dictationLanguage('en', languages)).toBe('en-GB');
    expect(dictationLanguage('zh', languages)).toBe('zh-Hant-HK');
    expect(dictationLanguage('zh', ['zh-Hant'])).toBe('zh-Hant-TW');
    expect(dictationLanguage('en', ['en-CA-u-hc-h23'])).toBe('en-CA');
  });

  it('uses the locale default when the device only lists unrelated languages', () => {
    for (const locale of ['en', 'zh'] as const) {
      const result = new Intl.Locale(dictationLanguage(locale, ['de-DE']));
      expect(result.language).toBe(locale);
      expect(result.region).toBe(new Intl.Locale(locale).maximize().region);
    }
  });

  it('inserts the transcript at the caret without removing either side of the draft', () => {
    expect(insertDictation('请检查问题\n保留原文', 3, ' 这个 ')).toEqual({ value: '请检查这个问题\n保留原文', cursor: 5 });
    expect(insertDictation('reviewchanges', 6, 'my')).toEqual({ value: 'review my changes', cursor: 9 });
    expect(insertDictation('第一行\n', 4, 'second line')).toEqual({ value: '第一行\nsecond line', cursor: 15 });
    expect(insertDictation('打开，继续', 2, 'Osmat')).toEqual({ value: '打开Osmat，继续', cursor: 7 });
    expect(insertDictation('run .', 4, ' test ')).toEqual({ value: 'run test.', cursor: 8 });
  });

  it('shows interim text separately, waits for the final result after stop and delivers it once', () => {
    const { session, recognizer, notify } = browserVoice();
    expect(recognizer.start).toHaveBeenCalledOnce();
    expect(recognizer.lang).toBe('zh-CN');
    expect(recognizer.interimResults).toBe(true);
    recognizer.onstart();
    recognizer.result('看', false);
    session.stop();
    expect(recognizer.stop).toHaveBeenCalledOnce();
    recognizer.result('看看这个', true);
    recognizer.result('看看这个', true);
    recognizer.onend();
    expect(notify.mock.calls.flat()).toEqual([
      { phase: 'listening' }, { phase: 'partial', text: '看' }, { phase: 'final', text: '看看这个' },
    ]);
  });

  it('discards late results and end callbacks after cancellation', () => {
    const { session, recognizer, notify } = browserVoice();
    session.cancel();
    recognizer.result('另一条会话', true);
    recognizer.onerror({ error: 'aborted' });
    recognizer.onend();
    expect(recognizer.abort).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
  });

  it('reports permission denial once and detects unavailable browsers', () => {
    const { recognizer, notify } = browserVoice();
    recognizer.onerror({ error: 'not-allowed' });
    recognizer.onend();
    expect(notify).toHaveBeenCalledExactlyOnceWith({ phase: 'error', text: 'not-allowed' });
    vi.stubGlobal('window', {});
    expect(() => startDictation('en-US', notify)).toThrow('unsupported');
  });

  it('keeps browser dictation active when results is empty', () => {
    const { session, recognizer, notify } = browserVoice();
    recognizer.onstart();
    recognizer.onresult({ results: [] });
    recognizer.result('继续说', false);
    session.stop();
    recognizer.result('继续说完', true);
    expect(notify.mock.calls.flat()).toEqual([
      { phase: 'listening' },
      { phase: 'partial', text: '继续说' },
      { phase: 'final', text: '继续说完' },
    ]);
  });

  it.each(['onend', 'no-speech', 'timeout', 'empty-timeout'] as const)(
    'handles browser stop fallback once on %s and ignores late onstart',
    outcome => {
      vi.useFakeTimers();
      const { session, recognizer, notify } = browserVoice();
      recognizer.onstart();
      if (outcome !== 'empty-timeout') recognizer.result('草稿预览', false);
      session.stop();
      recognizer.onstart();
      if (outcome === 'onend') recognizer.onend();
      if (outcome === 'no-speech') recognizer.onerror({ error: 'no-speech' });
      vi.advanceTimersByTime(6000);
      recognizer.onend();
      recognizer.result('迟到文本', true);
      expect(notify).toHaveBeenCalledTimes(outcome === 'empty-timeout' ? 2 : 3);
      expect(notify.mock.lastCall?.[0]).toEqual(
        outcome === 'empty-timeout'
          ? { phase: 'error', text: 'no-speech' }
          : { phase: 'final', text: '草稿预览' },
      );
      if (outcome === 'timeout' || outcome === 'empty-timeout') {
        expect(recognizer.abort).toHaveBeenCalledOnce();
      }
    },
  );

  it('clears the browser stop timeout and rescues preview if recognition.stop() throws synchronously', () => {
    vi.useFakeTimers();
    const { session, recognizer, notify } = browserVoice();
    recognizer.stop.mockImplementationOnce(() => { throw new Error('InvalidStateError'); });
    recognizer.onstart();
    recognizer.result('同步异常前草稿', false);
    expect(() => session.stop()).not.toThrow();
    vi.advanceTimersByTime(7000);
    recognizer.onend();
    expect(recognizer.abort).not.toHaveBeenCalled();
    expect(notify.mock.calls.flat()).toEqual([
      { phase: 'listening' },
      { phase: 'partial', text: '同步异常前草稿' },
      { phase: 'final', text: '同步异常前草稿' },
    ]);
  });

  it('clears the browser stop timeout and suppresses late callbacks on cancel', () => {
    vi.useFakeTimers();
    const { session, recognizer, notify } = browserVoice();
    recognizer.onstart();
    recognizer.result('取消前草稿', false);
    session.stop();
    session.cancel();
    vi.advanceTimersByTime(7000);
    recognizer.onend();
    recognizer.result('迟到文本', true);
    expect(recognizer.abort).toHaveBeenCalledOnce();
    expect(notify.mock.calls.flat()).toEqual([
      { phase: 'listening' },
      { phase: 'partial', text: '取消前草稿' },
    ]);
  });

  it('keeps mobile local composer expanded and preserves dictation scope while voice input is active', () => {
    const mockStore = {
      activeSession: { sessionId: 'sess_local_1', workspacePath: '', workspaceLabel: '' },
      streamingRun: null,
      sessions: [],
      models: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic' }],
      agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
      workspaces: [],
      selectedModelId: 'anthropic/claude-opus-4-6',
      selectedAgentId: 'osmat',
      selectedWorkspacePath: '',
      strengthProfile: 'auto',
      harnessMode: 'auto',
      effortLevel: 'medium',
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'android', workspaceRoot: '' },
      isRunning: false,
      runningSessionId: '',
      quotes: [],
      attachedImages: [],
      queuedPrompt: '',
      queuedPrompts: [],
      pendingApproval: null,
      skills: [],
      settings: { defaultModelId: 'anthropic/claude-opus-4-6' },
      setComposerText: () => {},
      clearQuotes: () => {},
      pushToast: () => {},
      sendPrompt: async () => {},
    } as unknown as OsmatProductStore;

    try {
      observedVoiceScopes.length = 0;
      mockedVoiceActive = true;
      const activeHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(OsmatRemoteComposer, {
            store: mockStore,
            isMobile: true,
            stageVisible: true,
            folded: true,
          }),
        ),
      );
      expect(observedVoiceScopes.at(-1)).toBeTruthy();
      expect(activeHtml).not.toContain('composer-folded-row');
      expect(activeHtml).toContain('composer-dictation');
      expect(activeHtml).toContain('<textarea');

      mockedVoiceActive = false;
      const idleFoldedHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh', setLocale: () => {} },
          createElement(OsmatRemoteComposer, {
            store: mockStore,
            isMobile: true,
            stageVisible: true,
            folded: true,
          }),
        ),
      );
      expect(observedVoiceScopes.at(-1)).toBeTruthy();
      expect(idleFoldedHtml).toContain('composer-folded-row');
      expect(idleFoldedHtml).not.toContain('<textarea');
    } finally {
      mockedVoiceActive = null;
      observedVoiceScopes.length = 0;
    }
  });

  it('prefers Android recognition and ignores events belonging to other requests', () => {
    const android = { startDictation: vi.fn(), finishDictation: vi.fn() };
    const host = Object.assign(new EventTarget(), { OsmatAndroidBridge: android, SpeechRecognition: TestRecognizer });
    vi.stubGlobal('window', host);
    const notify = vi.fn();
    const session = startDictation('zh-CN', notify);
    const [id, language] = android.startDictation.mock.calls[0]!;
    expect(language).toBe('zh-CN');
    const result = (key: string) => host.dispatchEvent(new CustomEvent('osmat-dictation', {
      detail: { id: key, phase: 'final', text: '输入草稿' },
    }));
    session.stop();
    expect(android.finishDictation).toHaveBeenCalledWith(id, false);
    result('old');
    result(id);
    result(id);
    expect(notify).toHaveBeenCalledExactlyOnceWith({ id, phase: 'final', text: '输入草稿' });
  });

  it('cancels Windows recognition and removes its listener before another draft can receive it', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const host = Object.assign(new EventTarget(), { __TAURI_INTERNALS__: { invoke } });
    vi.stubGlobal('window', host);
    const notify = vi.fn();
    const session = startDictation('en-US', notify);
    const { id } = invoke.mock.calls[0]![1];
    expect(invoke).toHaveBeenCalledWith('osmat_start_dictation', { id, language: 'en-US' });
    session.cancel();
    expect(invoke).toHaveBeenCalledWith('osmat_finish_dictation', { id, cancel: true });
    host.dispatchEvent(new CustomEvent('osmat-dictation', { detail: { id, phase: 'final', text: 'late' } }));
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(['empty', 'timeout', 'cancel', 'normal', 'denied'])('finishes native dictation once on %s', outcome => {
    vi.useFakeTimers();
    const invoke = vi.fn().mockResolvedValue(undefined);
    const host = Object.assign(new EventTarget(), { __TAURI_INTERNALS__: { invoke } });
    vi.stubGlobal('window', host);
    const notify = vi.fn();
    const session = startDictation('zh-CN', notify);
    const { id } = invoke.mock.calls[0]![1];
    const send = (phase: string, text: string) =>
      host.dispatchEvent(new CustomEvent('osmat-dictation', { detail: { id, phase, text } }));
    send('partial', '语音草稿');
    session.stop();
    if (outcome === 'cancel') session.cancel();
    if (outcome === 'empty') send('final', '');
    if (outcome === 'normal') send('final', '修正后的草稿');
    if (outcome === 'denied') send('error', 'not-allowed');
    vi.advanceTimersByTime(7000);
    send('final', '迟到的内容');
    expect(notify).toHaveBeenCalledTimes(outcome === 'cancel' ? 1 : 2);
    if (outcome === 'cancel') return;
    expect(notify.mock.lastCall?.[0]).toMatchObject(outcome === 'denied'
      ? { phase: 'error', text: 'not-allowed' }
      : { phase: 'final', text: outcome === 'normal' ? '修正后的草稿' : '语音草稿' });
  });

  it.each(['audio-capture', 'aborted'] as const)(
    'rescues non-empty preview once on native %s interruption and emits error when preview is empty',
    code => {
      const android = { startDictation: vi.fn(), finishDictation: vi.fn() };
      const host = Object.assign(new EventTarget(), { OsmatAndroidBridge: android });
      vi.stubGlobal('window', host);

      const notifyWithPreview = vi.fn();
      startDictation('zh-CN', notifyWithPreview);
      const [id1] = android.startDictation.mock.calls[0]!;
      host.dispatchEvent(new CustomEvent('osmat-dictation', { detail: { id: id1, phase: 'partial', text: '来电前的口述' } }));
      host.dispatchEvent(new CustomEvent('osmat-dictation', { detail: { id: id1, phase: 'error', text: code } }));
      host.dispatchEvent(new CustomEvent('osmat-dictation', { detail: { id: id1, phase: 'final', text: '迟到覆盖' } }));
      expect(notifyWithPreview.mock.calls.flat()).toEqual([
        { id: id1, phase: 'partial', text: '来电前的口述' },
        { phase: 'final', text: '来电前的口述' },
      ]);

      const notifyEmpty = vi.fn();
      startDictation('zh-CN', notifyEmpty);
      const [id2] = android.startDictation.mock.calls[1]!;
      host.dispatchEvent(new CustomEvent('osmat-dictation', { detail: { id: id2, phase: 'error', text: code } }));
      expect(notifyEmpty).toHaveBeenCalledExactlyOnceWith({ id: id2, phase: 'error', text: code });
    },
  );

  it.each(['audio-capture', 'aborted'] as const)(
    'rescues non-empty preview once on browser %s interruption',
    code => {
      const { recognizer, notify } = browserVoice();
      recognizer.onstart();
      recognizer.result('切后台前草稿', false);
      recognizer.onerror({ error: code });
      recognizer.onend();
      recognizer.result('迟到重复', true);
      expect(notify.mock.calls.flat()).toEqual([
        { phase: 'listening' },
        { phase: 'partial', text: '切后台前草稿' },
        { phase: 'final', text: '切后台前草稿' },
      ]);
    },
  );

  it('triggers graceful finish on visibilitychange when text was captured or Android native flush is available', () => {
    expect(visibilityDictationAction(false, 'listening', '你好', false)).toBe('ignore');
    expect(visibilityDictationAction(true, 'starting', '', true)).toBe('ignore');
    expect(visibilityDictationAction(true, 'listening', '', true)).toBe('finish');
    expect(visibilityDictationAction(true, 'listening', '已说内容', false)).toBe('finish');
    expect(visibilityDictationAction(true, 'listening', '   ', false)).toBe('cancel');
  });

  it('commits non-empty interim preview once on natural onspeechend -> onend without emitting no-speech', () => {
    const { recognizer, notify } = browserVoice();
    recognizer.onstart();
    recognizer.result('自然停顿后的口述', false);
    recognizer.onspeechend();
    recognizer.onend();
    recognizer.onend();
    expect(notify.mock.calls.flat()).toEqual([
      { phase: 'listening' },
      { phase: 'partial', text: '自然停顿后的口述' },
      { phase: 'processing' },
      { phase: 'final', text: '自然停顿后的口述' },
    ]);
  });

  it('commits non-empty interim preview once when onerror reports no-speech naturally', () => {
    const { recognizer, notify } = browserVoice();
    recognizer.onstart();
    recognizer.result('停顿前已识别内容', false);
    recognizer.onerror({ error: 'no-speech' });
    recognizer.onend();
    expect(notify.mock.calls.flat()).toEqual([
      { phase: 'listening' },
      { phase: 'partial', text: '停顿前已识别内容' },
      { phase: 'final', text: '停顿前已识别内容' },
    ]);
  });

  it('still emits no-speech when onend or onerror fires with empty or whitespace-only preview', () => {
    const emptyEnd = browserVoice();
    emptyEnd.recognizer.onstart();
    emptyEnd.recognizer.result('   ', false);
    emptyEnd.recognizer.onspeechend();
    emptyEnd.recognizer.onend();
    expect(emptyEnd.notify.mock.calls.flat()).toEqual([
      { phase: 'listening' },
      { phase: 'partial', text: '   ' },
      { phase: 'processing' },
      { phase: 'error', text: 'no-speech' },
    ]);

    const emptyError = browserVoice();
    emptyError.recognizer.onstart();
    emptyError.recognizer.onerror({ error: 'no-speech' });
    emptyError.recognizer.onend();
    expect(emptyError.notify.mock.calls.flat()).toEqual([
      { phase: 'listening' },
      { phase: 'error', text: 'no-speech' },
    ]);
  });

  it('preserves fatal microphone errors even when interim preview exists', () => {
    for (const code of ['not-allowed', 'network'] as const) {
      const { recognizer, notify } = browserVoice();
      recognizer.onstart();
      recognizer.result('已有预览', false);
      recognizer.onerror({ error: code });
      recognizer.onend();
      expect(notify.mock.calls.flat()).toEqual([
        { phase: 'listening' },
        { phase: 'partial', text: '已有预览' },
        { phase: 'error', text: code },
      ]);
    }
  });

  it('skips malformed browser locale tags and guards nullish preferences without throwing', () => {
    expect(dictationLanguage('zh', ['zh-'])).toBe('zh-CN');
    expect(dictationLanguage('zh', ['zh-', 'zh-Hant-TW'])).toBe('zh-Hant-TW');
    expect(dictationLanguage('en', ['en-US@posix'])).toBe('en-US');
    expect(dictationLanguage('en', ['en-US@posix', 'en-GB'])).toBe('en-GB');
    expect(dictationLanguage('zh', undefined as unknown as readonly string[])).toBe('zh-CN');
  });

  it('keeps Finish enabled during listening and during processing whenever non-empty preview exists', () => {
    expect(canFinishDictation(null, '已有文本')).toBe(false);
    expect(canFinishDictation('starting', '已有文本')).toBe(false);
    expect(canFinishDictation('listening', '')).toBe(true);
    expect(canFinishDictation('processing', '')).toBe(false);
    expect(canFinishDictation('processing', '   ')).toBe(false);
    expect(canFinishDictation('processing', '已捕获预览')).toBe(true);
  });

  it('guides users to allow microphone access without misleading system speech recognition copy on denial', () => {
    expect(MESSAGES.zh.dictation.denied).toContain('麦克风');
    expect(MESSAGES.zh.dictation.denied).not.toContain('系统语音识别');
    expect(MESSAGES.en.dictation.denied.toLowerCase()).toContain('microphone');
    expect(MESSAGES.en.dictation.denied.toLowerCase()).not.toContain('speech recognition');
  });
});

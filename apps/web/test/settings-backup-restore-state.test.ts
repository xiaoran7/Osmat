/**
 * Isolated unit and behavioral regression tests for SettingsBackupCard restore state handling:
 * - Pure classification (`validation`, `transport`, `uncertain_apply`, `refresh_partial`) and runtime preview guard
 * - 502 HTML and offline dry-run responses (no false validation-failed banner)
 * - Offline / timeout and 502 HTML apply responses (uncertain-apply warning + confirm flow cleared)
 * - Malformed `{ ok: true, preview: {} }` dry-run response (zero TypeError crashes)
 * - Rejected post-restore `refreshBootstrap()` / `refreshCommands()` (settled cleanup + partial-refresh warning)
 * - Bilingual ZH/EN rendering with zero Chinese leakage in EN and zero color emojis
 * Author: Tanner
 */
import { isValidElement, type ChangeEvent, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  active: boolean;
  locale: 'zh' | 'en';
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }>;
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
  idCounter: number;
}

const harness = vi.hoisted((): HookHarness => ({
  active: false,
  locale: 'en',
  states: [],
  refs: [],
  effects: [],
  pendingEffects: [],
  stateCursor: 0,
  refCursor: 0,
  effectCursor: 0,
  idCounter: 0,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!harness.active) return actual.useState(initial);
      const idx = harness.stateCursor++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        harness.states[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(harness.states[idx] as T)
          : next;
      };
      return [harness.states[idx] as T, setter] as const;
    },
    useRef<T>(initial: T) {
      if (!harness.active) return actual.useRef(initial);
      const idx = harness.refCursor++;
      if (!(idx in harness.refs)) harness.refs[idx] = { current: initial };
      return harness.refs[idx] as { current: T };
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (!harness.active) return actual.useEffect(fn, deps);
      const idx = harness.effectCursor++;
      const prev = harness.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        harness.pendingEffects.push({ idx, fn, deps });
      }
    },
    useId() {
      if (!harness.active) return actual.useId();
      return `:backup-restore-state-${++harness.idCounter}:`;
    },
    useContext<T>(ctx: React.Context<T>) {
      if (!harness.active) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n: () => {
      if (!harness.active) return actual.useI18n();
      const catalog = actual.getMessages(harness.locale);
      return { locale: harness.locale, t: catalog, m: catalog, setLocale: () => {} };
    },
  };
});

import type { ConfigRestoreMode, ConfigRestorePreview } from '@osmat/protocol';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import { SettingsBackupCard } from '../src/components/SettingsBackupCard';
import {
  classifyRestoreFailure,
  isConfigRestorePreview,
} from '../src/components/settingsBackupRestoreState';

function makeStoreStub(overrides?: Partial<Pick<OsmatProductStore, 'refreshBootstrap' | 'refreshCommands'>>): OsmatProductStore {
  return {
    pushToast: vi.fn(),
    refreshBootstrap: overrides?.refreshBootstrap ?? vi.fn().mockResolvedValue(undefined),
    refreshCommands: overrides?.refreshCommands ?? vi.fn().mockResolvedValue(undefined),
  } as unknown as OsmatProductStore;
}

function makePreview(mode: ConfigRestoreMode = 'merge'): ConfigRestorePreview {
  return {
    schemaVersion: 1,
    exportedAt: '2026-12-29T00:00:00.000Z',
    serverVersion: '2.11.7',
    secretsIncluded: false,
    mode,
    dryRun: true,
    summary: {
      settingsChangedFields: ['theme'],
      modelProfiles: { added: 1, updated: 0, unchanged: 0, removed: 0 },
      mcpServers: { added: 0, updated: 0, unchanged: 1, removed: 0 },
      commands: { added: 0, updated: 0, unchanged: 0, removed: 0 },
      uiPreferencesIncluded: false,
    },
    redactedFields: [],
    warnings: [],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function htmlResponse(html: string, status = 502): Response {
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

function makeFileChangeEvent(bundleJson: string): ChangeEvent<HTMLInputElement> {
  return {
    target: {
      files: [{
        name: 'backup.json',
        size: bundleJson.length,
        text: async () => bundleJson,
      }],
      value: 'backup.json',
    },
  } as unknown as ChangeEvent<HTMLInputElement>;
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  out.push(node);
  const props = node.props as { children?: ReactNode };
  if (props.children !== undefined) collectElements(props.children, out);
  return out;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (!isValidElement(node)) return '';
  return extractText((node.props as { children?: ReactNode }).children);
}

function resetHarness(locale: 'zh' | 'en' = 'en'): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.states = [];
  harness.refs = [];
  harness.effects = [];
  harness.pendingEffects = [];
  harness.stateCursor = 0;
  harness.refCursor = 0;
  harness.effectCursor = 0;
  harness.idCounter = 0;
  harness.locale = locale;
}

function unmountHarness(): void {
  for (const eff of harness.effects) eff.cleanup?.();
  harness.effects = [];
  harness.pendingEffects = [];
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

describe('settingsBackupRestoreState pure helpers', () => {
  it('validates ConfigRestorePreview strictly and rejects empty or malformed payloads', () => {
    expect(isConfigRestorePreview(makePreview('merge'))).toBe(true);
    expect(isConfigRestorePreview({})).toBe(false);
    expect(isConfigRestorePreview(null)).toBe(false);
    expect(isConfigRestorePreview({ ...makePreview(), mode: 'invalid' })).toBe(false);
    expect(isConfigRestorePreview({ ...makePreview(), summary: {} })).toBe(false);
    expect(isConfigRestorePreview({
      ...makePreview(),
      summary: { ...makePreview().summary, settingsChangedFields: [123] },
    })).toBe(false);
    expect(isConfigRestorePreview({
      ...makePreview(),
      summary: { ...makePreview().summary, modelProfiles: { added: -1, updated: 0, unchanged: 0, removed: 0 } },
    })).toBe(false);
    expect(isConfigRestorePreview({ ...makePreview(), redactedFields: null })).toBe(false);
    expect(isConfigRestorePreview({ ...makePreview(), warnings: [{ code: 'W1' }] })).toBe(false);
  });

  it('classifies validation, explicit rollback, transport, and uncertain apply alerts accurately', () => {
    const dryRun502 = classifyRestoreFailure('dryRun', { ok: false, status: 502, data: null });
    expect(dryRun502.kind).toBe('transport');
    expect(dryRun502.tone).toBe('error');
    expect(dryRun502.role).toBe('alert');
    expect(dryRun502.titleEn).not.toContain('Backup validation failed');

    const applyOffline = classifyRestoreFailure('apply', { ok: false, status: 0, data: null });
    expect(applyOffline.kind).toBe('uncertain_apply');
    expect(applyOffline.tone).toBe('warn');
    expect(applyOffline.role).toBe('alert');

    const rollback500 = classifyRestoreFailure('apply', {
      ok: false,
      status: 500,
      data: {
        ok: false,
        error: 'restore_write_failed',
        message: 'Disk full; rolled back.',
        messageZh: '磁盘空间不足，已回滚。',
      },
    });
    expect(rollback500.kind).toBe('validation');
    expect(rollback500.tone).toBe('error');
    expect(rollback500.titleEn).toBe('Backup validation failed (no files modified)');
    expect(rollback500.issues?.[0]?.message).toBe('Disk full; rolled back.');
  });
});

describe('SettingsBackupCard restore error classification, preview guard, and settled refresh', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    resetHarness('en');
    harness.active = true;
  });

  afterEach(() => {
    unmountHarness();
    harness.active = false;
    globalThis.fetch = origFetch;
    vi.unstubAllGlobals();
  });

  function renderCard(store = makeStoreStub(), updateUiPrefs = vi.fn()) {
    harness.stateCursor = 0;
    harness.refCursor = 0;
    harness.effectCursor = 0;
    const tree = SettingsBackupCard({
      store,
      prefs: { ...DEFAULT_UI_PREFS, locale: harness.locale },
      updateUiPrefs,
    });
    const pending = harness.pendingEffects.splice(0);
    for (const eff of pending) {
      harness.effects[eff.idx]?.cleanup?.();
      const cleanup = eff.fn();
      harness.effects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
    const elements = collectElements(tree);
    const fileInput = elements.find((el) => el.type === 'input' && (el.props as { type?: string }).type === 'file');
    const buttons = elements.filter((el) => el.type === 'button');
    const notice = elements.find((el) => {
      const role = (el.props as { role?: string }).role;
      return role === 'alert' || role === 'status';
    });
    const previewPanel = elements.find((el) => (el.props as { className?: string }).className === 'settings-backup-preview');
    const confirmBtn = buttons.find((el) =>
      /Confirm .* Restore|Restoring…|确认.*恢复|恢复中…/.test(extractText(el).trim()),
    );
    return {
      fileInput: fileInput as ReactElement<{ onChange: (e: ChangeEvent<HTMLInputElement>) => void }>,
      notice: notice as ReactElement<{ className?: string; role?: string }> | undefined,
      previewPanel,
      confirmBtn: confirmBtn as ReactElement<{ disabled?: boolean; onClick: () => void }> | undefined,
    };
  }

  it.each(['en', 'zh'] as const)('shows a transport error (not validation failed) on 502 HTML dry-run in %s', async (locale) => {
    resetHarness(locale);
    globalThis.fetch = vi.fn(async () => htmlResponse('<html><body>502 Bad Gateway</body></html>', 502)) as typeof fetch;

    const store = makeStoreStub();
    let view = renderCard(store);
    const bundleJson = JSON.stringify({ $schema: 'osmat.backup.v1', settings: {} });

    await view.fileInput.props.onChange(makeFileChangeEvent(bundleJson));
    await flushMicrotasks();

    view = renderCard(store);
    expect(view.previewPanel).toBeUndefined();
    expect(view.confirmBtn).toBeUndefined();
    expect(view.notice).toBeDefined();
    expect(view.notice?.props.role).toBe('alert');
    expect(view.notice?.props.className).toContain('is-error');

    const text = extractText(view.notice);
    expect(text).toContain('502');
    expect(/\p{Extended_Pictographic}/u.test(text)).toBe(false);
    if (locale === 'en') {
      expect(text).not.toContain('Backup validation failed (no files modified)');
      expect(text).toContain('Server error during preview');
      expect(/[\u4e00-\u9fff]/.test(text)).toBe(false);
    } else {
      expect(text).not.toContain('备份校验未通过（未修改任何文件）');
      expect(text).toContain('预览备份时服务端返回错误');
    }
  });

  it.each(['en', 'zh'] as const)('shows an uncertain-apply warning and clears confirm action on offline apply in %s', async (locale) => {
    resetHarness(locale);
    let callCount = 0;
    globalThis.fetch = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return jsonResponse({ ok: true, preview: makePreview('merge') });
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    const store = makeStoreStub();
    let view = renderCard(store);
    const bundleJson = JSON.stringify({ $schema: 'osmat.backup.v1', settings: {} });

    await view.fileInput.props.onChange(makeFileChangeEvent(bundleJson));
    await flushMicrotasks();

    view = renderCard(store);
    expect(view.confirmBtn).toBeDefined();

    view.confirmBtn!.props.onClick();
    await flushMicrotasks();

    view = renderCard(store);
    expect(view.previewPanel).toBeUndefined();
    expect(view.confirmBtn).toBeUndefined();
    expect(view.notice).toBeDefined();
    expect(view.notice?.props.role).toBe('alert');
    expect(view.notice?.props.className).toContain('is-warn');

    const text = extractText(view.notice);
    expect(/\p{Extended_Pictographic}/u.test(text)).toBe(false);
    if (locale === 'en') {
      expect(text).not.toContain('Backup validation failed (no files modified)');
      expect(text).toContain('Restore status uncertain');
      expect(/[\u4e00-\u9fff]/.test(text)).toBe(false);
    } else {
      expect(text).not.toContain('备份校验未通过（未修改任何文件）');
      expect(text).toContain('恢复结果未确认');
    }
  });

  it.each(['en', 'zh'] as const)('rejects malformed { ok: true, preview: {} } without crashing in %s', async (locale) => {
    resetHarness(locale);
    globalThis.fetch = vi.fn(async () => jsonResponse({ ok: true, preview: {} })) as typeof fetch;

    const store = makeStoreStub();
    let view = renderCard(store);
    const bundleJson = JSON.stringify({ $schema: 'osmat.backup.v1', settings: {} });

    await view.fileInput.props.onChange(makeFileChangeEvent(bundleJson));
    await flushMicrotasks();

    expect(() => {
      view = renderCard(store);
    }).not.toThrow();

    expect(view.previewPanel).toBeUndefined();
    expect(view.confirmBtn).toBeUndefined();
    expect(view.notice).toBeDefined();
    expect(view.notice?.props.role).toBe('alert');
    expect(view.notice?.props.className).toContain('is-error');

    const text = extractText(view.notice);
    expect(/\p{Extended_Pictographic}/u.test(text)).toBe(false);
    if (locale === 'en') {
      expect(text).toContain('Invalid restore preview response');
      expect(/[\u4e00-\u9fff]/.test(text)).toBe(false);
    } else {
      expect(text).toContain('恢复预览响应无效');
    }
  });

  it.each([
    { locale: 'en' as const, failedRefresh: 'bootstrap' as const },
    { locale: 'zh' as const, failedRefresh: 'commands' as const },
    { locale: 'zh' as const, failedRefresh: 'bootstrap-result' as const },
    { locale: 'en' as const, failedRefresh: 'commands-result' as const },
  ])('settles post-restore refresh failure ($failedRefresh), clears confirm button, and warns in $locale', async ({ locale, failedRefresh }) => {
    resetHarness(locale);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    try {
      let callCount = 0;
      globalThis.fetch = vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) return jsonResponse({ ok: true, preview: makePreview('merge') });
        return jsonResponse({ ok: true, applied: true });
      }) as typeof fetch;

      const store = makeStoreStub({
        refreshBootstrap: failedRefresh === 'bootstrap'
          ? vi.fn().mockRejectedValue(new Error('bootstrap failed'))
          : vi.fn().mockResolvedValue(failedRefresh === 'bootstrap-result' ? { ok: false, models: [] } : undefined),
        refreshCommands: failedRefresh === 'commands'
          ? vi.fn().mockRejectedValue(new Error('commands failed'))
          : vi.fn().mockResolvedValue(failedRefresh === 'commands-result' ? { ok: false } : undefined),
      });

      let view = renderCard(store);
      const bundleJson = JSON.stringify({ $schema: 'osmat.backup.v1', settings: {} });

      await view.fileInput.props.onChange(makeFileChangeEvent(bundleJson));
      await flushMicrotasks();

      view = renderCard(store);
      expect(view.confirmBtn).toBeDefined();

      view.confirmBtn!.props.onClick();
      await flushMicrotasks();

      expect(unhandled).toHaveLength(0);
      view = renderCard(store);
      expect(view.previewPanel).toBeUndefined();
      expect(view.confirmBtn).toBeUndefined();
      expect(view.notice).toBeDefined();
      expect(view.notice?.props.role).toBe('status');
      expect(view.notice?.props.className).toContain('is-warn');

      const noticeText = extractText(view.notice);
      expect(/\p{Extended_Pictographic}/u.test(noticeText)).toBe(false);
      expect(store.pushToast).toHaveBeenCalledTimes(1);
      const toastMsg = String((store.pushToast as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] ?? '');
      expect(/\p{Extended_Pictographic}/u.test(toastMsg)).toBe(false);

      if (locale === 'en') {
        expect(noticeText).toContain('Restore succeeded, but refreshing settings failed');
        expect(/[\u4e00-\u9fff]/.test(noticeText)).toBe(false);
        expect(/[\u4e00-\u9fff]/.test(toastMsg)).toBe(false);
        expect(toastMsg).toContain('refresh');
      } else {
        expect(noticeText).toContain('配置已恢复，但刷新状态失败');
        expect(toastMsg).toContain('刷新');
      }
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

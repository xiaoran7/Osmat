/**
 * Behavioral unit tests for inline QuickProviderSetupCard and local composer pre-flight guard.
 * Author: Tanner
 */
import { createElement, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { QuickProviderSetupCard } from '../src/components/QuickProviderSetupCard';
import { MODEL_PROVIDER_PRESETS } from '../src/constants/modelProviderPresets';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';
import {
  checkLocalModelSubmitReadiness,
  focusQuickProviderSetupCard,
} from '../src/lib/quickProviderSetup';
import * as ephemeralStores from '../src/state/ephemeralStores';
import { getComposerText, setComposerTextValue } from '../src/state/ephemeralStores';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import type { OsmatProductStore } from '../src/types/product';

const ORIGINAL_DOCUMENT = (globalThis as { document?: unknown }).document;

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  const children = el.props?.children as ReactNode;
  return children ? findElement(children, predicate) : null;
}

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: null,
    sessions: [],
    models: [],
    agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
    workspaces: [],
    selectedModelId: '',
    selectedAgentId: 'osmat',
    selectedWorkspacePath: '',
    strengthProfile: 'auto',
    harnessMode: 'auto',
    effortLevel: 'medium',
    connectionMode: 'server-hub',
    bootstrapped: true,
    magpieConnected: false,
    hostCapabilities: { platform: 'linux', workspaceRoot: '' },
    quotes: [],
    attachedImages: [],
    attachedDocuments: [],
    streamingRun: null,
    queuedPrompt: null,
    queuedPrompts: [],
    pendingApproval: null,
    skills: [],
    checkpoints: [],
    commands: [],
    settings: {
      ...DEFAULT_PRODUCT_SETTINGS,
      upstreamBaseUrl: '',
      upstreamApiKey: '',
      hasUpstreamApiKey: false,
      modelProfiles: [],
      activeModelProfileId: '',
      defaultModelId: '',
    },
    setComposerText: (next: string) => setComposerTextValue(next),
    clearQuotes: vi.fn(),
    pushToast: vi.fn(),
    sendPrompt: vi.fn(async () => true),
    updateSettings: vi.fn(async () => true),
    refreshBootstrap: vi.fn(async () => ({ ok: true, models: [{ id: 'gpt-4o', displayName: 'GPT-4o', provider: 'openai' }] })),
    setSelectedModelId: vi.fn(),
    setSettingsOpen: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

afterEach(() => {
  if (ORIGINAL_DOCUMENT === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    Object.defineProperty(globalThis, 'document', {
      value: ORIGINAL_DOCUMENT,
      configurable: true,
      writable: true,
    });
  }
  setComposerTextValue('');
  vi.restoreAllMocks();
});

describe('checkLocalModelSubmitReadiness & focusQuickProviderSetupCard', () => {
  it('blocks unconfigured local modes after bootstrap and allows configured or platform-gateway states', () => {
    const emptySettings = { upstreamBaseUrl: '', upstreamApiKey: '', hasUpstreamApiKey: false };

    expect(
      checkLocalModelSubmitReadiness({
        connectionMode: 'server-hub',
        bootstrapped: true,
        models: [],
        settings: emptySettings,
      }),
    ).toEqual({ ready: false, reason: 'unconfigured_provider' });

    expect(
      checkLocalModelSubmitReadiness({
        connectionMode: 'android-standalone',
        bootstrapped: true,
        models: [],
        settings: emptySettings,
      }),
    ).toEqual({ ready: false, reason: 'unconfigured_provider' });

    expect(
      checkLocalModelSubmitReadiness({
        connectionMode: 'browser-local',
        bootstrapped: true,
        magpieConnected: false,
        models: [],
        settings: emptySettings,
      }),
    ).toEqual({ ready: false, reason: 'unconfigured_provider' });

    // Pre-bootstrap does not falsely block
    expect(
      checkLocalModelSubmitReadiness({
        connectionMode: 'server-hub',
        bootstrapped: false,
        models: [],
        settings: emptySettings,
      }),
    ).toEqual({ ready: true });

    // Platform gateway is governed by workstation selection, not local model setup
    expect(
      checkLocalModelSubmitReadiness({
        connectionMode: 'platform-gateway',
        bootstrapped: true,
        models: [],
        settings: emptySettings,
      }),
    ).toEqual({ ready: true });

    // Configured upstream or discovered models pass readiness
    expect(
      checkLocalModelSubmitReadiness({
        connectionMode: 'server-hub',
        bootstrapped: true,
        models: [{ id: 'gpt-4o' }],
        settings: emptySettings,
      }),
    ).toEqual({ ready: true });

    expect(
      checkLocalModelSubmitReadiness({
        connectionMode: 'android-standalone',
        bootstrapped: true,
        models: [],
        settings: { ...emptySettings, upstreamBaseUrl: 'http://127.0.0.1:11434' },
      }),
    ).toEqual({ ready: true });

    expect(
      checkLocalModelSubmitReadiness({
        connectionMode: 'browser-local',
        bootstrapped: true,
        magpieConnected: true,
        models: [],
        settings: emptySettings,
      }),
    ).toEqual({ ready: true });
  });

  it('scrolls and focuses the primary target inside QuickProviderSetupCard', () => {
    const focusPrimary = vi.fn();
    const scrollIntoView = vi.fn();
    const fakeCard = {
      scrollIntoView,
      focus: vi.fn(),
      querySelector: vi.fn((selector: string) =>
        selector.includes('data-quick-setup-focus="primary"') ? { focus: focusPrimary } : null,
      ),
    };
    Object.defineProperty(globalThis, 'document', {
      value: {
        querySelector: vi.fn((selector: string) =>
          selector === '[data-quick-provider-setup="true"]' ? fakeCard : null,
        ),
      },
      configurable: true,
      writable: true,
    });

    expect(focusQuickProviderSetupCard()).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(focusPrimary).toHaveBeenCalledTimes(1);
  });
});

describe('OsmatRemoteComposer local pre-flight interception', () => {
  it('blocks unconfigured local submit, preserves typed draft, shows localized toast, and focuses setup card', () => {
    const focusPrimary = vi.fn();
    const scrollIntoView = vi.fn();
    Object.defineProperty(globalThis, 'document', {
      value: {
        querySelector: vi.fn((selector: string) =>
          selector === '[data-quick-provider-setup="true"]'
            ? {
                scrollIntoView,
                focus: vi.fn(),
                querySelector: () => ({ focus: focusPrimary }),
              }
            : null,
        ),
      },
      configurable: true,
      writable: true,
    });

    for (const locale of ['zh', 'en'] as const) {
      focusPrimary.mockClear();
      scrollIntoView.mockClear();
      setComposerTextValue('Hello before provider setup');
      vi.spyOn(ephemeralStores, 'useComposerText').mockReturnValue('Hello before provider setup');

      const store = makeStore();
      let tree: ReactNode = null;
      const RawComposer = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
      function Inspector() {
        tree = RawComposer({ store, isMobile: false });
        return null;
      }
      renderToStaticMarkup(createElement(I18nProvider, { locale, setLocale: () => {} }, createElement(Inspector)));
      const form = findElement(tree, (el) => el.type === 'form');
      expect(form).not.toBeNull();

      (form!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({
        preventDefault: vi.fn(),
      } as unknown as FormEvent<HTMLFormElement>);

      expect(store.sendPrompt).not.toHaveBeenCalled();
      expect(getComposerText()).toBe('Hello before provider setup');
      expect(store.pushToast).toHaveBeenCalledWith(MESSAGES[locale].composerSetupRequiredToast);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(focusPrimary).toHaveBeenCalledTimes(1);
    }
  });
});

describe('QuickProviderSetupCard rendering & actions', () => {
  it('renders localized EN/ZH copy, all provider presets, SVG icons, and Advanced Settings link', () => {
    for (const locale of ['en', 'zh'] as const) {
      const store = makeStore();
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(QuickProviderSetupCard, {
            store,
            onOpenModelSettings: vi.fn(),
          }),
        ),
      );
      expect(html).toContain('data-quick-provider-setup="true"');
      expect(html).toContain(MESSAGES[locale].quickSetupTitle);
      expect(html).toContain(MESSAGES[locale].quickSetupAdvancedSettings);
      expect(html).toContain(MESSAGES[locale].quickSetupTestBtn);
      expect(html).toContain(MESSAGES[locale].quickSetupSaveBtn.replace(/&/g, '&amp;'));
      expect(html).toContain('<svg');
      for (const preset of MODEL_PROVIDER_PRESETS) {
        expect(html).toContain(locale === 'en' ? preset.nameEn : preset.nameZh);
      }
    }
  });

  it('invokes onOpenModelSettings and persists profile + refreshes bootstrap on save', async () => {
    const onOpenModelSettings = vi.fn();
    const store = makeStore();
    let tree: ReactNode = null;
    const RawCard = (QuickProviderSetupCard as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    function Inspector() {
      tree = RawCard({ store, onOpenModelSettings });
      return null;
    }
    renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(Inspector)));

    const advancedBtn = findElement(
      tree,
      (el) => el.type === 'button' && el.props.className === 'quick-provider-setup-advanced',
    );
    expect(advancedBtn).not.toBeNull();
    (advancedBtn!.props.onClick as () => void)();
    expect(onOpenModelSettings).toHaveBeenCalledTimes(1);

    const form = findElement(tree, (el) => el.type === 'form');
    expect(form).not.toBeNull();
    (form!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({
      preventDefault: vi.fn(),
    } as unknown as FormEvent<HTMLFormElement>);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    expect(store.updateSettings).toHaveBeenCalledTimes(1);
    const patch = (store.updateSettings as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(patch.upstreamBaseUrl).toBe('https://api.openai.com');
    expect(Array.isArray(patch.modelProfiles)).toBe(true);
    expect((patch.modelProfiles as unknown[]).length).toBe(1);
    expect(store.refreshBootstrap).toHaveBeenCalledTimes(1);
    expect(store.pushToast).toHaveBeenCalledWith(MESSAGES.en.quickSetupSavedToast);
  });
});

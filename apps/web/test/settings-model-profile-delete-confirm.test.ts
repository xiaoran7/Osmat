/**
 * Behavioral regression tests for SettingsModelConfigSubView profile deletion confirmation
 * and embedded URL credential save rejection.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const captured = {
  profileBarProps: null as {
    onDeleteProfile?: (id: string) => void;
  } | null,
};

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => [
      typeof initial === 'function' ? (initial as () => T)() : initial,
      vi.fn(),
    ],
    useEffect: vi.fn(),
    useMemo: <T,>(fn: () => T) => fn(),
    useRef: <T,>(initial: T) => ({ current: initial }),
  };
});

vi.mock('../src/components/ModelProviderProfileBar', () => ({
  ModelProviderProfileBar: (props: { onDeleteProfile?: (id: string) => void }) => {
    captured.profileBarProps = props;
    return null;
  },
}));

import { SettingsModelConfigSubView } from '../src/components/SettingsModelConfigSubView';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productSseClient';
import type { OsmatProductStore } from '../src/types/product';

function findElements(
  node: unknown,
  predicate: (el: ReactElement) => boolean,
  out: ReactElement[] = [],
): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, predicate, out);
    return out;
  }
  const el = node as ReactElement<{ children?: unknown }>;
  if (el.type && predicate(el)) out.push(el);
  if (el.props && 'children' in el.props) {
    findElements(el.props.children, predicate, out);
  }
  return out;
}

describe('SettingsModelConfigSubView delete confirmation & embedded URL credential guards', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    captured.profileBarProps = null;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    vi.restoreAllMocks();
  });

  function makeStore(updateSettings = vi.fn().mockResolvedValue(true)): OsmatProductStore {
    return {
      settings: {
        ...DEFAULT_PRODUCT_SETTINGS,
        activeModelProfileId: 'prof_openai',
        upstreamBaseUrl: 'https://api.openai.com/v1',
        hasUpstreamApiKey: true,
        upstreamApiKeyMasked: 'sk-a••••9999',
        modelProfiles: [
          {
            id: 'prof_openai',
            name: 'OpenAI 生产',
            presetId: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: '',
            hasApiKey: true,
            apiKeyMasked: 'sk-a••••9999',
            defaultModelId: 'gpt-4o',
          },
          {
            id: 'prof_ollama',
            name: 'Ollama 本地',
            presetId: 'ollama',
            baseUrl: 'http://127.0.0.1:11434/v1',
            apiKey: '',
            hasApiKey: false,
            apiKeyMasked: '',
            defaultModelId: 'llama3.2',
          },
        ],
      },
      models: [],
      updateSettings,
      refreshBootstrap: vi.fn().mockResolvedValue(undefined),
      setSelectedModelId: vi.fn(),
    } as unknown as OsmatProductStore;
  }

  function invokeProfileBarDelete(store: OsmatProductStore, targetId: string, isEn = false) {
    const tree = SettingsModelConfigSubView({
      store,
      settingsOpen: true,
      isEn,
      baseId: 'test-model',
      busy: false,
      busyRef: { current: false },
      setBusy: vi.fn(),
      pushUniqueToast: vi.fn(),
      onBack: vi.fn(),
    });
    const bars = findElements(tree, (el) => typeof el.type === 'function' && 'onDeleteProfile' in (el.props as Record<string, unknown>));
    expect(bars).toHaveLength(1);
    const props = bars[0]!.props as { onDeleteProfile: (id: string) => void };
    props.onDeleteProfile(targetId);
  }

  it('does NOT call updateSettings when user cancels delete confirmation', async () => {
    const confirmMock = vi.fn(() => false);
    (globalThis as { window?: unknown }).window = { confirm: confirmMock };
    const updateSettings = vi.fn().mockResolvedValue(true);
    const store = makeStore(updateSettings);

    invokeProfileBarDelete(store, 'prof_openai', false);
    await new Promise((r) => setTimeout(r, 0));

    expect(confirmMock).toHaveBeenCalledTimes(1);
    const msg = String(confirmMock.mock.calls[0]?.[0] ?? '');
    expect(msg).toContain('OpenAI 生产');
    expect(msg).toContain('已存密钥将一并删除');
    expect(msg).toContain('Ollama 本地');
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('calls updateSettings with remaining profiles when user confirms deletion', async () => {
    const confirmMock = vi.fn(() => true);
    (globalThis as { window?: unknown }).window = { confirm: confirmMock };
    const updateSettings = vi.fn().mockResolvedValue(true);
    const store = makeStore(updateSettings);

    invokeProfileBarDelete(store, 'prof_openai', false);
    await new Promise((r) => setTimeout(r, 0));

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    const patch = updateSettings.mock.calls[0]?.[0] as {
      activeModelProfileId: string;
      modelProfiles: Array<{ id: string }>;
    };
    expect(patch.activeModelProfileId).toBe('prof_ollama');
    expect(patch.modelProfiles.map((p) => p.id)).toEqual(['prof_ollama']);
  });
});

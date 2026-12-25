/**
 * Client-side 32-Profile Cap Enforcement Tests (State, Profile Bar & Settings SubView).
 * Author: Tanner
 */
import { createElement, type ComponentProps, type FormEvent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelProviderProfileBar } from '../src/components/ModelProviderProfileBar';
import {
  MAX_MODEL_PROFILES,
  duplicateModelProfile,
  type ModelProviderProfile,
} from '../src/state/modelProviderProfiles';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productSseClient';
import type { OsmatProductStore } from '../src/types/product';

const captured = vi.hoisted(() => ({
  barProps: null as ComponentProps<typeof ModelProviderProfileBar> | null,
  realBar: false,
  formOnSubmit: null as ((e: FormEvent<HTMLFormElement>) => void) | null,
}));

vi.mock('../src/components/ModelProviderProfileBar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/ModelProviderProfileBar')>();
  return {
    ...actual,
    ModelProviderProfileBar: (props: ComponentProps<typeof ModelProviderProfileBar>) => {
      captured.barProps = props;
      return captured.realBar ? actual.ModelProviderProfileBar(props) : null;
    },
  };
});

vi.mock('../src/components/Primitives', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/Primitives')>();
  return {
    ...actual,
    SettingsSection: (props: { title: string; children?: unknown }) => {
      const child = props.children as { props?: { onSubmit?: (e: FormEvent<HTMLFormElement>) => void } } | null;
      if (typeof child?.props?.onSubmit === 'function') {
        captured.formOnSubmit = child.props.onSubmit;
      }
      return actual.SettingsSection(props as ComponentProps<typeof actual.SettingsSection>);
    },
  };
});

import { SettingsModelConfigSubView } from '../src/components/SettingsModelConfigSubView';

function makeProfiles(count: number): ModelProviderProfile[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `prof_${idx + 1}`,
    name: `Provider ${idx + 1}`,
    presetId: 'openai' as const,
    baseUrl: `https://api${idx + 1}.example.test`,
    apiKey: '',
    hasApiKey: false,
    apiKeyMasked: '',
    defaultModelId: 'gpt-4o',
  }));
}

describe('32-profile cap in web profile state and UI', () => {
  afterEach(() => {
    captured.barProps = null;
    captured.realBar = false;
    captured.formOnSubmit = null;
    vi.unstubAllGlobals();
  });

  it('exports MAX_MODEL_PROFILES = 32 and blocks duplicateModelProfile at cap', () => {
    expect(MAX_MODEL_PROFILES).toBe(32);

    const thirtyOne = makeProfiles(31);
    const underCap = duplicateModelProfile(thirtyOne, 'prof_1', true);
    expect(underCap.duplicated).not.toBeNull();
    expect(underCap.profiles).toHaveLength(32);

    const thirtyTwo = makeProfiles(32);
    const atCap = duplicateModelProfile(thirtyTwo, 'prof_1', true);
    expect(atCap.duplicated).toBeNull();
    expect(atCap.profiles).toHaveLength(32);
  });

  it('disables New and Duplicate in ModelProviderProfileBar at 32 profiles while keeping Delete enabled', () => {
    captured.realBar = true;
    const htmlAtCap = renderToStaticMarkup(
      createElement(ModelProviderProfileBar, {
        profiles: makeProfiles(32),
        activeProfileId: 'prof_1',
        editingProfileId: 'prof_1',
        selectedPresetId: 'openai',
        isNewDraft: false,
        busy: false,
        isEn: true,
        onSelectProfile: () => {},
        onNewProfile: () => {},
        onDuplicateProfile: () => {},
        onDeleteProfile: () => {},
        onSelectPreset: () => {},
      }),
    );

    expect(htmlAtCap).toMatch(/<button[^>]*disabled=""[^>]*title="Maximum 32 profiles reached"[^>]*>.*New<\/span><\/button>/);
    expect(htmlAtCap).toMatch(/<button[^>]*disabled=""[^>]*title="Maximum 32 profiles reached"[^>]*>.*Duplicate<\/span><\/button>/);
    expect(htmlAtCap).toMatch(/<button[^>]*class="remote-card-mini-copy model-profile-delete-btn"[^>]*>.*Delete<\/span><\/button>/);
    expect(htmlAtCap).not.toMatch(/class="remote-card-mini-copy model-profile-delete-btn"[^>]*disabled/);

    const htmlUnderCap = renderToStaticMarkup(
      createElement(ModelProviderProfileBar, {
        profiles: makeProfiles(31),
        activeProfileId: 'prof_1',
        editingProfileId: 'prof_1',
        selectedPresetId: 'openai',
        isNewDraft: false,
        busy: false,
        isEn: false,
        onSelectProfile: () => {},
        onNewProfile: () => {},
        onDuplicateProfile: () => {},
        onDeleteProfile: () => {},
        onSelectPreset: () => {},
      }),
    );
    expect(htmlUnderCap).not.toContain('已达 32 个配置上限');
    expect(htmlUnderCap).not.toContain('disabled=""');
  });

  it('guards New and Duplicate in SettingsModelConfigSubView with localized toast while allowing Delete at cap', async () => {
    vi.stubGlobal('window', { confirm: vi.fn(() => true) });
    const profiles = makeProfiles(32);
    const updateSettings = vi.fn(async () => true);
    const refreshBootstrap = vi.fn(async () => {});
    const setSelectedModelId = vi.fn();
    const pushUniqueToast = vi.fn();

    const store = {
      settings: {
        ...DEFAULT_PRODUCT_SETTINGS,
        modelProfiles: profiles,
        activeModelProfileId: 'prof_1',
      },
      models: [],
      updateSettings,
      refreshBootstrap,
      setSelectedModelId,
    } as unknown as OsmatProductStore;

    const renderWithLang = (isEn: boolean) => {
      renderToStaticMarkup(
        createElement(SettingsModelConfigSubView, {
          store,
          settingsOpen: true,
          isEn,
          baseId: 'cap-test',
          busy: false,
          busyRef: { current: false },
          setBusy: vi.fn(),
          pushUniqueToast,
          onBack: vi.fn(),
        }),
      );
      return captured.barProps!;
    };

    const barEn = renderWithLang(true);
    barEn.onNewProfile();
    expect(pushUniqueToast).toHaveBeenLastCalledWith(expect.stringContaining('32'));

    await barEn.onDuplicateProfile('prof_1');
    expect(updateSettings).not.toHaveBeenCalled();
    expect(pushUniqueToast).toHaveBeenLastCalledWith(expect.stringContaining('Up to 32'));

    const barZh = renderWithLang(false);
    barZh.onNewProfile();
    expect(pushUniqueToast).toHaveBeenLastCalledWith(expect.stringContaining('最多保存 32 个'));

    // Deleting an existing profile at cap remains allowed
    await barZh.onDeleteProfile('prof_32');
    expect(updateSettings).toHaveBeenCalledTimes(1);
    const patchArg = updateSettings.mock.calls[0]?.[0] as { modelProfiles?: unknown[] };
    expect(patchArg.modelProfiles).toHaveLength(31);
  });

  it('allows saving edits to an existing profile at 32 profiles', async () => {
    const profiles = makeProfiles(32);
    const updateSettings = vi.fn(async () => true);
    const refreshBootstrap = vi.fn(async () => {});
    const pushUniqueToast = vi.fn();

    const store = {
      settings: {
        ...DEFAULT_PRODUCT_SETTINGS,
        modelProfiles: profiles,
        activeModelProfileId: 'prof_1',
      },
      models: [],
      updateSettings,
      refreshBootstrap,
      setSelectedModelId: vi.fn(),
    } as unknown as OsmatProductStore;

    renderToStaticMarkup(
      createElement(SettingsModelConfigSubView, {
        store,
        settingsOpen: true,
        isEn: true,
        baseId: 'cap-save',
        busy: false,
        busyRef: { current: false },
        setBusy: vi.fn(),
        pushUniqueToast,
        onBack: vi.fn(),
      }),
    );

    expect(captured.formOnSubmit).toBeTypeOf('function');
    captured.formOnSubmit!({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    await Promise.resolve();
    await Promise.resolve();

    expect(updateSettings).toHaveBeenCalledTimes(1);
    const patchArg = updateSettings.mock.calls[0]?.[0] as {
      activeModelProfileId?: string;
      modelProfiles?: unknown[];
    };
    expect(patchArg.activeModelProfileId).toBe('prof_1');
    expect(patchArg.modelProfiles).toHaveLength(32);
    expect(pushUniqueToast).not.toHaveBeenCalled();
  });
});

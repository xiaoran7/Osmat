/**
 * Deleting a saved provider profile also destroys its stored key, so it must be confirmed first.
 * Author: Tanner
 */
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelProviderProfileBar } from '../src/components/ModelProviderProfileBar';

const h = vi.hoisted(() => ({ props: null as unknown }));

vi.mock('../src/components/ModelProviderProfileBar', () => ({
  ModelProviderProfileBar: (props: unknown) => {
    h.props = props;
    return null;
  },
}));

import { SettingsModelConfigSubView } from '../src/components/SettingsModelConfigSubView';
import { createProfileFromPreset } from '../src/state/modelProviderProfiles';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productSseClient';
import type { OsmatProductStore } from '../src/types/product';

function setup(confirmed: boolean) {
  const confirm = vi.fn((_message: string) => confirmed);
  vi.stubGlobal('window', { confirm });
  const main = { ...createProfileFromPreset('openai', [], true), id: 'prof_main', name: 'Main' };
  const backup = { ...createProfileFromPreset('openai', [], true), id: 'prof_backup', name: 'Backup' };
  const updateSettings = vi.fn(async () => false);
  const store = {
    settings: { ...DEFAULT_PRODUCT_SETTINGS, modelProfiles: [main, backup], activeModelProfileId: main.id },
    models: [],
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'browser', workspaceRoot: '' },
    updateSettings,
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
  renderToStaticMarkup(createElement(SettingsModelConfigSubView, {
    store, busyRef: { current: false }, busy: false, setBusy: vi.fn(), isEn: true,
  } as ComponentProps<typeof SettingsModelConfigSubView>));
  return { confirm, updateSettings, bar: h.props as ComponentProps<typeof ModelProviderProfileBar> };
}

describe('provider profile deletion', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the profile and its key when the user cancels', () => {
    const { confirm, updateSettings, bar } = setup(false);
    bar.onDeleteProfile('prof_main');
    expect(confirm.mock.calls[0]![0]).toContain('Main');
    expect(confirm.mock.calls[0]![0]).toContain('Backup');
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('deletes only the confirmed profile', async () => {
    const { confirm, updateSettings, bar } = setup(true);
    bar.onDeleteProfile('prof_backup');
    await Promise.resolve();
    expect(confirm.mock.calls[0]![0]).not.toContain('Main');
    expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({
      activeModelProfileId: 'prof_main',
      modelProfiles: [expect.objectContaining({ id: 'prof_main' })],
    }));
  });
});

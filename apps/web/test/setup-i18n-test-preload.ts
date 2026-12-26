/**
 * Vitest setup preload for split i18n message catalogs (`setup-i18n-test-preload.ts`).
 * Populates `globalThis.__OSMAT_TEST_I18N_PRELOAD__` before tests execute so synchronous
 * `MESSAGES.zh`, `MESSAGES.en`, and `renderToStaticMarkup` assertions work without
 * bundling all locales or lazy-stage catalogs into the production entry chunk.
 * Author: Tanner
 */
import { AGENTHUB_PANEL_MESSAGES_EN, AGENTHUB_PANEL_MESSAGES_ZH } from '../src/i18n/agentHubPanelMessages';
import { COLLAB_WORKSPACE_MESSAGES_EN, COLLAB_WORKSPACE_MESSAGES_ZH } from '../src/i18n/collabWorkspaceMessages';
import { CORE_MESSAGES_EN } from '../src/i18n/coreMessagesEn';
import { CORE_MESSAGES_ZH } from '../src/i18n/coreMessagesZh';
import { DEVICES_TERMINAL_MESSAGES_EN, DEVICES_TERMINAL_MESSAGES_ZH } from '../src/i18n/devicesTerminalMessages';
import { MAGPIE_MESSAGES_EN, MAGPIE_MESSAGES_ZH } from '../src/i18n/magpieMessages';
import { MODAL_MESSAGES_EN, MODAL_MESSAGES_ZH } from '../src/i18n/modalMessages';

(globalThis as { __OSMAT_TEST_I18N_PRELOAD__?: { zh: Record<string, unknown>; en: Record<string, unknown> } }).__OSMAT_TEST_I18N_PRELOAD__ = {
  zh: {
    ...CORE_MESSAGES_ZH,
    ...MODAL_MESSAGES_ZH,
    ...COLLAB_WORKSPACE_MESSAGES_ZH,
    ...DEVICES_TERMINAL_MESSAGES_ZH,
    ...AGENTHUB_PANEL_MESSAGES_ZH,
    ...MAGPIE_MESSAGES_ZH,
  },
  en: {
    ...CORE_MESSAGES_EN,
    ...MODAL_MESSAGES_EN,
    ...COLLAB_WORKSPACE_MESSAGES_EN,
    ...DEVICES_TERMINAL_MESSAGES_EN,
    ...AGENTHUB_PANEL_MESSAGES_EN,
    ...MAGPIE_MESSAGES_EN,
  },
};

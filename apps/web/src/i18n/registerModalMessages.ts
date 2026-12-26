/**
 * Side-effect registration for deferred Modal i18n copy (`registerModalMessages.ts`).
 * Author: Tanner
 */
import { MODAL_MESSAGES_EN, MODAL_MESSAGES_ZH } from './modalMessages';
import { registerMessageCatalogSlice } from './messageCatalogStore';

registerMessageCatalogSlice('modal', MODAL_MESSAGES_ZH, MODAL_MESSAGES_EN);

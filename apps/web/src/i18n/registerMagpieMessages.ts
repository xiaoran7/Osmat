/**
 * Side-effect registration for deferred Magpie stage & sheet i18n copy (`registerMagpieMessages.ts`).
 * Author: Tanner
 */
import { MAGPIE_MESSAGES_EN, MAGPIE_MESSAGES_ZH } from './magpieMessages';
import { registerMessageCatalogSlice } from './messageCatalogStore';

registerMessageCatalogSlice('magpie', MAGPIE_MESSAGES_ZH, MAGPIE_MESSAGES_EN);

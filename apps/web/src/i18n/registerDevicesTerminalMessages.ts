/**
 * Side-effect registration for deferred Devices & Terminal i18n copy (`registerDevicesTerminalMessages.ts`).
 * Author: Tanner
 */
import { DEVICES_TERMINAL_MESSAGES_EN, DEVICES_TERMINAL_MESSAGES_ZH } from './devicesTerminalMessages';
import { registerMessageCatalogSlice } from './messageCatalogStore';

registerMessageCatalogSlice('devicesTerminal', DEVICES_TERMINAL_MESSAGES_ZH, DEVICES_TERMINAL_MESSAGES_EN);

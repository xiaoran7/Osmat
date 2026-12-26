/**
 * Side-effect registration for deferred AgentHub panel & insights i18n copy (`registerAgentHubPanelMessages.ts`).
 * Author: Tanner
 */
import { AGENTHUB_PANEL_MESSAGES_EN, AGENTHUB_PANEL_MESSAGES_ZH } from './agentHubPanelMessages';
import { registerMessageCatalogSlice } from './messageCatalogStore';

registerMessageCatalogSlice('agentHubPanel', AGENTHUB_PANEL_MESSAGES_ZH, AGENTHUB_PANEL_MESSAGES_EN);

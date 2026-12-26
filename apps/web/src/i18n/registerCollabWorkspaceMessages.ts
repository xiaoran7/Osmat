/**
 * Side-effect registration for deferred Collab Workspace i18n copy (`registerCollabWorkspaceMessages.ts`).
 * Author: Tanner
 */
import { COLLAB_WORKSPACE_MESSAGES_EN, COLLAB_WORKSPACE_MESSAGES_ZH } from './collabWorkspaceMessages';
import { registerMessageCatalogSlice } from './messageCatalogStore';

registerMessageCatalogSlice('collabWorkspace', COLLAB_WORKSPACE_MESSAGES_ZH, COLLAB_WORKSPACE_MESSAGES_EN);

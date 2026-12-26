/**
 * Deferred non-first-paint overlays and optional plugin runtime hosts (`AppDeferredOverlays.tsx`).
 * Mounted by `App.tsx` only when their respective triggers become active so they stay out
 * of the initial startup chunk.
 * Author: Tanner
 */
import { Suspense, lazy } from 'react';
import type { DovetMessageItem } from '@osmat/protocol';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import type { PrimaryStageId } from '../utils/experienceContinuity';

const LocalIntegrationPromptDialog = lazy(() =>
  import('./LocalIntegrationPromptDialog').then((m) => ({ default: m.LocalIntegrationPromptDialog })),
);
const RemoteDesktopOverlayHost = lazy(() =>
  import('./RemoteDesktopOverlayHost').then((m) => ({ default: m.RemoteDesktopOverlayHost })),
);
const DovetPluginRuntimeHost = lazy(() =>
  import('./DeferredPluginRuntimes').then((m) => ({ default: m.DovetPluginRuntimeHost })),
);
const MagpiePluginRuntimeHost = lazy(() =>
  import('./DeferredPluginRuntimes').then((m) => ({ default: m.MagpiePluginRuntimeHost })),
);

export function AppDeferredOverlays({
  store,
  agentHub,
  remoteDesktop,
  primaryStage,
  isMobile,
  shouldMountPluginRuntimes,
  onMagpiePluginChange,
  onDovetPluginChange,
  onPluginToolsChanged,
  onIncomingDovetOsmatItem,
  onRefreshMagpiePlugin,
  onOpenAgentHubSidebar,
}: {
  store: OsmatProductStore;
  agentHub: AgentHubGlobalStore;
  remoteDesktop: RemoteDesktopStore;
  primaryStage: PrimaryStageId;
  isMobile: boolean;
  shouldMountPluginRuntimes: boolean;
  onMagpiePluginChange: (plugin: MagpiePluginStore) => void;
  onDovetPluginChange: (plugin: DovetPluginStore) => void;
  onPluginToolsChanged: () => void;
  onIncomingDovetOsmatItem: (item: DovetMessageItem) => void;
  onRefreshMagpiePlugin: () => Promise<void>;
  onOpenAgentHubSidebar: () => void;
}) {
  return (
    <>
      {shouldMountPluginRuntimes ? (
        <Suspense fallback={null}>
          <MagpiePluginRuntimeHost
            connectionMode={store.connectionMode}
            primaryBaseUrl={store.settings.upstreamBaseUrl}
            onToast={store.pushToast}
            onToolsChanged={onPluginToolsChanged}
            onStoreChange={onMagpiePluginChange}
          />
          <DovetPluginRuntimeHost
            connectionMode={store.connectionMode}
            isDovetStageActive={primaryStage === 'dovet'}
            onToast={store.pushToast}
            onToolsChanged={onPluginToolsChanged}
            onIncomingOsmatItem={onIncomingDovetOsmatItem}
            onStoreChange={onDovetPluginChange}
          />
        </Suspense>
      ) : null}
      {store.connectionMode === 'server-hub' && store.hostCapabilities.platform !== 'android' ? (
        <Suspense fallback={null}>
          <LocalIntegrationPromptDialog store={store} onRefreshMagpiePlugin={onRefreshMagpiePlugin} />
        </Suspense>
      ) : null}
      {remoteDesktop.detailTarget || remoteDesktop.activeDesktopTarget ? (
        <Suspense fallback={null}>
          <RemoteDesktopOverlayHost
            remoteDesktop={remoteDesktop}
            agentHub={agentHub}
            isMobile={isMobile}
            onToast={store.pushToast}
            onViewTasks={onOpenAgentHubSidebar}
          />
        </Suspense>
      ) : null}
    </>
  );
}

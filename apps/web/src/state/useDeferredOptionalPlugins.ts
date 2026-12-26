/**
 * Deferred optional plugin state coordinator (`useDeferredOptionalPlugins.ts`).
 * Keeps `useDovetPluginStore` and `useMagpiePluginStore` out of the initial web
 * entry chunk until enabled/active after first paint, while exposing dormant
 * fallback stores so first-paint chrome renders with zero layout shift.
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import type { DovetMessageItem } from '@osmat/protocol';
import type { PrimaryStageId } from '../utils/experienceContinuity';
import { dispatchOsmatNotification, type OsmatUiPreferences } from './uiPreferences';
import { createDormantDovetPluginStore, createDormantMagpiePluginStore } from './deferredPluginStubs';
import type { DovetPluginStore } from './useDovetPluginStore';
import type { MagpiePluginStore } from './useMagpiePluginStore';

export function useDeferredOptionalPlugins({
  initialStage,
  primaryStage,
  connectionMode,
  settingsOpen,
  refreshCompiledPrompt,
  prefsRef,
}: {
  initialStage: PrimaryStageId;
  primaryStage: PrimaryStageId;
  connectionMode: string;
  settingsOpen: boolean;
  refreshCompiledPrompt: (force?: boolean) => Promise<void> | void;
  prefsRef: RefObject<OsmatUiPreferences>;
}) {
  const [runtimeRequested, setRuntimeRequested] = useState<boolean>(
    () => initialStage === 'dovet' || initialStage === 'magpie',
  );
  const activateRuntime = useCallback(() => setRuntimeRequested(true), []);
  const [liveMagpiePlugin, setLiveMagpiePlugin] = useState<MagpiePluginStore | null>(null);
  const [liveDovetPlugin, setLiveDovetPlugin] = useState<DovetPluginStore | null>(null);

  const dormantMagpiePlugin = useMemo(
    () => createDormantMagpiePluginStore(connectionMode, activateRuntime),
    [connectionMode, activateRuntime],
  );
  const dormantDovetPlugin = useMemo(
    () => createDormantDovetPluginStore(connectionMode, activateRuntime),
    [connectionMode, activateRuntime],
  );

  const canLoadOptionalPlugins = connectionMode !== 'platform-gateway' && connectionMode !== 'browser-local';
  const shouldMountPluginRuntimes =
    canLoadOptionalPlugins &&
    (runtimeRequested || primaryStage === 'dovet' || primaryStage === 'magpie' || settingsOpen);

  useEffect(() => {
    if (!canLoadOptionalPlugins || runtimeRequested) return;
    const timer = window.setTimeout(() => setRuntimeRequested(true), 120);
    return () => window.clearTimeout(timer);
  }, [canLoadOptionalPlugins, runtimeRequested]);

  const handleToolsChanged = useCallback(() => {
    void refreshCompiledPrompt(true);
  }, [refreshCompiledPrompt]);

  const handleIncomingOsmatItem = useCallback((item: DovetMessageItem) => {
    if (!prefsRef.current.notifications.notifyReplies) return;
    const body = item.type === 'file' ? (item.name || '新文件') : (item.text || '').slice(0, 80);
    void dispatchOsmatNotification(
      `Dovet · ${item.senderName || item.sender}`,
      body,
      prefsRef.current.notifications,
    );
  }, [prefsRef]);

  return {
    magpiePlugin: liveMagpiePlugin ?? dormantMagpiePlugin,
    dovetPlugin: liveDovetPlugin ?? dormantDovetPlugin,
    shouldMountPluginRuntimes,
    setLiveMagpiePlugin,
    setLiveDovetPlugin,
    handleToolsChanged,
    handleIncomingOsmatItem,
  };
}

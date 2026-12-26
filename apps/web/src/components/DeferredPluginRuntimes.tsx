/**
 * Lazy runtime host components for optional Dovet & Magpie plugins (`DeferredPluginRuntimes.tsx`).
 * Loaded on demand by `App.tsx` so disabled/inactive plugin stores and HTTP/SSE clients stay
 * out of the initial web startup entry bundle.
 * Author: Tanner
 */
import { useEffect } from 'react';
import type { DovetMessageItem } from '@osmat/protocol';
import { useDovetPluginStore, type DovetPluginStore } from '../state/useDovetPluginStore';
import { useMagpiePluginStore, type MagpiePluginStore } from '../state/useMagpiePluginStore';

export function DovetPluginRuntimeHost({
  connectionMode,
  isDovetStageActive,
  onToast,
  onToolsChanged,
  onIncomingOsmatItem,
  onStoreChange,
}: {
  connectionMode: string;
  isDovetStageActive: boolean;
  onToast: (message: string) => void;
  onToolsChanged?: () => void;
  onIncomingOsmatItem?: (item: DovetMessageItem) => void;
  onStoreChange: (store: DovetPluginStore) => void;
}) {
  const store = useDovetPluginStore({
    connectionMode,
    isDovetStageActive,
    onToast,
    onToolsChanged,
    onIncomingOsmatItem,
  });
  useEffect(() => {
    onStoreChange(store);
  }, [onStoreChange, store]);
  return null;
}

export function MagpiePluginRuntimeHost({
  connectionMode,
  primaryBaseUrl,
  onToast,
  onToolsChanged,
  onStoreChange,
}: {
  connectionMode: string;
  primaryBaseUrl: string;
  onToast: (message: string) => void;
  onToolsChanged?: () => void;
  onStoreChange: (store: MagpiePluginStore) => void;
}) {
  const store = useMagpiePluginStore({
    connectionMode,
    primaryBaseUrl,
    onToast,
    onToolsChanged,
  });
  useEffect(() => {
    onStoreChange(store);
  }, [onStoreChange, store]);
  return null;
}

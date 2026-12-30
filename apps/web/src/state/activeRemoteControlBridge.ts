/**
 * Osmat — Active Remote Session Control Bridge (`activeRemoteControlBridge.ts`).
 * Publishes the currently visible remote session's workspace path and takeover/release
 * actions from `AgentHubMainStage` to the top-right `SessionActionsMenu` (`...`)
 * without hoisting session-control timers or prop-drilling through `App.tsx`.
 * Author: Tanner
 */
import { useEffect, useState } from 'react';

export interface ActiveRemoteControlState {
  sessionKey: string;
  workspace: string;
  connected: boolean;
  offline: boolean;
  statusNote: string;
  canRelease: boolean;
  canAcquire: boolean;
  busy: boolean;
  pending: boolean;
  released: boolean;
  label: string | null;
  takeoverLabel: string;
  stopLabel: string;
  onAcquire: () => void;
  onRelease: () => void;
  onStop: () => void;
}

let currentControl: ActiveRemoteControlState | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore listener errors */
    }
  }
}

export function setActiveRemoteControl(next: ActiveRemoteControlState | null): void {
  currentControl = next;
  notify();
}

export function clearActiveRemoteControl(sessionKey: string): void {
  if (currentControl?.sessionKey !== sessionKey) return;
  currentControl = null;
  notify();
}

export function useActiveRemoteControl(): ActiveRemoteControlState | null {
  const [control, setControl] = useState<ActiveRemoteControlState | null>(() => currentControl);
  useEffect(() => {
    const sync = () => setControl(currentControl);
    sync();
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);
  return control;
}

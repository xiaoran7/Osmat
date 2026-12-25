/**
 * Module-level active connection state and SWR bootstrap priming (`productBootstrapConn.ts`).
 * Extracted from `productApiClient.ts` to keep file sizes below the 800-line gate while ensuring
 * cold-start SWR snapshots prime remote routing before live bootstrap finishes.
 * Author: Tanner
 */
import type { ConnectionRuntimeMode } from '../types/product';
import type { ProductBootstrapPayload } from './productAndroidBridge';

export interface ActiveConnectionState {
  mode: ConnectionRuntimeMode;
  hubOrigin: string;
  androidOrigin: string | null;
}

const BROWSER_LOCAL_CONNECTION: ActiveConnectionState = {
  mode: 'browser-local',
  hubOrigin: '',
  androidOrigin: null,
};

let activeConn: ActiveConnectionState = { ...BROWSER_LOCAL_CONNECTION };

export function getActiveConnectionInfo(): ActiveConnectionState {
  return { ...activeConn };
}

export function setActiveConnectionInfo(next: ActiveConnectionState): void {
  activeConn = {
    mode: next.mode,
    hubOrigin: next.hubOrigin,
    androidOrigin: next.androidOrigin,
  };
}

export function resetActiveConnectionInfo(): void {
  activeConn = { ...BROWSER_LOCAL_CONNECTION };
}

export function primeActiveConnectionFromBootstrap(
  payload: Pick<ProductBootstrapPayload, 'connectionMode' | 'hubOrigin' | 'androidOrigin'> | null,
): ActiveConnectionState {
  if (!payload || (payload.connectionMode !== 'server-hub' && payload.connectionMode !== 'android-standalone')) {
    return getActiveConnectionInfo();
  }
  activeConn = {
    mode: payload.connectionMode,
    hubOrigin: typeof payload.hubOrigin === 'string' ? payload.hubOrigin : '',
    androidOrigin: typeof payload.androidOrigin === 'string' ? payload.androidOrigin : null,
  };
  return getActiveConnectionInfo();
}

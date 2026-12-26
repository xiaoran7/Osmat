/**
 * Scoped Bootstrap SWR Cache (`bootstrapSwrCache.ts`).
 * Isolates `osmat.v25.bootstrap-swr` snapshots by normalized gatewayBaseUrl,
 * window.location.origin, and active platform tenant scope with a monotonic epoch
 * so stale in-flight bootstrap completions after logout or switch never pollute
 * memory or storage.
 * Author: Tanner
 */
import type { DeclarativeMemoryState, EmbeddedAgentDescriptor, ProductHostCapabilities } from '@osmat/protocol';
import type { ProductSettingsState } from '../types/product';
import type { ProductBootstrapPayload } from './productAndroidBridge';
import {
  registerPlatformTenantResetHook,
  registerPlatformTenantScopeListener,
} from '../lib/platformCacheReset';
import { knownSessionEntryCount } from './productSessionTree';

export const BOOTSTRAP_SWR_KEY = 'osmat.v25.bootstrap-swr';
const GATEWAY_BASE_STORAGE_KEY = 'osmat-gateway-base';

let activeBootstrapTenantScope = '';
let bootstrapScopeEpoch = 0;

export function getBootstrapSwrScopeEpoch(): number {
  return bootstrapScopeEpoch;
}

export function bumpBootstrapSwrScopeEpoch(): number {
  bootstrapScopeEpoch += 1;
  return bootstrapScopeEpoch;
}

export function setBootstrapSwrTenantScope(scope: string | null | undefined): void {
  const next = typeof scope === 'string' ? scope.trim() : '';
  if (next !== activeBootstrapTenantScope) {
    activeBootstrapTenantScope = next;
    bootstrapScopeEpoch += 1;
  }
}

function normalizeScopeOrigin(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return !trimmed || trimmed === 'null' ? '' : trimmed.replace(/\/+$/, '');
}

export function resolveBootstrapSwrScopeKey(overrides?: {
  gatewayBaseUrl?: string;
  origin?: string;
  tenantScope?: string;
}): string {
  let gateway = overrides?.gatewayBaseUrl;
  if (gateway === undefined && typeof window !== 'undefined') {
    try {
      gateway = window.localStorage.getItem(GATEWAY_BASE_STORAGE_KEY) ?? '';
    } catch {
      gateway = '';
    }
  }
  const normalizedGateway = (gateway ?? '').trim().replace(/\/+$/, '');
  const normalizedOrigin = normalizeScopeOrigin(
    overrides?.origin ?? (typeof window !== 'undefined' ? window.location?.origin : ''),
  );
  const normalizedTenant = (overrides?.tenantScope ?? activeBootstrapTenantScope).trim();
  return JSON.stringify([normalizedGateway, normalizedOrigin, normalizedTenant]);
}

function redactBootstrapMemory(raw?: Partial<DeclarativeMemoryState> | null): DeclarativeMemoryState {
  return {
    memoryEntries: [],
    userEntries: [],
    memoryChars: typeof raw?.memoryChars === 'number' && Number.isFinite(raw.memoryChars) ? raw.memoryChars : 0,
    memoryLimit: typeof raw?.memoryLimit === 'number' && Number.isFinite(raw.memoryLimit) ? raw.memoryLimit : 2200,
    userChars: typeof raw?.userChars === 'number' && Number.isFinite(raw.userChars) ? raw.userChars : 0,
    userLimit: typeof raw?.userLimit === 'number' && Number.isFinite(raw.userLimit) ? raw.userLimit : 1375,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

export function readBootstrapSwrSnapshot(deps: {
  normalizeSettings: (raw: Partial<ProductSettingsState>) => ProductSettingsState;
  defaultCaps: ProductHostCapabilities;
  defaultAgents: EmbeddedAgentDescriptor[];
}): ProductBootstrapPayload | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(BOOTSTRAP_SWR_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ProductBootstrapPayload> & { cachedAt?: number; scopeKey?: unknown };
    if (!parsed || !Array.isArray(parsed.sessions) || !parsed.settings) return null;
    if (typeof parsed.scopeKey !== 'string' || parsed.scopeKey !== resolveBootstrapSwrScopeKey()) return null;
    if (typeof parsed.cachedAt === 'number' && Date.now() - parsed.cachedAt > 86_400_000) return null;
    return {
      serverVersion: typeof parsed.serverVersion === 'string' ? parsed.serverVersion : '',
      connectionMode: parsed.connectionMode === 'server-hub' || parsed.connectionMode === 'android-standalone' ? parsed.connectionMode : 'browser-local',
      connectionLabel: typeof parsed.connectionLabel === 'string' ? parsed.connectionLabel : '已从缓存恢复…',
      ...(typeof parsed.hubOrigin === 'string' ? { hubOrigin: parsed.hubOrigin } : {}),
      ...(parsed.androidOrigin === null || typeof parsed.androidOrigin === 'string' ? { androidOrigin: parsed.androidOrigin } : {}),
      sessions: parsed.sessions,
      memory: redactBootstrapMemory(parsed.memory),
      skills: Array.isArray(parsed.skills) ? parsed.skills : [],
      checkpoints: Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [],
      settings: deps.normalizeSettings(parsed.settings),
      hostCapabilities: parsed.hostCapabilities ?? deps.defaultCaps,
      models: Array.isArray(parsed.models) ? parsed.models : [],
      magpieConnected: Boolean(parsed.magpieConnected),
      androidStatus: null,
      agents: Array.isArray(parsed.agents) && parsed.agents.length > 0 ? parsed.agents : deps.defaultAgents,
      workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
    };
  } catch {
    return null;
  }
}

let lastBootstrapSwrBody = '';
let lastBootstrapSwrAt = 0;
const BOOTSTRAP_SWR_REFRESH_MS = 60 * 60 * 1000;

export function clearBootstrapSwrSnapshot(): void {
  bootstrapScopeEpoch += 1;
  lastBootstrapSwrBody = '';
  lastBootstrapSwrAt = 0;
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(BOOTSTRAP_SWR_KEY);
  } catch { /* ignore storage restrictions */ }
}

export function writeBootstrapSwrSnapshot(
  payload: ProductBootstrapPayload,
  sanitizeSettings: (settings: ProductSettingsState) => ProductSettingsState,
  expectedScopeKey?: string,
  expectedEpoch?: number,
): void {
  if (typeof window === 'undefined') return;
  try {
    const scopeKey = resolveBootstrapSwrScopeKey();
    if (expectedScopeKey !== undefined && expectedScopeKey !== scopeKey) return;
    if (expectedEpoch !== undefined && expectedEpoch !== bootstrapScopeEpoch) return;
    const slimSessions = payload.sessions.slice(0, 64).map((s) => ({ ...s, entryCount: knownSessionEntryCount(s), entries: [] }));
    const slimCheckpoints = payload.checkpoints.slice(0, 32).map((c) => ({
      ...c, beforeContent: '', afterContent: '', diffPatch: '',
    }));
    const body = JSON.stringify({
      scopeKey,
      serverVersion: payload.serverVersion,
      connectionMode: payload.connectionMode,
      connectionLabel: payload.connectionLabel,
      ...(typeof payload.hubOrigin === 'string' ? { hubOrigin: payload.hubOrigin } : {}),
      ...(payload.androidOrigin === null || typeof payload.androidOrigin === 'string' ? { androidOrigin: payload.androidOrigin } : {}),
      sessions: slimSessions,
      memory: redactBootstrapMemory(payload.memory),
      skills: payload.skills.slice(0, 40),
      checkpoints: slimCheckpoints,
      settings: sanitizeSettings(payload.settings),
      hostCapabilities: payload.hostCapabilities,
      models: payload.models.slice(0, 120),
      magpieConnected: payload.magpieConnected,
      agents: payload.agents,
      workspaces: payload.workspaces.slice(0, 32),
    });
    const now = Date.now();
    if (body === lastBootstrapSwrBody && now - lastBootstrapSwrAt < BOOTSTRAP_SWR_REFRESH_MS && window.localStorage.getItem(BOOTSTRAP_SWR_KEY)) return;
    window.localStorage.setItem(BOOTSTRAP_SWR_KEY, `{"cachedAt":${now},${body.slice(1)}`);
    lastBootstrapSwrBody = body;
    lastBootstrapSwrAt = now;
  } catch { /* ignore quota errors */ }
}

registerPlatformTenantScopeListener('bootstrapSwr', setBootstrapSwrTenantScope);
registerPlatformTenantResetHook('bootstrapSwrSnapshot', clearBootstrapSwrSnapshot, 'before-storage');

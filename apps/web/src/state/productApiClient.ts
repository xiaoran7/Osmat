/**
 * Osmat v2.1.1 Dual-Backend Product & Embedded AgentHub API Client (Zero Hardcoded Catalogs or Mock Paths).
 * Author: Tanner
 */
import {
  normalizeGenerationParams, resolveBranchTodos,
  type CompiledSystemPrompt, type DeclarativeMemoryState, type EmbeddedAgentDescriptor, type ExecutionPlane,
  type FileCheckpointRecord, type HarnessMode,
  type ModelDescriptor, type ModelStrengthProfile, type NativeShizukuLiveStatus, type NativeTermuxLiveStatus,
  type PermissionPolicy, type PersistentChatSession, type ProductHostCapabilities, type SessionTreeEntry, type SkillDocument,
  type TerminalExecResult, type TodoChecklistItem, type WorkspaceDirectoryEntry,
} from '@osmat/protocol';
import type {
  ConnectionRuntimeMode, OsmatHomeMetadata, ProductSettingsPatch, ProductSettingsState, ShizukuControlAction, TermuxControlAction,
} from '../types/product';
import { mergeLocalProfilesPatch, syncLegacySingleEndpointIntoLocalProfiles } from './modelProviderProfiles';
import {
  LS_PRODUCT_KEYS, type AndroidSessionOverlay, type ProductBootstrapPayload, type ProductTerminalExecParams,
  buildAndroidConfigUpdatePayload, buildAndroidHostCapabilities, bumpBootstrapSwrScopeEpoch,
  getAndroidLoopbackToken, getBootstrapSwrScopeEpoch, getDesktopHubToken, isAndroidLoopbackHostRuntime,
  isAndroidLoopbackRequestUrl, isDesktopLocalHubRequestUrl, mapAndroidRecordToSession,
  normalizeSessionRecord, normalizeSessionsList, patchAndroidSessionOverlay, readBootstrapSwrSnapshot, readLocalJson, removeAndroidSessionOverlay,
  resetAndroidLoopbackTokenCacheForTest, resolveBootstrapSwrScopeKey, resolveLoopbackStreamAuthHeaders, runProductTerminalExec, setDesktopHubToken, sortSessionsList, syncAndroidSessionOverlay,
  withAndroidLoopbackAuth, writeBootstrapSwrSnapshot, writeLocalJson,
} from './productAndroidBridge';
import {
  DEFAULT_PRODUCT_SETTINGS, EMPTY_DECLARATIVE_MEMORY, clearStandaloneMemoryStorage, compileStandalonePrompt,
  formatSessionMarkdown, getStandaloneMemoryStore, getStandaloneSkillsRegistry,
  normalizeProductSettings, sanitizeSettingsForStorage,
  saveStandaloneSessionTurn,
} from './productSseClient';
import { buildBranchRequestBody, normalizeBranchSessionTarget, sliceEntriesForBranchTarget, type BranchSessionTarget } from './sessionForkHelpers';
import { mergeAndroidLiveToolCatalog } from './androidToolCatalog';
import { fetchWithAndroidLoopbackAuth } from './androidLoopbackFetch';
import {
  buildPlatformGatewayBootstrap, getActiveConnectionInfo, primeActiveConnectionFromBootstrap,
  resetActiveConnectionInfo, setActiveConnectionInfo,
} from './productBootstrapConn';
import { probeDirectModels } from './productModelProbe';
import { applyLocalSessionPatch, knownSessionEntryCount, type LocalSessionPatch } from './productSessionTree';
import { getDesktopLocalHubToken, isTauriDesktopHost } from '../utils/tauriHostBridge';
import { isPlatformGatewayBuild } from '../lib/platformGateway';
import { createLinkedTimeoutAbort } from '../lib/abortSignal';
import { clientVersion } from '../lib/clientRelease';
import { notifyPromptSnippetsChanged } from './promptSnippetsStore';
import { buildWebSearchServerPayload } from './webSearchSettings';

export {
  DEFAULT_PRODUCT_SETTINGS, fetchWithAndroidLoopbackAuth, getActiveConnectionInfo, getAndroidLoopbackToken, getDesktopHubToken,
  isAndroidLoopbackHostRuntime, isAndroidLoopbackRequestUrl, isDesktopLocalHubRequestUrl,
  resetAndroidLoopbackTokenCacheForTest, resolveLoopbackStreamAuthHeaders, sortSessionsList,
  withAndroidLoopbackAuth, type ProductBootstrapPayload,
};
export const GATEWAY_BASE_STORAGE_KEY = 'osmat-gateway-base';
export const LOCAL_HUB_ORIGIN = 'http://127.0.0.1:4390';

export const DEFAULT_HOST_CAPABILITIES: ProductHostCapabilities = { platform: 'browser', workspaceRoot: '' };

export const DEFAULT_BUILTIN_AGENTS: EmbeddedAgentDescriptor[] = [
  {
    id: 'osmat',
    label: 'Osmat',
    kind: 'builtin',
    available: true,
    launchable: true,
    description: '由模型规划步骤，按需加载工具',
  },
];

export function getStoredGatewayBaseUrl(): string {
  if (typeof window === 'undefined') return '';
  try { return (window.localStorage.getItem(GATEWAY_BASE_STORAGE_KEY) ?? '').trim().replace(/\/+$/, ''); } catch { return ''; }
}

export function setStoredGatewayBaseUrl(url: string): void {
  bootstrapInFlight = null;
  bootstrapInFlightScope = '';
  bootstrapInFlightEpoch = -1;
  bumpBootstrapSwrScopeEpoch();
  resetActiveConnectionInfo();
  if (typeof window === 'undefined') return;
  const cleaned = url.trim().replace(/\/+$/, '');
  try { if (!cleaned) window.localStorage.removeItem(GATEWAY_BASE_STORAGE_KEY); else window.localStorage.setItem(GATEWAY_BASE_STORAGE_KEY, cleaned); }
  catch { /* ignore */ }
}

const isTauriOrigin = (): boolean =>
  typeof window !== 'undefined' &&
  (window.location.hostname === 'tauri.localhost' || window.location.protocol === 'tauri:' || window.location.protocol === 'file:');

const isAndroidOrigin = (): boolean => isAndroidLoopbackHostRuntime();
const isPreviewOrSandboxedOrigin = (): boolean =>
  typeof window !== 'undefined' &&
  (window.location.origin === 'null' || window.location.port === '3425' || window.location.pathname.startsWith('/a/'));

export function resolveHubApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const clean = path.startsWith('/') ? path : `/${path}`;
  if (isPlatformGatewayBuild()) return clean;
  const custom = getStoredGatewayBaseUrl();
  if (custom) return `${custom}${clean}`;
  const conn = getActiveConnectionInfo();
  if (conn.mode !== 'browser-local' && conn.hubOrigin) return `${conn.hubOrigin}${clean}`;
  if (isTauriOrigin() || isPreviewOrSandboxedOrigin()) return `${LOCAL_HUB_ORIGIN}${clean}`;
  return clean;
}

export function resolveAndroidNativeUrl(path: string): string | null {
  const clean = path.startsWith('/') ? path : `/${path}`;
  const { androidOrigin } = getActiveConnectionInfo();
  if (androidOrigin !== null) return `${androidOrigin}${clean}`;
  if (isAndroidOrigin()) return clean;
  const custom = getStoredGatewayBaseUrl();
  return custom.endsWith(':4391') ? `${custom}${clean}` : null;
}

export async function fetchProductJson(url: string, init: RequestInit = {}, timeoutMs = 3_500) {
  const { signal, cleanup } = createLinkedTimeoutAbort(init.signal, timeoutMs);
  try {
    const res = await fetchWithAndroidLoopbackAuth(url, { ...init, signal });
    if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
      return { ok: false, status: res.status, data: null as Record<string, unknown> | null };
    }
    return { ok: res.ok, status: res.status, data: (await res.json()) as Record<string, unknown> };
  } catch {
    return { ok: false, status: 0, data: null as Record<string, unknown> | null };
  } finally {
    cleanup();
  }
}

const fetchJson = fetchProductJson;

export const jsonPost = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export const persistLocalSessionTurn = (
  sessionId: string, incomingEntries: SessionTreeEntry[], todos?: TodoChecklistItem[], autoTitle?: string,
) => saveStandaloneSessionTurn(getActiveConnectionInfo().mode, sessionId, incomingEntries, todos, autoTitle);

export function probeDirectModelsIfConfigured(
  settings: ProductSettingsState,
  androidOrigin: string | null = (() => {
    const conn = getActiveConnectionInfo();
    return conn.mode === 'android-standalone' ? conn.hubOrigin : null;
  })(),
  options?: { includeMagpieHeaders?: boolean; magpieOrigin?: string | null },
): Promise<ModelDescriptor[]> {
  return probeDirectModels(settings, { androidOrigin, fetchJson, resolveHubApiUrl, ...options });
}

export function readCachedProductBootstrap(): ProductBootstrapPayload | null {
  const cached = readBootstrapSwrSnapshot({
    normalizeSettings: normalizeProductSettings,
    defaultCaps: DEFAULT_HOST_CAPABILITIES,
    defaultAgents: DEFAULT_BUILTIN_AGENTS,
  });
  if (cached) primeActiveConnectionFromBootstrap(cached);
  return cached;
}

function writeCachedProductBootstrap(payload: ProductBootstrapPayload, expectedScope?: string, expectedEpoch?: number): void {
  writeBootstrapSwrSnapshot(payload, sanitizeSettingsForStorage, expectedScope, expectedEpoch);
}

let bootstrapInFlight: Promise<ProductBootstrapPayload> | null = null;
let bootstrapInFlightScope = '';
let bootstrapInFlightEpoch = -1;

function persistProductSettings(settings: ProductSettingsState): void {
  writeLocalJson(LS_PRODUCT_KEYS.settings, sanitizeSettingsForStorage(settings));
  notifyPromptSnippetsChanged(settings.promptSnippets);
}

export function fetchProductBootstrap(): Promise<ProductBootstrapPayload> {
  const scope = resolveBootstrapSwrScopeKey();
  const epoch = getBootstrapSwrScopeEpoch();
  if (bootstrapInFlight && bootstrapInFlightScope === scope && bootstrapInFlightEpoch === epoch) {
    return bootstrapInFlight;
  }
  const run = fetchProductBootstrapInternal(scope, epoch).finally(() => {
    if (bootstrapInFlight === run) {
      bootstrapInFlight = null;
      bootstrapInFlightScope = '';
      bootstrapInFlightEpoch = -1;
    }
  });
  bootstrapInFlight = run;
  bootstrapInFlightScope = scope;
  bootstrapInFlightEpoch = epoch;
  return run;
}

async function fetchProductBootstrapInternal(requestScope: string, requestEpoch: number): Promise<ProductBootstrapPayload> {
  const isScopeCurrent = (): boolean =>
    resolveBootstrapSwrScopeKey() === requestScope && getBootstrapSwrScopeEpoch() === requestEpoch;

  if (isPlatformGatewayBuild()) {
    if (isScopeCurrent()) {
      setActiveConnectionInfo({ mode: 'platform-gateway', hubOrigin: '', androidOrigin: null });
    }
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const { promptSnippets, sessionGroups, assistantPersonas } = normalizeProductSettings(null);
    if (isScopeCurrent()) notifyPromptSnippetsChanged(promptSnippets);
    return buildPlatformGatewayBootstrap({
      serverVersion: clientVersion,
      origin,
      settings: { ...DEFAULT_PRODUCT_SETTINGS, promptSnippets, sessionGroups, assistantPersonas },
      memory: EMPTY_DECLARATIVE_MEMORY,
      hostCapabilities: DEFAULT_HOST_CAPABILITIES,
      agents: DEFAULT_BUILTIN_AGENTS,
    });
  }
  const customBase = getStoredGatewayBaseUrl();
  const onAndroid = isAndroidOrigin();
  if (!onAndroid && isTauriOrigin() && isTauriDesktopHost() && !getDesktopHubToken()) {
    const tok = await getDesktopLocalHubToken();
    if (tok) setDesktopHubToken(tok);
  }

  const tryAndroidStandalone = async (origins: string[]): Promise<ProductBootstrapPayload | null> => {
    for (const origin of origins) {
      const st = await fetchJson(`${origin}/v1/android/status`);
      if (st.ok && st.data?.ok === true) {
        const [sessRes, memRes, skillsRes] = await Promise.all([
          fetchJson(`${origin}/v1/sessions?includeArchived=1&summary=1`),
          fetchJson(`${origin}/v1/memory`),
          fetchJson(`${origin}/v1/skills`),
        ]);
        const [memStore, skillReg] = await Promise.all([
          getStandaloneMemoryStore({
            memoryRaw: typeof memRes.data?.memoryMd === 'string' ? memRes.data.memoryMd : '',
            userRaw: typeof memRes.data?.userMd === 'string' ? memRes.data.userMd : '',
          }),
          getStandaloneSkillsRegistry(),
        ]);
        const nativeSkills = Array.isArray(skillsRes.data?.skills) ? (skillsRes.data.skills as SkillDocument[]) : null;
        const mergedAndroidSkills = nativeSkills && nativeSkills.length > 0 ? nativeSkills : skillReg.list();
        const overlay = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
        const rawList = sessRes.ok && Array.isArray(sessRes.data?.sessions) ? sessRes.data.sessions : null;
        const cfgObj = (st.data.config as Record<string, unknown> | undefined) ?? {};
        const { workspaceRoot: wsRoot, hostCapabilities } = buildAndroidHostCapabilities(st.data);
        const settings = normalizeProductSettings({ ...cfgObj, defaultExecutionPlane: 'phone-direct-api' });
        const models = await probeDirectModelsIfConfigured(settings, origin);
        const androidPayload: ProductBootstrapPayload = {
          serverVersion: typeof st.data.version === 'string' ? st.data.version : '',
          connectionMode: 'android-standalone', connectionLabel: '手机本地运行中',
          hubOrigin: origin, androidOrigin: origin,
          sessions: rawList ? sortSessionsList(rawList.map(record => mapAndroidRecordToSession(record, overlay))) : [],
          sessionsUnavailable: rawList === null,
          memory: memStore.getState(), skills: mergedAndroidSkills,
          checkpoints: readLocalJson<FileCheckpointRecord[]>(LS_PRODUCT_KEYS.checkpoints, []),
          settings, hostCapabilities, models,
          magpieConnected: models.length > 0 || Boolean(cfgObj.hasApiKey), androidStatus: st.data,
          agents: DEFAULT_BUILTIN_AGENTS,
          workspaces: wsRoot ? [{ id: 'ws-android', path: wsRoot, label: wsRoot.split('/').pop() || 'workspace', exists: true }] : [],
        };
        if (isScopeCurrent()) {
          setActiveConnectionInfo({ mode: 'android-standalone', hubOrigin: origin, androidOrigin: origin });
          clearStandaloneMemoryStorage();
          persistProductSettings(settings);
          if (rawList) writeCachedProductBootstrap(androidPayload, requestScope, requestEpoch);
        }
        return androidPayload;
      }
    }
    return null;
  };

  // On Android loopback without explicit remote hub, hit local :4391 immediately instead of stalling 900ms on absent :4390
  if (onAndroid && !customBase) {
    const fastAndroid = await tryAndroidStandalone(['']);
    if (fastAndroid) return fastAndroid;
  }

  const hubCandidates = customBase ? [customBase]
    : isTauriOrigin() || onAndroid || isPreviewOrSandboxedOrigin() ? [LOCAL_HUB_ORIGIN]
    : ['', LOCAL_HUB_ORIGIN];

  for (const origin of hubCandidates) {
    const res = await fetchJson(`${origin}/v1/product/bootstrap?includeArchived=1&summary=1&fast=1`, {}, onAndroid && origin === LOCAL_HUB_ORIGIN ? 900 : 4_500);
    if (res.ok && res.data?.ok === true && Array.isArray(res.data.sessions)) {
      const androidRes = onAndroid ? await fetchJson('/v1/android/status', {}, 1_200) : null;
      const androidStatus = androidRes?.ok && androidRes.data ? androidRes.data : null;
      const baseCaps = (res.data.hostCapabilities as ProductHostCapabilities | undefined) ?? DEFAULT_HOST_CAPABILITIES;
      const hostCapabilities: ProductHostCapabilities = androidStatus
        ? { ...baseCaps, ...(androidStatus.shizuku ? { shizuku: androidStatus.shizuku as NativeShizukuLiveStatus } : {}), ...(androidStatus.termux ? { termux: androidStatus.termux as NativeTermuxLiveStatus } : {}) }
        : baseCaps;
      const settings = normalizeProductSettings({ sessionGroups: [], promptSnippets: [], assistantPersonas: [], ...res.data.settings as Record<string, unknown> });
      const discoveryObj = (res.data.magpieDiscovery as { fallbackUsed?: boolean; errorCode?: string } | undefined) ?? {};
      const rawModels = Array.isArray(res.data.models) && !discoveryObj.fallbackUsed
        ? (res.data.models as ModelDescriptor[])
        : [];
      const rawAgents = Array.isArray(res.data.agents) ? (res.data.agents as EmbeddedAgentDescriptor[]) : DEFAULT_BUILTIN_AGENTS;
      const rawWorkspaces = Array.isArray(res.data.workspaces) ? (res.data.workspaces as WorkspaceDirectoryEntry[]) : [];
      const memoryState = (res.data.memory as DeclarativeMemoryState | undefined) ?? EMPTY_DECLARATIVE_MEMORY;
      const skillsList = Array.isArray(res.data.skills) ? (res.data.skills as SkillDocument[]) : (await getStandaloneSkillsRegistry()).list();
      const hubPayload: ProductBootstrapPayload = {
        serverVersion: typeof res.data.version === 'string' ? res.data.version : '',
        connectionMode: 'server-hub',
        connectionLabel: onAndroid ? '电脑服务已连接' : customBase ? '远程服务已连接' : '本机服务已就绪',
        hubOrigin: origin, androidOrigin: onAndroid ? '' : null,
        sessions: sortSessionsList(res.data.sessions as PersistentChatSession[]),
        memory: memoryState,
        skills: skillsList,
        checkpoints: Array.isArray(res.data.checkpoints) ? (res.data.checkpoints as FileCheckpointRecord[]) : [],
        settings, hostCapabilities, models: rawModels,
        magpieConnected: Boolean(res.data.magpieConnected),
        ...(typeof discoveryObj.errorCode === 'string' && discoveryObj.errorCode ? { discoveryErrorCode: discoveryObj.errorCode } : {}),
        androidStatus,
        agents: rawAgents.length > 0 ? rawAgents : DEFAULT_BUILTIN_AGENTS,
        workspaces: rawWorkspaces,
        osmatHome: (res.data.osmatHome as OsmatHomeMetadata | undefined) ?? null,
      };
      if (isScopeCurrent()) {
        setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: origin, androidOrigin: onAndroid ? '' : null });
        clearStandaloneMemoryStorage();
        persistProductSettings(settings);
        writeCachedProductBootstrap(hubPayload, requestScope, requestEpoch);
      }
      return hubPayload;
    }
  }

  if (customBase) {
    const customAndroid = await tryAndroidStandalone([customBase]);
    if (customAndroid) return customAndroid;
  }

  const offlineSettings = normalizeProductSettings(null);
  const [directModels, offlineMem, offlineSkills] = await Promise.all([
    probeDirectModelsIfConfigured(offlineSettings, null),
    getStandaloneMemoryStore(),
    getStandaloneSkillsRegistry(),
  ]);
  if (isScopeCurrent()) {
    resetActiveConnectionInfo();
    notifyPromptSnippetsChanged(offlineSettings.promptSnippets);
  }
  return {
    serverVersion: '',
    connectionMode: 'browser-local', connectionLabel: '未连接本机服务',
    sessions: sortSessionsList(readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, [])),
    memory: offlineMem.getState(), skills: offlineSkills.list(),
    checkpoints: readLocalJson<FileCheckpointRecord[]>(LS_PRODUCT_KEYS.checkpoints, []),
    settings: offlineSettings, hostCapabilities: DEFAULT_HOST_CAPABILITIES,
    models: directModels, magpieConnected: directModels.length > 0, androidStatus: null,
    agents: DEFAULT_BUILTIN_AGENTS,
    workspaces: [],
  };
}

export async function fetchAgentHubOverview(force = false): Promise<{
  agents: EmbeddedAgentDescriptor[];
  workspaces: WorkspaceDirectoryEntry[];
  osmatHome?: OsmatHomeMetadata | null;
} | null> {
  if (getActiveConnectionInfo().mode !== 'server-hub') return null;
  const res = await fetchJson(resolveHubApiUrl(`/v1/agenthub/overview${force ? '?refresh=1' : ''}`), {}, 4_000);
  if (!res.ok || !res.data) return null;
  return {
    agents: Array.isArray(res.data.agents) ? (res.data.agents as EmbeddedAgentDescriptor[]) : DEFAULT_BUILTIN_AGENTS,
    workspaces: Array.isArray(res.data.workspaces) ? (res.data.workspaces as WorkspaceDirectoryEntry[]) : [],
  };
}

export {
  browseProductDirectory,
  fetchProductWorkspaceFiles,
  fetchProductWorkspaceGit,
  readProductWorkspaceFile,
  selectProductWorkspace,
} from './productWorkspaceApi';

const captureApiScopeCheck = (extraCheck?: () => boolean): (() => boolean) => {
  const scope = resolveBootstrapSwrScopeKey();
  const epoch = getBootstrapSwrScopeEpoch();
  const base = getStoredGatewayBaseUrl();
  return () =>
    resolveBootstrapSwrScopeKey() === scope &&
    getBootstrapSwrScopeEpoch() === epoch &&
    getStoredGatewayBaseUrl() === base &&
    (!extraCheck || extraCheck());
};

export async function updateProductSettings(
  patch: ProductSettingsPatch,
  currentSettings?: ProductSettingsState,
  isScopeCurrent?: () => boolean,
): Promise<{ ok: boolean; settings: ProductSettingsState; error?: string }> {
  const canPersist = captureApiScopeCheck(isScopeCurrent);
  const base = currentSettings ?? normalizeProductSettings(null);
  const { clearUpstreamApiKey, clearAgentHubToken, clearAgentHubCookie, clearBraveApiKey, clearTavilyApiKey, ...restPatch } = patch;
  const hasProfileUpdate =
    Array.isArray(restPatch.modelProfiles) || typeof restPatch.activeModelProfileId === 'string';
  const hasLegacyEndpointUpdate =
    !hasProfileUpdate &&
    (typeof restPatch.upstreamBaseUrl === 'string' ||
      typeof restPatch.upstreamApiKey === 'string' ||
      typeof restPatch.defaultModelId === 'string' ||
      clearUpstreamApiKey === true);
  const profileMerge = hasProfileUpdate
    ? mergeLocalProfilesPatch(base.modelProfiles, restPatch.modelProfiles, restPatch.activeModelProfileId ?? base.activeModelProfileId)
    : null;
  const legacySync = hasLegacyEndpointUpdate
    ? syncLegacySingleEndpointIntoLocalProfiles(base, {
        upstreamBaseUrl: restPatch.upstreamBaseUrl,
        upstreamApiKey: restPatch.upstreamApiKey,
        clearUpstreamApiKey,
        defaultModelId: restPatch.defaultModelId,
      })
    : null;
  const nextLocal = normalizeProductSettings({
    ...base,
    ...restPatch,
    ...(profileMerge
      ? {
          modelProfiles: profileMerge.modelProfiles,
          activeModelProfileId: profileMerge.activeModelProfileId,
          upstreamBaseUrl: profileMerge.activeProfile?.baseUrl ?? '',
          upstreamApiKey: profileMerge.activeProfile?.apiKey ?? '',
          hasUpstreamApiKey: profileMerge.activeProfile?.hasApiKey ?? false,
          upstreamApiKeyMasked: profileMerge.activeProfile?.apiKeyMasked ?? '',
          defaultModelId: profileMerge.activeProfile?.defaultModelId ?? '',
        }
      : legacySync
        ? legacySync
        : {}),
    ...(clearUpstreamApiKey ? { upstreamApiKey: '', hasUpstreamApiKey: false, upstreamApiKeyMasked: '' } : {}),
    ...(clearAgentHubToken || clearAgentHubCookie ? { agentHubToken: '', hasAgentHubAuth: false, agentHubTokenMasked: '', agentHubAuthFingerprint: '' } : {}),
  });

  const mode = getActiveConnectionInfo().mode;
  if (mode === 'server-hub') {
    const wsPayload = buildWebSearchServerPayload(restPatch.webSearch, clearBraveApiKey, clearTavilyApiKey);
    const serverPayload: Record<string, unknown> = { ...restPatch, ...(wsPayload ? { webSearch: wsPayload } : {}) };
    if (clearUpstreamApiKey) {
      serverPayload.clearUpstreamApiKey = true;
      delete serverPayload.upstreamApiKey;
    } else if (typeof restPatch.upstreamApiKey === 'string' && !restPatch.upstreamApiKey.trim()) {
      delete serverPayload.upstreamApiKey;
    }
    if (clearAgentHubToken) {
      serverPayload.clearAgentHubToken = true;
      delete serverPayload.agentHubToken;
    } else if (typeof restPatch.agentHubToken === 'string' && !restPatch.agentHubToken.trim()) {
      delete serverPayload.agentHubToken;
    }
    if (clearAgentHubCookie) serverPayload.clearAgentHubCookie = true;
    const res = await fetchJson(resolveHubApiUrl('/v1/product/settings'), jsonPost('PATCH', serverPayload));
    if (res.ok && res.data?.settings) {
      const synced = normalizeProductSettings(res.data.settings as Record<string, unknown>);
      if (canPersist()) persistProductSettings(synced);
      return { ok: true, settings: synced };
    }
    return { ok: false, settings: base, error: String(res.data?.message ?? res.data?.error ?? '保存设置失败') };
  }

  if (mode === 'android-standalone') {
    const res = await fetchJson(resolveHubApiUrl('/v1/config'), jsonPost('POST', buildAndroidConfigUpdatePayload(patch, nextLocal)));
    if (res.ok && res.data) {
      const cfgObj = (res.data.config as Record<string, unknown> | undefined) ?? res.data;
      const synced = normalizeProductSettings({
        ...nextLocal,
        ...cfgObj,
        ...(typeof cfgObj.apiBaseUrl === 'string' ? { upstreamBaseUrl: cfgObj.apiBaseUrl } : {}),
        ...(typeof cfgObj.hasApiKey === 'boolean' ? { hasUpstreamApiKey: cfgObj.hasApiKey } : {}),
        ...(typeof cfgObj.apiKeyMasked === 'string' ? { upstreamApiKeyMasked: cfgObj.apiKeyMasked } : {}),
        ...(typeof cfgObj.defaultModel === 'string' ? { defaultModelId: cfgObj.defaultModel } : {}),
        upstreamApiKey: '',
        agentHubToken: '',
      });
      if (canPersist()) persistProductSettings(synced);
      return { ok: true, settings: synced };
    }
    return { ok: false, settings: base, error: String(res.data?.message ?? res.data?.error ?? '保存手机配置失败') };
  }

  if (canPersist()) persistProductSettings(nextLocal);
  return { ok: true, settings: nextLocal };
}

export async function fetchHubSessionSummaries(): Promise<PersistentChatSession[] | null> {
  const res = await fetchJson(resolveHubApiUrl('/v1/sessions?includeArchived=1&summary=1'));
  return res.ok && Array.isArray(res.data?.sessions) ? res.data.sessions as PersistentChatSession[] : null;
}

export async function fetchProductSession(sessionId: string, signal?: AbortSignal): Promise<PersistentChatSession | null> {
  const mode = getActiveConnectionInfo().mode;
  if (mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}`), { signal }, 12_000);
    return res.ok && res.data?.session ? (res.data.session as PersistentChatSession) : null;
  }
  if (mode === 'android-standalone') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}`), { signal }, 12_000);
    if (!res.ok || !res.data?.session) return null;
    return mapAndroidRecordToSession(res.data.session as Record<string, unknown>, readLocalJson(LS_PRODUCT_KEYS.androidOverlay, {}));
  }
  const found = readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []).find((s) => s && typeof s === 'object' && s.sessionId === sessionId);
  return found ? normalizeSessionRecord(found) : null;
}

export async function createProductSession(opts?: {
  sessionId?: string; title?: string; workspacePath?: string; workspaceLabel?: string; agentId?: string; assistantId?: string; assistantInstruction?: string;
  effort?: PersistentChatSession['effort']; generationParams?: PersistentChatSession['generationParams'];
  strengthProfile?: ModelStrengthProfile; modelId?: string; harnessMode?: HarnessMode; permissionPolicy?: PersistentChatSession['permissionPolicy'] | null; executionPlane?: ExecutionPlane;
  allowedTools?: string[]; activeLeafId?: string | null; parentSessionId?: string; branchedFromEntryId?: string;
}): Promise<PersistentChatSession | null> {
  const canPersist = captureApiScopeCheck();
  const cfg = normalizeProductSettings(null);
  const sessionId = opts?.sessionId?.trim() || `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const title = opts?.title?.trim() || '新建对话';
  const modelId = opts?.modelId?.trim() || cfg.defaultModelId;
  const harnessMode = opts?.harnessMode ?? cfg.defaultHarnessMode;
  const executionPlane = opts?.executionPlane ?? cfg.defaultExecutionPlane;
  const workspacePath = opts?.workspacePath?.trim();
  const agentId = opts?.agentId?.trim() || 'osmat';
  const assistantId = opts?.assistantId?.trim() || undefined;
  const assistantInstruction = opts?.assistantInstruction?.trim() || undefined;
  const strengthProfile = opts?.strengthProfile ?? 'auto';
  const effort = opts?.effort ?? '';
  const generationParams = opts?.generationParams;
  const permissionPolicy = opts?.permissionPolicy ?? undefined;
  const sessionOptions = {
    ...(assistantId ? { assistantId } : {}), ...(assistantInstruction ? { assistantInstruction } : {}),
    ...(permissionPolicy ? { permissionPolicy } : {}),
  };

  const mode = getActiveConnectionInfo().mode;
  if (mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl('/v1/sessions'), jsonPost('POST', {
      sessionId, title, workspacePath, agentId, ...sessionOptions,
      strengthProfile, modelId, effort, ...(generationParams ? { generationParams } : {}), harnessMode, executionPlane,
    }));
    return res.ok && res.data?.session ? (res.data.session as PersistentChatSession) : null;
  }
  if (mode === 'android-standalone') {
    const normalizedGenParams = normalizeGenerationParams(generationParams);
    const res = await fetchJson(resolveHubApiUrl('/v1/sessions'), jsonPost('POST', {
      id: sessionId, title, modelId, effort,
      ...(normalizedGenParams ? { generationParams: normalizedGenParams } : {}),
      harnessMode, executionPlane, strengthProfile,
    }));
    if (!res.ok || !res.data?.session) return null;
    if (!canPersist()) return mapAndroidRecordToSession(res.data.session as Record<string, unknown>, {});
    const overlay = patchAndroidSessionOverlay(sessionId, {
      title, workspacePath, agentId, ...sessionOptions,
      ...(modelId ? { modelId } : {}),
      ...(normalizedGenParams ? { generationParams: normalizedGenParams } : {}),
      harnessMode, executionPlane, strengthProfile,
    });
    const mapped = mapAndroidRecordToSession(res.data.session as Record<string, unknown>, overlay);
    syncAndroidSessionOverlay(mapped);
    return mapped;
  }
  const now = new Date().toISOString();
  const wsLabel = opts?.workspaceLabel?.trim() || (workspacePath ? workspacePath.split(/[/\\]/).pop() || workspacePath : '');
  const allowedTools = Array.isArray(opts?.allowedTools)
    ? Array.from(new Set(opts.allowedTools.map((t) => String(t).trim()).filter(Boolean)))
    : [];
  const created: PersistentChatSession = {
    sessionId, title, pinned: false, archived: false, workspaceLabel: wsLabel,
    ...(workspacePath ? { workspacePath } : {}), agentId, ...sessionOptions, strengthProfile,
    modelId, effort, ...(generationParams ? { generationParams } : {}), harnessMode, executionPlane, createdAt: now, updatedAt: now, entries: [], todos: [],
    ...(opts?.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
    ...(opts?.branchedFromEntryId ? { branchedFromEntryId: opts.branchedFromEntryId } : {}),
    ...(opts?.activeLeafId !== undefined ? { activeLeafId: opts.activeLeafId } : {}),
    ...(allowedTools.length > 0 ? { allowedTools } : {}),
  };
  if (mode === 'browser-local' && canPersist()) {
    const existing = normalizeSessionsList(readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []));
    writeLocalJson(LS_PRODUCT_KEYS.sessions, [created, ...existing.filter((s) => s.sessionId !== sessionId)], { activeSessionId: sessionId });
  }
  return created;
}

export async function updateProductSession(
  sessionId: string,
  patch: LocalSessionPatch,
  options?: { summary?: boolean },
): Promise<PersistentChatSession | null> {
  const canPersist = captureApiScopeCheck();
  const mode = getActiveConnectionInfo().mode;
  if (mode === 'server-hub' || mode === 'android-standalone') {
    const query = options?.summary && patch.activeLeafId === undefined ? '?summary=1' : '';
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}${query}`), jsonPost('PATCH', patch));
    if (!res.ok || !res.data?.session || !canPersist()) return null;
    if (mode === 'server-hub') return res.data.session as PersistentChatSession;
    const { activeLeafId, ...overlayPatch } = patch;
    const overlay = Object.keys(overlayPatch).length > 0 ? patchAndroidSessionOverlay(sessionId, overlayPatch)
      : readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
    const mapped = mapAndroidRecordToSession(res.data.session as Record<string, unknown>, overlay);
    syncAndroidSessionOverlay(mapped);
    return activeLeafId !== undefined ? { ...mapped, activeLeafId } : mapped;
  }
  const all = normalizeSessionsList(readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []));
  const idx = all.findIndex((s) => s.sessionId === sessionId);
  if (idx === -1) return null;
  const updated = applyLocalSessionPatch(all[idx]!, patch);
  if (!updated) return null;
  all[idx] = updated;
  writeLocalJson(LS_PRODUCT_KEYS.sessions, all, { activeSessionId: sessionId });
  return updated;
}

export async function deleteProductSession(sessionId: string): Promise<boolean> {
  const canPersist = captureApiScopeCheck();
  const mode = getActiveConnectionInfo().mode;
  if (mode === 'server-hub' || mode === 'android-standalone') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}`), { method: 'DELETE' });
    const alreadyGone = res.status === 404 && (res.data?.error === 'not_found' || res.data?.error === 'session_not_found');
    const confirmed = res.ok || alreadyGone;
    if (confirmed && mode === 'android-standalone' && canPersist()) removeAndroidSessionOverlay(sessionId);
    return confirmed;
  }
  const existing = normalizeSessionsList(readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []));
  writeLocalJson(LS_PRODUCT_KEYS.sessions, existing.filter((s) => s.sessionId !== sessionId));
  return true;
}

export async function branchProductSession(
  sessionId: string, entryId?: BranchSessionTarget,
  fallbackSource?: PersistentChatSession | null, isScopeCurrent?: () => boolean,
): Promise<PersistentChatSession | null> {
  const canPersist = captureApiScopeCheck(isScopeCurrent);
  const mode = getActiveConnectionInfo().mode;
  const target = normalizeBranchSessionTarget(entryId);
  const body = buildBranchRequestBody(target);
  if (mode === 'android-standalone') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}/branch`), jsonPost('POST', body));
    if (!res.ok || !res.data?.session || !canPersist()) return null;
    const mapped = mapAndroidRecordToSession(res.data.session as Record<string, unknown>, readLocalJson(LS_PRODUCT_KEYS.androidOverlay, {}));
    syncAndroidSessionOverlay(mapped);
    return mapped;
  }
  if (mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}/branch`), jsonPost('POST', body));
    return res.ok && res.data?.session ? (res.data.session as PersistentChatSession) : null;
  }
  if (!canPersist()) return null;
  const src = fallbackSource ?? (await fetchProductSession(sessionId));
  if (!canPersist()) return null;
  const slicedRes = src ? sliceEntriesForBranchTarget(src.entries, src.activeLeafId, target) : null;
  if (!src || !slicedRes) return null;
  const { sliced, resolvedEntryId, activeLeafId, copyFallbackTodos } = slicedRes;
  const branchTodos = resolveBranchTodos(src.entries, resolvedEntryId ?? null, copyFallbackTodos ? src.todos : []);
  const created = await createProductSession({
    title: target.newTitle || `${src.title} (分支)`,
    modelId: src.modelId,
    effort: src.effort, ...(src.generationParams ? { generationParams: src.generationParams } : {}),
    harnessMode: src.harnessMode, ...(src.permissionPolicy ? { permissionPolicy: src.permissionPolicy } : {}),
    executionPlane: src.executionPlane,
    ...(src.workspacePath ? { workspacePath: src.workspacePath } : {}),
    ...(src.workspaceLabel ? { workspaceLabel: src.workspaceLabel } : {}),
    ...(src.agentId ? { agentId: src.agentId } : {}),
    ...(src.strengthProfile ? { strengthProfile: src.strengthProfile } : {}),
    parentSessionId: src.sessionId,
    ...(resolvedEntryId ? { branchedFromEntryId: resolvedEntryId } : {}),
    ...(activeLeafId !== undefined ? { activeLeafId } : {}),
    ...(src.allowedTools && src.allowedTools.length > 0 ? { allowedTools: [...src.allowedTools] } : {}),
  });
  if (!created || !canPersist()) return null;
  return persistLocalSessionTurn(created.sessionId, sliced, branchTodos) ?? {
    ...created, entries: sliced, todos: branchTodos, ...(activeLeafId !== undefined ? { activeLeafId } : {}),
  };
}

export async function exportProductSessionMarkdown(sessionId: string, fallbackSession?: PersistentChatSession | null): Promise<{ markdown: string; filename: string } | null> {
  const mode = getActiveConnectionInfo().mode;
  if (mode === 'server-hub' || mode === 'android-standalone') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}/export`));
    if (res.ok && typeof res.data?.markdown === 'string' && typeof res.data?.filename === 'string') {
      return { markdown: res.data.markdown, filename: res.data.filename };
    }
  }
  const target = fallbackSession && knownSessionEntryCount(fallbackSession) === fallbackSession.entries.length
    ? fallbackSession : await fetchProductSession(sessionId);
  return target ? formatSessionMarkdown(target) : null;
}

export async function fetchCheckpointDiffs(sessionId: string, signal: AbortSignal) {
  if (getActiveConnectionInfo().mode !== 'server-hub') return null;
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const res = await fetchJson(resolveHubApiUrl(`/v1/checkpoints${query}`), { signal }, 8_000);
  if (!res.ok || signal.aborted || !Array.isArray(res.data?.checkpoints)) return null;
  const rows = res.data.checkpoints as FileCheckpointRecord[];
  return new Map(rows.filter(cp => typeof cp?.diffPatch === 'string' && (!sessionId || cp.sessionId === sessionId))
    .map(cp => [cp.checkpointId, cp.diffPatch]));
}

export async function rollbackProductCheckpoint(checkpointId: string): Promise<{ ok: boolean; checkpoint?: FileCheckpointRecord; error?: string }> {
  if (getActiveConnectionInfo().mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/checkpoints/${encodeURIComponent(checkpointId)}/rollback`), { method: 'POST' });
    if (res.ok && res.data?.checkpoint) return { ok: true, checkpoint: res.data.checkpoint as FileCheckpointRecord };
    return { ok: false, error: String(res.data?.message ?? res.data?.error ?? '回滚失败') };
  }
  return { ok: false, error: '连接本机服务后方可执行文件检查点回滚。' };
}

export { mutateProductMemory } from './productMemoryApi';

export {
  createProductSkill,
  deleteProductSkill,
  loadSkillForEdit,
  patchProductSkill,
  toggleProductSkill,
} from './productSkillsApi';

export async function compileProductPrompt(params: {
  sessionId?: string; activeLeafId?: string | null; modelId: string; strengthProfile?: ModelStrengthProfile; workspacePath?: string;
  harnessMode: HarnessMode; permissionPolicy?: PermissionPolicy | null; executionPlane: ExecutionPlane; startInstruction: string;
  memory: DeclarativeMemoryState; skills: SkillDocument[]; hostCapabilities: ProductHostCapabilities;
  models: ModelDescriptor[]; invalidate?: boolean;
}): Promise<CompiledSystemPrompt | null> {
  const mode = getActiveConnectionInfo().mode;
  if (mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl('/v1/prompt/compile'), jsonPost('POST', {
      sessionId: params.sessionId, ...(params.activeLeafId !== undefined ? { activeLeafId: params.activeLeafId } : {}),
      modelId: params.modelId, strengthProfile: params.strengthProfile,
      workspacePath: params.workspacePath, tiered: true,
      harnessMode: params.harnessMode, ...(params.permissionPolicy ? { permissionPolicy: params.permissionPolicy } : {}),
      executionPlane: params.executionPlane, startInstruction: params.startInstruction, invalidate: params.invalidate,
    }));
    if (res.ok && res.data?.prompt) return res.data.prompt as CompiledSystemPrompt;
    // A summary cannot be compiled locally without the memory and skill bodies.
    if (params.skills.some(s => s.contentTokenEstimate !== undefined) ||
        (params.memory.memoryChars && !params.memory.memoryEntries.length) ||
        (params.memory.userChars && !params.memory.userEntries.length)) return null;
  }
  const basePrompt = await compileStandalonePrompt(params);
  if (mode === 'android-standalone') {
    return mergeAndroidLiveToolCatalog(basePrompt, params, { resolveAndroidNativeUrl, resolveHubApiUrl, fetchJson });
  }
  return basePrompt;
}

export const execProductTerminal = (params: ProductTerminalExecParams): Promise<TerminalExecResult> =>
  runProductTerminalExec(params, { mode: getActiveConnectionInfo().mode, resolveHubApiUrl, resolveAndroidNativeUrl, fetchJson, jsonPost });

export async function fetchProductAndroidStatus(): Promise<Record<string, unknown> | null> {
  const nativeUrl = resolveAndroidNativeUrl('/v1/android/status');
  if (nativeUrl) {
    const res = await fetchJson(nativeUrl, {}, 2_000);
    if (res.ok && res.data) return res.data;
  }
  if (getActiveConnectionInfo().mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl('/v1/mobile/apk-status'), {}, 2_500);
    if (res.ok && res.data) return res.data;
  }
  return null;
}

async function callAndroidNative(path: string, init: RequestInit, timeoutMs: number): Promise<Record<string, unknown>> {
  const nativeUrl = resolveAndroidNativeUrl(path);
  if (!nativeUrl) return { ok: false, error: 'android_loopback_unreachable', message: '请在已安装的 Osmat 手机客户端中执行该操作。' };
  const res = await fetchJson(nativeUrl, init, timeoutMs);
  return res.data ?? { ok: false, error: 'request_failed' };
}

export const invokeProductShizuku = (action: ShizukuControlAction, payload?: Record<string, unknown>) =>
  callAndroidNative(`/v1/android/shizuku/${action}`, jsonPost('POST', payload ?? {}), 12_000);
export const invokeProductTermux = (action: TermuxControlAction, payload?: Record<string, unknown>) =>
  callAndroidNative(`/v1/android/termux/${action}`, action === 'status' ? { method: 'GET' } : jsonPost('POST', payload ?? {}), 20_000);
export const invokeProductMedia = (action: string) =>
  callAndroidNative(action === 'status' ? '/v1/android/media/status' : '/v1/android/media/action', action === 'status' ? { method: 'GET' } : jsonPost('POST', { action }), 5_000);

export async function resolveProductApprovalDetailed(
  approvalId: string,
  approved: boolean,
  allowInSession = false,
  scope?: { sessionId?: string; runId?: string },
): Promise<{ ok: boolean; status: number }> {
  const cleanId = approvalId.trim();
  const mode = getActiveConnectionInfo().mode;
  if (!cleanId || (mode !== 'server-hub' && mode !== 'android-standalone')) {
    return { ok: false, status: 0 };
  }
  const payload: Record<string, unknown> = {
    approved,
    ...(allowInSession ? { allowInSession: true } : {}),
    ...(scope?.sessionId?.trim() ? { sessionId: scope.sessionId.trim() } : {}),
    ...(scope?.runId?.trim() ? { runId: scope.runId.trim() } : {}),
  };
  const res = await fetchJson(resolveHubApiUrl(`/v1/approvals/${encodeURIComponent(cleanId)}`), jsonPost('POST', payload));
  return { ok: res.ok, status: res.status };
}

export async function resolveProductApproval(
  approvalId: string,
  approved: boolean,
  allowInSession = false,
  scope?: { sessionId?: string; runId?: string },
): Promise<boolean> {
  return (await resolveProductApprovalDetailed(approvalId, approved, allowInSession, scope)).ok;
}

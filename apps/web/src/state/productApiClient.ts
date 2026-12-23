/**
 * Osmat v2.1.1 Dual-Backend Product & Embedded AgentHub API Client (Zero Hardcoded Catalogs or Mock Paths).
 * Author: Tanner
 */
import { classifyMagpieModel, type RawMagpieModel } from '@osmat/plugins';
import type {
  CompiledSystemPrompt, DeclarativeMemoryState, EmbeddedAgentDescriptor, ExecutionPlane,
  FileCheckpointRecord, HarnessMode, MemoryMutationResult, MemoryTargetFile,
  ModelDescriptor, ModelStrengthProfile, NativeShizukuLiveStatus, NativeTermuxLiveStatus,
  PersistentChatSession, ProductHostCapabilities, SessionTreeEntry, SkillCategory, SkillDocument,
  TerminalEngineKind, TerminalExecResult, TodoChecklistItem, WorkspaceBrowseResult,
  WorkspaceDirectoryEntry, WorkspaceTreeFileItem,
} from '@osmat/protocol';
import type {
  ConnectionRuntimeMode, OsmatHomeMetadata, ProductSettingsPatch, ProductSettingsState, ShizukuControlAction, TermuxControlAction,
} from '../types/product';
import {
  LS_PRODUCT_KEYS, type AndroidSessionOverlay, type ProductBootstrapPayload,
  buildAndroidConfigUpdatePayload, buildAndroidHostCapabilities, formatAndroidTerminalExecResult,
  getAndroidLoopbackToken, getDesktopHubToken, isAndroidLoopbackHostRuntime,
  isAndroidLoopbackRequestUrl, mapAndroidRecordToSession, parseAndroidProbedModels,
  patchAndroidSessionOverlay, readBootstrapSwrSnapshot, readLocalJson, removeAndroidSessionOverlay,
  resetAndroidLoopbackTokenCacheForTest, resolveBootstrapSwrScopeKey, resolveLoopbackStreamAuthHeaders, setDesktopHubToken, syncAndroidSessionOverlay,
  withAndroidLoopbackAuth, writeBootstrapSwrSnapshot, writeLocalJson,
} from './productAndroidBridge';
import {
  DEFAULT_PRODUCT_SETTINGS, compileStandalonePrompt, formatSessionMarkdown,
  getStandaloneMemoryStore, getStandaloneSkillsRegistry, mutateStandaloneMemory,
  mutateStandaloneSkills, normalizeProductSettings, sanitizeSettingsForStorage,
  saveStandaloneSessionTurn, sliceEntriesForBranch,
} from './productSseClient';
import { getDesktopLocalHubToken, isTauriDesktopHost } from '../utils/tauriHostBridge';
import { isPlatformGatewayBuild } from '../lib/platformGateway';
import { clientVersion } from '../lib/clientRelease';

export {
  DEFAULT_PRODUCT_SETTINGS,
  getAndroidLoopbackToken,
  isAndroidLoopbackRequestUrl,
  resetAndroidLoopbackTokenCacheForTest,
  resolveLoopbackStreamAuthHeaders,
  withAndroidLoopbackAuth,
  type ProductBootstrapPayload,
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

let activeConn: { mode: ConnectionRuntimeMode; hubOrigin: string; androidOrigin: string | null } = {
  mode: 'browser-local', hubOrigin: '', androidOrigin: null,
};

export const getActiveConnectionInfo = () => ({ ...activeConn });

export function getStoredGatewayBaseUrl(): string {
  if (typeof window === 'undefined') return '';
  try { return (window.localStorage.getItem(GATEWAY_BASE_STORAGE_KEY) ?? '').trim().replace(/\/+$/, ''); } catch { return ''; }
}

export function setStoredGatewayBaseUrl(url: string): void {
  bootstrapInFlight = null;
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
  if (activeConn.mode !== 'browser-local' && activeConn.hubOrigin) return `${activeConn.hubOrigin}${clean}`;
  if (isTauriOrigin() || isPreviewOrSandboxedOrigin()) return `${LOCAL_HUB_ORIGIN}${clean}`;
  return clean;
}

export function resolveAndroidNativeUrl(path: string): string | null {
  const clean = path.startsWith('/') ? path : `/${path}`;
  if (activeConn.androidOrigin !== null) return `${activeConn.androidOrigin}${clean}`;
  if (isAndroidOrigin()) return clean;
  const custom = getStoredGatewayBaseUrl();
  return custom.endsWith(':4391') ? `${custom}${clean}` : null;
}

async function fetchJson(url: string, init: RequestInit = {}, timeoutMs = 3_500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const authedInit = withAndroidLoopbackAuth(url, init);
    const signal = authedInit.signal ? AbortSignal.any([authedInit.signal, ctrl.signal]) : ctrl.signal;
    const res = await fetch(url, { ...authedInit, signal });
    if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
      return { ok: false, status: res.status, data: null as Record<string, unknown> | null };
    }
    return { ok: res.ok, status: res.status, data: (await res.json()) as Record<string, unknown> };
  } catch {
    return { ok: false, status: 0, data: null as Record<string, unknown> | null };
  } finally {
    clearTimeout(timer);
  }
}

const jsonPost = (method: string, body: unknown): RequestInit => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export const sortSessionsList = (list: PersistentChatSession[]): PersistentChatSession[] =>
  [...list].sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0));

export const persistLocalSessionTurn = (
  sessionId: string, incomingEntries: SessionTreeEntry[], todos?: TodoChecklistItem[], autoTitle?: string,
) => saveStandaloneSessionTurn(activeConn.mode, sessionId, incomingEntries, todos, autoTitle);

async function probeDirectModelsIfConfigured(settings: ProductSettingsState): Promise<ModelDescriptor[]> {
  if (activeConn.mode === 'android-standalone') {
    const probed = await fetchJson(resolveHubApiUrl('/v1/models/probe'), {}, 6_000);
    const parsed = probed.ok ? parseAndroidProbedModels(probed.data) : [];
    if (parsed.length > 0) return parsed;
  }
  const base = settings.upstreamBaseUrl.trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  if (!base) return [];
  const headers: Record<string, string> = { 'X-Magpie-Prices': '1', 'X-Magpie-Drawers': '1' };
  if (settings.upstreamApiKey.trim()) headers.Authorization = `Bearer ${settings.upstreamApiKey.trim()}`;
  const res = await fetchJson(`${base}/v1/models`, { headers }, 3_500);
  if (res.ok && Array.isArray(res.data?.data)) {
    return (res.data.data as RawMagpieModel[])
      .filter((m) => m && typeof m.id === 'string' && m.id.trim())
      .map((m) => classifyMagpieModel(m));
  }
  return [];
}

export function readCachedProductBootstrap(): ProductBootstrapPayload | null {
  return readBootstrapSwrSnapshot({
    normalizeSettings: normalizeProductSettings,
    defaultCaps: DEFAULT_HOST_CAPABILITIES,
    defaultAgents: DEFAULT_BUILTIN_AGENTS,
  });
}

function writeCachedProductBootstrap(payload: ProductBootstrapPayload, expectedScope?: string): void {
  writeBootstrapSwrSnapshot(payload, sanitizeSettingsForStorage, expectedScope);
}

let bootstrapInFlight: Promise<ProductBootstrapPayload> | null = null;

export function fetchProductBootstrap(): Promise<ProductBootstrapPayload> {
  if (bootstrapInFlight) return bootstrapInFlight;
  const run = fetchProductBootstrapInternal().finally(() => {
    if (bootstrapInFlight === run) bootstrapInFlight = null;
  });
  bootstrapInFlight = run;
  return run;
}

async function fetchProductBootstrapInternal(): Promise<ProductBootstrapPayload> {
  if (isPlatformGatewayBuild()) {
    activeConn = { mode: 'platform-gateway', hubOrigin: '', androidOrigin: null };
    const [mem, skills] = await Promise.all([getStandaloneMemoryStore(), getStandaloneSkillsRegistry()]);
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    return {
      serverVersion: clientVersion,
      connectionMode: 'platform-gateway',
      connectionLabel: '云端网关已连接',
      sessions: [],
      memory: mem.getState(),
      skills: skills.list(),
      checkpoints: [],
      settings: {
        ...DEFAULT_PRODUCT_SETTINGS,
        agentHubBaseUrl: origin,
        hasAgentHubAuth: true,
      },
      hostCapabilities: DEFAULT_HOST_CAPABILITIES,
      models: [],
      magpieConnected: false,
      androidStatus: null,
      agents: DEFAULT_BUILTIN_AGENTS,
      workspaces: [],
    };
  }
  const requestScope = resolveBootstrapSwrScopeKey();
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
        activeConn = { mode: 'android-standalone', hubOrigin: origin, androidOrigin: origin };
        const [sessRes, memRes, skillsRes] = await Promise.all([
          fetchJson(`${origin}/v1/sessions?summary=1`),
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
        writeLocalJson(LS_PRODUCT_KEYS.settings, sanitizeSettingsForStorage(settings));
        const models = await probeDirectModelsIfConfigured(settings);
        const androidPayload: ProductBootstrapPayload = {
          serverVersion: typeof st.data.version === 'string' ? st.data.version : '',
          connectionMode: 'android-standalone', connectionLabel: '手机本地运行中',
          sessions: rawList ? sortSessionsList(rawList.map(record => mapAndroidRecordToSession(record, overlay))) : [],
          sessionsUnavailable: rawList === null,
          memory: memStore.getState(), skills: mergedAndroidSkills,
          checkpoints: readLocalJson<FileCheckpointRecord[]>(LS_PRODUCT_KEYS.checkpoints, []),
          settings, hostCapabilities, models,
          magpieConnected: models.length > 0 || Boolean(cfgObj.hasApiKey), androidStatus: st.data,
          agents: DEFAULT_BUILTIN_AGENTS,
          workspaces: wsRoot ? [{ id: 'ws-android', path: wsRoot, label: wsRoot.split('/').pop() || 'workspace', exists: true }] : [],
        };
        if (rawList) writeCachedProductBootstrap(androidPayload, requestScope);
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
      activeConn = { mode: 'server-hub', hubOrigin: origin, androidOrigin: onAndroid ? '' : null };
      const androidRes = onAndroid ? await fetchJson('/v1/android/status', {}, 1_200) : null;
      const androidStatus = androidRes?.ok && androidRes.data ? androidRes.data : null;
      const baseCaps = (res.data.hostCapabilities as ProductHostCapabilities | undefined) ?? DEFAULT_HOST_CAPABILITIES;
      const hostCapabilities: ProductHostCapabilities = androidStatus
        ? { ...baseCaps, ...(androidStatus.shizuku ? { shizuku: androidStatus.shizuku as NativeShizukuLiveStatus } : {}), ...(androidStatus.termux ? { termux: androidStatus.termux as NativeTermuxLiveStatus } : {}) }
        : baseCaps;
      const settings = normalizeProductSettings(res.data.settings as Record<string, unknown>);
      writeLocalJson(LS_PRODUCT_KEYS.settings, sanitizeSettingsForStorage(settings));
      const discoveryObj = (res.data.magpieDiscovery as { fallbackUsed?: boolean } | undefined) ?? {};
      const rawModels = Array.isArray(res.data.models) && !discoveryObj.fallbackUsed
        ? (res.data.models as ModelDescriptor[])
        : [];
      const rawAgents = Array.isArray(res.data.agents) ? (res.data.agents as EmbeddedAgentDescriptor[]) : DEFAULT_BUILTIN_AGENTS;
      const rawWorkspaces = Array.isArray(res.data.workspaces) ? (res.data.workspaces as WorkspaceDirectoryEntry[]) : [];
      const memoryState = (res.data.memory as DeclarativeMemoryState | undefined) ?? (await getStandaloneMemoryStore()).getState();
      const skillsList = Array.isArray(res.data.skills) ? (res.data.skills as SkillDocument[]) : (await getStandaloneSkillsRegistry()).list();
      const hubPayload: ProductBootstrapPayload = {
        serverVersion: typeof res.data.version === 'string' ? res.data.version : '',
        connectionMode: 'server-hub',
        connectionLabel: onAndroid ? '电脑服务已连接' : customBase ? '远程服务已连接' : '本机服务已就绪',
        sessions: sortSessionsList(res.data.sessions as PersistentChatSession[]),
        memory: memoryState,
        skills: skillsList,
        checkpoints: Array.isArray(res.data.checkpoints) ? (res.data.checkpoints as FileCheckpointRecord[]) : [],
        settings, hostCapabilities, models: rawModels,
        magpieConnected: Boolean(res.data.magpieConnected), androidStatus,
        agents: rawAgents.length > 0 ? rawAgents : DEFAULT_BUILTIN_AGENTS,
        workspaces: rawWorkspaces,
        osmatHome: (res.data.osmatHome as OsmatHomeMetadata | undefined) ?? null,
      };
      writeCachedProductBootstrap(hubPayload, requestScope);
      return hubPayload;
    }
  }

  if (customBase) {
    const customAndroid = await tryAndroidStandalone([customBase]);
    if (customAndroid) return customAndroid;
  }

  activeConn = { mode: 'browser-local', hubOrigin: '', androidOrigin: null };
  const offlineSettings = normalizeProductSettings(null);
  const [directModels, offlineMem, offlineSkills] = await Promise.all([
    probeDirectModelsIfConfigured(offlineSettings),
    getStandaloneMemoryStore(),
    getStandaloneSkillsRegistry(),
  ]);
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
  if (activeConn.mode !== 'server-hub') return null;
  const res = await fetchJson(resolveHubApiUrl(`/v1/agenthub/overview${force ? '?refresh=1' : ''}`), {}, 4_000);
  if (!res.ok || !res.data) return null;
  return {
    agents: Array.isArray(res.data.agents) ? (res.data.agents as EmbeddedAgentDescriptor[]) : DEFAULT_BUILTIN_AGENTS,
    workspaces: Array.isArray(res.data.workspaces) ? (res.data.workspaces as WorkspaceDirectoryEntry[]) : [],
  };
}

export async function fetchProductWorkspaceGit(
  path?: string,
  refresh = true,
): Promise<WorkspaceDirectoryEntry | null> {
  if (activeConn.mode !== 'server-hub') return null;
  const params = new URLSearchParams();
  if (path?.trim()) params.set('path', path.trim());
  if (refresh) params.set('refresh', '1');
  const res = await fetchJson(resolveHubApiUrl(`/v1/workspaces/git?${params.toString()}`), {}, 3_500);
  return res.ok && res.data?.workspace ? (res.data.workspace as WorkspaceDirectoryEntry) : null;
}

export async function selectProductWorkspace(path: string, signal?: AbortSignal): Promise<{ ok: boolean; created?: boolean; workspace?: WorkspaceDirectoryEntry; workspaces?: WorkspaceDirectoryEntry[]; error?: string }> {
  if (activeConn.mode === 'android-standalone') {
    const clean = path.trim();
    if (!clean) return { ok: false, error: '工作区路径不能为空' };
    const ws: WorkspaceDirectoryEntry = { id: 'ws-android', path: clean, label: clean.split('/').pop() || 'workspace', exists: true };
    return { ok: true, created: false, workspace: ws, workspaces: [ws] };
  }
  if (activeConn.mode !== 'server-hub') {
    return { ok: false, error: '连接本机服务后可切换工作目录' };
  }
  const res = await fetchJson(resolveHubApiUrl('/v1/workspaces/select'), { ...jsonPost('POST', { path }), signal }, 15_000);
  if (res.ok && res.data?.workspace) {
    return {
      ok: true,
      created: res.data.created === true,
      workspace: res.data.workspace as WorkspaceDirectoryEntry,
      workspaces: Array.isArray(res.data.workspaces) ? (res.data.workspaces as WorkspaceDirectoryEntry[]) : undefined,
    };
  }
  return { ok: false, error: String(res.data?.message ?? '目录无法打开或自动创建') };
}

export async function browseProductDirectory(path?: string): Promise<WorkspaceBrowseResult> {
  if (activeConn.mode === 'server-hub') {
    const qs = path ? `?path=${encodeURIComponent(path)}` : '';
    const res = await fetchJson(resolveHubApiUrl(`/v1/workspaces/browse${qs}`), {}, 8_000);
    if (res.ok && res.data?.ok) return res.data as unknown as WorkspaceBrowseResult;
    return {
      ok: false, currentPath: path || '', parentPath: null, entries: [],
      message: String(res.data?.message ?? '目录读取失败，请重试'),
      roots: Array.isArray(res.data?.roots) ? res.data.roots as string[] : [],
    };
  }
  return { ok: false, currentPath: path || '', parentPath: null, roots: [], entries: [] };
}

export async function fetchProductWorkspaceFiles(
  workspacePath?: string,
  subPath?: string,
  recursive = false,
  onTruncated?: (truncated: boolean) => void,
): Promise<WorkspaceTreeFileItem[]> {
  if (workspacePath === '' || (activeConn.mode !== 'server-hub' && activeConn.mode !== 'android-standalone')) {
    onTruncated?.(false);
    return [];
  }
  const params = new URLSearchParams();
  if (workspacePath && activeConn.mode === 'server-hub') params.set('workspacePath', workspacePath);
  if (subPath) params.set('subPath', subPath);
  if (recursive) params.set('recursive', '1');
  const res = await fetchJson(resolveHubApiUrl(`/v1/workspaces/files?${params.toString()}`), {}, 3_000);
  if (res.ok && Array.isArray(res.data?.files)) {
    onTruncated?.(Boolean(res.data.truncated));
    return res.data.files as WorkspaceTreeFileItem[];
  }
  onTruncated?.(false);
  return [];
}

export async function readProductWorkspaceFile(workspacePath: string | undefined, relFile: string): Promise<{ ok: boolean; path: string; content: string; truncated: boolean }> {
  if (activeConn.mode !== 'server-hub' && activeConn.mode !== 'android-standalone') {
    return { ok: false, path: relFile, content: '连接本机服务后可预览文件内容。', truncated: false };
  }
  const params = new URLSearchParams({ readFile: relFile });
  if (workspacePath && activeConn.mode === 'server-hub') params.set('workspacePath', workspacePath);
  const res = await fetchJson(resolveHubApiUrl(`/v1/workspaces/files?${params.toString()}`), {}, 3_500);
  if (res.data && typeof res.data.content === 'string') {
    return { ok: Boolean(res.data.ok), path: String(res.data.path ?? relFile), content: res.data.content, truncated: Boolean(res.data.truncated) };
  }
  return { ok: false, path: relFile, content: '读取文件失败。', truncated: false };
}

export async function updateProductSettings(
  patch: ProductSettingsPatch,
  currentSettings?: ProductSettingsState,
): Promise<{ ok: boolean; settings: ProductSettingsState; error?: string }> {
  const base = currentSettings ?? normalizeProductSettings(null);
  const { clearUpstreamApiKey, clearAgentHubToken, clearAgentHubCookie, ...restPatch } = patch;
  const nextLocal = normalizeProductSettings({
    ...base,
    ...restPatch,
    ...(clearUpstreamApiKey ? { upstreamApiKey: '', hasUpstreamApiKey: false, upstreamApiKeyMasked: '' } : {}),
    ...(clearAgentHubToken || clearAgentHubCookie ? { agentHubToken: '', hasAgentHubAuth: false, agentHubTokenMasked: '', agentHubAuthFingerprint: '' } : {}),
  });

  if (activeConn.mode === 'server-hub') {
    const serverPayload: Record<string, unknown> = { ...restPatch };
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
      writeLocalJson(LS_PRODUCT_KEYS.settings, sanitizeSettingsForStorage(synced));
      return { ok: true, settings: synced };
    }
    return { ok: false, settings: base, error: String(res.data?.message ?? res.data?.error ?? '保存设置失败') };
  }

  if (activeConn.mode === 'android-standalone') {
    const res = await fetchJson(resolveHubApiUrl('/v1/config'), jsonPost('POST', buildAndroidConfigUpdatePayload(patch, nextLocal)));
    if (res.ok && res.data) {
      const cfgObj = (res.data.config as Record<string, unknown> | undefined) ?? res.data;
      const synced = normalizeProductSettings({ ...nextLocal, ...cfgObj, upstreamApiKey: '', agentHubToken: '' });
      writeLocalJson(LS_PRODUCT_KEYS.settings, sanitizeSettingsForStorage(synced));
      return { ok: true, settings: synced };
    }
    return { ok: false, settings: base, error: String(res.data?.message ?? res.data?.error ?? '保存手机配置失败') };
  }

  writeLocalJson(LS_PRODUCT_KEYS.settings, sanitizeSettingsForStorage(nextLocal));
  return { ok: true, settings: nextLocal };
}

export async function fetchHubSessionSummaries(): Promise<PersistentChatSession[] | null> {
  const res = await fetchJson(resolveHubApiUrl('/v1/sessions?includeArchived=1&summary=1'));
  return res.ok && Array.isArray(res.data?.sessions) ? res.data.sessions as PersistentChatSession[] : null;
}

export async function fetchProductSession(sessionId: string, signal?: AbortSignal): Promise<PersistentChatSession | null> {
  if (activeConn.mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}`), { signal }, 12_000);
    return res.ok && res.data?.session ? (res.data.session as PersistentChatSession) : null;
  }
  if (activeConn.mode === 'android-standalone') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}`), { signal }, 12_000);
    if (!res.ok || !res.data?.session) return null;
    return mapAndroidRecordToSession(res.data.session as Record<string, unknown>, readLocalJson(LS_PRODUCT_KEYS.androidOverlay, {}));
  }
  return readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []).find((s) => s.sessionId === sessionId) ?? null;
}

export async function createProductSession(opts?: {
  sessionId?: string; title?: string; workspacePath?: string; agentId?: string;
  effort?: PersistentChatSession['effort'];
  strengthProfile?: ModelStrengthProfile; modelId?: string; harnessMode?: HarnessMode; executionPlane?: ExecutionPlane;
  allowedTools?: string[]; activeLeafId?: string | null; parentSessionId?: string; branchedFromEntryId?: string;
}): Promise<PersistentChatSession> {
  const cfg = normalizeProductSettings(null);
  const sessionId = opts?.sessionId?.trim() || `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const title = opts?.title?.trim() || '新建对话';
  const modelId = opts?.modelId?.trim() || cfg.defaultModelId;
  const harnessMode = opts?.harnessMode ?? cfg.defaultHarnessMode;
  const executionPlane = opts?.executionPlane ?? cfg.defaultExecutionPlane;
  const workspacePath = opts?.workspacePath?.trim();
  const agentId = opts?.agentId?.trim() || 'osmat';
  const strengthProfile = opts?.strengthProfile ?? 'auto';
  const effort = opts?.effort ?? '';

  if (activeConn.mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl('/v1/sessions'), jsonPost('POST', {
      sessionId, title, workspacePath, agentId, strengthProfile, modelId, effort, harnessMode, executionPlane,
    }));
    if (res.ok && res.data?.session) return res.data.session as PersistentChatSession;
  } else if (activeConn.mode === 'android-standalone') {
    const res = await fetchJson(resolveHubApiUrl('/v1/sessions'), jsonPost('POST', {
      id: sessionId, title, modelId, effort, harnessMode, executionPlane, strengthProfile,
    }));
    const overlay = patchAndroidSessionOverlay(sessionId, {
      title, workspacePath, ...(modelId ? { modelId } : {}), harnessMode, executionPlane, strengthProfile,
    });
    if (res.ok && res.data?.session) {
      const mapped = mapAndroidRecordToSession(res.data.session as Record<string, unknown>, overlay);
      syncAndroidSessionOverlay(mapped);
      return mapped;
    }
  }
  const now = new Date().toISOString();
  const wsLabel = workspacePath ? workspacePath.split(/[/\\]/).pop() || workspacePath : '';
  const allowedTools = Array.isArray(opts?.allowedTools)
    ? Array.from(new Set(opts.allowedTools.map((t) => String(t).trim()).filter(Boolean)))
    : [];
  const created: PersistentChatSession = {
    sessionId, title, pinned: false, archived: false, workspaceLabel: wsLabel,
    ...(workspacePath ? { workspacePath } : {}), agentId, strengthProfile,
    modelId, effort, harnessMode, executionPlane, createdAt: now, updatedAt: now, entries: [], todos: [],
    ...(opts?.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
    ...(opts?.branchedFromEntryId ? { branchedFromEntryId: opts.branchedFromEntryId } : {}),
    ...(opts?.activeLeafId !== undefined ? { activeLeafId: opts.activeLeafId } : {}),
    ...(allowedTools.length > 0 ? { allowedTools } : {}),
  };
  writeLocalJson(LS_PRODUCT_KEYS.sessions, [created, ...readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []).filter((s) => s.sessionId !== sessionId)]);
  return created;
}

export async function updateProductSession(
  sessionId: string,
  patch: Partial<Pick<PersistentChatSession, 'title' | 'pinned' | 'archived' | 'workspacePath' | 'workspaceLabel' | 'agentId' | 'strengthProfile' | 'modelId' | 'effort' | 'harnessMode' | 'executionPlane' | 'todos' | 'activeLeafId' | 'allowedTools'>>,
): Promise<PersistentChatSession | null> {
  if (activeConn.mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}`), jsonPost('PATCH', patch));
    return res.ok && res.data?.session ? (res.data.session as PersistentChatSession) : null;
  }
  if (activeConn.mode === 'android-standalone') {
    // Android stores a linear transcript. Branch selection is local to the Web view.
    const overlay = patch.activeLeafId === undefined ? patchAndroidSessionOverlay(sessionId, patch)
      : readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}`), jsonPost('PATCH', patch));
    if (patch.activeLeafId !== undefined && (!res.ok || !res.data?.session)) return null;
    if (res.ok && res.data?.session) {
      const mapped = mapAndroidRecordToSession(res.data.session as Record<string, unknown>, overlay);
      syncAndroidSessionOverlay(mapped);
      return patch.activeLeafId !== undefined ? { ...mapped, activeLeafId: patch.activeLeafId } : mapped;
    }
    return fetchProductSession(sessionId);
  }
  const all = readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []);
  const idx = all.findIndex((s) => s.sessionId === sessionId);
  if (idx === -1) return null;
  all[idx] = { ...all[idx]!, ...patch, updatedAt: new Date().toISOString() };
  writeLocalJson(LS_PRODUCT_KEYS.sessions, all);
  return all[idx]!;
}

export async function deleteProductSession(sessionId: string): Promise<boolean> {
  if (activeConn.mode === 'server-hub' || activeConn.mode === 'android-standalone') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}`), { method: 'DELETE' });
    if (activeConn.mode === 'android-standalone') removeAndroidSessionOverlay(sessionId);
    return res.ok;
  }
  writeLocalJson(LS_PRODUCT_KEYS.sessions, readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, []).filter((s) => s.sessionId !== sessionId));
  return true;
}

export async function branchProductSession(sessionId: string, entryId: string, fallbackSource?: PersistentChatSession | null): Promise<PersistentChatSession | null> {
  if (activeConn.mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}/branch`), jsonPost('POST', { entryId }));
    return res.ok && res.data?.session ? (res.data.session as PersistentChatSession) : null;
  }
  if (activeConn.mode === 'android-standalone') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}/branch`), jsonPost('POST', { entryId }));
    if (res.ok && res.data?.session) {
      const mapped = mapAndroidRecordToSession(res.data.session as Record<string, unknown>, readLocalJson(LS_PRODUCT_KEYS.androidOverlay, {}));
      syncAndroidSessionOverlay(mapped);
      return mapped;
    }
  }
  const src = fallbackSource ?? (await fetchProductSession(sessionId));
  const sliced = src ? sliceEntriesForBranch(src.entries, entryId) : null;
  if (!src || !sliced) return null;
  const resolvedEntryId = entryId?.trim() || sliced.at(-1)?.id;
  const created = await createProductSession({
    title: `${src.title} (分支)`,
    modelId: src.modelId,
    effort: src.effort,
    harnessMode: src.harnessMode,
    executionPlane: src.executionPlane,
    parentSessionId: src.sessionId,
    ...(resolvedEntryId ? { branchedFromEntryId: resolvedEntryId, activeLeafId: resolvedEntryId } : {}),
    ...(src.allowedTools && src.allowedTools.length > 0 ? { allowedTools: [...src.allowedTools] } : {}),
  });
  return persistLocalSessionTurn(created.sessionId, sliced, src.todos) ?? {
    ...created,
    entries: sliced,
    todos: src.todos,
    ...(resolvedEntryId ? { activeLeafId: resolvedEntryId } : {}),
  };
}

export async function exportProductSessionMarkdown(sessionId: string, fallbackSession?: PersistentChatSession | null): Promise<{ markdown: string; filename: string } | null> {
  if (activeConn.mode === 'server-hub' || activeConn.mode === 'android-standalone') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/sessions/${encodeURIComponent(sessionId)}/export`));
    if (res.ok && typeof res.data?.markdown === 'string' && typeof res.data?.filename === 'string') {
      return { markdown: res.data.markdown, filename: res.data.filename };
    }
  }
  const target = fallbackSession ?? (await fetchProductSession(sessionId));
  return target ? formatSessionMarkdown(target) : null;
}

export async function fetchCheckpointDiffs(sessionId: string, signal: AbortSignal) {
  if (activeConn.mode !== 'server-hub') return null;
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  const res = await fetchJson(resolveHubApiUrl(`/v1/checkpoints${query}`), { signal }, 8_000);
  if (!res.ok || signal.aborted || !Array.isArray(res.data?.checkpoints)) return null;
  const rows = res.data.checkpoints as FileCheckpointRecord[];
  return new Map(rows.filter(cp => typeof cp?.diffPatch === 'string' && (!sessionId || cp.sessionId === sessionId))
    .map(cp => [cp.checkpointId, cp.diffPatch]));
}

export async function rollbackProductCheckpoint(checkpointId: string): Promise<{ ok: boolean; checkpoint?: FileCheckpointRecord; error?: string }> {
  if (activeConn.mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl(`/v1/checkpoints/${encodeURIComponent(checkpointId)}/rollback`), { method: 'POST' });
    if (res.ok && res.data?.checkpoint) return { ok: true, checkpoint: res.data.checkpoint as FileCheckpointRecord };
    return { ok: false, error: String(res.data?.message ?? res.data?.error ?? '回滚失败') };
  }
  return { ok: false, error: '连接本机服务后方可执行文件检查点回滚。' };
}

export async function mutateProductMemory(params: {
  action: 'add' | 'patch' | 'remove'; target: MemoryTargetFile; content?: string; oldText?: string;
}): Promise<MemoryMutationResult> {
  if (activeConn.mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl('/v1/memory'), jsonPost('POST', params));
    if (res.data && typeof res.data.ok === 'boolean' && res.data.state) return res.data as unknown as MemoryMutationResult;
  }
  const { result, memoryMd, userMd } = await mutateStandaloneMemory(params);
  if (result.ok && activeConn.mode === 'android-standalone') {
    await fetchJson(resolveHubApiUrl('/v1/memory'), jsonPost('POST', params.target === 'USER.md' ? { userMd } : { memoryMd }));
  }
  return result;
}

export async function loadSkillForEdit(skill: SkillDocument, signal: AbortSignal): Promise<SkillDocument | null> {
  if (skill.content?.trim()) return skill;
  if (activeConn.mode !== 'server-hub') return null;
  const res = await fetchJson(resolveHubApiUrl('/v1/skills'), { signal }, 8_000);
  if (!res.ok || signal.aborted || !Array.isArray(res.data?.skills)) return null;
  return (res.data.skills as SkillDocument[]).find(item =>
    item?.id === skill.id && !item.builtin && typeof item.content === 'string' && item.content.trim()) ?? null;
}

async function sendHubSkillMutation(path: string, init: RequestInit): Promise<{ ok: boolean; skills: SkillDocument[]; error?: string } | null> {
  if (activeConn.mode !== 'server-hub' && activeConn.mode !== 'android-standalone') return null;
  const res = await fetchJson(resolveHubApiUrl(path), init);
  if (!res.data || !Array.isArray(res.data.skills)) {
    if (activeConn.mode !== 'server-hub') return null;
    return { ok: false, error: '技能更新失败，请检查服务连接', skills: [] };
  }
  return { ok: res.ok && res.data.ok === true, skills: res.data.skills as SkillDocument[], ...(typeof res.data.error === 'string' ? { error: res.data.error } : {}) };
}

export const toggleProductSkill = async (id: string, enabled: boolean) =>
  (await sendHubSkillMutation(`/v1/skills/${encodeURIComponent(id)}`, jsonPost('PATCH', { enabled }))) ?? (await mutateStandaloneSkills({ kind: 'toggle', id, enabled }));
export const createProductSkill = async (input: { name: string; category: SkillCategory; summary: string; content: string; autoLoad?: boolean }) =>
  (await sendHubSkillMutation('/v1/skills', jsonPost('POST', input))) ?? (await mutateStandaloneSkills({ kind: 'create', input }));
export const patchProductSkill = async (id: string, patch: Partial<SkillDocument>) =>
  (await sendHubSkillMutation(`/v1/skills/${encodeURIComponent(id)}`, jsonPost('PATCH', patch))) ?? (await mutateStandaloneSkills({ kind: 'patch', id, patch }));
export const deleteProductSkill = async (id: string) =>
  (await sendHubSkillMutation(`/v1/skills/${encodeURIComponent(id)}`, { method: 'DELETE' })) ?? (await mutateStandaloneSkills({ kind: 'delete', id }));

export async function compileProductPrompt(params: {
  sessionId?: string; modelId: string; strengthProfile?: ModelStrengthProfile; workspacePath?: string;
  harnessMode: HarnessMode; executionPlane: ExecutionPlane; startInstruction: string;
  memory: DeclarativeMemoryState; skills: SkillDocument[]; hostCapabilities: ProductHostCapabilities;
  models: ModelDescriptor[]; invalidate?: boolean;
}): Promise<CompiledSystemPrompt | null> {
  if (activeConn.mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl('/v1/prompt/compile'), jsonPost('POST', {
      sessionId: params.sessionId, modelId: params.modelId, strengthProfile: params.strengthProfile,
      workspacePath: params.workspacePath, tiered: true,
      harnessMode: params.harnessMode, executionPlane: params.executionPlane,
      startInstruction: params.startInstruction, invalidate: params.invalidate,
    }));
    if (res.ok && res.data?.prompt) return res.data.prompt as CompiledSystemPrompt;
    // A summary cannot be compiled locally without the memory and skill bodies.
    if (params.skills.some(s => s.contentTokenEstimate !== undefined) ||
        (params.memory.memoryChars && !params.memory.memoryEntries.length) ||
        (params.memory.userChars && !params.memory.userEntries.length)) return null;
  }
  return compileStandalonePrompt(params);
}

export async function execProductTerminal(params: {
  engine: TerminalEngineKind; command: string; cwd?: string; workspacePath?: string; sessionId?: string; timeoutMs?: number;
}): Promise<TerminalExecResult> {
  if (activeConn.mode === 'server-hub') {
    const res = await fetchJson(resolveHubApiUrl('/v1/terminal/exec'), jsonPost('POST', params), params.timeoutMs ?? 25_000);
    if (res.data && typeof res.data.exitCode === 'number') return res.data as unknown as TerminalExecResult;
  }
  const androidTarget = resolveAndroidNativeUrl(params.engine === 'termux' ? '/v1/android/termux/exec' : '/v1/android/terminal/exec');
  if (androidTarget) {
    const body = params.engine === 'termux'
      ? { command: params.command, workdir: params.cwd, timeoutMs: params.timeoutMs }
      : { command: params.command, sessionId: params.sessionId ?? 'default', engine: params.engine === 'shizuku-shell' ? 'shizuku-shell' : 'posix', timeoutMs: params.timeoutMs };
    const res = await fetchJson(androidTarget, jsonPost('POST', body), params.timeoutMs ?? 25_000);
    if (res.data) return formatAndroidTerminalExecResult(params.engine, params.cwd ?? '', res.data);
  }
  return {
    ok: false, engine: params.engine, cwd: params.cwd || '', exitCode: 127, stdout: '',
    stderr: '尚未连接本机服务或手机端服务，无法执行命令。', durationMs: 0, timedOut: false,
  };
}

export async function fetchProductAndroidStatus(): Promise<Record<string, unknown> | null> {
  const nativeUrl = resolveAndroidNativeUrl('/v1/android/status');
  if (nativeUrl) {
    const res = await fetchJson(nativeUrl, {}, 2_000);
    if (res.ok && res.data) return res.data;
  }
  if (activeConn.mode === 'server-hub') {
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
export const bootstrapProductEmbeddedTermux = () =>
  callAndroidNative('/v1/android/termux/bootstrap', { method: 'POST' }, 30_000);
export const invokeProductMedia = (action: string) =>
  callAndroidNative(action === 'status' ? '/v1/android/media/status' : '/v1/android/media/action', action === 'status' ? { method: 'GET' } : jsonPost('POST', { action }), 5_000);

export async function resolveProductApprovalDetailed(
  approvalId: string,
  approved: boolean,
  allowInSession = false,
  scope?: { sessionId?: string; runId?: string },
): Promise<{ ok: boolean; status: number }> {
  const cleanId = approvalId.trim();
  if (!cleanId || (activeConn.mode !== 'server-hub' && activeConn.mode !== 'android-standalone')) {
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

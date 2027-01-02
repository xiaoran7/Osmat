/**
 * Osmat ProductSettings Normalization, Masking & Origin-Safe Patching (`product-settings-helpers.ts`).
 * Extracted from `product-store-helpers.ts` to keep every source module focused and well under 800 lines.
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import {
  DEFAULT_AUTO_APPROVE_SETTINGS,
  DEFAULT_WEB_SEARCH_SETTINGS,
  clampWebSearchMaxResults,
  isWebSearchProviderId,
  normalizeAutoApproveSettings,
  normalizeSessionGroups,
  normalizePromptSnippets,
  normalizeAssistantPersonas,
  type AssistantPersona,
  type AutoApproveSettings,
  type ExecutionPlane,
  type HarnessMode,
  type ModelStrengthProfile,
  type PublicWebSearchSettings,
  type SessionGroup,
  type PromptSnippet,
  type WebSearchSettings,
} from '@osmat/protocol';
import {
  extractValidProfileOrigin,
  mergeModelProfilesPatch,
  resolveUnifiedEndpointAndProfiles,
  syncLegacySingleEndpointIntoProfiles,
  cleanBaseUrl,
  toPublicModelProfiles,
  type ModelProviderProfilePatch,
  type PublicModelProviderProfile,
  type StoredModelProviderProfile,
} from './model-provider-profiles.js';

export const DEFAULT_SIDEBAR_PAGES = ['chat', 'terminal', 'prompts', 'devices'] as const;
export const VALID_MODES = new Set<HarnessMode>(['auto', 'pi-sovereign', 'omo-guarded', 'omo-dag']);
export const VALID_PLANES = new Set<ExecutionPlane>(['phone-direct-api', 'cloud-hub', 'workstation-remote', 'hybrid-auto']);
export const VALID_STRENGTH_PROFILES = new Set<ModelStrengthProfile>(['auto', 'strong-pi', 'weak-omo']);

export interface ProductSettings {
  startInstruction: string;
  defaultModelId: string;
  defaultHarnessMode: HarnessMode;
  defaultExecutionPlane: ExecutionPlane;
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  modelProfiles?: StoredModelProviderProfile[];
  activeModelProfileId?: string;
  agentHubBaseUrl: string;
  agentHubToken: string;
  agentHubCookie: string;
  agentHubCfClientId: string;
  agentHubCfClientSecret: string;
  sidebarPages: string[];
  smartPcActiveMute: boolean;
  fcmEnabled: boolean;
  notificationsEnabled: boolean;
  notifyReplies: boolean;
  notifyErrors: boolean;
  notifyApprovals: boolean;
  autoApprove?: AutoApproveSettings;
  sessionGroups?: SessionGroup[];
  promptSnippets?: PromptSnippet[];
  webSearch?: WebSearchSettings;
  assistantPersonas?: AssistantPersona[];
}

export interface PublicProductSettings extends Omit<ProductSettings, 'upstreamApiKey' | 'modelProfiles' | 'agentHubToken' | 'agentHubCookie' | 'agentHubCfClientSecret' | 'webSearch'> {
  upstreamApiKey: '';
  hasUpstreamApiKey: boolean;
  upstreamApiKeyMasked: string;
  modelProfiles: PublicModelProviderProfile[];
  activeModelProfileId: string;
  agentHubToken: '';
  agentHubCookie: '';
  agentHubCfClientSecret: '';
  hasAgentHubAuth: boolean;
  agentHubTokenMasked: string;
  agentHubAuthFingerprint: string;
  hasAgentHubCfSecret: boolean;
  webSearch: PublicWebSearchSettings;
}

const toPureLf = (text: string): string => (text.indexOf('\r') === -1 ? text : text.replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
export const stripCredentialCrLf = (raw: string): string => raw.replace(/[\r\n]+/g, '').trim();

export function extractNormalizedOrigin(rawUrl: string | undefined): string {
  const trimmed = rawUrl ? stripCredentialCrLf(rawUrl) : '';
  if (!trimmed) return '';
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const origin = parsed.origin.toLowerCase();
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

export function maskSecretKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function normalizeWebSearchSettings(
  patch?: Partial<WebSearchSettings> | null,
  base?: Partial<WebSearchSettings> | null,
): WebSearchSettings {
  const fallbackProvider = isWebSearchProviderId(base?.defaultProvider)
    ? base.defaultProvider
    : DEFAULT_WEB_SEARCH_SETTINGS.defaultProvider;
  const defaultProvider = isWebSearchProviderId(patch?.defaultProvider) ? patch.defaultProvider : fallbackProvider;
  const fallbackUrl = typeof base?.searxngUrl === 'string' ? stripCredentialCrLf(base.searxngUrl) : '';
  const searxngUrl = typeof patch?.searxngUrl === 'string' ? stripCredentialCrLf(patch.searxngUrl) : fallbackUrl;
  const fallbackBrave = typeof base?.braveApiKey === 'string' ? stripCredentialCrLf(base.braveApiKey) : '';
  const braveApiKey = typeof patch?.braveApiKey === 'string' ? stripCredentialCrLf(patch.braveApiKey) : fallbackBrave;
  const fallbackTavily = typeof base?.tavilyApiKey === 'string' ? stripCredentialCrLf(base.tavilyApiKey) : '';
  const tavilyApiKey = typeof patch?.tavilyApiKey === 'string' ? stripCredentialCrLf(patch.tavilyApiKey) : fallbackTavily;
  const fallbackMax = clampWebSearchMaxResults(base?.maxResults, DEFAULT_WEB_SEARCH_SETTINGS.maxResults);
  const maxResults = patch?.maxResults !== undefined ? clampWebSearchMaxResults(patch.maxResults, fallbackMax) : fallbackMax;
  return { defaultProvider, searxngUrl, braveApiKey, tavilyApiKey, maxResults };
}

export function toPublicWebSearchSettings(raw?: Partial<WebSearchSettings> | null): PublicWebSearchSettings {
  const ws = normalizeWebSearchSettings(raw);
  return {
    defaultProvider: ws.defaultProvider,
    searxngUrl: cleanBaseUrl(ws.searxngUrl),
    braveApiKey: '',
    tavilyApiKey: '',
    hasBraveApiKey: ws.braveApiKey.length > 0,
    braveApiKeyMasked: maskSecretKey(ws.braveApiKey),
    hasTavilyApiKey: ws.tavilyApiKey.length > 0,
    tavilyApiKeyMasked: maskSecretKey(ws.tavilyApiKey),
    maxResults: ws.maxResults,
  };
}

export function parseWebSearchSettingsPatch(params: {
  body: Record<string, unknown>;
  current?: Partial<WebSearchSettings> | null;
  isMaskedPlaceholder: (raw: string, masked?: string) => boolean;
}): { patch?: WebSearchSettings; searxngUrlToValidate?: unknown } {
  const { body, current, isMaskedPlaceholder } = params;
  const wsBody = body.webSearch && typeof body.webSearch === 'object' && !Array.isArray(body.webSearch)
    ? (body.webSearch as Record<string, unknown>)
    : null;
  const clearBrave = body.clearBraveApiKey === true || wsBody?.clearBraveApiKey === true;
  const clearTavily = body.clearTavilyApiKey === true || wsBody?.clearTavilyApiKey === true;
  if (!wsBody && !clearBrave && !clearTavily) return {};
  const base = normalizeWebSearchSettings(current);
  const rawBrave = typeof wsBody?.braveApiKey === 'string' ? wsBody.braveApiKey.trim() : '';
  const nextBrave = clearBrave
    ? ''
    : rawBrave && !isMaskedPlaceholder(rawBrave, maskSecretKey(base.braveApiKey))
      ? rawBrave
      : base.braveApiKey;
  const rawTavily = typeof wsBody?.tavilyApiKey === 'string' ? wsBody.tavilyApiKey.trim() : '';
  const nextTavily = clearTavily
    ? ''
    : rawTavily && !isMaskedPlaceholder(rawTavily, maskSecretKey(base.tavilyApiKey))
      ? rawTavily
      : base.tavilyApiKey;
  const patch = normalizeWebSearchSettings(
    {
      ...(isWebSearchProviderId(wsBody?.defaultProvider) ? { defaultProvider: wsBody.defaultProvider } : {}),
      ...(typeof wsBody?.searxngUrl === 'string' ? { searxngUrl: wsBody.searxngUrl } : {}),
      braveApiKey: nextBrave,
      tavilyApiKey: nextTavily,
      ...(wsBody?.maxResults !== undefined ? { maxResults: clampWebSearchMaxResults(wsBody.maxResults, base.maxResults) } : {}),
    },
    base,
  );
  return {
    patch,
    ...(wsBody && wsBody.searxngUrl !== undefined ? { searxngUrlToValidate: wsBody.searxngUrl } : {}),
  };
}

export function parseNotificationSettingsPatch(body: Record<string, unknown>): Partial<ProductSettings> {
  return {
    ...(typeof body.smartPcActiveMute === 'boolean' ? { smartPcActiveMute: body.smartPcActiveMute } : {}),
    ...(typeof body.fcmEnabled === 'boolean' ? { fcmEnabled: body.fcmEnabled } : {}),
    ...(typeof body.notificationsEnabled === 'boolean' ? { notificationsEnabled: body.notificationsEnabled } : {}),
    ...(typeof body.notifyReplies === 'boolean' ? { notifyReplies: body.notifyReplies } : {}),
    ...(typeof body.notifyErrors === 'boolean' ? { notifyErrors: body.notifyErrors } : {}),
    ...(typeof body.notifyApprovals === 'boolean' ? { notifyApprovals: body.notifyApprovals } : {}),
  };
}

export function normalizeProductSettings(base: ProductSettings, patch: Partial<ProductSettings>): ProductSettings {
  const mode = patch.defaultHarnessMode && VALID_MODES.has(patch.defaultHarnessMode) ? patch.defaultHarnessMode : base.defaultHarnessMode;
  const plane = patch.defaultExecutionPlane && VALID_PLANES.has(patch.defaultExecutionPlane) ? patch.defaultExecutionPlane : base.defaultExecutionPlane;
  const pages = Array.isArray(patch.sidebarPages) && patch.sidebarPages.length > 0
    ? patch.sidebarPages.map((p) => String(p).trim()).filter(Boolean)
    : [...base.sidebarPages];
  const nextUpstreamBaseUrl = typeof patch.upstreamBaseUrl === 'string' ? stripCredentialCrLf(patch.upstreamBaseUrl) : base.upstreamBaseUrl;
  const nextUpstreamApiKey = typeof patch.upstreamApiKey === 'string' ? stripCredentialCrLf(patch.upstreamApiKey) : base.upstreamApiKey;
  const nextDefaultModelId = typeof patch.defaultModelId === 'string' ? stripCredentialCrLf(patch.defaultModelId) : base.defaultModelId;
  const unified = resolveUnifiedEndpointAndProfiles(
    patch.modelProfiles !== undefined ? patch.modelProfiles : base.modelProfiles,
    patch.activeModelProfileId !== undefined ? patch.activeModelProfileId : base.activeModelProfileId,
    { upstreamBaseUrl: nextUpstreamBaseUrl, upstreamApiKey: nextUpstreamApiKey, defaultModelId: nextDefaultModelId },
  );
  return {
    startInstruction: typeof patch.startInstruction === 'string' ? toPureLf(patch.startInstruction) : base.startInstruction,
    defaultModelId: unified.defaultModelId,
    defaultHarnessMode: mode,
    defaultExecutionPlane: plane,
    upstreamBaseUrl: unified.upstreamBaseUrl,
    upstreamApiKey: unified.upstreamApiKey,
    modelProfiles: unified.modelProfiles,
    activeModelProfileId: unified.activeModelProfileId,
    agentHubBaseUrl: typeof patch.agentHubBaseUrl === 'string' ? stripCredentialCrLf(patch.agentHubBaseUrl) : base.agentHubBaseUrl,
    agentHubToken: typeof patch.agentHubToken === 'string' ? stripCredentialCrLf(patch.agentHubToken) : base.agentHubToken,
    agentHubCookie: typeof patch.agentHubCookie === 'string' ? stripCredentialCrLf(patch.agentHubCookie) : base.agentHubCookie,
    agentHubCfClientId: typeof patch.agentHubCfClientId === 'string' ? stripCredentialCrLf(patch.agentHubCfClientId) : base.agentHubCfClientId,
    agentHubCfClientSecret: typeof patch.agentHubCfClientSecret === 'string' ? stripCredentialCrLf(patch.agentHubCfClientSecret) : base.agentHubCfClientSecret,
    sidebarPages: pages,
    smartPcActiveMute: typeof patch.smartPcActiveMute === 'boolean' ? patch.smartPcActiveMute : base.smartPcActiveMute,
    fcmEnabled: typeof patch.fcmEnabled === 'boolean' ? patch.fcmEnabled : base.fcmEnabled,
    notificationsEnabled: typeof patch.notificationsEnabled === 'boolean' ? patch.notificationsEnabled : base.notificationsEnabled,
    notifyReplies: typeof patch.notifyReplies === 'boolean' ? patch.notifyReplies : (typeof base.notifyReplies === 'boolean' ? base.notifyReplies : true),
    notifyErrors: typeof patch.notifyErrors === 'boolean' ? patch.notifyErrors : (typeof base.notifyErrors === 'boolean' ? base.notifyErrors : true),
    notifyApprovals: typeof patch.notifyApprovals === 'boolean' ? patch.notifyApprovals : (typeof base.notifyApprovals === 'boolean' ? base.notifyApprovals : true),
    autoApprove: normalizeAutoApproveSettings(patch.autoApprove, normalizeAutoApproveSettings(base.autoApprove)),
    sessionGroups: normalizeSessionGroups(patch.sessionGroups ?? base.sessionGroups),
    promptSnippets: normalizePromptSnippets(patch.promptSnippets ?? base.promptSnippets),
    webSearch: normalizeWebSearchSettings(patch.webSearch, base.webSearch),
    assistantPersonas: normalizeAssistantPersonas(patch.assistantPersonas ?? base.assistantPersonas),
  };
}

export function buildDefaultProductSettings(magpieUrl?: string, seedMagpieUrlDefault = true): {
  defaultSettings: ProductSettings;
  defaultUpstreamBaseUrl: string;
  defaultAgentHubBaseUrl: string;
} {
  const defaultUpstreamBaseUrl = seedMagpieUrlDefault
    ? stripCredentialCrLf(
        magpieUrl || process.env.MAGPIE_BASE_URL || process.env.OSMAT_MAGPIE_URL || '',
      )
    : '';
  const defaultAgentHubBaseUrl = stripCredentialCrLf(
    process.env.OSMAT_AGENTHUB_URL || process.env.AGENTHUB_URL || '',
  );
  return {
    defaultUpstreamBaseUrl,
    defaultAgentHubBaseUrl,
    defaultSettings: {
      startInstruction: '',
      defaultModelId: '',
      defaultHarnessMode: 'pi-sovereign',
      defaultExecutionPlane: 'hybrid-auto',
      upstreamBaseUrl: defaultUpstreamBaseUrl,
      upstreamApiKey: extractValidProfileOrigin(defaultUpstreamBaseUrl) ? stripCredentialCrLf(process.env.MAGPIE_API_KEY ?? '') : '',
      agentHubBaseUrl: defaultAgentHubBaseUrl,
      agentHubToken: stripCredentialCrLf(process.env.OSMAT_AGENTHUB_TOKEN || process.env.AGENTHUB_TOKEN || ''),
      agentHubCookie: '',
      agentHubCfClientId: stripCredentialCrLf(process.env.AGENTHUB_CF_CLIENT_ID || ''),
      agentHubCfClientSecret: stripCredentialCrLf(process.env.AGENTHUB_CF_CLIENT_SECRET || ''),
      sidebarPages: [...DEFAULT_SIDEBAR_PAGES],
      smartPcActiveMute: true,
      fcmEnabled: true,
      notificationsEnabled: true,
      notifyReplies: true,
      notifyErrors: true,
      notifyApprovals: true,
      autoApprove: { ...DEFAULT_AUTO_APPROVE_SETTINGS },
      sessionGroups: [],
      promptSnippets: [],
      webSearch: { ...DEFAULT_WEB_SEARCH_SETTINGS },
      assistantPersonas: [],
    },
  };
}

export function computeAgentHubAuthFingerprint(agentHubToken: string, agentHubCookie: string): string {
  const token = stripCredentialCrLf(agentHubToken);
  const cookie = stripCredentialCrLf(agentHubCookie);
  if (!token && !cookie) return '';
  return createHash('sha256').update(`${token}\0${cookie}`).digest('hex').slice(0, 16);
}

export function toPublicProductSettings(settings: ProductSettings): PublicProductSettings {
  const { upstreamApiKey, modelProfiles, activeModelProfileId, agentHubToken, agentHubCookie, agentHubCfClientSecret, webSearch, ...rest } = settings;
  const unified = resolveUnifiedEndpointAndProfiles(modelProfiles, activeModelProfileId, {
    upstreamBaseUrl: settings.upstreamBaseUrl, upstreamApiKey, defaultModelId: settings.defaultModelId,
  });
  return {
    ...rest,
    notifyReplies: settings.notifyReplies !== false,
    notifyErrors: settings.notifyErrors !== false,
    notifyApprovals: settings.notifyApprovals !== false,
    autoApprove: normalizeAutoApproveSettings(settings.autoApprove),
    sessionGroups: normalizeSessionGroups(settings.sessionGroups),
    promptSnippets: normalizePromptSnippets(settings.promptSnippets),
    webSearch: toPublicWebSearchSettings(webSearch),
    assistantPersonas: normalizeAssistantPersonas(settings.assistantPersonas),
    upstreamBaseUrl: cleanBaseUrl(unified.upstreamBaseUrl),
    defaultModelId: unified.defaultModelId,
    sidebarPages: [...rest.sidebarPages],
    upstreamApiKey: '',
    hasUpstreamApiKey: unified.upstreamApiKey.trim().length > 0,
    upstreamApiKeyMasked: maskSecretKey(unified.upstreamApiKey),
    modelProfiles: toPublicModelProfiles(unified.modelProfiles, maskSecretKey),
    activeModelProfileId: unified.activeModelProfileId,
    agentHubToken: '',
    agentHubCookie: '',
    agentHubCfClientSecret: '',
    hasAgentHubAuth: agentHubToken.trim().length > 0 || agentHubCookie.trim().length > 0,
    agentHubTokenMasked: maskSecretKey(agentHubToken || agentHubCookie),
    agentHubAuthFingerprint: computeAgentHubAuthFingerprint(agentHubToken, agentHubCookie),
    hasAgentHubCfSecret: agentHubCfClientSecret.trim().length > 0,
  };
}

export function applyOriginSafeSettingsPatch(
  current: ProductSettings,
  patch: Partial<ProductSettings> & { modelProfilePatches?: ModelProviderProfilePatch[] },
  _defaults?: { defaultUpstreamBaseUrl?: string; defaultAgentHubBaseUrl?: string },
): ProductSettings {
  const { modelProfilePatches, ...restPatch } = patch;
  const sanitizedPatch: Partial<ProductSettings> = { ...restPatch };
  const currentUnified = resolveUnifiedEndpointAndProfiles(current.modelProfiles, current.activeModelProfileId, {
    upstreamBaseUrl: current.upstreamBaseUrl,
    upstreamApiKey: current.upstreamApiKey,
    defaultModelId: current.defaultModelId,
  });

  const hasProfileUpdate = Array.isArray(modelProfilePatches) || typeof patch.activeModelProfileId === 'string';
  if (hasProfileUpdate) {
    const mergedProfiles = Array.isArray(modelProfilePatches)
      ? mergeModelProfilesPatch({
          existingProfiles: currentUnified.modelProfiles,
          incomingProfiles: modelProfilePatches,
          maskSecret: maskSecretKey,
          extractOrigin: extractNormalizedOrigin,
        })
      : currentUnified.modelProfiles;
    const requestedActiveId =
      typeof patch.activeModelProfileId === 'string'
        ? patch.activeModelProfileId.trim()
        : currentUnified.activeModelProfileId;
    const activeProfile =
      mergedProfiles.find((p) => p.id === requestedActiveId) ?? mergedProfiles[0] ?? null;
    sanitizedPatch.modelProfiles = mergedProfiles;
    sanitizedPatch.activeModelProfileId = activeProfile?.id ?? '';
    if (activeProfile) {
      sanitizedPatch.upstreamBaseUrl = activeProfile.baseUrl;
      sanitizedPatch.upstreamApiKey = activeProfile.apiKey;
      sanitizedPatch.defaultModelId = activeProfile.defaultModelId;
    } else {
      sanitizedPatch.upstreamBaseUrl = '';
      sanitizedPatch.upstreamApiKey = '';
      sanitizedPatch.defaultModelId = '';
    }
  } else if (typeof patch.upstreamBaseUrl === 'string') {
    const prevOrigin = extractValidProfileOrigin(currentUnified.upstreamBaseUrl);
    const nextOrigin = extractValidProfileOrigin(stripCredentialCrLf(patch.upstreamBaseUrl));
    const sameValidOrigin = Boolean(prevOrigin && nextOrigin && prevOrigin === nextOrigin);
    const hasExplicitKey = typeof patch.upstreamApiKey === 'string' && stripCredentialCrLf(patch.upstreamApiKey).length > 0;
    if (!nextOrigin || (!sameValidOrigin && !hasExplicitKey)) {
      sanitizedPatch.upstreamApiKey = '';
    }
  }

  if (!hasProfileUpdate && (typeof patch.upstreamBaseUrl === 'string' || typeof patch.upstreamApiKey === 'string' || typeof patch.defaultModelId === 'string')) {
    const synced = syncLegacySingleEndpointIntoProfiles(
      currentUnified.modelProfiles,
      currentUnified.activeModelProfileId,
      {
        upstreamBaseUrl: typeof sanitizedPatch.upstreamBaseUrl === 'string' ? stripCredentialCrLf(sanitizedPatch.upstreamBaseUrl) : currentUnified.upstreamBaseUrl,
        upstreamApiKey: typeof sanitizedPatch.upstreamApiKey === 'string' ? stripCredentialCrLf(sanitizedPatch.upstreamApiKey) : currentUnified.upstreamApiKey,
        defaultModelId: typeof sanitizedPatch.defaultModelId === 'string' ? stripCredentialCrLf(sanitizedPatch.defaultModelId) : currentUnified.defaultModelId,
      },
    );
    sanitizedPatch.modelProfiles = synced.modelProfiles;
    sanitizedPatch.activeModelProfileId = synced.activeModelProfileId;
    sanitizedPatch.upstreamBaseUrl = synced.upstreamBaseUrl;
    sanitizedPatch.upstreamApiKey = synced.upstreamApiKey;
    sanitizedPatch.defaultModelId = synced.defaultModelId;
  }

  if (typeof patch.agentHubBaseUrl === 'string') {
    const prevHubOrigin = extractNormalizedOrigin(current.agentHubBaseUrl);
    const nextHubOrigin = extractNormalizedOrigin(patch.agentHubBaseUrl);
    const sameValidHubOrigin = Boolean(prevHubOrigin && nextHubOrigin && prevHubOrigin === nextHubOrigin);
    if (!sameValidHubOrigin) {
      if (!(typeof patch.agentHubToken === 'string' && stripCredentialCrLf(patch.agentHubToken).length > 0)) {
        sanitizedPatch.agentHubToken = '';
      }
      if (!(typeof patch.agentHubCookie === 'string' && stripCredentialCrLf(patch.agentHubCookie).length > 0)) {
        sanitizedPatch.agentHubCookie = '';
      }
      if (!(typeof patch.agentHubCfClientSecret === 'string' && stripCredentialCrLf(patch.agentHubCfClientSecret).length > 0)) {
        sanitizedPatch.agentHubCfClientSecret = '';
      }
      if (!(typeof patch.agentHubCfClientId === 'string' && stripCredentialCrLf(patch.agentHubCfClientId).length > 0)) {
        sanitizedPatch.agentHubCfClientId = '';
      }
    }
  }

  const nextToken = typeof sanitizedPatch.agentHubToken === 'string' ? stripCredentialCrLf(sanitizedPatch.agentHubToken) : '';
  const nextCookie = typeof sanitizedPatch.agentHubCookie === 'string' ? stripCredentialCrLf(sanitizedPatch.agentHubCookie) : '';
  if (nextToken) sanitizedPatch.agentHubCookie = '';
  else if (nextCookie) sanitizedPatch.agentHubToken = '';

  return normalizeProductSettings(current, sanitizedPatch);
}

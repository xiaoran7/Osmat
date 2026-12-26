/**
 * Osmat ProductSettings Normalization, Masking & Origin-Safe Patching (`product-settings-helpers.ts`).
 * Extracted from `product-store-helpers.ts` to keep every source module focused and well under 800 lines.
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import {
  DEFAULT_AUTO_APPROVE_SETTINGS,
  normalizeAutoApproveSettings,
  type AutoApproveSettings,
  type ExecutionPlane,
  type HarnessMode,
  type ModelStrengthProfile,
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
  autoApprove?: AutoApproveSettings;
}

export interface PublicProductSettings extends Omit<ProductSettings, 'upstreamApiKey' | 'modelProfiles' | 'agentHubToken' | 'agentHubCookie' | 'agentHubCfClientSecret'> {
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
    autoApprove: normalizeAutoApproveSettings(patch.autoApprove, normalizeAutoApproveSettings(base.autoApprove)),
  };
}

export function buildDefaultProductSettings(magpieUrl?: string): {
  defaultSettings: ProductSettings;
  defaultUpstreamBaseUrl: string;
  defaultAgentHubBaseUrl: string;
} {
  const defaultUpstreamBaseUrl = stripCredentialCrLf(
    magpieUrl || process.env.MAGPIE_BASE_URL || process.env.OSMAT_MAGPIE_URL || '',
  );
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
      autoApprove: { ...DEFAULT_AUTO_APPROVE_SETTINGS },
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
  const { upstreamApiKey, modelProfiles, activeModelProfileId, agentHubToken, agentHubCookie, agentHubCfClientSecret, ...rest } = settings;
  const unified = resolveUnifiedEndpointAndProfiles(modelProfiles, activeModelProfileId, {
    upstreamBaseUrl: settings.upstreamBaseUrl, upstreamApiKey, defaultModelId: settings.defaultModelId,
  });
  return {
    ...rest,
    autoApprove: normalizeAutoApproveSettings(settings.autoApprove),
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

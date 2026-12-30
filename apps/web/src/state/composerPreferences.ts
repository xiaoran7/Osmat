import {
  isHarnessMode, isModelStrengthProfile, isReasoningEffort, isWebSearchMode, supportedReasoningEffort,
  type HarnessMode, type ModelDescriptor, type ModelStrengthProfile, type PermissionPolicy, type WebSearchMode,
} from '@osmat/protocol';
import type { BootstrapRefreshResult, OsmatProductStore, ProductEffortLevel } from '../types/product';
import { safeGetStorage, safeSetStorage } from '../utils/experienceContinuity';
import { normalizeProfileBaseUrl } from './modelProviderProfiles';

export const composerKey = (...scope: string[]) => `osmat.composer.${JSON.stringify(scope)}`;

export function rememberLocalModel(agent: string, model: string, effort: ProductEffortLevel) {
  safeSetStorage('local', composerKey('model', agent), model);
  safeSetStorage('local', composerKey('effort', agent), effort);
}

export function createModelEffortMemory<Level extends string>() {
  const levels = new Map<string, Level | ''>();
  let lastScope: string;
  return (scope: string, current: string, effort: Level | '', next: string, supported?: readonly Level[]) => {
    if (lastScope !== scope) {
      levels.clear();
      lastScope = scope;
    }
    levels.set(current, effort);
    return supportedReasoningEffort(levels.get(next) ?? effort, supported);
  };
}

export function rememberLocalMode(agent: string, workspace: string, mode: HarnessMode, profile: ModelStrengthProfile) {
  safeSetStorage('local', composerKey('mode', agent, workspace), mode);
  safeSetStorage('local', composerKey('profile', agent, workspace), profile);
}

export function rememberLocalPermissionPolicy(agent: string, workspace: string, policy: PermissionPolicy | null) {
  safeSetStorage('local', composerKey('permissionPolicy', agent, workspace), policy === 'plan' ? 'plan' : '');
}

export function readLocalPermissionPolicy(agent: string, workspace: string): PermissionPolicy | null {
  return safeGetStorage('local', composerKey('permissionPolicy', agent, workspace)) === 'plan' ? 'plan' : null;
}

export function rememberLocalWebSearchMode(mode: WebSearchMode): void {
  safeSetStorage('local', composerKey('webSearchMode'), mode);
}

export function readLocalWebSearchMode(): WebSearchMode {
  const raw = safeGetStorage('local', composerKey('webSearchMode'));
  return isWebSearchMode(raw) ? raw : 'auto';
}

export function readLocalMode(agent: string, workspace: string, defaultMode: HarnessMode) {
  const mode = safeGetStorage('local', composerKey('mode', agent, workspace));
  const profile = safeGetStorage('local', composerKey('profile', agent, workspace));
  const harnessMode = isHarnessMode(mode) ? mode : defaultMode;
  const strengthProfile: ModelStrengthProfile = isModelStrengthProfile(profile) ? profile : 'auto';
  return { harnessMode, strengthProfile };
}

export function resolveSelectedModelEffort(
  models: readonly ModelDescriptor[],
  modelId: string,
  effortLevel: ProductEffortLevel,
  options?: { preserveOnEmptyCatalog?: boolean },
): ProductEffortLevel {
  const validEffort: ProductEffortLevel = isReasoningEffort(effortLevel) ? effortLevel : '';
  if (options?.preserveOnEmptyCatalog && models.length === 0) return validEffort;
  return supportedReasoningEffort(
    validEffort,
    models.find((item) => item.id === modelId)?.supportedEfforts,
  );
}

export function reconcileModelAndEffort(params: {
  models: readonly ModelDescriptor[];
  selectedModelId: string;
  effortLevel: ProductEffortLevel;
  fallbackModelId: string;
  preserveOnEmptyCatalog?: boolean;
}): { modelId: string; effort: ProductEffortLevel; modelChanged: boolean; effortChanged: boolean } {
  if (params.preserveOnEmptyCatalog && params.models.length === 0) {
    const modelId = params.selectedModelId || params.fallbackModelId;
    const effort: ProductEffortLevel = isReasoningEffort(params.effortLevel) ? params.effortLevel : '';
    return {
      modelId,
      effort,
      modelChanged: modelId !== params.selectedModelId,
      effortChanged: effort !== params.effortLevel,
    };
  }
  const matched = params.models.find((item) => item.id === params.selectedModelId);
  const resolvedModel =
    matched ??
    params.models.find((item) => item.id === params.fallbackModelId) ??
    params.models[0];
  const modelId = resolvedModel?.id ?? params.fallbackModelId;
  const fellBackFromMissingModel = Boolean(params.selectedModelId && !matched && modelId !== params.selectedModelId);
  const effort = fellBackFromMissingModel
    ? ''
    : supportedReasoningEffort(
        isReasoningEffort(params.effortLevel) ? params.effortLevel : '',
        resolvedModel?.supportedEfforts,
      );
  return {
    modelId,
    effort,
    modelChanged: modelId !== params.selectedModelId,
    effortChanged: effort !== params.effortLevel,
  };
}

export function applyBootstrapModelReconciliation(params: {
  models: readonly ModelDescriptor[];
  fallbackModelId: string;
  preserveOnEmptyCatalog?: boolean;
  composerRef: { current: { agentId: string; modelId: string; effort: ProductEffortLevel } };
  activeSessionId: string;
  activeSession?: { modelId: string; effort?: ProductEffortLevel } | null;
  lastUsageBySession: Map<string, unknown>;
  setSelectedModelIdState: (modelId: string) => void;
  setEffortLevelState: (effort: ProductEffortLevel) => void;
  syncActiveSessionConfig?: (patch: { modelId: string; effort: ProductEffortLevel }) => void;
}): void {
  const rec = reconcileModelAndEffort({
    models: params.models,
    selectedModelId: params.composerRef.current.modelId,
    effortLevel: params.composerRef.current.effort,
    fallbackModelId: params.fallbackModelId,
    preserveOnEmptyCatalog: params.preserveOnEmptyCatalog,
  });
  const sessionRec = params.activeSession
    ? reconcileModelAndEffort({
        models: params.models,
        selectedModelId: params.activeSession.modelId,
        effortLevel: params.activeSession.effort ?? '',
        fallbackModelId: rec.modelId,
        preserveOnEmptyCatalog: params.preserveOnEmptyCatalog,
      })
    : null;
  const sessionChanged = Boolean(sessionRec && (sessionRec.modelChanged || sessionRec.effortChanged));
  if (!rec.modelChanged && !rec.effortChanged && !sessionChanged) return;
  if ((rec.modelChanged || sessionRec?.modelChanged) && params.activeSessionId) {
    params.lastUsageBySession.delete(params.activeSessionId);
  }
  if (rec.modelChanged || rec.effortChanged) {
    Object.assign(params.composerRef.current, { modelId: rec.modelId, effort: rec.effort });
    params.setSelectedModelIdState(rec.modelId);
    params.setEffortLevelState(rec.effort);
    rememberLocalModel(params.composerRef.current.agentId, rec.modelId, rec.effort);
  }
  if (params.activeSessionId && params.syncActiveSessionConfig) {
    params.syncActiveSessionConfig({ modelId: rec.modelId, effort: rec.effort });
  }
}

export function resolveRestoredSessionModelAndEffort(params: {
  models: readonly ModelDescriptor[];
  sessionModelId: string;
  sessionEffort?: ProductEffortLevel;
  currentModelId: string;
  defaultModelId: string;
  trackClearedWorkspace: boolean;
}): { modelId: string; effort: ProductEffortLevel; shouldUpdateSelectedModel: boolean } {
  const rawModelId = (params.sessionModelId || params.trackClearedWorkspace)
    ? params.sessionModelId
    : params.currentModelId;
  if (params.models.length === 0) {
    return {
      modelId: rawModelId,
      effort: resolveSelectedModelEffort(params.models, rawModelId, params.sessionEffort ?? '', {
        preserveOnEmptyCatalog: true,
      }),
      shouldUpdateSelectedModel: Boolean(params.sessionModelId || params.trackClearedWorkspace),
    };
  }
  const rec = reconcileModelAndEffort({
    models: params.models,
    selectedModelId: rawModelId,
    effortLevel: params.sessionEffort ?? '',
    fallbackModelId: params.defaultModelId || params.currentModelId,
  });
  return {
    modelId: rec.modelId,
    effort: rec.effort,
    shouldUpdateSelectedModel: Boolean(params.sessionModelId || params.trackClearedWorkspace || rec.modelChanged),
  };
}

export function resolveRunModelAndEffort(params: {
  models: readonly ModelDescriptor[];
  sessionModelId?: string;
  sessionEffort?: ProductEffortLevel;
  selectedModelId: string;
  effortLevel: ProductEffortLevel;
  fallbackModelId: string;
}): { modelId: string; effort: ProductEffortLevel } {
  const rawModelId = params.sessionModelId || params.selectedModelId;
  const rawEffort = params.sessionEffort ?? params.effortLevel;
  if (params.models.length === 0) {
    return { modelId: rawModelId, effort: supportedReasoningEffort(rawEffort, undefined) };
  }
  const matched = params.sessionModelId
    ? params.models.find((item) => item.id === params.sessionModelId)
    : undefined;
  if (matched) {
    return { modelId: matched.id, effort: supportedReasoningEffort(rawEffort, matched.supportedEfforts) };
  }
  const fallbackModelId = params.models.some((item) => item.id === params.selectedModelId)
    ? params.selectedModelId
    : params.fallbackModelId;
  const rec = reconcileModelAndEffort({
    models: params.models,
    selectedModelId: rawModelId,
    effortLevel: rawEffort,
    fallbackModelId,
  });
  return { modelId: rec.modelId, effort: rec.effort };
}

type LocalCatalog = Pick<OsmatProductStore, 'models' | 'agents' | 'settings' | 'workspaces' | 'hostCapabilities'>;

export function localComposerDefaults(
  catalog: LocalCatalog,
  preferredAgent?: string,
  workspace?: string,
  options?: { preserveOnEmptyCatalog?: boolean },
) {
  const { models, agents, settings, workspaces, hostCapabilities } = catalog;
  const savedWorkspace = workspace ?? safeGetStorage('local', composerKey('workspace'));
  const workspacePath = savedWorkspace === '' || savedWorkspace === hostCapabilities.workspaceRoot
    ? savedWorkspace : workspaces.find(item => item.path === savedWorkspace && item.exists !== false)?.path
      ?? workspaces.find(item => item.exists !== false)?.path ?? hostCapabilities.workspaceRoot ?? '';
  const savedAgent = preferredAgent ?? safeGetStorage('local', composerKey('agent'));
  const agentId = agents.find(agent => agent.id === savedAgent && agent.available)?.id ?? 'osmat';
  const savedModel = safeGetStorage('local', composerKey('model', agentId)) ?? '';
  const savedEffort = safeGetStorage('local', composerKey('effort', agentId));
  const { modelId, effort } = reconcileModelAndEffort({
    models,
    selectedModelId: savedModel,
    effortLevel: isReasoningEffort(savedEffort) ? savedEffort : '',
    fallbackModelId: settings.defaultModelId,
    preserveOnEmptyCatalog: options?.preserveOnEmptyCatalog,
  });
  return {
    agentId, workspacePath, modelId, effort,
    ...readLocalMode(agentId, workspacePath, settings.defaultHarnessMode),
    permissionPolicy: readLocalPermissionPolicy(agentId, workspacePath),
  };
}

export function applySelectedAgentChange(params: {
  catalog: LocalCatalog;
  agentId: string;
  workspacePath: string;
  composerRef: { current: { agentId: string; modelId: string; effort: ProductEffortLevel } };
  activeSessionId: string;
  lastUsageBySession: Map<string, unknown>;
  restoreComposer: (next: ReturnType<typeof localComposerDefaults>) => void;
}): ReturnType<typeof localComposerDefaults> {
  const prevModelId = params.composerRef.current.modelId;
  const next = localComposerDefaults(params.catalog, params.agentId, params.workspacePath);
  if (next.modelId !== prevModelId && params.activeSessionId) {
    params.lastUsageBySession.delete(params.activeSessionId);
  }
  Object.assign(params.composerRef.current, {
    agentId: next.agentId,
    modelId: next.modelId,
    effort: next.effort,
  });
  safeSetStorage('local', composerKey('agent'), next.agentId);
  params.restoreComposer(next);
  return next;
}

function normalizeCatalogSourceBaseUrl(rawUrl: string | undefined): string {
  const normalized = normalizeProfileBaseUrl(rawUrl);
  if (normalized) return normalized;
  return (rawUrl ?? '').trim().replace(/\/+$/, '');
}

export function resolveInitialCatalogSourceBaseUrl(
  boot: { models: readonly ModelDescriptor[]; settings: { upstreamBaseUrl?: string } } | null | undefined,
): string | null {
  if (!boot || boot.models.length === 0) return null;
  return normalizeCatalogSourceBaseUrl(boot.settings.upstreamBaseUrl);
}

export function resolveBootstrapModelCatalog(params: {
  incomingModels: ModelDescriptor[];
  priorModels: ModelDescriptor[];
  discoveryErrorCode?: string;
  incomingUpstreamBaseUrl?: string;
  catalogSourceBaseUrl: string | null;
}): {
  effectiveModels: ModelDescriptor[];
  keepPriorCatalog: boolean;
  nextCatalogSourceBaseUrl: string | null;
} {
  const incomingSource = normalizeCatalogSourceBaseUrl(params.incomingUpstreamBaseUrl);
  const isTransientTimeout =
    params.incomingModels.length === 0 && params.discoveryErrorCode === 'UPSTREAM_TIMEOUT';
  const keepPriorCatalog =
    isTransientTimeout
    && params.priorModels.length > 0
    && params.catalogSourceBaseUrl !== null
    && incomingSource === params.catalogSourceBaseUrl;
  if (keepPriorCatalog) {
    return {
      effectiveModels: params.priorModels,
      keepPriorCatalog: true,
      nextCatalogSourceBaseUrl: params.catalogSourceBaseUrl,
    };
  }
  return {
    effectiveModels: params.incomingModels,
    keepPriorCatalog: false,
    nextCatalogSourceBaseUrl: params.incomingModels.length > 0 ? incomingSource : null,
  };
}

export function applyPostBootstrapModelSelection(
  result: BootstrapRefreshResult | void | null | undefined,
  nextModelId: string,
  setSelectedModelId: (modelId: string) => void,
): boolean {
  const trimmed = nextModelId.trim();
  if (
    !trimmed
    || result?.ok !== true
    || !result.models.some((item) => item.id === trimmed)
  ) {
    return false;
  }
  setSelectedModelId(trimmed);
  return true;
}

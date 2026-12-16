import {
  isHarnessMode, isModelStrengthProfile, isReasoningEffort, supportedReasoningEffort,
  type HarnessMode, type ModelStrengthProfile,
} from '@osmat/protocol';
import type { OsmatProductStore, ProductEffortLevel } from '../types/product';
import { safeGetStorage, safeSetStorage } from '../utils/experienceContinuity';

export const composerKey = (...scope: string[]) => `osmat.composer.${JSON.stringify(scope)}`;

export function rememberLocalModel(agent: string, model: string, effort: ProductEffortLevel) {
  safeSetStorage('local', composerKey('model', agent), model);
  safeSetStorage('local', composerKey('effort', agent), effort);
}

export function rememberLocalMode(agent: string, workspace: string, mode: HarnessMode, profile: ModelStrengthProfile) {
  if (!workspace) return;
  safeSetStorage('local', composerKey('mode', agent, workspace), mode);
  safeSetStorage('local', composerKey('profile', agent, workspace), profile);
}

export function readLocalMode(agent: string, workspace: string, defaultMode: HarnessMode) {
  const mode = safeGetStorage('local', composerKey('mode', agent, workspace));
  const profile = safeGetStorage('local', composerKey('profile', agent, workspace));
  const harnessMode = isHarnessMode(mode) ? mode : defaultMode;
  const strengthProfile: ModelStrengthProfile = isModelStrengthProfile(profile) ? profile : 'auto';
  return { harnessMode, strengthProfile };
}

type LocalCatalog = Pick<OsmatProductStore, 'models' | 'agents' | 'settings' | 'workspaces' | 'hostCapabilities'>;

export function localComposerDefaults(catalog: LocalCatalog, preferredAgent?: string, workspace?: string) {
  const { models, agents, settings, workspaces, hostCapabilities } = catalog;
  const savedWorkspace = workspace ?? safeGetStorage('local', composerKey('workspace'));
  const workspacePath = savedWorkspace === '' || savedWorkspace === hostCapabilities.workspaceRoot
    ? savedWorkspace : workspaces.find(item => item.path === savedWorkspace && item.exists !== false)?.path
      ?? workspaces.find(item => item.exists !== false)?.path ?? hostCapabilities.workspaceRoot ?? '';
  const savedAgent = preferredAgent ?? safeGetStorage('local', composerKey('agent'));
  const agentId = agents.find(agent => agent.id === savedAgent && agent.available)?.id ?? 'osmat';
  const savedModel = safeGetStorage('local', composerKey('model', agentId));
  const model = models.find(item => item.id === savedModel);
  const effort = safeGetStorage('local', composerKey('effort', agentId));
  return {
    agentId, workspacePath,
    modelId: model?.id ?? models.find(item => item.id === settings.defaultModelId)?.id ?? models[0]?.id ?? settings.defaultModelId,
    effort: supportedReasoningEffort(isReasoningEffort(effort) ? effort : '', model?.supportedEfforts),
    ...readLocalMode(agentId, workspacePath, settings.defaultHarnessMode),
  };
}

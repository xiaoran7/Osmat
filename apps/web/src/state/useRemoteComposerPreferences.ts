import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { supportedReasoningEffort } from '@osmat/protocol';
import type { RemoteLaunchTarget } from '../components/ComposerRemoteTargetPicker';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import {
  buildCleanRunnerWorkspaces, findRemoteModel, readRememberedRemoteAgent, resolveEffectiveRemoteAgent,
  resolveRemoteAgentModelOptions, resolveRunnerRemoteAgents, writeRememberedRemoteAgent,
  type RemoteAgentModelChoice,
} from '../lib/agenthubWorkspaceFormat';
import { composerPermission, type ComposerPermission, type RemoteComposerChoice as RemoteChoice, type SharedComposer } from '../lib/composerPermissions';
import { safeGetStorage, safeSetStorage } from '../utils/experienceContinuity';
import { composerKey, createModelEffortMemory } from './composerPreferences';
import { readLocalJson, writeLocalJson } from './productAndroidBridge';
import {
  getRemotePreferenceScope, hasExplicitRemotePreferenceAccount, rememberRemoteSession,
  sessionChoice, syncSessionChoice, useRemoteComposerSyncStatus, useRemotePreferenceScope,
} from './remoteSessionPreferences';

export { rememberRemoteSession };

const LEGACY_TARGET_KEY = composerKey('target');
const targetStorageKey = () => composerKey('target', getRemotePreferenceScope());
const remoteStorageKey = (runnerId: string, agent: string) =>
  composerKey('remote', getRemotePreferenceScope(), runnerId, agent);
const permissionStorageKey = (runnerId: string, agent: string, workspacePath: string) =>
  composerKey('permission', getRemotePreferenceScope(), runnerId, agent, workspacePath);

function readScopedTargetJson<T>(): T | null {
  const scopedKey = targetStorageKey();
  if (safeGetStorage('local', scopedKey) !== null) {
    return readLocalJson<T | null>(scopedKey, null);
  }
  if (hasExplicitRemotePreferenceAccount()) return null;
  return readLocalJson<T | null>(LEGACY_TARGET_KEY, null);
}

function readScopedRemoteChoice(runnerId: string, agent: string): Partial<RemoteChoice> {
  const scopedKey = remoteStorageKey(runnerId, agent);
  if (safeGetStorage('local', scopedKey) !== null) {
    return readLocalJson<Partial<RemoteChoice>>(scopedKey, {}) ?? {};
  }
  if (hasExplicitRemotePreferenceAccount()) return {};
  return readLocalJson<Partial<RemoteChoice>>(composerKey('remote', runnerId, agent), {}) ?? {};
}

function readScopedPermission(runnerId: string, agent: string, workspacePath: string): string | null {
  if (!workspacePath) return null;
  const scoped = safeGetStorage('local', permissionStorageKey(runnerId, agent, workspacePath));
  if (scoped !== null) return scoped;
  if (hasExplicitRemotePreferenceAccount()) return null;
  return safeGetStorage('local', composerKey('permission', runnerId, agent, workspacePath));
}

export function readWelcomeTarget(): RemoteLaunchTarget | undefined {
  const saved = readScopedTargetJson<RemoteLaunchTarget>();
  return saved?.runnerId && saved.agentType && typeof saved.workspacePath === 'string' && saved.label
    ? saved : undefined;
}

export function restoreRemoteTarget(runners: readonly RemoteRunnerInfo[], desktop: boolean): RemoteLaunchTarget | null {
  const saved = readScopedTargetJson<Partial<RemoteLaunchTarget>>();
  if (!saved || typeof saved.workspacePath !== 'string') return null;
  const runner = runners.find(item => item.id === saved.runnerId && item.online);
  if (!runner) return null;
  const workspace = buildCleanRunnerWorkspaces(runner).find(item =>
    item.wireWorkspaceId === saved.workspacePath || item.displayPath === saved.workspacePath);
  if (!workspace) return null;
  const remembered = saved.agentType ?? readRememberedRemoteAgent(runner.id);
  const options = { excludeOsmat: desktop && runner.localDirect };
  const agentType = remembered
    ? resolveRunnerRemoteAgents(runner, { ...options, includeUnavailable: true }).find(agent => agent.id === remembered)?.id
    : resolveEffectiveRemoteAgent(undefined, runner, options);
  if (!agentType) return null;
  return {
    runnerId: runner.id, runnerName: runner.deviceName || runner.id,
    workspacePath: workspace.wireWorkspaceId, displayPath: workspace.displayPath, label: workspace.name,
    agentType,
  };
}

export function pickDefaultRemoteTarget(runners: readonly RemoteRunnerInfo[], desktop: boolean): RemoteLaunchTarget | null {
  const online = runners.filter(item => item.online);
  for (const runner of online) {
    const folders = buildCleanRunnerWorkspaces(runner);
    const folder = folders[0];
    if (!folder) continue;
    const options = { excludeOsmat: desktop && runner.localDirect };
    const agentType = resolveEffectiveRemoteAgent(readRememberedRemoteAgent(runner.id), runner, options);
    if (!agentType) continue;
    return {
      runnerId: runner.id, runnerName: runner.deviceName || runner.id,
      workspacePath: folder.wireWorkspaceId, displayPath: folder.displayPath, label: folder.name,
      agentType,
    };
  }
  return null;
}

export function reconcileRemoteTarget(
  target: RemoteLaunchTarget | null | undefined,
  runners: readonly RemoteRunnerInfo[],
  desktop: boolean,
  requireRemote: boolean,
  allowInvalidateStale = true,
): { next: RemoteLaunchTarget | null; persist: boolean } | null {
  if (target === undefined) {
    const restored = restoreRemoteTarget(runners, desktop) ?? (requireRemote ? pickDefaultRemoteTarget(runners, desktop) : null);
    return restored ? { next: restored, persist: false } : null;
  }
  if (target === null) {
    if (!requireRemote) return null;
    const fallback = restoreRemoteTarget(runners, desktop) ?? pickDefaultRemoteTarget(runners, desktop);
    return fallback ? { next: fallback, persist: false } : null;
  }
  const runner = runners.find(item => item.id === target.runnerId);
  if (!runner || (requireRemote && !runner.online)) {
    if (!allowInvalidateStale) return null;
    const fallback = restoreRemoteTarget(runners, desktop) ?? (requireRemote ? pickDefaultRemoteTarget(runners, desktop) : null);
    return { next: fallback, persist: true };
  }
  if (!runner.online) return null;
  if (!allowInvalidateStale) return null;
  // Preserve user-browsed custom directories (from AgentHubRemoteFolderModal) across 20s snapshot refreshes;
  // only invalidate when the runner reports its agent catalog and no longer supports the selected agent.
  const options = { excludeOsmat: desktop && runner.localDirect };
  const reportedAgents = resolveRunnerRemoteAgents(runner, { ...options, includeUnavailable: true });
  const agentValid = reportedAgents.length === 0 || reportedAgents.some(agent => agent.id === target.agentType);
  if (agentValid) return null;
  return { next: requireRemote ? pickDefaultRemoteTarget(runners, desktop) : null, persist: true };
}

export function resolveRemoteLaunchTarget(
  target: RemoteLaunchTarget | null | undefined,
  runners: readonly RemoteRunnerInfo[],
  desktop: boolean,
  requireRemote: boolean,
  allowInvalidateStale = true,
): RemoteLaunchTarget | null | undefined {
  const reconciled = reconcileRemoteTarget(target, runners, desktop, requireRemote, allowInvalidateStale);
  return reconciled ? reconciled.next : target;
}

export function useRemoteLaunchTarget(
  initial: RemoteLaunchTarget | null, runners: readonly RemoteRunnerInfo[] | undefined,
  canRestore: boolean, desktop: boolean, requireRemote = false, canReconcile = false,
) {
  const preferenceScope = useRemotePreferenceScope();
  const scopeVersion = `${preferenceScope}\0${hasExplicitRemotePreferenceAccount() ? '1' : '0'}`;
  const [target, setTarget] = useState<RemoteLaunchTarget | null | undefined>(() => initial ?? readWelcomeTarget());
  const prevScopeVersionRef = useRef<string>(scopeVersion);
  useLayoutEffect(() => {
    const scopeChanged = prevScopeVersionRef.current !== scopeVersion;
    const baseTarget = scopeChanged ? readWelcomeTarget() : target;
    if (scopeChanged) prevScopeVersionRef.current = scopeVersion;
    if (!canRestore || !runners || (!canReconcile && runners.length === 0)) {
      if (scopeChanged) setTarget(baseTarget);
      return;
    }
    const reconciled = reconcileRemoteTarget(baseTarget, runners, desktop, requireRemote, canReconcile);
    if (!reconciled) {
      if (scopeChanged) setTarget(baseTarget);
      return;
    }
    setTarget(reconciled.next);
    if (reconciled.persist) {
      if (reconciled.next) writeRememberedRemoteAgent(reconciled.next.runnerId, reconciled.next.agentType);
      writeLocalJson(targetStorageKey(), reconciled.next);
    }
  }, [canReconcile, canRestore, desktop, requireRemote, runners, scopeVersion, target]);

  const selectTarget = useCallback((next: RemoteLaunchTarget | null) => {
    setTarget(next);
    if (next) writeRememberedRemoteAgent(next.runnerId, next.agentType);
    writeLocalJson(targetStorageKey(), next);
  }, []);
  return [target ?? null, selectTarget] as const;
}

interface RemoteScope {
  runnerId: string;
  agent: string;
  workspacePath: string;
  hubSessionId?: string;
  model?: string;
  composer?: SharedComposer | null;
}

export function readRemoteChoice({ runnerId, agent, workspacePath, hubSessionId, composer }: RemoteScope): RemoteChoice {
  const choice = hubSessionId
    ? sessionChoice({ runnerId, hubSessionId, composer })
    : readScopedRemoteChoice(runnerId, agent);
  const permission = (hubSessionId && choice?.permissionMode) ||
    readScopedPermission(runnerId, agent, workspacePath);
  return {
    model: typeof choice?.model === 'string' ? choice.model : '',
    custom: choice?.custom === true,
    effort: typeof choice?.effort === 'string' ? choice.effort : '',
    permissionMode: composerPermission(permission).id,
  };
}

export function resolveRemoteChoice(choice: RemoteChoice, options: readonly RemoteAgentModelChoice[], sessionModel?: string) {
  const selectedModel = choice.custom || !choice.model ? choice.model : findRemoteModel(options, choice.model)?.id ?? '';
  const supportedEfforts = findRemoteModel(options, selectedModel || sessionModel)?.reasoningEfforts;
  const effectiveEffort = choice.model && !selectedModel ? '' : supportedReasoningEffort(choice.effort, supportedEfforts);
  return { selectedModel, supportedEfforts, effectiveEffort };
}

export function rememberedFolderLaunch(
  runner: RemoteRunnerInfo,
  workspacePath: string,
  fallbackOsmatModels?: ReadonlyArray<{ id: string; displayName?: string; supportedEfforts?: ReadonlyArray<string> }>,
) {
  const agentType = readRememberedRemoteAgent(runner.id);
  if (!agentType || !resolveRunnerRemoteAgents(runner).some(item => item.id === agentType)) return;
  const choice = readRemoteChoice({ runnerId: runner.id, agent: agentType, workspacePath });
  const { selectedModel, effectiveEffort } = resolveRemoteChoice(
    choice,
    resolveRemoteAgentModelOptions(runner, agentType, { fallbackOsmatModels }),
  );
  return { agentType, model: selectedModel, effort: effectiveEffort, permissionMode: choice.permissionMode };
}

export interface PendingRemotePermission {
  runnerId: string;
  agent: string;
  permissionMode: ComposerPermission;
}

export function reconcilePendingRemotePermission(
  scope: RemoteScope,
  prevWorkspacePath: string,
  pending: PendingRemotePermission | null,
): { choice: RemoteChoice; nextPending: PendingRemotePermission | null } {
  const base = readRemoteChoice(scope);
  if (scope.hubSessionId || !pending) return { choice: base, nextPending: pending };
  if (pending.runnerId !== scope.runnerId || pending.agent !== scope.agent) {
    return { choice: base, nextPending: null };
  }
  const hasFolder = Boolean(scope.workspacePath && scope.workspacePath !== '.');
  const hadFolder = Boolean(prevWorkspacePath && prevWorkspacePath !== '.');
  if (!hasFolder) return { choice: { ...base, permissionMode: pending.permissionMode }, nextPending: pending };
  if (!hadFolder) {
    safeSetStorage('local', permissionStorageKey(scope.runnerId, scope.agent, scope.workspacePath), pending.permissionMode);
    return { choice: { ...base, permissionMode: pending.permissionMode }, nextPending: null };
  }
  return { choice: base, nextPending: null };
}

export function useRemoteComposerPreferences(
  scope: RemoteScope, options: readonly RemoteAgentModelChoice[], visible = true, onSyncFailure?: () => void,
) {
  const { runnerId, agent, workspacePath, hubSessionId, composer } = scope;
  const preferenceScope = useRemotePreferenceScope();
  const scopeVersion = `${preferenceScope}\0${hasExplicitRemotePreferenceAccount() ? '1' : '0'}`;
  const composerSyncStatus = useRemoteComposerSyncStatus();
  const [choice, setChoice] = useState(() => readRemoteChoice(scope));
  const [effortForModel] = useState(() => createModelEffortMemory<string>());
  const pendingPermissionRef = useRef<PendingRemotePermission | null>(null);
  const prevWorkspaceRef = useRef<string>(workspacePath);
  const prevScopeVersionRef = useRef<string>(scopeVersion);
  useLayoutEffect(() => {
    const scopeChanged = prevScopeVersionRef.current !== scopeVersion;
    if (scopeChanged) {
      prevScopeVersionRef.current = scopeVersion;
      pendingPermissionRef.current = null;
    }
    if (!visible) {
      if (scopeChanged) {
        prevWorkspaceRef.current = workspacePath;
        setChoice(readRemoteChoice({ runnerId, agent, workspacePath, hubSessionId, composer }));
      }
      return;
    }
    const prevWs = scopeChanged ? workspacePath : prevWorkspaceRef.current;
    prevWorkspaceRef.current = workspacePath;
    const { choice: nextChoice, nextPending } = reconcilePendingRemotePermission(
      { runnerId, agent, workspacePath, hubSessionId, composer },
      prevWs,
      pendingPermissionRef.current,
    );
    pendingPermissionRef.current = nextPending;
    setChoice(nextChoice);
  }, [runnerId, agent, workspacePath, hubSessionId, visible, composer, scopeVersion]);

  const { selectedModel, supportedEfforts, effectiveEffort } = resolveRemoteChoice(choice, options, scope.model);
  const modelOptions = useMemo(() =>
    selectedModel && !findRemoteModel(options, selectedModel)
      ? [...options, { id: selectedModel, displayName: selectedModel }] : options,
  [options, selectedModel]);

  const update = useCallback((patchOrFn: Partial<RemoteChoice> | ((current: RemoteChoice) => Partial<RemoteChoice>)) => {
    const base = readRemoteChoice({ runnerId, agent, workspacePath, hubSessionId, composer });
    const pending = pendingPermissionRef.current;
    const hasPendingPermission = !hubSessionId
      && (!workspacePath || workspacePath === '.')
      && pending?.runnerId === runnerId
      && pending.agent === agent;
    const current: RemoteChoice = hasPendingPermission
      ? { ...base, permissionMode: pending.permissionMode }
      : base;
    const patch = typeof patchOrFn === 'function' ? patchOrFn(current) : patchOrFn;
    const next: RemoteChoice = { ...current, ...patch };
    setChoice((prev) => ({ ...prev, ...next }));
    if (hubSessionId) {
      rememberRemoteSession(runnerId, hubSessionId, next, patch, { composer, observeCapability: true });
      if (composer !== undefined) {
        void syncSessionChoice({ runnerId, hubSessionId, composer }, onSyncFailure);
      }
    } else if (patch.permissionMode) {
      if (workspacePath && workspacePath !== '.') {
        pendingPermissionRef.current = null;
        safeSetStorage('local', permissionStorageKey(runnerId, agent, workspacePath), patch.permissionMode);
      } else {
        pendingPermissionRef.current = { runnerId, agent, permissionMode: patch.permissionMode };
      }
    } else {
      writeLocalJson(remoteStorageKey(runnerId, agent), { model: next.model, custom: next.custom, effort: next.effort });
    }
  }, [runnerId, agent, workspacePath, hubSessionId, composer, onSyncFailure]);

  return {
    selectedModel, modelOptions, supportedEfforts, effectiveEffort, permissionMode: choice.permissionMode,
    composerSyncStatus,
    setSelectedModel: (model: string) => {
      update((current) => {
        const selected = findRemoteModel(options, model || scope.model);
        const currentResolved = resolveRemoteChoice(current, options, scope.model);
        const effort = effortForModel(
          composerKey(scopeVersion, runnerId, agent, hubSessionId ?? '', workspacePath),
          currentResolved.selectedModel || scope.model || '', currentResolved.effectiveEffort,
          model || scope.model || '', selected?.reasoningEfforts,
        );
        return { model, custom: Boolean(model && !selected), ...(effort !== current.effort ? { effort } : {}) };
      });
    },
    setPermissionMode: (permissionMode: ComposerPermission) => update({ permissionMode }),
    setEffort: (effort: string) => update({ effort }),
  };
}

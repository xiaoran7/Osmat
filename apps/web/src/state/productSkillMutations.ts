/**
 * Serialized FIFO skill mutation queue for Osmat web store (`productSkillMutations.ts`).
 * - Chains toggle/create/patch/delete mutations through a single FIFO queue with error isolation
 * - Applies optimistic toggle state with pending-override reconciliation and rollback on failure
 * - Guards both scoped `fetchProductSkills` and `fallbackSkills` writes with `skillsSyncSeqRef`
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { SkillCategory, SkillDocument } from '@osmat/protocol';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import type { ConnectionRuntimeMode } from '../types/product';
import {
  createProductSkill,
  deleteProductSkill,
  patchProductSkill,
  toggleProductSkill,
} from './productApiClient';
import { fetchProductSkills } from './productSkillsApi';

export interface SkillMutationResult {
  ok: boolean;
  skills: SkillDocument[];
  error?: string;
}

export interface CreateSkillInput {
  name: string;
  category: SkillCategory;
  summary: string;
  content: string;
  autoLoad?: boolean;
}

export interface ProductSkillMutationsApi {
  fetchSkills: (workspacePath?: string, signal?: AbortSignal) => Promise<SkillDocument[] | null>;
  toggleSkill: (id: string, enabled: boolean, workspacePath?: string) => Promise<SkillMutationResult>;
  createSkill: (input: CreateSkillInput, workspacePath?: string) => Promise<SkillMutationResult>;
  patchSkill: (id: string, patch: Partial<SkillDocument>, workspacePath?: string) => Promise<SkillMutationResult>;
  deleteSkill: (id: string, workspacePath?: string) => Promise<SkillMutationResult>;
}

export interface ProductSkillMutationsDeps {
  skillsSyncSeqRef: MutableRefObject<number>;
  setSkills: Dispatch<SetStateAction<SkillDocument[]>>;
  pushToast: (message: string) => void;
  getConnectionMode: () => ConnectionRuntimeMode;
  getSelectedWorkspacePath: () => string;
  getScopeKey?: () => string;
  api?: Partial<ProductSkillMutationsApi>;
}

export interface ProductSkillMutations {
  toggleSkill: (id: string, enabled: boolean) => Promise<void>;
  createSkill: (input: CreateSkillInput) => Promise<{ ok: boolean; error?: string }>;
  patchSkill: (id: string, patch: Partial<SkillDocument>) => Promise<{ ok: boolean; error?: string }>;
  deleteSkill: (id: string) => Promise<{ ok: boolean; error?: string }>;
  syncScope: () => void;
  reconcileSkills: (incoming: SkillDocument[]) => SkillDocument[];
}

interface PendingToggleOverride {
  enabled: boolean;
  token: number;
  baseline: { enabled: boolean; confirmed: boolean };
}

function overlayPendingToggles(
  skills: SkillDocument[],
  pendingToggles: Map<string, PendingToggleOverride>,
): SkillDocument[] {
  if (pendingToggles.size === 0) return skills;
  let changed = false;
  const next = skills.map((skill) => {
    const pending = pendingToggles.get(skill.id);
    if (!pending || skill.enabled === pending.enabled) return skill;
    changed = true;
    return { ...skill, enabled: pending.enabled };
  });
  return changed ? next : skills;
}

function toErrorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message : fallback;
}

export function createProductSkillMutations(deps: ProductSkillMutationsDeps): ProductSkillMutations {
  const { skillsSyncSeqRef, setSkills, pushToast, getConnectionMode, getSelectedWorkspacePath } = deps;
  const getScopeKey = deps.getScopeKey ?? (() => `${getConnectionMode()}\0${getSelectedWorkspacePath().trim()}`);
  const api: ProductSkillMutationsApi = {
    fetchSkills: deps.api?.fetchSkills ?? fetchProductSkills,
    toggleSkill: deps.api?.toggleSkill ?? toggleProductSkill,
    createSkill: deps.api?.createSkill ?? createProductSkill,
    patchSkill: deps.api?.patchSkill ?? patchProductSkill,
    deleteSkill: deps.api?.deleteSkill ?? deleteProductSkill,
  };

  let queue: Promise<void> = Promise.resolve();
  let currentScopeKey = getScopeKey();
  let scopeVersion = 0;
  let nextToggleToken = 0;
  const pendingToggles = new Map<string, PendingToggleOverride>();

  const syncScopeVersion = (): number => {
    const nextScopeKey = getScopeKey();
    if (nextScopeKey !== currentScopeKey) {
      currentScopeKey = nextScopeKey;
      scopeVersion += 1;
      pendingToggles.clear();
    }
    return scopeVersion;
  };

  const syncScope = (): void => {
    syncScopeVersion();
  };

  const isScopeCurrent = (capturedScope: number): boolean => syncScopeVersion() === capturedScope;

  const syncPendingBaselines = (confirmed: SkillDocument[]): void => {
    if (pendingToggles.size === 0) return;
    for (const skill of confirmed) {
      const pending = pendingToggles.get(skill.id);
      if (pending) {
        pending.baseline.enabled = skill.enabled;
        pending.baseline.confirmed = true;
      }
    }
  };

  const reconcileSkills = (incoming: SkillDocument[]): SkillDocument[] => {
    syncScopeVersion();
    return overlayPendingToggles(incoming, pendingToggles);
  };

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const resultPromise = queue.then(task);
    queue = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  };

  const commitConfirmedSkills = async (
    fallbackSkills: SkillDocument[],
    capturedScope: number,
    startSeq: number,
    onBeforeCommit?: () => void,
  ): Promise<void> => {
    if (!isScopeCurrent(capturedScope)) return;
    const ws = getSelectedWorkspacePath().trim();
    let confirmed: SkillDocument[] = fallbackSkills;
    if (getConnectionMode() === 'server-hub') {
      const fetchSeq = ++skillsSyncSeqRef.current;
      const scoped = await api.fetchSkills(ws || undefined).catch(() => null);
      if (!isScopeCurrent(capturedScope)) return;
      if (skillsSyncSeqRef.current !== fetchSeq) {
        syncPendingBaselines(fallbackSkills);
        onBeforeCommit?.();
        return;
      }
      if (scoped) confirmed = scoped;
    } else {
      if (skillsSyncSeqRef.current !== startSeq) {
        syncPendingBaselines(fallbackSkills);
        onBeforeCommit?.();
        return;
      }
      skillsSyncSeqRef.current += 1;
    }
    if (!isScopeCurrent(capturedScope)) return;
    syncPendingBaselines(confirmed);
    onBeforeCommit?.();
    setSkills(overlayPendingToggles(confirmed, pendingToggles));
  };

  const rollbackToggle = (id: string, token: number, errorMessage: string) => {
    const pending = pendingToggles.get(id);
    if (pending?.token === token) {
      pendingToggles.delete(id);
      const restored = pending.baseline.enabled;
      setSkills((prev) =>
        overlayPendingToggles(
          prev.map((item) => (item.id === id ? { ...item, enabled: restored } : item)),
          pendingToggles,
        ),
      );
    }
    pushToast(errorMessage);
  };

  const toggleSkill = (id: string, enabled: boolean): Promise<void> => {
    const capturedScope = syncScopeVersion();
    const token = ++nextToggleToken;
    const existingPending = pendingToggles.get(id);
    const baseline = existingPending?.baseline ?? { enabled: !enabled, confirmed: false };
    pendingToggles.set(id, { enabled, token, baseline });

    setSkills((prev) => {
      if (!existingPending && !baseline.confirmed) {
        const current = prev.find((item) => item.id === id);
        if (current) baseline.enabled = current.enabled;
      }
      return prev.map((item) => (item.id === id ? { ...item, enabled } : item));
    });

    return enqueue(async () => {
      if (!isScopeCurrent(capturedScope)) return;
      const startSeq = skillsSyncSeqRef.current;
      const workspacePath = getSelectedWorkspacePath().trim() || undefined;
      let res: SkillMutationResult;
      try {
        res = await api.toggleSkill(id, enabled, workspacePath);
      } catch (err) {
        if (isScopeCurrent(capturedScope)) {
          rollbackToggle(id, token, toErrorMessage(err, getActiveStoreMessages().toastSkillUpdateFailed));
        }
        return;
      }
      if (!isScopeCurrent(capturedScope)) return;
      if (res.ok) {
        await commitConfirmedSkills(res.skills, capturedScope, startSeq, () => {
          if (pendingToggles.get(id)?.token === token) pendingToggles.delete(id);
        });
        return;
      }
      rollbackToggle(id, token, res.error ?? getActiveStoreMessages().toastSkillUpdateFailed);
    });
  };

  const createSkill = (input: CreateSkillInput): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncScopeVersion();
    return enqueue(async () => {
      if (!isScopeCurrent(capturedScope)) return { ok: false };
      const startSeq = skillsSyncSeqRef.current;
      const workspacePath = getSelectedWorkspacePath().trim() || undefined;
      let res: SkillMutationResult;
      try {
        res = await api.createSkill(input, workspacePath);
      } catch (err) {
        const error = toErrorMessage(err, getActiveStoreMessages().toastSkillSecurityCheckFailed);
        if (isScopeCurrent(capturedScope)) pushToast(error);
        return { ok: false, error };
      }
      if (!isScopeCurrent(capturedScope)) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
      if (res.ok) await commitConfirmedSkills(res.skills, capturedScope, startSeq);
      const m = getActiveStoreMessages();
      pushToast(res.ok ? m.toastSkillAdded(input.name) : (res.error ?? m.toastSkillSecurityCheckFailed));
      return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    });
  };

  const patchSkill = (id: string, patch: Partial<SkillDocument>): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncScopeVersion();
    return enqueue(async () => {
      if (!isScopeCurrent(capturedScope)) return { ok: false };
      const startSeq = skillsSyncSeqRef.current;
      const workspacePath = getSelectedWorkspacePath().trim() || undefined;
      let res: SkillMutationResult;
      try {
        res = await api.patchSkill(id, patch, workspacePath);
      } catch (err) {
        const error = toErrorMessage(err, getActiveStoreMessages().toastSkillUpdateFailed);
        if (isScopeCurrent(capturedScope)) pushToast(error);
        return { ok: false, error };
      }
      if (!isScopeCurrent(capturedScope)) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
      if (res.ok) await commitConfirmedSkills(res.skills, capturedScope, startSeq);
      if (!res.ok && res.error) pushToast(res.error);
      return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    });
  };

  const deleteSkill = (id: string): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncScopeVersion();
    return enqueue(async () => {
      if (!isScopeCurrent(capturedScope)) return { ok: false };
      const startSeq = skillsSyncSeqRef.current;
      const workspacePath = getSelectedWorkspacePath().trim() || undefined;
      let res: SkillMutationResult;
      try {
        res = await api.deleteSkill(id, workspacePath);
      } catch (err) {
        const error = toErrorMessage(err, getActiveStoreMessages().toastSkillDeleteFailed);
        if (isScopeCurrent(capturedScope)) pushToast(error);
        return { ok: false, error };
      }
      if (!isScopeCurrent(capturedScope)) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
      if (res.ok) {
        await commitConfirmedSkills(res.skills, capturedScope, startSeq, () => {
          pendingToggles.delete(id);
        });
      }
      const m = getActiveStoreMessages();
      pushToast(res.ok ? m.toastSkillDeleted : (res.error ?? m.toastSkillDeleteFailed));
      return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    });
  };

  return { toggleSkill, createSkill, patchSkill, deleteSkill, syncScope, reconcileSkills };
}

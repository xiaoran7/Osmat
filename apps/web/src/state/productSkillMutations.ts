/**
 * Serialized FIFO skill mutation queue for Osmat web store (`productSkillMutations.ts`).
 * - Chains toggle/create/patch/delete mutations through a single FIFO queue with error isolation
 * - Applies optimistic toggle state with pending-override reconciliation and rollback on failure
 * - Guards both scoped `fetchProductSkills` and `fallbackSkills` writes with `skillsSyncSeqRef`
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { SkillCategory, SkillDocument } from '@osmat/protocol';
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
  toggleSkill: (id: string, enabled: boolean) => Promise<SkillMutationResult>;
  createSkill: (input: CreateSkillInput) => Promise<SkillMutationResult>;
  patchSkill: (id: string, patch: Partial<SkillDocument>) => Promise<SkillMutationResult>;
  deleteSkill: (id: string) => Promise<SkillMutationResult>;
}

export interface ProductSkillMutationsDeps {
  skillsSyncSeqRef: MutableRefObject<number>;
  setSkills: Dispatch<SetStateAction<SkillDocument[]>>;
  pushToast: (message: string) => void;
  getConnectionMode: () => ConnectionRuntimeMode;
  getSelectedWorkspacePath: () => string;
  api?: Partial<ProductSkillMutationsApi>;
}

export interface ProductSkillMutations {
  toggleSkill: (id: string, enabled: boolean) => Promise<void>;
  createSkill: (input: CreateSkillInput) => Promise<{ ok: boolean; error?: string }>;
  patchSkill: (id: string, patch: Partial<SkillDocument>) => Promise<{ ok: boolean; error?: string }>;
  deleteSkill: (id: string) => Promise<{ ok: boolean; error?: string }>;
}

interface PendingToggleOverride {
  enabled: boolean;
  token: number;
  baseline: { enabled: boolean };
}

const DEFAULT_TOGGLE_ERROR = '技能更新失败，请检查服务连接';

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
  const api: ProductSkillMutationsApi = {
    fetchSkills: deps.api?.fetchSkills ?? fetchProductSkills,
    toggleSkill: deps.api?.toggleSkill ?? toggleProductSkill,
    createSkill: deps.api?.createSkill ?? createProductSkill,
    patchSkill: deps.api?.patchSkill ?? patchProductSkill,
    deleteSkill: deps.api?.deleteSkill ?? deleteProductSkill,
  };

  let queue: Promise<void> = Promise.resolve();
  let knownSeq = skillsSyncSeqRef.current;
  let scopeVersion = 0;
  let nextToggleToken = 0;
  let lastConfirmedSkills: SkillDocument[] | null = null;
  const pendingToggles = new Map<string, PendingToggleOverride>();

  const syncExternalScope = (): number => {
    if (skillsSyncSeqRef.current !== knownSeq) {
      knownSeq = skillsSyncSeqRef.current;
      scopeVersion += 1;
      pendingToggles.clear();
      lastConfirmedSkills = null;
    }
    return scopeVersion;
  };

  const isScopeCurrent = (capturedScope: number): boolean => syncExternalScope() === capturedScope;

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
    onBeforeCommit?: () => void,
  ): Promise<void> => {
    if (!isScopeCurrent(capturedScope)) return;
    const ws = getSelectedWorkspacePath().trim();
    let confirmed: SkillDocument[] = fallbackSkills;
    if (getConnectionMode() === 'server-hub' && ws) {
      const fetchSeq = ++skillsSyncSeqRef.current;
      knownSeq = fetchSeq;
      const scoped = await api.fetchSkills(ws).catch(() => null);
      if (skillsSyncSeqRef.current !== fetchSeq) {
        syncExternalScope();
        return;
      }
      if (scoped) confirmed = scoped;
    } else {
      const commitSeq = ++skillsSyncSeqRef.current;
      knownSeq = commitSeq;
    }
    if (!isScopeCurrent(capturedScope)) return;
    lastConfirmedSkills = confirmed;
    onBeforeCommit?.();
    setSkills(overlayPendingToggles(confirmed, pendingToggles));
  };

  const rollbackToggle = (id: string, token: number, errorMessage: string) => {
    const pending = pendingToggles.get(id);
    if (pending?.token === token) {
      pendingToggles.delete(id);
      const restored = lastConfirmedSkills?.find((item) => item.id === id)?.enabled ?? pending.baseline.enabled;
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
    const capturedScope = syncExternalScope();
    const token = ++nextToggleToken;
    const existingPending = pendingToggles.get(id);
    const baseline = existingPending?.baseline ?? { enabled: !enabled };
    pendingToggles.set(id, { enabled, token, baseline });

    setSkills((prev) => {
      if (!existingPending) {
        const current = prev.find((item) => item.id === id);
        if (current) baseline.enabled = current.enabled;
      }
      return prev.map((item) => (item.id === id ? { ...item, enabled } : item));
    });

    return enqueue(async () => {
      if (!isScopeCurrent(capturedScope)) return;
      let res: SkillMutationResult;
      try {
        res = await api.toggleSkill(id, enabled);
      } catch (err) {
        if (isScopeCurrent(capturedScope)) {
          rollbackToggle(id, token, toErrorMessage(err, DEFAULT_TOGGLE_ERROR));
        }
        return;
      }
      if (!isScopeCurrent(capturedScope)) return;
      if (res.ok) {
        await commitConfirmedSkills(res.skills, capturedScope, () => {
          if (pendingToggles.get(id)?.token === token) pendingToggles.delete(id);
        });
        return;
      }
      rollbackToggle(id, token, res.error ?? DEFAULT_TOGGLE_ERROR);
    });
  };

  const createSkill = (input: CreateSkillInput): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncExternalScope();
    return enqueue(async () => {
      if (!isScopeCurrent(capturedScope)) return { ok: false };
      let res: SkillMutationResult;
      try {
        res = await api.createSkill(input);
      } catch (err) {
        const error = toErrorMessage(err, '技能内容未通过安全检查');
        if (isScopeCurrent(capturedScope)) pushToast(error);
        return { ok: false, error };
      }
      if (!isScopeCurrent(capturedScope)) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
      if (res.ok) await commitConfirmedSkills(res.skills, capturedScope);
      pushToast(res.ok ? `已添加技能 "${input.name}"` : (res.error ?? '技能内容未通过安全检查'));
      return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    });
  };

  const patchSkill = (id: string, patch: Partial<SkillDocument>): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncExternalScope();
    return enqueue(async () => {
      if (!isScopeCurrent(capturedScope)) return { ok: false };
      let res: SkillMutationResult;
      try {
        res = await api.patchSkill(id, patch);
      } catch (err) {
        const error = toErrorMessage(err, DEFAULT_TOGGLE_ERROR);
        if (isScopeCurrent(capturedScope)) pushToast(error);
        return { ok: false, error };
      }
      if (!isScopeCurrent(capturedScope)) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
      if (res.ok) await commitConfirmedSkills(res.skills, capturedScope);
      if (!res.ok && res.error) pushToast(res.error);
      return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    });
  };

  const deleteSkill = (id: string): Promise<{ ok: boolean; error?: string }> => {
    const capturedScope = syncExternalScope();
    return enqueue(async () => {
      if (!isScopeCurrent(capturedScope)) return { ok: false };
      let res: SkillMutationResult;
      try {
        res = await api.deleteSkill(id);
      } catch (err) {
        const error = toErrorMessage(err, '删除失败');
        if (isScopeCurrent(capturedScope)) pushToast(error);
        return { ok: false, error };
      }
      if (!isScopeCurrent(capturedScope)) return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
      if (res.ok) {
        await commitConfirmedSkills(res.skills, capturedScope, () => {
          pendingToggles.delete(id);
        });
      }
      pushToast(res.ok ? '已删除自定义技能' : (res.error ?? '删除失败'));
      return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
    });
  };

  return { toggleSkill, createSkill, patchSkill, deleteSkill };
}

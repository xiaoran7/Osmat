import { describe, expect, it, vi } from 'vitest';
import type { SkillDocument } from '@osmat/protocol';
import type { ConnectionRuntimeMode } from '../src/types/product';
import {
  createProductSkillMutations,
  type ProductSkillMutationsApi,
  type SkillMutationResult,
} from '../src/state/productSkillMutations';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSkill(id: string, enabled: boolean): SkillDocument {
  return {
    id,
    name: `Skill ${id}`,
    category: 'custom',
    summary: `Summary ${id}`,
    enabled,
    autoLoad: false,
    builtin: false,
    source: 'global',
    requiresTools: [],
    content: '# Body',
    scanStatus: 'clean',
    scanFindings: [],
    updatedAt: '2026-12-24T00:00:00.000Z',
  };
}

function setupHarness(opts?: {
  initialSkills?: SkillDocument[];
  connectionMode?: ConnectionRuntimeMode;
  workspacePath?: string;
  api?: Partial<ProductSkillMutationsApi>;
}) {
  let skills = opts?.initialSkills ?? [makeSkill('a', false)];
  const connectionMode: ConnectionRuntimeMode = opts?.connectionMode ?? 'android-standalone';
  const workspacePath = opts?.workspacePath ?? '';
  const skillsSyncSeqRef = { current: 1 };
  const toasts: string[] = [];

  const setSkills = vi.fn((update: SkillDocument[] | ((prev: SkillDocument[]) => SkillDocument[])) => {
    skills = typeof update === 'function' ? update(skills) : update;
  });
  const pushToast = vi.fn((msg: string) => {
    toasts.push(msg);
  });

  const mutations = createProductSkillMutations({
    skillsSyncSeqRef,
    setSkills,
    pushToast,
    getConnectionMode: () => connectionMode,
    getSelectedWorkspacePath: () => workspacePath,
    api: opts?.api,
  });

  return {
    mutations,
    skillsSyncSeqRef,
    setSkills,
    toasts,
    getSkills: () => skills,
  };
}

function makeMockBootstrap(
  connectionMode: ConnectionRuntimeMode,
  skills: SkillDocument[],
) {
  return {
    serverVersion: '2.10.9',
    connectionMode,
    connectionLabel: connectionMode === 'android-standalone' ? 'Android 独立模式' : '本地模式',
    sessionsUnavailable: false,
    sessions: [],
    memory: { daily: [], longTerm: [], rules: [], updatedAt: '' },
    skills,
    checkpoints: [],
    settings: {
      defaultExecutionPlane: 'auto',
      defaultHarnessMode: 'auto',
      defaultModelId: 'gpt-4o',
      startInstruction: '',
    },
    hostCapabilities: { platform: 'linux', workspaceRoot: '' },
    osmatHome: null,
    models: [{ id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' }],
    magpieConnected: false,
    androidStatus: null,
    agents: [],
    workspaces: [],
  };
}

describe('reconcileSkills rollback safety', () => {
  it('does not promote a stale bootstrap snapshot to confirmed state in android-standalone mode', async () => {
    const first = createDeferred<SkillMutationResult>();
    const second = createDeferred<SkillMutationResult>();
    let call = 0;

    const h = setupHarness({
      initialSkills: [makeSkill('a', false)],
      connectionMode: 'android-standalone',
      api: {
        toggleSkill: vi.fn(() => {
          call += 1;
          return call === 1 ? first.promise : second.promise;
        }),
      },
    });

    // Rapid consecutive toggles: false -> true (p1) -> false (p2)
    const p1 = h.mutations.toggleSkill('a', true);
    const p2 = h.mutations.toggleSkill('a', false);
    expect(h.getSkills()[0]?.enabled).toBe(false);

    // First toggle succeeds on server: server state is now a.enabled = true
    first.resolve({ ok: true, skills: [makeSkill('a', true)] });
    await p1;
    expect(h.getSkills()[0]?.enabled).toBe(false);

    // Stale bootstrap snapshot (captured before p1) arrives and runs through reconcileSkills
    h.setSkills(h.mutations.reconcileSkills([makeSkill('a', false)]));
    expect(h.getSkills()[0]?.enabled).toBe(false);

    // Second toggle fails: must roll back to p1's confirmed state (true), not stale bootstrap (false)
    second.resolve({ ok: false, skills: [], error: '第二次切换失败' });
    await p2;

    expect(h.getSkills()[0]?.enabled).toBe(true);
    expect(h.toasts).toEqual(['第二次切换失败']);
  });

  it('uses fresh bootstrap state as baseline once prior toggles have settled', async () => {
    let call = 0;
    const h = setupHarness({
      initialSkills: [makeSkill('a', false)],
      connectionMode: 'android-standalone',
      api: {
        toggleSkill: vi.fn(async (_id, enabled) => {
          call += 1;
          if (call === 1) return { ok: true, skills: [makeSkill('a', enabled)] };
          return { ok: false, skills: [], error: '写入失败' };
        }),
      },
    });

    // First toggle settles at a=true
    await h.mutations.toggleSkill('a', true);
    expect(h.getSkills()[0]?.enabled).toBe(true);

    // Later, a fresh bootstrap reflects external change to a=false (no pending toggles)
    h.setSkills(h.mutations.reconcileSkills([makeSkill('a', false)]));
    expect(h.getSkills()[0]?.enabled).toBe(false);

    // Next toggle fails: must roll back to fresh bootstrap state (false), not stale earlier confirmed true
    await h.mutations.toggleSkill('a', true);
    expect(h.getSkills()[0]?.enabled).toBe(false);
    expect(h.toasts).toEqual(['写入失败']);
  });
});

describe('useProductStore refreshBootstrap skill reconciliation', () => {
  it('reconciles boot.skills through reconcileSkills so in-flight toggleSkill is not overwritten', async () => {
    vi.resetModules();
    const toggleReq = createDeferred<SkillMutationResult>();
    const staleBootSkills = [makeSkill('a', false), makeSkill('b', false)];
    const stateValues: unknown[] = [];

    const mockBootstrap = makeMockBootstrap('browser-local', staleBootSkills);

    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>();
      return {
        ...actual,
        useState: (initial: unknown) => {
          const idx = stateValues.length;
          stateValues.push(typeof initial === 'function' ? (initial as () => unknown)() : initial);
          const setter = (next: unknown) => {
            stateValues[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateValues[idx]) : next;
          };
          return [stateValues[idx], setter];
        },
        useRef: (initial: unknown) => ({ current: initial }),
        useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        useMemo: <T>(fn: () => T) => fn(),
        useEffect: () => {},
      };
    });
    vi.doMock('../src/state/productApiClient', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
      return {
        ...actual,
        readCachedProductBootstrap: () => null,
        fetchProductBootstrap: vi.fn(async () => mockBootstrap),
        toggleProductSkill: vi.fn(() => toggleReq.promise),
      };
    });

    try {
      const { useProductStore } = await import('../src/state/useProductStore');
      const store = useProductStore();

      await store.refreshBootstrap();
      const skillsIdx = stateValues.findIndex(
        (v) => Array.isArray(v) && v.length === 2 && (v[0] as SkillDocument)?.id === 'a',
      );
      expect(skillsIdx).toBeGreaterThanOrEqual(0);

      const pToggle = store.toggleSkill('a', true);
      expect((stateValues[skillsIdx] as SkillDocument[]).find((s) => s.id === 'a')?.enabled).toBe(true);

      await store.refreshBootstrap();
      expect((stateValues[skillsIdx] as SkillDocument[]).find((s) => s.id === 'a')?.enabled).toBe(true);

      toggleReq.resolve({ ok: true, skills: [makeSkill('a', true), makeSkill('b', false)] });
      await pToggle;
      expect((stateValues[skillsIdx] as SkillDocument[]).find((s) => s.id === 'a')?.enabled).toBe(true);
    } finally {
      vi.doUnmock('react');
      vi.doUnmock('../src/state/productApiClient');
      vi.resetModules();
    }
  });

  it('ignores stale bootstrap skills started before a committed toggle in android-standalone mode', async () => {
    vi.resetModules();
    const firstToggle = createDeferred<SkillMutationResult>();
    const secondToggle = createDeferred<SkillMutationResult>();
    const staleBootstrapReq = createDeferred<ReturnType<typeof makeMockBootstrap>>();
    const stateValues: unknown[] = [];
    let bootCall = 0;
    let toggleCall = 0;

    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>();
      return {
        ...actual,
        useState: (initial: unknown) => {
          const idx = stateValues.length;
          stateValues.push(typeof initial === 'function' ? (initial as () => unknown)() : initial);
          const setter = (next: unknown) => {
            stateValues[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateValues[idx]) : next;
          };
          return [stateValues[idx], setter];
        },
        useRef: (initial: unknown) => ({ current: initial }),
        useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        useMemo: <T>(fn: () => T) => fn(),
        useEffect: () => {},
      };
    });
    vi.doMock('../src/state/productApiClient', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
      return {
        ...actual,
        readCachedProductBootstrap: () => null,
        fetchProductBootstrap: vi.fn(() => {
          bootCall += 1;
          if (bootCall === 1) {
            return Promise.resolve(makeMockBootstrap('android-standalone', [makeSkill('a', false)]));
          }
          return staleBootstrapReq.promise;
        }),
        toggleProductSkill: vi.fn(() => {
          toggleCall += 1;
          return toggleCall === 1 ? firstToggle.promise : secondToggle.promise;
        }),
      };
    });

    try {
      const { useProductStore } = await import('../src/state/useProductStore');
      const store = useProductStore();

      // Initial bootstrap seeds a=false in android-standalone mode
      await store.refreshBootstrap();
      const skillsIdx = stateValues.findIndex(
        (v) => Array.isArray(v) && v.length === 1 && (v[0] as SkillDocument)?.id === 'a',
      );
      expect(skillsIdx).toBeGreaterThanOrEqual(0);

      // Stale bootstrap starts before mutations
      const pStaleBoot = store.refreshBootstrap();

      // Consecutive toggles: true (succeeds) -> false (fails)
      const p1 = store.toggleSkill('a', true);
      const p2 = store.toggleSkill('a', false);

      firstToggle.resolve({ ok: true, skills: [makeSkill('a', true)] });
      await p1;

      // Stale bootstrap resolves after p1 committed
      staleBootstrapReq.resolve(makeMockBootstrap('android-standalone', [makeSkill('a', false)]));
      await pStaleBoot;

      // Second toggle fails: must roll back to true (p1's confirmed state)
      secondToggle.resolve({ ok: false, skills: [], error: 'toggle failed' });
      await p2;

      expect((stateValues[skillsIdx] as SkillDocument[]).find((s) => s.id === 'a')?.enabled).toBe(true);
    } finally {
      vi.doUnmock('react');
      vi.doUnmock('../src/state/productApiClient');
      vi.resetModules();
    }
  });

  it('ignores stale initial bootstrap skills after a committed toggle in SWR-hydrated android-standalone mode', async () => {
    vi.resetModules();
    const firstBootReq = createDeferred<ReturnType<typeof makeMockBootstrap>>();
    const stateValues: unknown[] = [];

    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>();
      return {
        ...actual,
        useState: (initial: unknown) => {
          const idx = stateValues.length;
          stateValues.push(typeof initial === 'function' ? (initial as () => unknown)() : initial);
          const setter = (next: unknown) => {
            stateValues[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateValues[idx]) : next;
          };
          return [stateValues[idx], setter];
        },
        useRef: (initial: unknown) => ({ current: initial }),
        useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        useMemo: <T>(fn: () => T) => fn(),
        useEffect: () => {},
      };
    });
    vi.doMock('../src/state/productApiClient', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
      return {
        ...actual,
        readCachedProductBootstrap: () => makeMockBootstrap('android-standalone', [makeSkill('a', false)]),
        fetchProductBootstrap: vi.fn(() => firstBootReq.promise),
        toggleProductSkill: vi.fn(async (_id: string, enabled: boolean) => ({
          ok: true,
          skills: [makeSkill('a', enabled)],
        })),
      };
    });

    try {
      const { useProductStore } = await import('../src/state/useProductStore');
      const store = useProductStore();

      // First bootstrap starts while already in SWR-hydrated android-standalone mode
      const pFirstBoot = store.refreshBootstrap();

      // User toggles a -> true and it commits before the slow model-probe bootstrap finishes
      await store.toggleSkill('a', true);
      const skillsIdx = stateValues.findIndex(
        (v) => Array.isArray(v) && v.length === 1 && (v[0] as SkillDocument)?.id === 'a',
      );
      expect(skillsIdx).toBeGreaterThanOrEqual(0);
      expect((stateValues[skillsIdx] as SkillDocument[]).find((s) => s.id === 'a')?.enabled).toBe(true);

      // Stale first bootstrap arrives with pre-toggle a=false: must NOT overwrite committed a=true
      firstBootReq.resolve(makeMockBootstrap('android-standalone', [makeSkill('a', false)]));
      await pFirstBoot;

      expect((stateValues[skillsIdx] as SkillDocument[]).find((s) => s.id === 'a')?.enabled).toBe(true);
    } finally {
      vi.doUnmock('react');
      vi.doUnmock('../src/state/productApiClient');
      vi.resetModules();
    }
  });
});

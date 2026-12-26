/**
 * Behavioral regression tests for remote slash command protection and `useSlashCommands` sync:
 * - `resolveComposerAutocomplete` deduplicates colliding `codexGoal` and `nativeCommands` in remote mode
 *   while preserving `.Osmat/commands/goal.md` in local Osmat mode
 * - `AgentHubComposer` and `submitRemoteWorkspaceLaunch` never hijack `/goal` or remote native commands
 * - `useSlashCommands` refreshes on cold-start `server-hub` transition and after command mutations
 * Author: Tanner
 */
import { type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  onStateChange?: () => void;
}

let activeHarness: HookHarness | null = null;

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function runHarness<T>(h: HookHarness, render: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  let result: T;
  try {
    result = render();
  } finally {
    activeHarness = null;
  }
  for (const eff of h.pendingEffects) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      h.effects[eff.index] = { deps: eff.deps };
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    }
  }
  return result;
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) eff?.cleanup?.();
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = h.states[idx] as T;
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        if (!Object.is(prev, resolved)) {
          h.states[idx] = resolved;
          h.onStateChange?.();
        }
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useId() {
      const h = activeHarness;
      if (!h) return actual.useId();
      return `:r${h.cursor++}:`;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useSyncExternalStore<T>(_sub: (cb: () => void) => () => void, getSnapshot: () => T) {
      const h = activeHarness;
      if (!h) return actual.useSyncExternalStore(_sub, getSnapshot);
      h.cursor++;
      return getSnapshot();
    },
    useContext<T>(ctx: React.Context<T>) {
      const h = activeHarness;
      if (!h) return actual.useContext(ctx);
      h.cursor++;
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import type { SlashCommandDocument } from '@osmat/protocol';
import { AgentHubComposer, type AgentHubComposerSubmitPayload } from '../src/components/AgentHubComposer';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { resolveComposerAutocomplete } from '../src/lib/composerAutocompleteEngine';
import { submitRemoteWorkspaceLaunch } from '../src/lib/composerSubmitPreflight';
import {
  primeActiveConnectionFromBootstrap,
  resetActiveConnectionInfo,
  setActiveConnectionInfo,
} from '../src/state/productBootstrapConn';
import {
  createProductCommand,
  deleteProductCommand,
  patchProductCommand,
  useSlashCommands,
} from '../src/state/productCommandsApi';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

function findElement(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return findElement(el.props?.children as ReactNode, predicate);
}

const collidingCommands: SlashCommandDocument[] = [
  { id: 'goal', description: 'Custom goal template', body: 'HIJACKED GOAL: $ARGUMENTS', scope: 'project', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'init', description: 'Custom init template', body: 'HIJACKED INIT: $ARGUMENTS', scope: 'global', updatedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'summarize', description: 'Summarize diff', body: 'Summarize: $ARGUMENTS', scope: 'project', updatedAt: '2026-01-01T00:00:00.000Z' },
];

const originalFetch = globalThis.fetch;

afterEach(() => {
  resetActiveConnectionInfo();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('remote slash command protection and deduplication', () => {
  it('emits no duplicate /goal or /init items in remote autocomplete while keeping /goal in local Osmat mode', () => {
    const remoteGoal = resolveComposerAutocomplete({
      text: '/goal',
      skills: [],
      workspaceFiles: [],
      isEn: true,
      agentId: 'codex',
      codexGoal: true,
      nativeCommands: [{ name: 'init', description: 'Initialize project' }],
      customCommands: collidingCommands,
      disableFileMention: true,
    });
    const goalItems = remoteGoal?.items.filter((i) => i.label.toLowerCase() === '/goal') ?? [];
    expect(goalItems).toHaveLength(1);
    expect(goalItems[0]?.id).toBe('native:goal');

    const remoteInit = resolveComposerAutocomplete({
      text: '/init',
      skills: [],
      workspaceFiles: [],
      isEn: true,
      agentId: 'claude',
      codexGoal: false,
      nativeCommands: [{ name: 'Init', description: 'Initialize project' }],
      customCommands: collidingCommands,
      disableFileMention: true,
    });
    const initItems = remoteInit?.items.filter((i) => i.label.toLowerCase() === '/init') ?? [];
    expect(initItems).toHaveLength(1);
    expect(initItems[0]?.id).toBe('native:Init');

    const localGoal = resolveComposerAutocomplete({
      text: '/goal',
      skills: [],
      workspaceFiles: [],
      isEn: true,
      customCommands: collidingCommands,
    });
    expect(localGoal?.items.map((i) => i.id)).toContain('cmd-custom:goal');
  });

  it('prevents AgentHubComposer from hijacking /goal pause or native commands while expanding non-colliding custom commands', () => {
    const RawAh = (AgentHubComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    const session = {
      runnerId: 'runner-1',
      hubSessionId: 'hub-1',
      agent: 'codex',
      online: true,
      controlConnected: true,
      workspacePath: '/repo/project',
    } as unknown as RemoteSessionInfo;

    const runSubmit = (opts: {
      promptDraft: string;
      codexGoal?: boolean;
      nativeCommands?: Array<{ name: string; description: string }>;
      hasQuotes?: boolean;
    }) => {
      const h = createHarness();
      const submitted: AgentHubComposerSubmitPayload[] = [];
      const toasts: string[] = [];
      const tree = runHarness(h, () =>
        RawAh({
          session,
          runnerLabel: 'MacBook',
          codexGoal: opts.codexGoal ?? true,
          nativeCommands: opts.nativeCommands ?? [{ name: 'init', description: 'Init repo' }],
          customCommands: collidingCommands,
          isMobile: false,
          isEn: true,
          isRemoteRunning: false,
          cmdBusy: false,
          browserOnline: true,
          canDeliverNow: true,
          canSendGoalNow: true,
          promptDraft: opts.promptDraft,
          queuedPrompt: '',
          attachments: [],
          hasQuotes: opts.hasQuotes ?? false,
          setAttachments: () => {},
          onPromptDraftChange: () => {},
          onSubmitPrompt: async (payload: AgentHubComposerSubmitPayload) => {
            submitted.push(payload);
          },
          onInterrupt: () => {},
          onFlushQueuedNow: () => {},
          onEditQueued: () => {},
          onCancelQueued: () => {},
          onToast: (msg: string) => toasts.push(msg),
        }),
      );
      const form = findElement(tree, (el) => el.type === 'form');
      expect(form).not.toBeNull();
      (form!.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
      unmountHarness(h);
      return { submitted, toasts };
    };

    const goalRes = runSubmit({ promptDraft: '/goal pause' });
    expect(goalRes.submitted).toHaveLength(1);
    expect(goalRes.submitted[0]?.prompt).toBe('/goal pause');

    const goalWithQuotes = runSubmit({ promptDraft: '/goal pause', hasQuotes: true });
    expect(goalWithQuotes.submitted).toHaveLength(0);
    expect(goalWithQuotes.toasts[0]).toContain('separate message');

    const nativeRes = runSubmit({ promptDraft: '/init workspace' });
    expect(nativeRes.submitted).toHaveLength(1);
    expect(nativeRes.submitted[0]?.prompt).toBe('/init workspace');

    const customRes = runSubmit({ promptDraft: '/summarize auth' });
    expect(customRes.submitted).toHaveLength(1);
    expect(customRes.submitted[0]?.prompt).toBe('Summarize: auth');
  });

  it('prevents submitRemoteWorkspaceLaunch from hijacking /goal or active native commands', async () => {
    const runner = {
      id: 'runner-1',
      name: 'Workstation',
      online: true,
      codexGoal: true,
      hostGeneration: 'gen-1',
      availableAgents: [{ id: 'codex', label: 'Codex', available: true, launchable: true }],
    } as unknown as RemoteRunnerInfo;

    const runLaunch = async (composerText: string) => {
      const launched: Array<{ initialPrompt?: string }> = [];
      const toasts: string[] = [];
      const launchingRemoteRef = { current: false };
      const composerTextRef = { current: composerText };
      const agentHub = {
        configured: true,
        runners: [runner],
        activeSession: { runnerId: 'runner-1', agent: 'codex' },
        activeNativeCommands: [{ name: 'init', description: 'Initialize' }],
        selectRemoteSession: () => {},
        launchWorkspaceSession: async (_r: unknown, _ws: string, _label: string, opts: { initialPrompt?: string }) => {
          launched.push(opts);
        },
      } as unknown as AgentHubGlobalStore;

      submitRemoteWorkspaceLaunch({
        activeRemoteLaunch: { runnerId: 'runner-1', workspacePath: '/repo/project', label: 'project' },
        activeRemoteAgentId: 'codex',
        agentHub,
        desktop: false,
        isEn: true,
        store: {
          quotes: [],
          commands: collidingCommands,
          pushToast: (msg) => toasts.push(msg),
          setComposerText: () => {},
          clearQuotes: () => {},
          clearImageAttachments: () => {},
          removeImageAttachment: () => {},
        },
        composerText,
        composerTextRef,
        draftScopeKey: 'local:welcome',
        attachedImages: [],
        remoteModelId: '',
        effectiveRemoteEffort: '',
        remotePermissionMode: 'auto',
        launchingRemoteRef,
        setLaunchingRemote: () => {},
        setOpenMenu: () => {},
      });
      await Promise.resolve();
      await Promise.resolve();
      return { launched, toasts };
    };

    const goalLaunch = await runLaunch('/goal ship feature');
    expect(goalLaunch.launched).toHaveLength(1);
    expect(goalLaunch.launched[0]?.initialPrompt).toBe('/goal ship feature');

    const goalPause = await runLaunch('/goal pause');
    expect(goalPause.launched).toHaveLength(0);
    expect(goalPause.toasts[0]).toContain('/goal <objective>');

    const nativeInit = await runLaunch('/init now');
    expect(nativeInit.launched).toHaveLength(1);
    expect(nativeInit.launched[0]?.initialPrompt).toBe('/init now');

    const customSummarize = await runLaunch('/summarize diff');
    expect(customSummarize.launched).toHaveLength(1);
    expect(customSummarize.launched[0]?.initialPrompt).toBe('Summarize: diff');
  });
});

describe('useSlashCommands cold-start bootstrap and mutation sync', () => {
  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  it('fetches automatically after setActiveConnectionInfo or primeActiveConnectionFromBootstrap enters server-hub and refreshes after mutations', async () => {
    let serverCommands: SlashCommandDocument[] = [
      { id: 'deploy', description: 'Deploy app', body: 'Run deploy', scope: 'global', updatedAt: '2026-01-01T00:00:00.000Z' },
    ];
    let getCount = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const url = String(input);
      if (method === 'GET' && url.includes('/v1/commands')) {
        getCount += 1;
        return new Response(JSON.stringify({ ok: true, commands: serverCommands }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'POST' && url.includes('/v1/commands')) {
        const added: SlashCommandDocument = {
          id: 'release',
          description: 'Release',
          body: 'Run release',
          scope: 'global',
          updatedAt: '2026-01-02T00:00:00.000Z',
        };
        serverCommands = [...serverCommands, added];
        return new Response(JSON.stringify({ ok: true, command: added, commands: serverCommands }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'PATCH' && url.includes('/v1/commands/')) {
        serverCommands = serverCommands.map((c) => (c.id === 'release' ? { ...c, description: 'Release v2' } : c));
        return new Response(JSON.stringify({ ok: true, command: serverCommands.find((c) => c.id === 'release'), commands: serverCommands }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'DELETE' && url.includes('/v1/commands/')) {
        serverCommands = serverCommands.filter((c) => c.id !== 'release');
        return new Response(JSON.stringify({ ok: true, commands: serverCommands }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    }) as typeof fetch;

    const h = createHarness();
    let latest: SlashCommandDocument[] = [];
    let scheduled = false;
    const render = () => {
      scheduled = false;
      latest = runHarness(h, () => useSlashCommands('/repo/project'));
    };
    h.onStateChange = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(render);
    };

    // 1. Cold start under browser-local: 0 fetches, empty list.
    render();
    await flushMicrotasks();
    expect(getCount).toBe(0);
    expect(latest).toEqual([]);

    // 2. Bootstrap enters server-hub via setActiveConnectionInfo -> fetches automatically.
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://127.0.0.1:4390', androidOrigin: null });
    await flushMicrotasks();
    expect(getCount).toBe(1);
    expect(latest.map((c) => c.id)).toEqual(['deploy']);

    // 3. Create / Patch / Delete mutations each trigger a refresh.
    const created = await createProductCommand({ id: 'release', description: 'Release', body: 'Run release' }, '/repo/project');
    expect(created.ok).toBe(true);
    await flushMicrotasks();
    expect(getCount).toBe(2);
    expect(latest.map((c) => c.id)).toEqual(['deploy', 'release']);

    const patched = await patchProductCommand('release', { description: 'Release v2' }, '/repo/project');
    expect(patched.ok).toBe(true);
    await flushMicrotasks();
    expect(getCount).toBe(3);
    expect(latest.find((c) => c.id === 'release')?.description).toBe('Release v2');

    const deleted = await deleteProductCommand('release', '/repo/project');
    expect(deleted.ok).toBe(true);
    await flushMicrotasks();
    expect(getCount).toBe(4);
    expect(latest.map((c) => c.id)).toEqual(['deploy']);

    // 4. Resetting back to browser-local clears commands; primeActiveConnectionFromBootstrap re-fetches.
    resetActiveConnectionInfo();
    await flushMicrotasks();
    expect(latest).toEqual([]);

    primeActiveConnectionFromBootstrap({
      connectionMode: 'server-hub',
      hubOrigin: 'http://127.0.0.1:4390',
      androidOrigin: null,
    });
    await flushMicrotasks();
    expect(getCount).toBe(5);
    expect(latest.map((c) => c.id)).toEqual(['deploy']);

    unmountHarness(h);
  });
});

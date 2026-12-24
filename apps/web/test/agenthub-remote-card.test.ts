/**
 * Behavioral Regression Suite for AgentHubRemoteCard (`agenthub-remote-card.test.ts`).
 * Verifies duplicate runner-name disambiguation across quick-launch buttons, session rows,
 * recovery candidates, and folder modal labels, plus non-destructive error banner with inline retry.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  stateIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      return harnessBox.current ? fn() : actual.useMemo(fn, deps);
    },
  };
});

import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { AgentHubRemoteCard, buildRunnerDisplayLabelMap } from '../src/components/AgentHubRemoteCard';
import { AgentHubRemoteFolderModal } from '../src/components/AgentHubRemoteFolderModal';
import { SegmentedControl } from '../src/components/Primitives';

afterEach(() => {
  harnessBox.current = null;
});

function createStubStore(): OsmatProductStore {
  return {
    settings: { agentHubBaseUrl: 'https://hub.example.test' },
    setRightSidebarOpen: vi.fn(),
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> & { id: string }): RemoteRunnerInfo {
  return {
    id: overrides.id,
    deviceName: overrides.deviceName ?? overrides.id,
    online: overrides.online ?? true,
    platform: overrides.platform ?? 'win32',
    agents: overrides.agents ?? ['codex'],
    workspaces: overrides.workspaces ?? [],
    candidates: overrides.candidates ?? [],
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> & { runnerId: string; hubSessionId: string }): RemoteSessionInfo {
  return {
    runnerId: overrides.runnerId,
    hubSessionId: overrides.hubSessionId,
    title: overrides.title ?? '构建验证',
    agent: overrides.agent ?? 'codex',
    workspacePath: overrides.workspacePath ?? '/workspace/osmat',
    executionState: overrides.executionState ?? 'idle',
    controlConnected: overrides.controlConnected ?? true,
    online: overrides.online ?? true,
    hostGeneration: overrides.hostGeneration ?? 'gen-1',
    currentTurnId: overrides.currentTurnId ?? null,
    providerSessionId: overrides.providerSessionId ?? 'prov-1',
    model: overrides.model ?? 'gpt-5.4',
    totalTokens: overrides.totalTokens ?? 4200,
    lastEventAtMs: overrides.lastEventAtMs ?? 1_700_000_000_000,
  };
}

function renderCard(
  harness: HookHarness,
  props: { store: OsmatProductStore; agentHub?: AgentHubGlobalStore },
): ReactElement {
  harnessBox.current = harness;
  harness.stateIdx = 0;
  return AgentHubRemoteCard(props) as ReactElement;
}

function walkElements(node: ReactNode, visitor: (el: ReactElement<Record<string, unknown>>) => void): void {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return;
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visitor);
    return;
  }
  if (!isValidElement(node)) return;
  const el = node as ReactElement<Record<string, unknown>>;
  visitor(el);
  walkElements(el.props.children as ReactNode, visitor);
}

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement(node)) return extractText((node.props as Record<string, unknown>).children as ReactNode);
  return '';
}

function switchToSessionsTab(harness: HookHarness, props: { store: OsmatProductStore; agentHub?: AgentHubGlobalStore }): ReactElement {
  const initialTree = renderCard(harness, props);
  let onChange: ((tab: string) => void) | null = null;
  walkElements(initialTree, (el) => {
    if (el.type === SegmentedControl && typeof el.props.onChange === 'function') {
      onChange = el.props.onChange as (tab: string) => void;
    }
  });
  expect(onChange).not.toBeNull();
  onChange!('sessions');
  return renderCard(harness, props);
}

describe('AgentHubRemoteCard runner disambiguation & error session retention', () => {
  it('disambiguates duplicate deviceName across launch buttons, session rows, recovery candidates, and folder modal while keeping unique names clean', () => {
    const runnerA = makeRunner({
      id: 'dev_111111aaaa01',
      deviceName: 'Studio-PC',
      candidates: [{
        provider: 'codex',
        providerSessionId: 'cand-a',
        title: '修复前端构建',
        workspacePath: '/work/a',
        totalTokens: 1500,
      }],
    });
    const runnerB = makeRunner({
      id: 'dev_222222bbbb02',
      deviceName: ' studio-pc ',
      candidates: [{
        provider: 'claude',
        providerSessionId: 'cand-b',
        title: '检查服务端日志',
        workspacePath: '/work/b',
        totalTokens: 2800,
      }],
    });
    const uniqueRunner = makeRunner({
      id: 'dev_68f670f32263c1ca7dfcef21ca50793a',
      deviceName: 'Unique-Mac',
    });

    const sessions: RemoteSessionInfo[] = [
      makeSession({ runnerId: runnerA.id, hubSessionId: 's-a', title: '任务 A' }),
      makeSession({ runnerId: runnerB.id, hubSessionId: 's-b', title: '任务 B' }),
      makeSession({ runnerId: uniqueRunner.id, hubSessionId: 's-u', title: '任务 U' }),
    ];

    const hub = {
      configured: true,
      loading: false,
      error: '',
      runners: [runnerA, runnerB, uniqueRunner],
      onlineRunners: [runnerA, runnerB, uniqueRunner],
      sessions,
      activeTarget: null,
      launchingKey: null,
      pendingCountForSession: () => 0,
      refreshSnapshot: vi.fn(async () => {}),
      selectRemoteSession: vi.fn(),
      resumeCandidate: vi.fn(async () => null),
      launchWorkspaceSession: vi.fn(async () => null),
    } as unknown as AgentHubGlobalStore;

    const props = { store: createStubStore(), agentHub: hub };
    const harness: HookHarness = { states: [], stateIdx: 0 };
    const tree = switchToSessionsTab(harness, props);
    const fullText = extractText(tree);

    // Quick-launch buttons show disambiguated suffixes for duplicates and clean name for unique runner
    expect(fullText).toContain('Studio-PC (aaaa01) · 选目录新建');
    expect(fullText).toContain('studio-pc (bbbb02) · 选目录新建');
    expect(fullText).toContain('Unique-Mac · 选目录新建');
    expect(fullText).not.toContain('dev_68f670f32263c1ca7dfcef21ca50793a');

    // Session rows show disambiguated labels
    expect(fullText).toContain('Studio-PC (aaaa01) · codex · 点击在主舞台全屏打开');
    expect(fullText).toContain('studio-pc (bbbb02) · codex · 点击在主舞台全屏打开');
    expect(fullText).toContain('Unique-Mac · codex · 点击在主舞台全屏打开');

    // Recovery candidates show disambiguated labels
    expect(fullText).toContain('Studio-PC (aaaa01) · codex');
    expect(fullText).toContain('studio-pc (bbbb02) · claude');

    // Clicking the second duplicate quick-launch button passes disambiguated runnerLabel to AgentHubRemoteFolderModal
    let secondLaunchBtn: ReactElement<Record<string, unknown>> | null = null;
    walkElements(tree, (el) => {
      if (el.type === 'button' && extractText(el).includes('studio-pc (bbbb02) · 选目录新建')) {
        secondLaunchBtn = el;
      }
    });
    expect(secondLaunchBtn).not.toBeNull();
    (secondLaunchBtn!.props.onClick as () => void)();

    const treeWithModal = renderCard(harness, props);
    let modalEl: ReactElement<Record<string, unknown>> | null = null;
    walkElements(treeWithModal, (el) => {
      if (el.type === AgentHubRemoteFolderModal) modalEl = el;
    });
    expect(modalEl).not.toBeNull();
    expect(modalEl!.props.open).toBe(true);
    expect(modalEl!.props.runnerId).toBe(runnerB.id);
    expect(modalEl!.props.runnerLabel).toBe('studio-pc (bbbb02)');
  });

  it('falls back to full runner ID when duplicate-named runners share the same trailing 6 characters', () => {
    const map = buildRunnerDisplayLabelMap([
      { id: 'dev_alpha_123456', deviceName: 'Studio-PC' },
      { id: 'dev_beta_123456', deviceName: 'Studio-PC' },
      { id: 'dev_gamma_999999', deviceName: 'Studio-PC' },
      { id: 'dev_unique_abcdef', deviceName: 'Solo-Box' },
    ]);

    expect(map.get('dev_alpha_123456')).toBe('Studio-PC (dev_alpha_123456)');
    expect(map.get('dev_beta_123456')).toBe('Studio-PC (dev_beta_123456)');
    expect(map.get('dev_gamma_999999')).toBe('Studio-PC (999999)');
    expect(map.get('dev_unique_abcdef')).toBe('Solo-Box');
  });

  it('retains cached sessions, online runners, and recovery candidates below an alert banner with inline Retry', () => {
    const runner = makeRunner({
      id: 'dev_cached_112233',
      deviceName: 'Office-PC',
      candidates: [{
        provider: 'codex',
        providerSessionId: 'cand-cached',
        title: '历史候选任务',
        workspacePath: '/work/cached',
      }],
    });
    const session = makeSession({
      runnerId: runner.id,
      hubSessionId: 'hub-cached-1',
      title: '缓存中的活跃会话',
    });
    const refreshSnapshot = vi.fn(async () => {});
    const baseHub = {
      configured: true,
      loading: false,
      error: '502 Bad Gateway',
      runners: [runner],
      onlineRunners: [runner],
      sessions: [session],
      activeTarget: null,
      launchingKey: null,
      pendingCountForSession: () => 0,
      refreshSnapshot,
      selectRemoteSession: vi.fn(),
      resumeCandidate: vi.fn(async () => null),
      launchWorkspaceSession: vi.fn(async () => null),
    } as unknown as AgentHubGlobalStore;

    const store = createStubStore();
    const harness: HookHarness = { states: [], stateIdx: 0 };
    const tree = switchToSessionsTab(harness, { store, agentHub: baseHub });
    const fullText = extractText(tree);

    // Cached online runner, session, and recovery candidate remain visible despite error
    expect(fullText).toContain('无法拉取远端会话');
    expect(fullText).toContain('Office-PC · 选目录新建');
    expect(fullText).toContain('缓存中的活跃会话');
    expect(fullText).toContain('历史候选任务');

    // Alert banner contains an enabled inline Retry button that calls refreshSnapshot
    let alertEl: ReactElement<Record<string, unknown>> | null = null;
    walkElements(tree, (el) => {
      if (el.props.role === 'alert') alertEl = el;
    });
    expect(alertEl).not.toBeNull();

    let retryBtn: ReactElement<Record<string, unknown>> | null = null;
    walkElements(alertEl!, (el) => {
      if (el.type === 'button') retryBtn = el;
    });
    expect(retryBtn).not.toBeNull();
    expect(retryBtn!.props.disabled).toBe(false);
    expect(extractText(retryBtn!)).toContain('重试');

    (retryBtn!.props.onClick as () => void)();
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);

    // While loading is true, inline Retry button disables and shows loading label
    const loadingTree = renderCard(harness, {
      store,
      agentHub: { ...baseHub, loading: true } as unknown as AgentHubGlobalStore,
    });
    let loadingRetryBtn: ReactElement<Record<string, unknown>> | null = null;
    walkElements(loadingTree, (el) => {
      if (el.props.role === 'alert') {
        walkElements(el, (child) => {
          if (child.type === 'button') loadingRetryBtn = child;
        });
      }
    });
    expect(loadingRetryBtn).not.toBeNull();
    expect(loadingRetryBtn!.props.disabled).toBe(true);
    expect(extractText(loadingRetryBtn!)).toContain('重试中…');
  });

  it('omits contradictory connected empty-state copy when errorMsg is active and sessions is empty, and omits inline Retry when agentHub is undefined', () => {
    const store = createStubStore();
    const errorEmptyHub = {
      configured: true,
      loading: false,
      error: 'Network timeout',
      runners: [],
      onlineRunners: [],
      sessions: [],
      activeTarget: null,
      launchingKey: null,
      pendingCountForSession: () => 0,
      refreshSnapshot: vi.fn(async () => {}),
      selectRemoteSession: vi.fn(),
    } as unknown as AgentHubGlobalStore;

    const harness1: HookHarness = { states: [], stateIdx: 0 };
    const errorTree = switchToSessionsTab(harness1, { store, agentHub: errorEmptyHub });
    const errorText = extractText(errorTree);
    expect(errorText).toContain('无法拉取远端会话');
    expect(errorText).not.toContain('已连接 AgentHub');
    expect(errorText).not.toContain('当前暂无远端活跃会话');

    // When agentHub is undefined, no dead Retry button is rendered
    const harness2: HookHarness = { states: [], stateIdx: 0 };
    const noHubTree = switchToSessionsTab(harness2, { store, agentHub: undefined });
    const buttons: ReactElement<Record<string, unknown>>[] = [];
    walkElements(noHubTree, (el) => {
      if (el.type === 'button') buttons.push(el);
    });
    expect(buttons.some((b) => extractText(b).includes('重试'))).toBe(false);
  });
});

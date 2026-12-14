/**
 * Regression suite for AgentHub remote model parsing, catalog preservation,
 * welcome-composer AgentHub model/effort/permission controls, and active-session model picker.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { COMPOSER_PERMISSIONS } from '../src/lib/composerPermissions';
import { ComposerEffortOptions } from '../src/components/ComposerEffortOptions';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { I18nProvider } from '../src/i18n/messages';
import {
  formatRemoteErrorCode,
  parseRunnerHelloData,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteFold';
import {
  buildTakeControlCommand,
  resolveCandidateConnectPlan,
  resolveWireWorkspaceId,
} from '../src/lib/agenthubSessionTree';
import {
  formatRemoteModelTriggerLabel,
  resolveRemoteAgentModelOptions,
  resolveRunnerRemoteAgents,
} from '../src/lib/agenthubWorkspaceFormat';
import { mergeHelloRunners, mergeSlimRunnersWithoutFlash, type AgentHubGlobalStore } from '../src/state/agentHubDiff';
import type { OsmatProductStore } from '../src/types/product';

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'dev_demo-pc',
    online: true,
    hostGeneration: 'gen-1',
    deviceName: 'demo-pc',
    workspaces: ['ws-demospace-12345678'],
    workspaceLabels: { 'ws-demospace-12345678': 'D:/DemoSpace' },
    remoteFsSupported: true,
    connectInitialPrompt: true,
    availableAgents: [
      { id: 'claude_code', label: 'Claude Code', kind: 'native', available: true, launchable: true },
      { id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true },
      { id: 'antigravity', label: 'Antigravity', kind: 'native', available: true, launchable: true },
      { id: 'osmat', label: 'Osmat', kind: 'plugin', available: true, launchable: true },
    ],
    models: {
      agents: {
        codex: [
          { id: 'gpt-5.4', displayName: 'GPT-5.4' },
          { id: 'o3', displayName: 'o3' },
        ],
        claude_code: [
          { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' },
          { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' },
        ],
      },
      data: [{ id: 'gpt-5.4', displayName: 'GPT-5.4' }],
    },
    candidates: [
      {
        providerSessionId: 'ag_sess_1',
        workspacePath: 'ws-demospace-12345678',
        title: 'Antigravity Task',
        provider: 'antigravity',
        model: 'gemini-4-pro',
        executionState: 'running',
      },
    ],
    hasFullDiscovery: true,
    ...overrides,
  };
}

describe('Osmat v2.7.1 — Remote Agent Models & Composer Parity', () => {
  it('parses hello.models and preserves catalog across slim & hello merges', () => {
    const parsed = parseRunnerHelloData({
      host_generation: 'gen-2',
      device_name: 'demo-pc',
      workspaces: ['ws-a-12345678'],
      workspace_labels: { 'ws-a-12345678': 'D:/Project' },
      models: {
        agents: {
          codex: [
            { id: 'gpt-5.4', display_name: 'GPT-5.4' },
            { id: 'GPT-5.4', display_name: 'Duplicate' },
            { id: '<synthetic>', display_name: 'Ignored' },
          ],
          claude_code: [{ id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' }],
        },
        data: [{ id: 'gpt-5.4', display_name: 'GPT-5.4' }],
      },
      discovery: { candidates: [] },
    });

    expect(parsed.models?.agents?.codex).toEqual([{ id: 'gpt-5.4', displayName: 'GPT-5.4' }]);
    expect(parsed.models?.agents?.claude_code).toEqual([{ id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6' }]);

    const fullRunner = makeRunner();
    const slimIncoming: RemoteRunnerInfo = {
      id: fullRunner.id,
      online: true,
      hostGeneration: fullRunner.hostGeneration,
      workspaces: [],
      workspaceLabels: {},
      remoteFsSupported: true,
      candidates: [],
      hasFullDiscovery: false,
    };
    const mergedSlim = mergeSlimRunnersWithoutFlash([fullRunner], [slimIncoming]);
    expect(mergedSlim[0]?.models?.agents?.codex).toHaveLength(2);

    const updatedRunner = makeRunner({
      models: { agents: { codex: [{ id: 'gpt-5.4-pro', displayName: 'GPT-5.4 Pro' }] } },
    });
    const mergedHello = mergeHelloRunners([fullRunner], new Map([[updatedRunner.id, updatedRunner]]));
    expect(mergedHello[0]?.models?.agents?.codex?.[0]?.id).toBe('gpt-5.4-pro');
  });

  it('resolves per-agent models with fallback to candidate & Osmat discovered catalogs', () => {
    const runner = makeRunner();

    const codexOpts = resolveRemoteAgentModelOptions(runner, 'codex');
    expect(codexOpts.map((o) => o.id)).toEqual(['', 'gpt-5.4', 'o3']);

    const claudeOpts = resolveRemoteAgentModelOptions(runner, 'claude');
    expect(claudeOpts.map((o) => o.id)).toEqual(['', 'claude-opus-4-6', 'claude-sonnet-4-6']);

    const agOpts = resolveRemoteAgentModelOptions(runner, 'antigravity');
    expect(agOpts.map((o) => o.id)).toEqual(['', 'gemini-4-pro']);

    const osmatOpts = resolveRemoteAgentModelOptions(runner, 'osmat', {
      fallbackOsmatModels: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6' }],
    });
    expect(osmatOpts.map((o) => o.id)).toEqual(['', 'anthropic/claude-opus-4-6']);
    expect(formatRemoteModelTriggerLabel('gpt-5.4', codexOpts)).toBe('GPT-5.4');
    expect(formatRemoteModelTriggerLabel('', codexOpts, 'o3')).toBe('o3');
    const efforts = renderToStaticMarkup(createElement(ComposerEffortOptions, { value: '', isEn: false, onSelect: () => {} }));
    expect(efforts.match(/role="radio"/g)).toHaveLength(5);
    expect(COMPOSER_PERMISSIONS.map((option) => option.id)).toEqual(['auto', 'bypassPermissions']);
  });

  it('renders model, effort, and permission pickers alongside AgentHub agent selector on welcome composer', () => {
    const runner = makeRunner();
    const mockStore = {
      activeSession: null,
      sessions: [],
      models: [{ id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic' }],
      agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
      workspaces: [],
      selectedModelId: 'anthropic/claude-opus-4-6',
      selectedAgentId: 'osmat',
      selectedWorkspacePath: '',
      strengthProfile: 'auto',
      harnessMode: 'auto',
      effortLevel: 'medium',
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'win32', workspaceRoot: 'D:/DemoSpace' },
      isRunning: false,
      runningSessionId: '',
      quotes: [],
      imageAttachments: [],
      queuedPrompt: '',
      queuedPrompts: [],
      pendingApproval: null,
      skills: [],
      settings: { defaultModelId: 'anthropic/claude-opus-4-6' },
      setComposerText: () => {},
      clearQuotes: () => {},
      pushToast: () => {},
      sendPrompt: async () => {},
    } as unknown as OsmatProductStore;

    const mockAgentHub = {
      configured: true,
      loading: false,
      error: '',
      streamState: 'connected',
      browserOnline: true,
      gatewayPhase: 'connected',
      controlPhase: 'readonly',
      lastSyncedAt: Date.now(),
      fromCache: false,
      runners: [runner],
      onlineRunners: [runner],
      sessions: [],
      activeTarget: null,
      activeSession: null,
      activeRunner: null,
      activeItems: [],
      activePlanSteps: [],
      activePendingApprovals: [],
      activePendingQuestions: [],
      loadingHistory: false,
      hasPendingOptimisticPrompt: false,
      launchingKey: null,
      cmdBusy: false,
      resolvingIds: new Set<string>(),
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      refreshSnapshot: async () => {},
      refreshActiveHistory: async () => {},
      selectRemoteSession: () => {},
      clearRemoteTarget: () => {},
      launchWorkspaceSession: async () => 'hub_1',
      resumeCandidate: async () => null,
      sendSessionCommand: async () => true,
      sendOptimisticPrompt: async () => true,
      retryOptimisticPrompt: async () => true,
      dismissOptimisticPrompt: () => {},
      resolveApproval: async () => true,
      answerQuestion: async () => true,
      delegateOsmatToRunner: async () => true,
    } as unknown as AgentHubGlobalStore;

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(OsmatRemoteComposer, {
          store: mockStore,
          agentHub: mockAgentHub,
          isMobile: false,
          initialRemoteLaunchTarget: {
            runnerId: runner.id,
            runnerName: 'demo-pc',
            workspacePath: 'ws-demospace-12345678',
            displayPath: 'D:/DemoSpace',
            label: 'DemoSpace',
            agentType: 'codex',
            agentLabel: 'Codex',
          },
        }),
      ),
    );

    expect(html).toContain('选择 AgentHub 启动引擎');
    expect(html).toContain('选择 AgentHub 模型');
    expect(html).toContain('默认模型');
    expect(html).toContain('思考强度');
    expect(html).toContain('权限');
    expect(html).toContain('Codex');
  });

  it('renders model selector inside active AgentHubComposer displaying active session model', () => {
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub_1',
      runnerId: 'dev_demo-pc',
      title: 'Test Codex Session',
      agent: 'codex',
      workspacePath: 'ws-demospace-12345678',
      executionState: 'idle',
      controlConnected: true,
      hostGeneration: 'gen-1',
      online: true,
      model: 'o3',
    };

    const html = renderToStaticMarkup(
      createElement(AgentHubComposer, {
        session,
        runnerLabel: 'demo-pc',
        modelOptions: [
          { id: '', displayName: '默认模型', isDefault: true },
          { id: 'gpt-5.4', displayName: 'GPT-5.4' },
          { id: 'o3', displayName: 'o3' },
        ],
        isMobile: false,
        isEn: false,
        isControlled: true,
        isRemoteRunning: false,
        cmdBusy: false,
        browserOnline: true,
        promptDraft: 'run tests',
        queuedPrompt: '',
        onPromptDraftChange: () => {},
        onSubmitPrompt: async () => {},
        onToggleControl: () => {},
        onInterrupt: () => {},
        onFlushQueuedNow: () => {},
        onEditQueued: () => {},
        onCancelQueued: () => {},
      }),
    );

    expect(html).toContain('aria-label="选择模型"');
    expect(html).toContain('o3');
  });

  it('resolves wire ws-* workspace IDs, formats invalid_field cleanly, and excludes duplicate Osmat on local desktop runner', () => {
    const validWsId = 'ws-Demospace-00c635a8e14d1949';
    const localRunner = makeRunner({
      localDirect: true,
      workspaces: [validWsId],
      workspaceLabels: { [validWsId]: 'D:/DemoSpace' },
    });

    // Reverse-maps raw Windows path and empty/"." fallback back to valid opaque ws-* ID
    expect(resolveWireWorkspaceId('D:\\DemoSpace', localRunner)).toBe(validWsId);
    expect(resolveWireWorkspaceId('.', localRunner)).toBe(validWsId);
    expect(resolveWireWorkspaceId('', localRunner)).toBe(validWsId);

    const plan = resolveCandidateConnectPlan({
      runner: localRunner,
      candidate: {
        providerSessionId: 'ag_test_1',
        workspacePath: 'D:\\DemoSpace',
        title: 'Test',
        provider: 'antigravity',
        resumable: true,
      },
      sessions: [],
      makeFallbackHubId: () => 'hub_fallback_1',
    });
    expect(plan.kind).toBe('connect');
    expect(plan.command?.workspace_path).toBe(validWsId);

    const takeCtrl = buildTakeControlCommand(
      { agent: 'claude_code', workspacePath: 'D:\\DemoSpace', providerSessionId: 'cl_1' },
      localRunner,
    );
    expect(takeCtrl.workspace_path).toBe(validWsId);

    // Friendly error formatting instead of leaking raw `invalid_field`
    expect(formatRemoteErrorCode('invalid_field')).toContain('校验未通过');
    expect(formatRemoteErrorCode('invalid_field')).not.toBe('invalid_field');

    // Local desktop runner excludes redundant `osmat` engine (top tab already offers 本机 Osmat),
    // while remote/mobile view preserves `osmat` as a launchable PC agent.
    const desktopLocalChoices = resolveRunnerRemoteAgents(localRunner, { excludeOsmat: true });
    expect(desktopLocalChoices.some((c) => c.brandId === 'osmat')).toBe(false);
    expect(desktopLocalChoices.map((c) => c.brandId)).toEqual(['claude', 'codex', 'antigravity']);

    const mobileRemoteChoices = resolveRunnerRemoteAgents(localRunner, { excludeOsmat: false });
    expect(mobileRemoteChoices.some((c) => c.brandId === 'osmat')).toBe(true);
  });
});

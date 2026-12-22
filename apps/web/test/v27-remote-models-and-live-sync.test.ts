/**
 * Regression suite for AgentHub remote model parsing, catalog preservation,
 * welcome-composer AgentHub model/effort/permission controls, and active-session model picker.
 * Author: Tanner
 */
import { supportedReasoningEffort } from '@osmat/protocol';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock } from '../src/components/AgentHubComposerDock';
import { SettingsChatPanel } from '../src/components/SettingsChatAndNotifPanels';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { resetDraftEndpointCapabilities, setDraftEndpointCapability } from '../src/state/useSharedDraft';
import { parseSharedComposer } from '../src/lib/agenthubRemoteClient';
import { syncSessionChoice } from '../src/state/remoteSessionPreferences';
import { COMPOSER_PERMISSIONS } from '../src/lib/composerPermissions';
import { ComposerEffortOptions } from '../src/components/ComposerEffortOptions';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';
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
  resolveRemoteEffort,
  resolveRunnerRemoteAgents,
  writeRememberedRemoteAgent,
} from '../src/lib/agenthubWorkspaceFormat';
import {
  composerKey, localComposerDefaults, rememberLocalMode, rememberLocalModel,
} from '../src/state/composerPreferences';
import {
  readRemoteChoice, readWelcomeTarget, rememberedFolderLaunch, rememberRemoteSession, resolveRemoteChoice, restoreRemoteTarget,
} from '../src/state/useRemoteComposerPreferences';
import { mergeHelloRunners, mergeSlimRunnersWithoutFlash, stabilizeSessions, type AgentHubGlobalStore } from '../src/state/agentHubDiff';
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

describe('New conversation preferences', () => {
  const workspacePath = 'ws-demospace-12345678';
  const scope = { runnerId: 'pc', workspacePath, agent: 'codex' };
  const catalog = {
    models: [{ id: 'base', supportedEfforts: ['high'] }, { id: 'chosen', supportedEfforts: ['high'] }],
    agents: [{ id: 'osmat', available: true }, { id: 'other', available: true }],
    settings: { defaultModelId: 'base', defaultHarnessMode: 'auto' },
    hostCapabilities: { workspaceRoot: '/one' },
    workspaces: [{ path: '/one' }, { path: '/two' }],
  } as unknown as OsmatProductStore;

  beforeEach(() => {
    const storage = () => {
      const data = new Map<string, string>();
      return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) };
    };
    vi.stubGlobal('window', { localStorage: storage(), sessionStorage: storage(), location: new URL('http://localhost/') });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('keeps local agent, workspace, model and effort separate from history and project permissions', () => {
    window.localStorage.setItem(composerKey('workspace'), '/two');
    window.localStorage.setItem(composerKey('agent'), 'other');
    rememberLocalModel('other', 'chosen', 'high');
    rememberLocalMode('other', '/two', 'pi-sovereign', 'auto');
    expect(localComposerDefaults(catalog)).toMatchObject({
      workspacePath: '/two', agentId: 'other', modelId: 'chosen', effort: 'high', harnessMode: 'pi-sovereign',
    });
    expect(localComposerDefaults(catalog, 'other', '/one').harnessMode).toBe('auto');
    expect(localComposerDefaults(catalog, 'osmat')).toMatchObject({ modelId: 'base', effort: '', harnessMode: 'auto' });
    expect(localComposerDefaults({ ...catalog, models: catalog.models.slice(0, 1) })).toMatchObject({ modelId: 'base', effort: '' });
  });

  it('discards unknown permissions and invalid saved modes without changing the project default', () => {
    window.localStorage.setItem(composerKey('mode', 'osmat', '/one'), 'legacy-mode');
    window.localStorage.setItem(composerKey('profile', 'osmat', '/one'), 'legacy-profile');
    window.localStorage.setItem(composerKey('permission', scope.runnerId, scope.agent, workspacePath), 'legacy-permission');
    expect(localComposerDefaults({ ...catalog, settings: { ...catalog.settings, defaultHarnessMode: 'omo-guarded' } }))
      .toMatchObject({ harnessMode: 'omo-guarded', strengthProfile: 'auto' });
    expect(readRemoteChoice(scope).permissionMode).toBe('auto');
  });

  it('keeps the welcome draft on its selected agent before workstation discovery and after a preference change', () => {
    const target = { runnerId: scope.runnerId, runnerName: 'PC', workspacePath, label: 'Project', agentType: 'codex' };
    window.localStorage.setItem(composerKey('target'), JSON.stringify(target));
    writeRememberedRemoteAgent(target.runnerId, 'claude_code');
    expect(readWelcomeTarget()).toEqual(target);
    expect(restoreRemoteTarget([makeRunner({ id: target.runnerId })], true)?.agentType).toBe(target.agentType);
    window.localStorage.setItem(composerKey('target'), 'null');
    expect(readWelcomeTarget()).toBeUndefined();
  });

  it('drops the steering capability when the workstation no longer advertises it', () => {
    const modern = makeRunner({ codexTurnSteer: true });
    const old = { ...modern, codexTurnSteer: false, hasFullDiscovery: false };
    expect(mergeSlimRunnersWithoutFlash([modern], [old])[0]?.codexTurnSteer).toBe(false);
    expect(mergeHelloRunners([modern], new Map([[modern.id, old]]))[0]?.codexTurnSteer).toBe(false);
  });

  it('restores a verified workstation target and never transfers permission to another project', () => {
    const runner = makeRunner({ id: scope.runnerId, models: { agents: { codex: [
      { id: 'next', displayName: 'Next', reasoningEfforts: ['unlisted'] },
    ] } } });
    writeRememberedRemoteAgent(runner.id, scope.agent);
    window.localStorage.setItem(composerKey('target'), JSON.stringify(scope));
    window.localStorage.setItem(composerKey('remote', runner.id, scope.agent), JSON.stringify({ model: 'next', effort: 'unlisted' }));
    window.localStorage.setItem(composerKey('permission', runner.id, scope.agent, workspacePath), 'auto');
    expect(restoreRemoteTarget([runner], true)).toMatchObject({ runnerId: 'pc', workspacePath, agentType: 'codex' });
    const temporarilyUnavailable = { ...runner, availableAgents: runner.availableAgents!.map(agent =>
      agent.id === 'codex' ? { ...agent, available: false, launchable: false } : agent) };
    expect(restoreRemoteTarget([temporarilyUnavailable], true)?.agentType).toBe('codex');
    expect(rememberedFolderLaunch(temporarilyUnavailable, workspacePath)).toBeUndefined();
    expect(restoreRemoteTarget([{ ...runner, online: false }], true)).toBeNull();
    expect(restoreRemoteTarget([{ ...runner, workspaces: [] }], true)).toBeNull();
    expect(rememberedFolderLaunch(runner, workspacePath)).toEqual({
      agentType: 'codex', model: 'next', effort: 'unlisted', permissionMode: 'auto',
    });
    expect(rememberedFolderLaunch(runner, 'different')?.permissionMode).toBe('bypassPermissions');
    expect(rememberedFolderLaunch({ ...runner, id: 'different' }, workspacePath)).toBeUndefined();
    expect(readRemoteChoice({ ...scope, agent: 'claude_code' })).toMatchObject({ model: '', effort: '', permissionMode: 'bypassPermissions' });
    rememberRemoteSession('pc', 'new', readRemoteChoice(scope));
    expect(readRemoteChoice({ ...scope, hubSessionId: 'new' }).effort).toBe('unlisted');
    expect(readRemoteChoice({ ...scope, hubSessionId: 'old' })).toMatchObject({ model: '', effort: '', permissionMode: 'auto' });
  });

  it('restores a session after restart and merges only the edited field with a newer remote setting', async () => {
    const shared = { revision: 4, permissionMode: 'auto' as const, model: 'next', effort: 'low' };
    const session = { runnerId: 'pc', hubSessionId: 'hub', agent: 'codex', workspacePath: '/repo', composer: shared };
    const patch = { effort: 'high' };
    rememberRemoteSession('pc', 'hub', { ...readRemoteChoice(session), ...patch }, patch);
    const updated = { ...shared, model: 'another', revision: 5 };
    expect(readRemoteChoice({ ...session, composer: updated })).toMatchObject({ ...patch, model: 'another', permissionMode: 'auto' });
    const fetch = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(
      Response.json({ composer: { ...updated, ...patch, revision: 6 } }),
    );
    vi.stubGlobal('fetch', fetch);
    const failed = vi.fn();
    await syncSessionChoice({ ...session, composer: undefined }, failed);
    expect(fetch).not.toHaveBeenCalled();
    await syncSessionChoice(session, failed);
    expect(failed).toHaveBeenCalledTimes(1);
    await syncSessionChoice(session);
    await syncSessionChoice(session);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual(patch);
    expect(readRemoteChoice(session)).toMatchObject({ model: 'another', effort: 'high', permissionMode: 'auto' });
    expect(readRemoteChoice({ ...session, composer: undefined })).toMatchObject({ model: 'another', effort: 'high' });
    expect(readRemoteChoice({ ...session, runnerId: 'other', composer: null }).effort).toBe('');
    expect(readRemoteChoice({ ...session, hubSessionId: 'other', composer: null }).effort).toBe('');
  });

  it('propagates preference-only revisions and ignores unknown permission modes and unrelated fields', () => {
    const composer = parseSharedComposer({ revision: 1, effort: 'high', permissionMode: 'other', draft: 'private' });
    expect(composer).toEqual({ revision: 1, effort: 'high' });
    const first = { runnerId: 'pc', hubSessionId: 'hub', composer } as RemoteSessionInfo;
    const next = { ...first, composer: { revision: 2, effort: 'medium' } };
    expect(stabilizeSessions([first], [next])[0]).toBe(next);
    expect(stabilizeSessions([first], [{ ...first, composer: { ...composer! } }])[0]).toBe(first);
  });

  it('rejects stale models and efforts, retaining explicitly typed model IDs', () => {
    const choice = { model: 'gone', effort: 'high', permissionMode: 'auto' as const };
    const options = [{ id: 'base', displayName: 'Base', isDefault: true, reasoningEfforts: ['high'] }];
    expect(resolveRemoteChoice(choice, options)).toMatchObject({ selectedModel: '', effectiveEffort: '' });
    expect(resolveRemoteChoice({ ...choice, custom: true }, options)).toMatchObject({ selectedModel: 'gone', effectiveEffort: '' });
    expect(resolveRemoteChoice({ ...choice, model: '', effort: 'gone' }, options).effectiveEffort).toBe('');
    expect(resolveRemoteChoice({ ...choice, model: '' }, options).effectiveEffort).toBe('high');
  });
});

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
    expect(COMPOSER_PERMISSIONS.map((option) => option.id)).toEqual(['auto', 'bypassPermissions']);
  });

  it('keeps the model’s effort order and discards stale selections', () => {
    const props = { modelLabel: 'GPT-5.4', isEn: false, onOpenModel: () => {}, onSelect: () => {} };
    const slider = renderToStaticMarkup(createElement(ComposerEffortOptions, {
      ...props, value: 'high', supported: ['low', 'high', 'xhigh'],
    }));
    expect(slider).toContain('type="range"');
    expect(slider).toContain('max="3"');
    expect(slider).toContain('value="2"');
    expect(slider).toContain('aria-valuetext="高"');
    expect(slider).not.toContain('ah-effort-infinity');
    expect(slider).not.toContain('ah-effort-burst');
    const ultra = renderToStaticMarkup(createElement(ComposerEffortOptions, {
      ...props, value: 'ultra', supported: ['low', 'high', 'ultra', 'persistent'],
    }));
    expect(ultra).toContain('max="3"');
    expect(ultra).toContain('value="3"');
    expect(ultra).toContain('aria-valuetext="Ultra"');
    expect(ultra).toContain('<button type="button" class="ah-effort-infinity"');
    expect(ultra).toContain('aria-pressed="false"');
    expect(ultra).toContain('ah-effort-burst');
    expect(ultra).toContain('--drift-x');
    const ultraOnly = renderToStaticMarkup(createElement(ComposerEffortOptions, {
      ...props, value: 'ultra', supported: ['high', 'ultra'],
    }));
    expect(ultraOnly).toContain('ah-effort-burst');
    expect(ultraOnly).not.toContain('ah-effort-infinity');
    const persistent = renderToStaticMarkup(createElement(ComposerEffortOptions, {
      ...props, value: 'persistent', supported: ['low', 'high', 'persistent'],
    }));
    expect(persistent).toContain('ah-effort-infinity');
    expect(persistent).toContain('aria-pressed="true"');
    expect(persistent).toContain('max="2"');
    expect(persistent).toContain('aria-valuetext="高"');
    expect(persistent).toContain('使用额度消耗更快');
    expect(persistent).toContain('<circle');
    expect(persistent).toContain('--effort-progress:100%');
    expect(slider).toContain('切换模型 · GPT-5.4');
    const switched = renderToStaticMarkup(createElement(ComposerEffortOptions, {
      ...props, value: 'high', supported: ['low'], isEn: true,
    }));
    expect(switched).toContain('aria-valuetext="Default"');
    expect(switched).toContain('value="0"');
    const fixed = renderToStaticMarkup(createElement(ComposerEffortOptions, { ...props, value: '', supported: [] }));
    expect(fixed).not.toContain('type="range"');
    expect(fixed).toContain('切换模型 · GPT-5.4');
    expect(fixed).toContain(MESSAGES.zh.effortFixed);
    const unknown = renderToStaticMarkup(createElement(ComposerEffortOptions, { ...props, value: 'high', supported: undefined }));
    expect(unknown).not.toContain('type="range"');
    expect(unknown).toContain(MESSAGES.zh.effortMissing);
    expect(supportedReasoningEffort('high', undefined)).toBe('');
    expect(supportedReasoningEffort('high', ['low'])).toBe('');
  });

  it('keeps distinct labels for default, off and all simultaneous advanced levels in both languages', () => {
    const supported = ['none', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'custom'];
    const render = (value: string, isEn = false) => renderToStaticMarkup(createElement(ComposerEffortOptions, {
      value, supported, modelLabel: 'Test', isEn, onOpenModel: () => {}, onSelect: () => {},
    }));
    expect(render('')).toContain('aria-valuetext="默认"');
    expect(render('none')).toContain('aria-valuetext="关闭"');
    expect(render('persistent')).toContain('aria-label="持续"');
    expect(render('persistent', true)).toContain('aria-label="Persistent"');
    expect(render('custom')).toContain('aria-valuetext="custom"');
    expect(Object.keys(MESSAGES.en.effortLevels)).toEqual(Object.keys(MESSAGES.zh.effortLevels));
    for (const locale of ['zh', 'en'] as const) {
      const labels = Object.values(MESSAGES[locale].effortLevels).map(([label]) => label);
      expect(new Set(labels).size).toBe(labels.length);
    }
  });

  it.each(['codex', 'claude_code', 'another_engine'])('uses only reported %s efforts, including on the default model', agent => {
    const levels = ['none', 'low', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'custom'];
    const parsed = parseRunnerHelloData({ models: { agents: { [agent]: [
      { id: 'first', displayName: 'First', supported_reasoning_levels: [{ effort: 'low' }] },
      { id: 'main', displayName: 'Primary' },
      { id: 'MAIN', isDefault: true, supportedReasoningEfforts: [
        ...levels.map(reasoningEffort => ({ reasoningEffort })), 'high', '', null, {}, 'default', 'bad value',
      ] },
      { id: 'fixed', supported_reasoning_levels: [] },
      { id: 'FIXED', supportedReasoningEfforts: ['high'] },
      { id: 'unknown', supports_reasoning: true },
    ] } } });
    const runner = makeRunner({ models: parsed.models, candidates: [] });
    const options = resolveRemoteAgentModelOptions(runner, agent);
    expect(options.map(option => option.id)).toEqual(['', 'first', 'main', 'fixed', 'unknown']);
    expect(options[0]).toMatchObject({ id: '', displayName: '默认模型' });
    expect(formatRemoteModelTriggerLabel('', options)).toBe('Primary');
    expect(options[2]).toMatchObject({ isDefault: true, reasoningEfforts: levels });
    expect(options[3]?.reasoningEfforts).toEqual([]);
    for (const level of levels) {
      expect(resolveRemoteEffort(runner, agent, '', level)).toBe(level);
      expect(resolveRemoteEffort(runner, agent, 'MAIN', level)).toBe(level);
    }
    for (const model of ['first', 'fixed', 'unknown', 'absent']) {
      expect(resolveRemoteEffort(runner, agent, model, 'max')).toBe('');
    }
    expect(resolveRemoteEffort(runner, agent, 'first', 'low')).toBe('low');
    expect(resolveRemoteEffort(runner, agent, 'main', 'medium')).toBe('');
    expect(resolveRemoteEffort(runner, agent, 'main', '')).toBe('');
    expect(resolveRemoteEffort(runner, agent, 'main', 'default')).toBe('');
  });

  it('tracks default model changes without guessing from list order or another engine', () => {
    const runnerFor = (id: string) => makeRunner({
      models: parseRunnerHelloData({ models: { agents: { codex: [
        { id: 'a', is_default: id === 'a', supported_reasoning_levels: ['low'] },
        { id: 'b', is_default: id === 'b', supported_reasoning_levels: ['high'] },
      ] }, data: [{ id: 'a', supported_reasoning_levels: ['max'] }] } }).models,
    });
    const original = runnerFor('a');
    const next = runnerFor('b');
    const [updated] = mergeHelloRunners([original], new Map([[next.id, next]]));
    expect(resolveRemoteEffort(original, 'codex', '', 'low')).toBe('low');
    expect(resolveRemoteEffort(updated, 'codex', '', 'low')).toBe('');
    expect(resolveRemoteEffort(updated, 'codex', undefined, 'high')).toBe('high');
    expect(resolveRemoteEffort(runnerFor(''), 'codex', '', 'low')).toBe('');
    expect(resolveRemoteEffort(updated, 'claude_code', 'a', 'low')).toBe('');
    expect(resolveRemoteEffort(updated, 'unknown', 'a', 'low')).toBe('');
    expect(resolveRemoteEffort(updated, 'codex', 'a', 'max')).toBe('');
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

    expect(html).toContain('选择 Agent');
    expect(html).toContain('aria-label="选择模型 · 思考强度"');
    expect(html).toContain('默认模型');
    expect(html).not.toContain('is-effort');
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

    expect(html).toContain('aria-label="选择模型 · 思考强度"');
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

  it('defaults shared draft sync off and surfaces unsupported-gateway status in composer dock and settings', () => {
    expect(DEFAULT_UI_PREFS.chat.syncDrafts).toBe(false);
    resetDraftEndpointCapabilities();
    const endpoint = 'https://legacy-gateway.example.com';
    const session: RemoteSessionInfo = {
      runnerId: 'dev_demo-pc',
      hubSessionId: 'hub-draft-1',
      agent: 'codex',
      workspacePath: 'ws-demospace-12345678',
      title: 'Draft check',
      online: true,
      controlConnected: true,
      executionState: 'idle',
    };
    const fakeAgentHub = {
      queue: {
        items: [],
        busy: false,
        attachments: [],
        setAttachments: vi.fn(),
        enqueue: vi.fn(),
        remove: vi.fn(),
        steer: vi.fn(),
      },
      sendSessionCommand: vi.fn(),
      pushToast: vi.fn(),
    } as unknown as AgentHubGlobalStore;
    const fakeStore = {
      connectionMode: 'server-hub',
      gatewayBaseUrl: endpoint,
      hostCapabilities: { platform: 'browser', workspaceRoot: '/ws' },
      settings: { startInstruction: '', agentHubBaseUrl: endpoint },
      skills: [],
      pushToast: vi.fn(),
      updateSettings: vi.fn(async () => true),
    } as unknown as OsmatProductStore;

    try {
      // Unsupported gateway capability notice appears in both composer dock (when syncDrafts on) and settings panel.
      setDraftEndpointCapability(endpoint, 'unsupported');
      const dockZh = renderToStaticMarkup(
        createElement(AgentHubComposerDock, {
          agentHub: fakeAgentHub,
          session,
          sessionScopeKey: 'ah:test',
          draftScope: { endpoint, account: 'user:alice' },
          runnerLabel: 'demo-pc',
          modelOptions: [],
          codexGoal: false,
          canSendGoalNow: false,
          isMobile: false,
          isEn: false,
          isRemoteRunning: false,
          cmdBusy: false,
          controlPending: false,
          browserOnline: true,
          canDeliverNow: true,
          canSteer: false,
          syncDrafts: true,
          onDispatchPayload: async () => true,
        }),
      );
      expect(dockZh).toContain('data-draft-capability="unsupported"');
      expect(dockZh).toContain('role="status"');
      expect(dockZh).toContain('当前网关不支持草稿同步');

      const dockDisabled = renderToStaticMarkup(
        createElement(AgentHubComposerDock, {
          agentHub: fakeAgentHub,
          session,
          sessionScopeKey: 'ah:test',
          draftScope: { endpoint, account: 'user:alice' },
          runnerLabel: 'demo-pc',
          modelOptions: [],
          codexGoal: false,
          canSendGoalNow: false,
          isMobile: false,
          isEn: true,
          isRemoteRunning: false,
          cmdBusy: false,
          controlPending: false,
          browserOnline: true,
          canDeliverNow: true,
          canSteer: false,
          syncDrafts: false,
          onDispatchPayload: async () => true,
        }),
      );
      expect(dockDisabled).not.toContain('data-draft-capability="unsupported"');

      const settingsHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'zh' },
          createElement(SettingsChatPanel, {
            store: fakeStore,
            prefs: { ...DEFAULT_UI_PREFS, chat: { ...DEFAULT_UI_PREFS.chat, syncDrafts: true } },
            updateUiPrefs: vi.fn(),
          }),
        ),
      );
      expect(settingsHtml).toContain('data-draft-capability="unsupported"');
      expect(settingsHtml).toContain('当前网关不支持跨设备草稿同步');

      setDraftEndpointCapability(endpoint, 'supported');
      const supportedSettingsHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en' },
          createElement(SettingsChatPanel, {
            store: fakeStore,
            prefs: { ...DEFAULT_UI_PREFS, chat: { ...DEFAULT_UI_PREFS.chat, syncDrafts: true } },
            updateUiPrefs: vi.fn(),
          }),
        ),
      );
      expect(supportedSettingsHtml).not.toContain('data-draft-capability="unsupported"');
    } finally {
      resetDraftEndpointCapabilities();
    }
  });
});

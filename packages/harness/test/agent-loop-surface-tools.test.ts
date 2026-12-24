import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

const PHONE_TOOLS = [
  'termux_exec',
  'phone_screen_launch',
  'phone_screen_observe',
  'phone_screen_act',
  'android_media_control',
];

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Surface Filter Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'hybrid-auto',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: '',
    liveApiKey: '',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: ['magpie', 'agenthub'],
    ...overrides,
  };
}

function makeWorkspace(): WorkspaceOperations {
  return {
    rootDir: '/mock/ws',
    async listFiles() { return []; },
    async readFile({ path }) {
      return { ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0, truncated: false, lineEnding: 'LF', error: 'Not found' };
    },
    async writeFile({ path, content }) {
      return { ok: true, path, bytesWritten: content.length, created: true, diffStat: { additions: 1, deletions: 0 } };
    },
    async editFile({ path }) {
      return { ok: false, path, diffStat: { additions: 0, deletions: 0 }, lineEndingPreserved: 'LF', error: 'Not found' };
    },
    async execShell({ command }) {
      return { ok: true, command, exitCode: 0, stdout: '', stderr: '', truncated: false, durationMs: 1, timedOut: false, treeKilled: false, windowsHideApplied: true };
    },
  };
}

function makeScriptedStream(turns: Array<(req: WireTurnRequest) => Partial<WireTurnResult>>): {
  streamTurn: WireStreamFn;
  requests: WireTurnRequest[];
} {
  const requests: WireTurnRequest[] = [];
  let idx = 0;
  const streamTurn: WireStreamFn = async (req) => {
    requests.push(req);
    const partial = turns[idx]?.(req) ?? {};
    idx += 1;
    return {
      ok: true,
      protocolUsed: req.model.preferredWireApi,
      stopReason: partial.toolCalls?.length ? 'tool_use' : 'end_turn',
      thinking: '',
      text: '',
      toolCalls: [],
      resolvedModel: req.model.id,
      resolvedProvider: req.model.provider,
      ttftMs: 1,
      usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ...partial,
    };
  };
  return { streamTurn, requests };
}

describe('@osmat/harness — runAdaptiveAgentLoop surface & host tool filtering', () => {
  it('keeps desktop UI-keyword pi-sovereign runs on 7 desktop tools and excludes dead Android tools from tool_search', async () => {
    const diy = makeDiy();
    const prompt = '帮我看看购物车页面的布局问题';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    expect(decision.executionPlane).toBe('workstation-remote');

    const { streamTurn, requests } = makeScriptedStream([
      () => ({
        toolCalls: [
          { id: 'ts-1', name: 'tool_search', input: { query: 'desktop' }, inputJson: '{"query":"desktop"}' },
          { id: 'ts-2', name: 'tool_search', input: { query: 'phone' }, inputJson: '{"query":"phone"}' },
          { id: 'ts-3', name: 'tool_search', input: { query: 'termux' }, inputJson: '{"query":"termux"}' },
        ],
      }),
      () => ({ text: '已确认桌面工具面。' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 'sess-desktop-ui-search',
      model: FRONTIER_MODEL,
      decision,
      diy,
      streamTurn,
      workspace: makeWorkspace(),
      hostCapabilities: { platform: 'windows', workspaceRoot: '/mock/ws', adbDevicesCount: 0 },
    });

    expect(res.ok).toBe(true);
    expect(requests).toHaveLength(2);
    const turn1Tools = requests[0]!.tools.map((t) => t.name);
    expect(turn1Tools).toHaveLength(7);
    for (const phoneTool of PHONE_TOOLS) {
      expect(turn1Tools).not.toContain(phoneTool);
    }

    const turn2Tools = requests[1]!.tools.map((t) => t.name);
    expect(turn2Tools).toEqual(expect.arrayContaining(['desktop_inspect', 'desktop_act']));
    for (const phoneTool of PHONE_TOOLS) {
      expect(turn2Tools).not.toContain(phoneTool);
    }
  });

  it('omits dead Android tools in desktop omo-guarded/omo-dag, retains them with ADB, and strips desktop tools on Android', async () => {
    const diy = makeDiy();

    for (const mode of ['omo-guarded', 'omo-dag'] as const) {
      const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('检查项目配置', 'desktop'), diy, mode);
      const { streamTurn, requests } = makeScriptedStream([() => ({ text: 'ok' })]);
      await runAdaptiveAgentLoop({
        prompt: '检查项目配置',
        sessionId: `sess-desktop-${mode}`,
        model: FRONTIER_MODEL,
        decision,
        diy,
        streamTurn,
        workspace: makeWorkspace(),
        hostCapabilities: { platform: 'windows', workspaceRoot: '/mock/ws', adbDevicesCount: 0 },
      });
      const names = requests[0]!.tools.map((t) => t.name);
      for (const phoneTool of PHONE_TOOLS) {
        expect(names).not.toContain(phoneTool);
      }
      expect(names).toEqual(expect.arrayContaining(['desktop_inspect', 'desktop_act']));
      expect(names.includes('codemode')).toBe(mode === 'omo-dag');
    }

    // Desktop with ADB connected retains phone tools
    const adbDecision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('检查项目配置', 'desktop'), diy, 'omo-dag');
    const adbStream = makeScriptedStream([() => ({ text: 'ok' })]);
    await runAdaptiveAgentLoop({
      prompt: '检查项目配置',
      sessionId: 'sess-desktop-adb',
      model: FRONTIER_MODEL,
      decision: adbDecision,
      diy,
      streamTurn: adbStream.streamTurn,
      workspace: makeWorkspace(),
      hostCapabilities: { platform: 'windows', workspaceRoot: '/mock/ws', adbDevicesCount: 1 },
    });
    expect(adbStream.requests[0]!.tools.map((t) => t.name)).toEqual(expect.arrayContaining(PHONE_TOOLS));

    // Android surface strips desktop tools
    const androidDecision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('暂停当前播放的音乐', 'android'), diy, 'pi-sovereign');
    expect(androidDecision.executionPlane).toBe('phone-direct-api');
    const androidStream = makeScriptedStream([
      () => ({ toolCalls: [{ id: 'a-1', name: 'tool_search', input: { query: 'desktop' }, inputJson: '{"query":"desktop"}' }] }),
      () => ({ text: 'ok' }),
    ]);
    await runAdaptiveAgentLoop({
      prompt: '暂停当前播放的音乐',
      sessionId: 'sess-android-surface',
      model: FRONTIER_MODEL,
      decision: androidDecision,
      diy,
      streamTurn: androidStream.streamTurn,
      workspace: makeWorkspace(),
      hostCapabilities: { platform: 'android', workspaceRoot: '/mock/ws', adbDevicesCount: 0 },
    });
    const androidTurn1 = androidStream.requests[0]!.tools.map((t) => t.name);
    const androidTurn2 = androidStream.requests[1]!.tools.map((t) => t.name);
    expect(androidTurn1).toEqual(expect.arrayContaining(['phone_screen_observe', 'phone_screen_act']));
    expect(androidTurn2).not.toContain('desktop_inspect');
    expect(androidTurn2).not.toContain('desktop_act');
  });
});

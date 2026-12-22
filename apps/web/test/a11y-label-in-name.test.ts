import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ComposerPermissionButton } from '../src/components/ComposerToolbar';
import { ComposerEffortOptions, ComposerModelControl } from '../src/components/ComposerEffortOptions';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { PlatformGatewayShell } from '../src/components/PlatformGatewayShell';
import type { RemoteSessionInfo } from '@xiaoran7/agenthub-remote-core';
import type { ProductStore } from '../src/hooks/useProductStore';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';

function extractButtons(html: string): string[] {
  return html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
}

function stripTags(html: string): string {
  return html.replace(/<svg\b[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

describe('WCAG 2.2 SC 2.5.3 label-in-name buttons use visible text + .sr-only context', () => {
  it('defines static .sr-only without :focus-within/:active unhiding in cds-tokens.css', () => {
    const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/cds-tokens.css'), 'utf8');
    expect(css).toMatch(/\.sr-only,\s*\.visually-hidden:where\(:not\(:focus-within, :active\)\)/);
  });

  it('ComposerPermissionButton exposes visible mode text followed by .sr-only context and retains aria-description', () => {
    for (const [isEn, mode, visible, context, desc] of [
      [true, 'auto', 'Auto Mode', 'Permissions', 'Auto Mode'],
      [true, 'bypassPermissions', 'Bypass', 'Permissions', 'Bypass Permissions'],
      [false, 'auto', '自动模式', '权限', '自动模式'],
      [false, 'bypassPermissions', '跳过审批', '权限', '跳过审批'],
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(ComposerPermissionButton, { mode, isEn, open: false, onClick: () => {} }),
      );
      expect(html).not.toContain('aria-label=');
      expect(html).toContain(`aria-description="${desc}"`);
      expect(html).toContain(`<span class="sr-only"> · ${context}</span>`);
      expect(stripTags(html)).toBe(`${visible} · ${context}`);
    }
  });

  it('ComposerModelControl trigger and ComposerEffortOptions inner switch button expose visible text before .sr-only context', () => {
    const ref = { current: null };
    for (const [isEn, expectedTitle, expectedEffort, expectedSwitch] of [
      [true, 'Select model · Thinking effort', 'High', 'Switch model'],
      [false, '选择模型 · 思考强度', '高', '切换模型'],
    ] as const) {
      const triggerHtml = renderToStaticMarkup(
        createElement(ComposerModelControl, {
          open: false,
          onToggle: () => {},
          isMobile: false,
          composerCardRef: ref,
          value: 'high',
          supported: ['low', 'medium', 'high'],
          isEn,
          modelLabel: 'GPT-5.4',
          onSelect: () => {},
          children: () => null,
        }),
      );
      const triggerBtn = extractButtons(triggerHtml)[0]!;
      expect(triggerBtn).not.toContain('aria-label=');
      expect(triggerBtn).toContain(`<span class="sr-only"> · ${expectedTitle}</span>`);
      expect(stripTags(triggerBtn)).toBe(`GPT-5.4${expectedEffort} · ${expectedTitle}`);

      const standardHtml = renderToStaticMarkup(
        createElement(ComposerEffortOptions, {
          value: 'high',
          supported: ['low', 'medium', 'high', 'persistent'],
          isEn,
          modelLabel: 'GPT-5.4',
          onOpenModel: () => {},
          onSelect: () => {},
        }),
      );
      const standardBtn = extractButtons(standardHtml).find(b => b.includes('ah-effort-model'))!;
      expect(standardBtn).not.toContain('aria-label=');
      expect(standardBtn).toContain(`<span class="sr-only"> · ${expectedSwitch}</span>`);
      expect(stripTags(standardBtn)).toBe(`${expectedEffort}GPT-5.4 · ${expectedSwitch}`);

      const persistentHtml = renderToStaticMarkup(
        createElement(ComposerEffortOptions, {
          value: 'persistent',
          supported: ['low', 'medium', 'high', 'persistent'],
          isEn,
          modelLabel: 'GPT-5.4',
          onOpenModel: () => {},
          onSelect: () => {},
        }),
      );
      const persistentBtn = extractButtons(persistentHtml).find(b => b.includes('ah-effort-model'))!;
      const [persistentLabel, persistentHint] = MESSAGES[isEn ? 'en' : 'zh'].effortLevels.persistent;
      expect(persistentBtn).not.toContain('aria-label=');
      expect(persistentBtn).toContain(persistentLabel);
      expect(persistentBtn).toContain(persistentHint);
      expect(persistentBtn).toContain(`<span class="sr-only"> · ${expectedSwitch} · GPT-5.4</span>`);
    }
  });

  it('OsmatRemoteComposer workspace pill and remote agent trigger expose visible text before .sr-only context', () => {
    const store = {
      activeSession: null,
      workspaces: [{ path: '/demo/demo-app', label: 'demo-app', active: true }],
      selectedWorkspacePath: '/demo/demo-app',
      agents: [{ id: 'osmat', label: 'Osmat', available: true }],
      selectedAgentId: 'osmat',
      strengthProfile: 'auto',
      harnessMode: 'auto',
      effortLevel: 'medium',
      models: [{ id: 'anthropic/claude-opus-4-6', label: 'Claude Opus 4.6', provider: 'anthropic', available: true }],
      selectedModelId: 'anthropic/claude-opus-4-6',
      composerText: '',
      quotes: [],
      imageAttachments: [],
      queuedPrompt: '',
      queuedPrompts: [],
      streamingRun: null,
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'linux', workspaceRoot: '/demo/app' },
      isRunning: false,
      runningSessionId: '',
      online: true,
      pendingApproval: null,
      skills: [],
      settings: { defaultModelId: 'anthropic/claude-opus-4-6' },
      setComposerText: () => {},
      clearQuotes: () => {},
      setSelectedAgentId: () => {},
      pushToast: () => {},
      removeQuote: () => {},
      enqueuePrompt: () => {},
      resolvePendingApproval: async () => {},
      sendPrompt: async () => {},
      interruptRun: async () => {},
    } as unknown as ProductStore;

    for (const [locale, wsCtx, agentCtx] of [
      ['en', 'Select Workspace Folder', 'Choose agent'],
      ['zh', '选择项目目录', '选择 Agent'],
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(OsmatRemoteComposer, { store, isMobile: false }),
        ),
      );
      const buttons = extractButtons(html);
      const wsBtn = buttons.find(b => b.includes('composer-workspace-pill') && !b.includes('is-remote-agent-trigger'))!;
      const agentBtn = buttons.find(b => b.includes('is-remote-agent-trigger'))!;
      expect(wsBtn).not.toContain('aria-label=');
      expect(wsBtn).toContain(`<span class="sr-only"> · ${wsCtx}</span>`);
      expect(stripTags(wsBtn)).toContain('demo-app');
      expect(stripTags(wsBtn).endsWith(`· ${wsCtx}`)).toBe(true);

      expect(agentBtn).not.toContain('aria-label=');
      expect(agentBtn).toContain(`<span class="sr-only"> · ${agentCtx}</span>`);
      expect(stripTags(agentBtn)).toBe(`Osmat · ${agentCtx}`);
    }
  });

  it('AgentHubComposer queued-message cycle button exposes count before .sr-only context', () => {
    const session: RemoteSessionInfo = {
      hubSessionId: 'hub_1',
      runnerId: 'dev_demo',
      title: 'Session',
      agent: 'codex',
      workspacePath: 'ws-demo',
      executionState: 'running',
      controlConnected: true,
      hostGeneration: 'gen-1',
      online: true,
    };
    for (const [isEn, ctx] of [
      [true, 'Next queued message'],
      [false, '查看下一条排队消息'],
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(AgentHubComposer, {
          session,
          runnerLabel: 'demo',
          modelOptions: [],
          isMobile: false,
          isEn,
          isControlled: true,
          isRemoteRunning: true,
          cmdBusy: false,
          browserOnline: true,
          promptDraft: '',
          queuedPrompt: 'queued item',
          queueIndex: 0,
          queueLength: 3,
          onQueueIndexChange: () => {},
          onPromptDraftChange: () => {},
          onSubmitPrompt: async () => {},
          onToggleControl: () => {},
          onInterrupt: () => {},
          onFlushQueuedNow: () => {},
          onEditQueued: () => {},
          onCancelQueued: () => {},
        }),
      );
      const cycleBtn = extractButtons(html).find(b => b.includes('1/3'))!;
      expect(cycleBtn).not.toContain('aria-label=');
      expect(cycleBtn).toContain(`<span class="sr-only"> · ${ctx}</span>`);
      expect(stripTags(cycleBtn)).toBe(`1/3 · ${ctx}`);
    }
  });

  it('PlatformGatewayShell source uses visible text + .sr-only on AuthTopBar locale toggle while keeping icon-only theme aria-label', () => {
    // PlatformGatewayShell checks isPlatformGatewayBuild() at render time; verify AuthTopBar markup directly via source contract
    const src = readFileSync(resolve(process.cwd(), 'apps/web/src/components/PlatformGatewayShell.tsx'), 'utf8');
    expect(src).toContain(`<span className="sr-only"> · {isEn ? 'Switch to Chinese' : '切换为英文'}</span>`);
    expect(src).not.toContain(`aria-label={isEn ? 'Switch to Chinese' : '切换为英文'}`);
    expect(src).toContain(`aria-label={resolved === 'dark' ? (isEn ? 'Switch to light theme' : '切换为浅色') : (isEn ? 'Switch to dark theme' : '切换为深色')}`);
    expect(typeof PlatformGatewayShell).toBe('function');
  });
});

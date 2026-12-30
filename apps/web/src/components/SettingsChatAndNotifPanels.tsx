/**
 * Osmat v2.6.3 — Multi-Level Chat & Privacy-First `.Osmat` Directory Settings (`SettingsChatAndNotifPanels.tsx`).
 * Re-exports `SettingsNotificationsPanel` from `./SettingsNotificationsPanel.tsx` for modular <= 800-line hygiene.
 * Author: Tanner
 */
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { formatShortcutLabel } from '../constants/keyboardShortcuts';
import { resolveShortcutEntry } from '../utils/shortcutKeybindings';
import '../i18n/registerModalMessages';
import { useI18n } from '../i18n/messages';
import { openOsmatHomeFolder } from '../state/productConfigActions';
import type { OsmatUiPreferences, RunningSendMode } from '../state/uiPreferences';
import { useDraftEndpointCapability } from '../state/useSharedDraft';
import type { OsmatProductStore } from '../types/product';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { useSettingsSubViewFocus } from '../utils/useSettingsSubViewFocus';
import { DetailTitle } from './DetailTitle';
import {
  IconCopy,
  IconFileText,
  IconFolder,
  IconGlobe,
  IconKeyboard,
  IconSliders,
} from './Icons';
import { SettingsWebSearchPanel } from './SettingsWebSearchPanel';
import { formatWebSearchProviderLabel, normalizePublicWebSearchSettings } from '../state/webSearchSettings';
import {
  SegmentedControl,
  SettingsDivider,
  SettingsFieldRow,
  SettingsNavRow,
  SettingsSection,
  SettingsSwitchRow,
  registerOverlayBackHandler,
} from './Primitives';

export { SettingsNotificationsPanel } from './SettingsNotificationsPanel';

const PromptSkillsMemoryPage = lazy(() =>
  import('./PromptSkillsMemoryPage').then((m) => ({ default: m.PromptSkillsMemoryPage })),
);

export type ChatSubView = 'main' | 'skills' | 'osmat-home' | 'display' | 'web-search';

export function SettingsChatPanel({
  store,
  prefs,
  updateUiPrefs,
  settingsOpen = true,
  isMobile = false,
  draftEndpoint,
  onOpenShortcuts,
  initialSubView,
  initialSubViewSeq = 0,
}: {
  store: OsmatProductStore;
  prefs: OsmatUiPreferences;
  updateUiPrefs: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
  settingsOpen?: boolean;
  isMobile?: boolean;
  draftEndpoint?: string;
  onOpenShortcuts?: () => void;
  initialSubView?: ChatSubView;
  initialSubViewSeq?: number;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const draftCapability = useDraftEndpointCapability(draftEndpoint);
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const showMobileOnly = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const [subView, setSubView] = useState<ChatSubView>('main');
  const { containerRef, captureOpener } = useSettingsSubViewFocus({ subView, rootView: 'main', settingsOpen });
  const [openingDir, setOpeningDir] = useState<boolean>(false);
  const [instructionDraft, setInstructionDraft] = useState<string>(store.settings.startInstruction || '');
  const [savingInstruction, setSavingInstruction] = useState<boolean>(false);

  useEffect(() => {
    setInstructionDraft(store.settings.startInstruction || '');
  }, [store.settings.startInstruction]);

  useEffect(() => {
    if (initialSubView && initialSubViewSeq > 0) {
      setSubView(initialSubView === 'web-search' && isPlatformGateway ? 'main' : initialSubView);
    }
  }, [initialSubView, initialSubViewSeq, isPlatformGateway]);

  useEffect(() => {
    if (!settingsOpen && subView !== 'main') setSubView('main');
  }, [settingsOpen, subView]);

  useEffect(() => {
    if (!settingsOpen || subView === 'main') return;
    return registerOverlayBackHandler(() => setSubView('main'));
  }, [settingsOpen, subView]);

  const homeRoot = store.osmatHome?.rootDir || '~/.Osmat';
  const configFile = store.osmatHome?.configFile || `${homeRoot}/config.json`;
  const memoryDir = store.osmatHome?.memoryDir || `${homeRoot}/memory`;
  const skillsDir = store.osmatHome?.skillsDir || `${homeRoot}/skills`;

  const copyPath = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      store.pushToast(isEn ? 'Path copied' : '已复制目录路径');
    } catch {
      store.pushToast(text);
    }
  };

  const openingDirRef = useRef<boolean>(false);
  const handleOpenFolder = async () => {
    if (openingDirRef.current) return;
    openingDirRef.current = true;
    setOpeningDir(true);
    try {
      const res = await openOsmatHomeFolder();
      if (!res.ok) store.pushToast(res.error ?? (isEn ? 'Unable to open folder' : '打开目录失败'));
    } finally {
      openingDirRef.current = false;
      setOpeningDir(false);
    }
  };

  if (subView === 'web-search' && !isPlatformGateway) {
    return <SettingsWebSearchPanel store={store} onBack={() => setSubView('main')} containerRef={containerRef} />;
  }

  if (subView === 'skills') {
    return (
      <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        <DetailTitle title={isEn ? 'Skills & Tools' : '技能与工具'} onBack={() => setSubView('main')} />
        <div className="settings-embedded-surface">
          <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 220 }} />}>
            <PromptSkillsMemoryPage store={store} isMobile={isMobile} />
          </Suspense>
        </div>
      </div>
    );
  }

  if (subView === 'osmat-home') {
    return (
      <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        <DetailTitle title={isEn ? '.Osmat Local Directory' : '.Osmat 本地配置与记忆'} onBack={() => setSubView('main')} />

        <SettingsSection title={isEn ? 'Standard Agent Home Directory' : '标准 Agent 本地目录'}>
          <div className="settings-inline-pad settings-inline-form">
            <p className="muted-text" style={{ margin: 0, fontSize: '0.84375rem', lineHeight: 1.6 }}>
              {isEn
                ? 'Osmat stores configuration and private agent memories in a standard local .Osmat folder. To respect agent privacy, raw memory notes are never exposed in the UI — inspect or edit the local files directly when needed.'
                : 'Osmat 像标准本地 Agent 一样，将配置文件与智能体长期记忆保存在本地 .Osmat 目录中。为尊重智能体的隐私边界，界面不会直接平铺裸露记忆正文；如需查阅或手动维护，请自行打开本地文件查看。'}
            </p>
            <div className="settings-inline-actions" style={{ justifyContent: 'flex-start' }}>
              {store.connectionMode === 'server-hub' && !showMobileOnly ? (
                <button
                  type="button"
                  className="btn btn-compact btn-primary"
                  disabled={openingDir}
                  onClick={() => void handleOpenFolder()}
                >
                  <IconFolder size={14} />
                  <span>{openingDir ? (isEn ? 'Opening…' : '正在打开…') : (isEn ? 'Open .Osmat Folder' : '打开 .Osmat 文件夹')}</span>
                </button>
              ) : null}
              <button type="button" className="btn btn-compact btn-subtle" onClick={() => void copyPath(homeRoot)}>
                <IconCopy size={13} />
                <span>{isEn ? 'Copy Path' : '复制目录路径'}</span>
              </button>
            </div>
          </div>
          <SettingsDivider />
          {[
            { label: isEn ? 'Root Directory' : '根目录', value: homeRoot },
            { label: isEn ? 'Config File' : '配置文件', value: configFile },
            { label: isEn ? 'Private Memory' : '私密记忆目录', value: memoryDir },
            { label: isEn ? 'Custom Skills' : '自定义技能目录', value: skillsDir },
          ].map((row, idx) => (
            <div key={row.label}>
              {idx > 0 ? <SettingsDivider /> : null}
              <div className="ht-row" style={{ gap: 14 }}>
                <span className="ht-row-title" style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>{row.label}</span>
                <span
                  className="ht-row-val mono"
                  title={row.value}
                  style={{ flex: '1 1 auto', minWidth: 0, textAlign: 'right', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                >
                  {row.value}
                </span>
              </div>
            </div>
          ))}
        </SettingsSection>

        <SettingsSection title={isEn ? 'Global System Instruction' : '全局系统指令 (Start Instruction)'}>
          <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <span className="muted-text" style={{ fontSize: '0.78125rem' }}>
              {isEn
                ? 'Appended as owner instructions on every local desktop and Android on-device Agent session.'
                : '每次发起本机桌面或手机端侧 Osmat Agent 对话时自动注入的全局偏好与指令。'}
            </span>
            <textarea
              className="settings-input"
              rows={3}
              aria-label={isEn ? 'Global System Instruction' : '全局系统指令'}
              value={instructionDraft}
              onChange={(e) => setInstructionDraft(e.target.value)}
              placeholder={isEn ? 'e.g. Answer concisely in Chinese, verify edits with tests...' : '例如：默认用中文简洁回答，修改代码后自动运行测试验证…'}
              style={{ width: '100%', resize: 'vertical', fontFamily: 'inherit' }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn btn-compact btn-primary"
                disabled={savingInstruction || instructionDraft === (store.settings.startInstruction || '')}
                onClick={() => {
                  setSavingInstruction(true);
                  void store.updateSettings({ startInstruction: instructionDraft.trim() })
                    .then((ok) => { if (ok) store.pushToast(isEn ? 'System instruction saved' : '全局系统指令已保存'); })
                    .finally(() => setSavingInstruction(false));
                }}
              >
                <span>{savingInstruction ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Instruction' : '保存指令')}</span>
              </button>
            </div>
          </div>
        </SettingsSection>
      </div>
    );
  }

  if (subView === 'display') {
    return (
      <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        <DetailTitle title={isEn ? 'Display & Reading' : '对话显示偏好'} onBack={() => setSubView('main')} />

        <SettingsSection>
          <SettingsSwitchRow
            title={t.rowShowTime}
            detail={t.rowShowTimeDetail}
            checked={prefs.chat.showTimestamps}
            onChange={(on) => updateUiPrefs((p) => ({ ...p, chat: { ...p.chat, showTimestamps: on } }))}
          />
          <SettingsDivider />
          <SettingsFieldRow title={t.rowWrapCode} detail={t.rowWrapCodeDetail}>
            <SegmentedControl<OsmatUiPreferences['chat']['wrapCode']>
              ariaLabel={t.rowWrapCode}
              value={prefs.chat.wrapCode}
              onChange={(wrapCode) => updateUiPrefs((prev) => ({ ...prev, chat: { ...prev.chat, wrapCode } }))}
              options={[
                { value: 'auto', label: isEn ? 'Auto' : '自动' },
                { value: 'always', label: isEn ? 'Wrap' : '换行' },
                { value: 'never', label: isEn ? 'Scroll' : '横滚' },
              ]}
            />
          </SettingsFieldRow>
          <SettingsDivider />
          <SettingsSwitchRow
            title={t.rowSuggestions}
            detail={t.rowSuggestionsDetail}
            checked={prefs.chat.suggestedReplies}
            onChange={(on) => updateUiPrefs((p) => ({ ...p, chat: { ...p.chat, suggestedReplies: on } }))}
          />
        </SettingsSection>
      </div>
    );
  }

  const visibleSkills = showMobileOnly ? store.skills : store.skills.filter((s) => s.category !== 'mobile');
  const enabledSkills = visibleSkills.filter((s) => s.enabled).length;
  const readingEnabledCount = [
    prefs.chat.showTimestamps,
    prefs.chat.wrapCode !== 'never',
    prefs.chat.suggestedReplies,
  ].filter(Boolean).length;

  return (
    <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
      <SettingsSection title={isEn ? 'Thinking & Tool Activity' : '思考过程与工具调用'}>
        <SettingsSwitchRow
          title={t.rowShowReasoning}
          detail={
            isPlatformGateway
              ? (isEn
                ? 'When off, hides all thinking blocks across workstation sessions. When on, multiple thinking steps in a turn merge together.'
                : '关闭后隐藏所有思考过程；开启时同一轮多个思考过程自动合并展示')
              : (isEn
                ? 'When off, hides all thinking blocks in Local Osmat & AgentHub. When on, multiple thinking steps in a turn merge together.'
                : '关闭后彻底隐藏所有思考过程（本机与 AgentHub 会话同步生效）；开启时同一轮多个思考过程自动合并展示')
          }
          checked={prefs.chat.showReasoning}
          onChange={(on) => updateUiPrefs((p) => ({ ...p, chat: { ...p.chat, showReasoning: on } }))}
        />
        <SettingsDivider />
        <SettingsSwitchRow
          title={t.rowShowTools}
          detail={
            isEn
              ? 'When off, hides all tool call steps (interactive approvals and questions still appear). When on, tool calls merge with thinking.'
              : '关闭后彻底隐藏工具调用步骤（待审批与提问仍会保留）；开启时与思考过程统一合并折叠'
          }
          checked={prefs.chat.showToolActivity}
          onChange={(on) => updateUiPrefs((p) => ({ ...p, chat: { ...p.chat, showToolActivity: on } }))}
        />
        <SettingsDivider />
        <SettingsSwitchRow
          title={isEn ? 'Merge Steps in Each Turn' : '合并同一轮思考与工具调用'}
          detail={
            isEn
              ? 'Consolidate multiple thinking blocks and tool calls into one collapsible timeline entry'
              : '将同一轮连续出现的思考过程与工具调用合并为单个折叠条，避免刷屏堆叠'
          }
          checked={prefs.chat.mergeAdjacentTools !== false}
          onChange={(on) => updateUiPrefs((p) => ({ ...p, chat: { ...p.chat, mergeAdjacentTools: on } }))}
        />
      </SettingsSection>

      {!isPlatformGateway ? (
        <SettingsSection title={isEn ? 'Osmat context' : 'Osmat 上下文'}>
          <SettingsFieldRow title={isEn ? 'Auto-compact at' : '自动压缩时机'}>
            <SegmentedControl
              ariaLabel={isEn ? 'Auto-compact at' : '自动压缩时机'}
              value={String(prefs.chat.contextPolicy?.thresholdPct ?? 78)}
              onChange={value => updateUiPrefs(p => ({ ...p, chat: { ...p.chat,
                contextPolicy: { ...p.chat.contextPolicy, thresholdPct: Number(value) } } }))}
              options={[
                { value: '0', label: isEn ? 'Agent only' : '模型决定' },
                { value: '65', label: '65%' }, { value: '78', label: '78%' }, { value: '90', label: '90%' },
              ]}
            />
          </SettingsFieldRow>
          <SettingsDivider />
          <SettingsFieldRow title={isEn ? 'Keep recent turns' : '保留最近对话'}
            detail={isEn ? 'Use /compact with a focus to save a checkpoint.' : '输入 /compact 加上要保留的重点，可手动保存检查点。'}>
            <SegmentedControl
              ariaLabel={isEn ? 'Keep recent turns' : '保留最近对话'}
              value={String(prefs.chat.contextPolicy?.keepRecentTurns ?? 2)}
              onChange={value => updateUiPrefs(p => ({ ...p, chat: { ...p.chat,
                contextPolicy: { ...p.chat.contextPolicy, keepRecentTurns: Number(value) } } }))}
              options={['1', '2', '4', '8'].map(value => ({ value, label: isEn ? value : value + ' 轮' }))}
            />
          </SettingsFieldRow>
        </SettingsSection>
      ) : null}

      <SettingsSection title={isEn ? 'Conversation & Sending' : '对话与发送'}>
        <SettingsSwitchRow
          title={isEn ? 'Sync remote drafts' : '跨设备同步远程草稿'}
          detail={isEn ? 'Save unsent text to your gateway. Attachments stay on this device.' : '将远程会话的未发送文字保存在网关，附件仅留在本机'}
          checked={prefs.chat.syncDrafts === true}
          onChange={on => updateUiPrefs(p => ({ ...p, chat: { ...p.chat, syncDrafts: on } }))}
        />
        {draftCapability === 'unsupported' ? (
          <div className="ht-row ht-row-wrap" role="status" data-draft-capability="unsupported" style={{ paddingTop: 0 }}>
            <span className="ht-row-detail" style={{ color: 'var(--remote-ink)' }}>
              {isEn
                ? 'Active gateway does not support shared drafts · Drafts stay on this device'
                : '当前网关不支持草稿同步，草稿仅保存在本机'}
            </span>
          </div>
        ) : null}
        <SettingsDivider />
        <SettingsFieldRow title={t.rowRunningSend} detail={t.rowRunningSendDetail}>
          <SegmentedControl<RunningSendMode>
            ariaLabel={t.rowRunningSend}
            value={prefs.chat.runningSend}
            onChange={(v) => updateUiPrefs((p) => ({ ...p, chat: { ...p.chat, runningSend: v } }))}
            options={[
              { value: 'queue', label: t.sendQueue },
              { value: 'steer', label: t.sendSteer },
            ]}
          />
        </SettingsFieldRow>
      </SettingsSection>

      <SettingsSection title={isPlatformGateway ? (isEn ? 'Reading & Formatting' : '阅读与排版') : (isEn ? 'Agent Capabilities & Reading' : '智能体能力与更多显示')}>
        {!isPlatformGateway ? (
          <>
            <SettingsNavRow
              icon={<IconGlobe size={15} />}
              title={isEn ? 'Web Search' : '联网搜索'}
              detail={isEn ? 'Default search engine, SearXNG endpoint and Brave/Tavily API keys' : '默认搜索源、SearXNG 实例地址与 Brave / Tavily API 密钥'}
              value={formatWebSearchProviderLabel(normalizePublicWebSearchSettings(store.settings.webSearch).defaultProvider, isEn)}
              onClick={() => { captureOpener(); setSubView('web-search'); }}
            />
            <SettingsDivider />
            <SettingsNavRow
              icon={<IconFileText size={15} />}
              title={isEn ? 'Skills & Tools' : '技能与工具'}
              detail={store.connectionMode === 'server-hub' || store.connectionMode === 'android-standalone'
                ? (isEn ? 'Manage skills, tools and workspace memory' : '管理技能、工具范围、工作区记忆和自动整理记忆')
                : (isEn ? 'Manage skills and inspect their registered tool descriptions' : '管理可用技能，点击可查看对应工具与描述')}
              value={isEn ? `${enabledSkills} enabled` : `${enabledSkills} 项启用`}
              onClick={() => { captureOpener(); setSubView('skills'); }}
            />
            <SettingsDivider />
            <SettingsNavRow
              icon={<IconFolder size={15} />}
              title={isEn ? '.Osmat Config & Private Memory' : '.Osmat 本地配置与记忆'}
              detail={isEn ? 'Standard local config file and file-only private agent memory' : '标准配置文件与本地私密记忆目录（仅文件查看）'}
              value=".Osmat"
              onClick={() => { captureOpener(); setSubView('osmat-home'); }}
            />
            <SettingsDivider />
          </>
        ) : null}
        <SettingsNavRow
          icon={<IconSliders size={15} />}
          title={isEn ? 'Reading & Formatting' : '时间戳与排版偏好'}
          detail={isEn ? 'Message timestamps, code block wrapping and follow-up suggestions' : '消息时间戳、代码块自动换行与推荐追问'}
          value={`${readingEnabledCount}/3`}
          onClick={() => { captureOpener(); setSubView('display'); }}
        />
        {onOpenShortcuts ? (
          <>
            <SettingsDivider />
            <SettingsNavRow
              icon={<IconKeyboard size={15} />}
              title={t.shortcutsTitle}
              detail={isEn ? 'View navigation, composer, command palette, and panel shortcuts' : '查看导航、输入、命令面板与窗口快捷键一览'}
              value={(() => {
                const resolved = resolveShortcutEntry('shortcuts-toggle', prefs.keybindings);
                return resolved?.enabled && resolved.bindings[0]
                  ? formatShortcutLabel(resolved.bindings[0])
                  : t.shortcutsDisabledBadge;
              })()}
              onClick={onOpenShortcuts}
            />
          </>
        ) : null}
      </SettingsSection>
    </div>
  );
}

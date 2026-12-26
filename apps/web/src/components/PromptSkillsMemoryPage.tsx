/**
 * Osmat v2.5.6 — Privacy-Respecting Skills & Tools Catalog (`PromptSkillsMemoryPage.tsx`).
 * - Skill cards are collapsed by default, showing only title + concise description + enable switch.
 * - Clicking a skill drills into a clean detail sub-view displaying ONLY its tools and each tool's description
 *   (never dumps raw internal markdown playbooks).
 * - Workspace summaries are loaded only on demand, separately from the private memory files.
 * Author: Tanner
 */
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { analyzeTaskPrompt, buildHarnessToolSchemas, routeTaskAndModel } from '@osmat/harness';
import { DEFAULT_DIY_PROFILE, classifyMagpieModel } from '@osmat/plugins';
import type { CompiledPromptToolDescriptor, SkillCategory, SkillDocument } from '@osmat/protocol';
import { WorkspaceMemoryPanel } from './WorkspaceMemoryPanel';
import { CommandsHubTab } from './CommandsHubTab';
import { useI18n } from '../i18n/messages';
import { loadSkillForEdit, updateProductSession } from '../state/productApiClient';
import type { OsmatProductStore } from '../types/product';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import {
  IconAlertFence,
  IconArrowLeft,
  IconChevronRight,
  IconClose,
  IconCodeLab,
  IconFileText,
  IconPlus,
} from './Icons';
import { SkillInstallPanel } from './SkillInstallPanel';
import { InlineConfirmDelete } from './InlineConfirmDelete';
import { ModernSwitch, ZeroShiftTabs, registerOverlayBackHandler, type TabSpec } from './Primitives';

type HubTabId = 'skills' | 'commands' | 'tools' | 'memory';

const FALLBACK_TOOL_DESCRIPTIONS = {
  glob_files: '按路径模式快速查找工作区内的匹配文件',
  grep_search: '在项目源码中按关键词或正则检索内容与行号',
  code_outline: '提取源码文件的类、函数、接口与符号大纲结构',
  symbol_search: '跨工作区按名称检索函数、类与类型定义位置',
  read_file: '读取指定文件的文本内容与行号片段',
  write_file: '创建或写入工作区文件并自动生成变更快照',
  edit_file: '对已有文件执行精确替换并保留可回滚检查点',
  delete_file: '安全删除工作区文件并自动生成可回滚检查点',
  list_files: '列出工作区目录结构与文件清单',
  exec_shell: '在工作区中执行构建、测试、Git 等命令行操作',
  todo_write: '记录与更新多步骤任务的执行进度清单',
  codemode: '在受限沙箱内批量执行计算与真实工作区编排脚本',
  desktop_inspect: '无焦点干扰地枚举桌面窗口、控件树与离屏截图',
  desktop_act: '在安全护栏下对桌面窗口执行聚焦、UI Automation 控件调用与键鼠操作',
  web_fetch: '抓取公开网页正文、API 文档或纯文本内容并转为结构化摘要',
  web_search: '联网检索公开网页与文档结果并返回摘要与链接',
  skill_view: '按需读取已启用技能的完整执行指引与注意事项',
  skill_manage: '创建、更新或管理工作区自定义技能文档（SKILL.md）',
  context_checkpoint: '主动压缩当前对话上下文并保留关键进展检查点',
  tool_search: '按需检索并激活当前分层中延迟加载的扩展工具',
  delegate_subagent: '派发独立子智能体执行专项只读调研或定向代码修改',
  phone_screen_launch: '在手机端启动目标应用或虚拟屏幕会话',
  phone_screen_observe: '观察手机界面控件索引树并截取屏幕以定位可交互元素',
  phone_screen_act: '按控件索引在手机端执行受护栏保护的点击、输入与滑动',
  android_media_control: '控制手机端系统媒体会话（切歌、暂停、音量等）',
  termux_exec: '在手机端执行内置 Termux / Shizuku 命令行诊断',
  memory_manage: '读写手机本地私有长期记忆（MEMORY.md / USER.md）',
  pc_list_devices: '列出当前在线的电脑工作站（AgentHub Runner）与工作区',
  pc_control: '向指定在线电脑工作站委派命令或远程任务执行',
  remote_phone_list: '列出当前在线的跨端手机节点与已连接 ADB 设备',
  remote_phone_control: '向指定在线手机节点或 ADB 设备委派受控操作',
  magpie_mcp: '调用云端 Magpie MCP 扩展工具与托管服务',
  local_mcp: '调用全局 ~/.Osmat/mcp.json 与工作区 .Osmat/mcp.json 配置的本地 MCP 服务（可在 设置 > 本地 MCP 服务 中查看状态、重连与编辑）',
  team: '组建多个 Agent 的团队，通过共享留言板派活、互相唤醒和汇报',
  schedule_manage: '新建和管理一次性、固定间隔或 cron 定时任务，到点自动运行',
  bg_process: '在工作区内启停长运行后台进程（开发服务器/构建/监听），查看实时日志与发送 stdin',
  android_notifications_read: '读取手机端 Tier 0 本地通知缓冲（自动脱敏支付与密码通知）',
  phone_assist_read: '读取手机端 Tier 1 前台识屏文本快照（无需 Shizuku，受收银台围栏保护）',
  dovet_deliver: '通过 Dovet Relay 向手机或电脑交付最终成品文件',
  dovet_inbox: '查看 Dovet 收件箱中跨端分享的文件与消息',
  dovet_pull: '从 Dovet 收件箱拉取文件到手机本地沙箱工作区',
  dovet_rooms: '列出或参与 Dovet 多端/多智能体协作房间',
} as const satisfies Record<string, string>;

const ANDROID_NATIVE_TOOL_SCHEMAS: ReadonlyArray<CompiledPromptToolDescriptor> = [
  { name: 'list_files', description: FALLBACK_TOOL_DESCRIPTIONS.list_files },
  { name: 'read_file', description: FALLBACK_TOOL_DESCRIPTIONS.read_file },
  { name: 'write_file', description: FALLBACK_TOOL_DESCRIPTIONS.write_file },
  { name: 'edit_file', description: FALLBACK_TOOL_DESCRIPTIONS.edit_file },
  { name: 'delete_file', description: FALLBACK_TOOL_DESCRIPTIONS.delete_file },
  { name: 'grep_search', description: FALLBACK_TOOL_DESCRIPTIONS.grep_search },
  { name: 'web_fetch', description: FALLBACK_TOOL_DESCRIPTIONS.web_fetch },
  { name: 'web_search', description: FALLBACK_TOOL_DESCRIPTIONS.web_search },
  { name: 'skill_view', description: FALLBACK_TOOL_DESCRIPTIONS.skill_view },
  { name: 'android_notifications_read', description: FALLBACK_TOOL_DESCRIPTIONS.android_notifications_read },
  { name: 'phone_assist_read', description: FALLBACK_TOOL_DESCRIPTIONS.phone_assist_read },
  { name: 'exec_shell', description: '在手机内置 POSIX 沙箱终端中执行命令、文件操作与脚本诊断' },
  { name: 'termux_exec', description: FALLBACK_TOOL_DESCRIPTIONS.termux_exec },
  { name: 'phone_screen_launch', description: FALLBACK_TOOL_DESCRIPTIONS.phone_screen_launch },
  { name: 'phone_screen_observe', description: FALLBACK_TOOL_DESCRIPTIONS.phone_screen_observe },
  { name: 'phone_screen_act', description: FALLBACK_TOOL_DESCRIPTIONS.phone_screen_act },
  { name: 'android_media_control', description: FALLBACK_TOOL_DESCRIPTIONS.android_media_control },
  { name: 'memory_manage', description: FALLBACK_TOOL_DESCRIPTIONS.memory_manage },
  { name: 'todo_write', description: FALLBACK_TOOL_DESCRIPTIONS.todo_write },
  { name: 'pc_list_devices', description: FALLBACK_TOOL_DESCRIPTIONS.pc_list_devices },
  { name: 'pc_control', description: FALLBACK_TOOL_DESCRIPTIONS.pc_control },
  { name: 'magpie_mcp', description: FALLBACK_TOOL_DESCRIPTIONS.magpie_mcp },
  { name: 'dovet_deliver', description: FALLBACK_TOOL_DESCRIPTIONS.dovet_deliver },
  { name: 'dovet_inbox', description: FALLBACK_TOOL_DESCRIPTIONS.dovet_inbox },
  { name: 'dovet_pull', description: FALLBACK_TOOL_DESCRIPTIONS.dovet_pull },
  { name: 'dovet_rooms', description: FALLBACK_TOOL_DESCRIPTIONS.dovet_rooms },
];

function classifyToolGroup(name: string): string {
  if (['list_files', 'glob_files', 'grep_search', 'code_outline', 'symbol_search', 'read_file', 'write_file', 'edit_file', 'delete_file'].includes(name)) return '工作区代码';
  if (['exec_shell', 'bg_process', 'schedule_manage', 'team', 'board', 'termux_exec', 'codemode', 'delegate_subagent'].includes(name)) return '终端与沙箱';
  if (name.startsWith('phone_screen_') || name.startsWith('android_') || name === 'phone_assist_read') return '手机控屏';
  if (name.startsWith('desktop_')) return 'Windows 桌面';
  if (name === 'pc_list_devices' || name === 'pc_control' || name === 'remote_phone_list' || name === 'remote_phone_control') return '跨端工作站';
  if (name === 'magpie_mcp' || name === 'local_mcp' || name.startsWith('dovet_')) return '云端与互传';
  return '能力与上下文';
}

function formatSkillScope(skill: Pick<SkillDocument, 'source' | 'builtin'>, isEn: boolean): { label: string; className: string } {
  if (skill.source === 'project') return { label: isEn ? 'Project' : '项目', className: 'pill pill-ok' };
  if (skill.builtin || skill.source === 'builtin') return { label: isEn ? 'Built-in' : '内置', className: 'pill pill-muted' };
  return { label: isEn ? 'Global' : '全局', className: 'pill pill-muted' };
}

export interface PromptSkillsMemoryPageProps {
  store: OsmatProductStore;
  isMobile?: boolean;
  initialTab?: HubTabId;
}

export function PromptSkillsMemoryPage({ store, isMobile = false, initialTab = 'skills' }: PromptSkillsMemoryPageProps) {
  const baseId = useId().replace(/:/g, '');
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [activeTab, setActiveTab] = useState<HubTabId>(initialTab);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [creatingMode, setCreatingMode] = useState<boolean>(false);
  const editRequest = useRef<AbortController | null>(null);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingSkill = editingId !== null && editingId === selectedSkillId;
  const [editName, setEditName] = useState<string>('');
  const [editSummary, setEditSummary] = useState<string>('');
  const [editContent, setEditContent] = useState<string>('');
  const [editAutoLoad, setEditAutoLoad] = useState<boolean>(false);
  const [savingEdit, setSavingEdit] = useState<boolean>(false);
  const [deletingSkill, setDeletingSkill] = useState<boolean>(false);
  const [confirmDelete, setConfirmDelete] = useState<boolean>(false);
  const [editError, setEditError] = useState<string>('');
  const [deleteError, setDeleteError] = useState<string>('');
  const [revokingAllowedTools, setRevokingAllowedTools] = useState<boolean>(false);
  const revokingAllowedToolsRef = useRef<boolean>(false);
  const isAndroidStandalone = store.connectionMode === 'android-standalone';
  const showMobileOnly = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const hasAdbDevices = (store.hostCapabilities.adbDevicesCount ?? 0) > 0;
  const showMobileCapabilities = showMobileOnly || hasAdbDevices;

  const [skillName, setSkillName] = useState<string>('');
  const [skillCategory, setSkillCategory] = useState<SkillCategory>('custom');
  const [skillSummary, setSkillSummary] = useState<string>('');
  const [skillContent, setSkillContent] = useState<string>('');
  const [skillAutoLoad, setSkillAutoLoad] = useState<boolean>(false);
  const [skillError, setSkillError] = useState<string>('');
  const [creatingSkill, setCreatingSkill] = useState<boolean>(false);

  useEffect(() => {
    if (activeTab === 'skills' && !store.compiledPrompt) void store.refreshCompiledPrompt(false);
  }, [activeTab, store.compiledPrompt, store.refreshCompiledPrompt]);

  useEffect(() => {
    if (activeTab === 'tools') void store.refreshCompiledPrompt(true);
  }, [activeTab, store.refreshCompiledPrompt]);

  const handleRevokeAllowedTools = async (targetTool?: string) => {
    const sid = store.activeSession?.sessionId;
    if (!sid || revokingAllowedToolsRef.current) return;
    const nextAllowed = targetTool
      ? (store.activeSession?.allowedTools ?? []).filter((item) => item !== targetTool)
      : [];
    revokingAllowedToolsRef.current = true;
    setRevokingAllowedTools(true);
    try {
      const updated = await updateProductSession(sid, { allowedTools: nextAllowed }).catch(() => null);
      if (!updated) {
        store.pushToast(
          targetTool
            ? (isEn ? `Failed to revoke session approval for ${targetTool}. Please retry.` : `撤销 ${targetTool} 免确认失败，请重试`)
            : (isEn ? 'Failed to clear session pre-approved tools. Please retry.' : '重置本会话工具免确认白名单失败，请重试'),
        );
        return;
      }
      store.pushToast(
        targetTool
          ? (isEn ? `Revoked session approval for ${targetTool}` : `已撤销 ${targetTool} 的本会话免确认`)
          : (isEn ? 'Cleared session pre-approved tools' : '已重置本会话工具免确认白名单'),
      );
      void store.refreshBootstrap();
    } finally {
      revokingAllowedToolsRef.current = false;
      setRevokingAllowedTools(false);
    }
  };

  const handleCreateSkill = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!skillName.trim() || !skillContent.trim() || creatingSkill) return;
    setCreatingSkill(true);
    setSkillError('');
    try {
      const res = await store.createSkill({
        name: skillName.trim(),
        category: skillCategory,
        summary: skillSummary.trim() || skillName.trim(),
        content: skillContent.trim(),
        autoLoad: skillAutoLoad,
      });
      if (res.ok) {
        setSkillName('');
        setSkillSummary('');
        setSkillContent('');
        setSkillAutoLoad(false);
        setCreatingMode(false);
        void store.refreshCompiledPrompt(true);
      } else if (res.error) {
        setSkillError(res.error);
      }
    } finally {
      setCreatingSkill(false);
    }
  };

  const allRegisteredTools = useMemo<ReadonlyArray<CompiledPromptToolDescriptor>>(() => {
    if (store.connectionMode === 'server-hub' && store.compiledPrompt?.registeredTools?.length) {
      return store.compiledPrompt.registeredTools;
    }
    if (isAndroidStandalone) return ANDROID_NATIVE_TOOL_SCHEMAS;
    const modelId = store.selectedModelId || store.models[0]?.id || 'default';
    const found = store.models.find((m) => m.id === modelId);
    const model = found?.modalities?.input ? found : classifyMagpieModel({ id: modelId });
    const surface = store.hostCapabilities.platform === 'android' ? 'android' : 'desktop';
    const decision = routeTaskAndModel(
      model,
      analyzeTaskPrompt('Inspect workspace', surface),
      DEFAULT_DIY_PROFILE,
      'pi-sovereign',
    );
    return buildHarnessToolSchemas({ ...decision, selfCompactionEnabled: true });
  }, [store.connectionMode, store.compiledPrompt?.registeredTools, isAndroidStandalone, store.selectedModelId, store.models, store.hostCapabilities.platform]);

  const toolDescriptionMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const [k, v] of Object.entries(FALLBACK_TOOL_DESCRIPTIONS)) {
      map.set(k, v);
    }
    for (const schema of allRegisteredTools) {
      if (schema.description?.trim()) {
        map.set(schema.name, schema.description.trim());
      }
    }
    return map;
  }, [allRegisteredTools]);

  useEffect(() => {
    setEditingId(null);
    setLoadingEdit(false);
    setSavingEdit(false);
    setDeletingSkill(false);
    setConfirmDelete(false);
    setEditError('');
    setDeleteError('');
    return () => editRequest.current?.abort();
  }, [activeTab, selectedSkillId, store.connectionMode, store.gatewayBaseUrl]);

  const visibleSkills = useMemo(
    () => (showMobileCapabilities ? store.skills : store.skills.filter((s) => s.category !== 'mobile')),
    [showMobileCapabilities, store.skills],
  );

  const selectedSkill = useMemo(
    () => (selectedSkillId ? visibleSkills.find((s) => s.id === selectedSkillId) ?? null : null),
    [selectedSkillId, visibleSkills],
  );

  useEffect(() => {
    if (!creatingMode && !selectedSkill) return;
    return registerOverlayBackHandler(() => {
      if (confirmDelete) {
        setConfirmDelete(false);
      } else if (editingSkill) {
        editRequest.current?.abort();
        setEditingId(null);
        setEditError('');
      } else if (selectedSkill) {
        setSelectedSkillId(null);
      } else if (creatingMode) {
        setCreatingMode(false);
        setSkillError('');
      }
    });
  }, [confirmDelete, creatingMode, editingSkill, selectedSkill]);

  const displayedTools = useMemo(
    () =>
      allRegisteredTools.filter(
        (schema) =>
          showMobileCapabilities ||
          (!schema.name.startsWith('phone_screen_') && !schema.name.startsWith('android_') && schema.name !== 'termux_exec'),
      ),
    [allRegisteredTools, showMobileCapabilities],
  );

  const groupedTools = useMemo(() => {
    const buckets = new Map<string, CompiledPromptToolDescriptor[]>();
    for (const schema of displayedTools) {
      const grp = classifyToolGroup(schema.name);
      const list = buckets.get(grp) ?? [];
      list.push(schema);
      buckets.set(grp, list);
    }
    return Array.from(buckets.entries());
  }, [displayedTools]);

  const activeToolSet = useMemo(
    () => new Set(isAndroidStandalone ? ANDROID_NATIVE_TOOL_SCHEMAS.map((t) => t.name) : (store.compiledPrompt?.activeToolNames ?? [])),
    [isAndroidStandalone, store.compiledPrompt?.activeToolNames],
  );
  const deferredToolSet = useMemo(() => {
    if (isAndroidStandalone) return new Set<string>();
    const set = new Set<string>();
    for (const name of store.compiledPrompt?.deferredToolNames ?? []) {
      if (!activeToolSet.has(name)) set.add(name);
    }
    return set;
  }, [isAndroidStandalone, store.compiledPrompt?.deferredToolNames, activeToolSet]);
  const displayedActiveCount = useMemo(
    () => displayedTools.filter((t) => activeToolSet.has(t.name)).length,
    [displayedTools, activeToolSet],
  );
  const displayedDeferredCount = useMemo(
    () => displayedTools.filter((t) => !activeToolSet.has(t.name) && deferredToolSet.has(t.name)).length,
    [displayedTools, activeToolSet, deferredToolSet],
  );
  const tabs = useMemo<ReadonlyArray<TabSpec<HubTabId>>>(() => [
    { id: 'skills', label: isEn ? 'Skills' : '技能库', badge: `${visibleSkills.filter((s) => s.enabled).length}` },
    { id: 'commands', label: isEn ? 'Commands' : '命令', badge: `${store.commands?.length ?? 0}` },
    { id: 'tools', label: isEn ? 'Tools' : '工具范围' },
    ...(store.connectionMode === 'server-hub' || isAndroidStandalone ? [{ id: 'memory' as const, label: isEn ? 'Memory' : '记忆' }] : []),
  ], [isEn, visibleSkills, store.commands, store.connectionMode, isAndroidStandalone]);

  return (
    <div className="product-subpage-inner">
      <div className="card" style={{ paddingTop: 12 }}>
        <ZeroShiftTabs
          ariaLabel={isEn ? 'Skills and tools' : '技能库与工具范围'}
          tabs={tabs}
          activeTab={activeTab}
          onSelect={(next) => {
            setActiveTab(next);
            setSelectedSkillId(null);
            setCreatingMode(false);
            setEditingId(null);
            setConfirmDelete(false);
            setEditError('');
            setDeleteError('');
          }}
          minHeight={420}
        >
          {(tab) => {
            if (tab === 'commands') {
              return activeTab === tab ? <CommandsHubTab store={store} isEn={isEn} /> : null;
            }
            if (tab === 'memory') {
              const root = isAndroidStandalone ? '' : store.activeSession?.workspacePath || store.selectedWorkspacePath || '';
              return activeTab === tab
                ? <WorkspaceMemoryPanel key={JSON.stringify([store.gatewayBaseUrl, root])} store={store} root={root} en={isEn} />
                : null;
            }
            if (tab === 'skills') {
              if (creatingMode) {
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <div className="settings-sub-back-bar">
                      <button type="button" className="btn btn-compact btn-subtle" onClick={() => setCreatingMode(false)}>
                        <IconArrowLeft size={14} />
                        <span>{isEn ? 'Back to Skills' : '返回技能列表'}</span>
                      </button>
                      <strong>{isEn ? 'Add Custom Skill' : '添加自定义技能'}</strong>
                    </div>

                    <form onSubmit={(e) => void handleCreateSkill(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div className="grid-2" style={{ gap: 10 }}>
                        <div className="field-shell">
                          <label htmlFor={`${baseId}-sk-name`} className="visually-hidden">{isEn ? 'Skill name' : '技能名称'}</label>
                          <input id={`${baseId}-sk-name`} type="text" className="field-input" placeholder={isEn ? 'Skill name (e.g. Nightly Order Check)' : '技能名称（例如：晚间订单巡检）'} value={skillName} onChange={(e) => setSkillName(e.target.value)} />
                        </div>
                        <div className="field-shell">
                          <label htmlFor={`${baseId}-sk-cat`} className="muted-text" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>{isEn ? 'Category' : '分类'}</label>
                          <select id={`${baseId}-sk-cat`} className="field-select" value={skillCategory} onChange={(e) => setSkillCategory(e.target.value as SkillCategory)}>
                            <option value="custom">{isEn ? 'Custom' : '自定义'}</option>
                            {showMobileOnly ? <option value="mobile">{isEn ? 'Mobile' : '手机控屏'}</option> : null}
                            <option value="code">{isEn ? 'Code' : '代码工程'}</option>
                            <option value="desktop">{isEn ? 'Desktop' : '电脑桌面'}</option>
                            <option value="devops">{isEn ? 'DevOps' : '终端运维'}</option>
                          </select>
                        </div>
                      </div>
                      <div className="field-shell">
                        <label htmlFor={`${baseId}-sk-sum`} className="visually-hidden">{isEn ? 'Skill summary' : '技能摘要'}</label>
                        <input id={`${baseId}-sk-sum`} type="text" className="field-input" placeholder={isEn ? 'One-line description of what this skill does' : '一句话说明这项技能的用途'} value={skillSummary} onChange={(e) => setSkillSummary(e.target.value)} />
                      </div>
                      <div className="field-shell" style={{ alignItems: 'stretch' }}>
                        <label htmlFor={`${baseId}-sk-body`} className="visually-hidden">{isEn ? 'Skill instructions' : '技能步骤说明'}</label>
                        <textarea id={`${baseId}-sk-body`} className="field-textarea mono" rows={4} placeholder={isEn ? 'Write step-by-step instructions and guardrails…' : '按步骤写明执行流程与注意事项…'} value={skillContent} onChange={(e) => setSkillContent(e.target.value)} />
                      </div>
                      {skillError ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78125rem', color: 'var(--danger-ink)' }}>
                          <IconAlertFence size={14} /><span>{skillError}</span>
                        </div>
                      ) : null}
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: '0.8125rem' }}>
                          <ModernSwitch
                            checked={skillAutoLoad}
                            onChange={setSkillAutoLoad}
                            ariaLabel={isEn ? 'Auto-load in every conversation' : '每次对话自动加载'}
                          />
                          <span>{isEn ? 'Auto-load in every conversation' : '每次对话自动加载'}</span>
                        </div>
                        <button type="submit" className="btn btn-primary btn-compact" disabled={creatingSkill || !skillName.trim() || !skillContent.trim()}>
                          <IconPlus size={13} /><span>{creatingSkill ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Skill' : '保存技能')}</span>
                        </button>
                      </div>
                    </form>
                  </div>
                );
              }

              if (selectedSkill) {
                const skillTools = selectedSkill.requiresTools.map((toolName) => ({
                  name: toolName,
                  description:
                    toolDescriptionMap.get(toolName) ||
                    (isEn ? 'Built-in capability invoked by this skill' : '该技能调用的内置执行工具'),
                }));

                const startEditCustomSkill = async () => {
                  editRequest.current?.abort();
                  const request = new AbortController();
                  editRequest.current = request;
                  setConfirmDelete(false);
                  setLoadingEdit(true);
                  setEditError('');
                  setDeleteError('');
                  const target = await loadSkillForEdit(selectedSkill, request.signal, store.selectedWorkspacePath);
                  if (request.signal.aborted) return;
                  setLoadingEdit(false);
                  if (!target) {
                    store.pushToast(isEn ? 'Could not load skill instructions. Try again.' : '技能正文加载失败，请重试');
                    return;
                  }
                  setEditName(target.name);
                  setEditSummary(target.summary);
                  setEditContent(target.content);
                  setEditAutoLoad(target.autoLoad);
                  setEditingId(target.id);
                };

                const submitEditCustomSkill = async (e: FormEvent<HTMLFormElement>) => {
                  e.preventDefault();
                  const request = editRequest.current;
                  if (!request || request.signal.aborted || !editingSkill || !editName.trim() || !editContent.trim() || savingEdit) return;
                  setSavingEdit(true);
                  setEditError('');
                  try {
                    const res = await store.patchSkill(selectedSkill.id, {
                      name: editName.trim(),
                      summary: editSummary.trim() || editName.trim(),
                      content: editContent.trim(),
                      autoLoad: editAutoLoad,
                    });
                    if (request.signal.aborted) return;
                    if (res.ok) {
                      setEditingId(null);
                      void store.refreshCompiledPrompt(true);
                    } else if (res.error) setEditError(res.error);
                  } finally {
                    if (!request.signal.aborted) setSavingEdit(false);
                  }
                };

                const isProjectSkill = selectedSkill.source === 'project';
                const scopeBadge = formatSkillScope(selectedSkill, isEn);

                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    <div className="settings-sub-back-bar" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <button type="button" className="btn btn-compact btn-subtle" onClick={() => setSelectedSkillId(null)}>
                          <IconArrowLeft size={14} />
                          <span>{isEn ? 'Back to Skills' : '返回技能列表'}</span>
                        </button>
                        <strong>{selectedSkill.name}</strong>
                        <span className={scopeBadge.className}>{scopeBadge.label}</span>
                      </div>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <ModernSwitch
                          checked={selectedSkill.enabled}
                          disabled={selectedSkill.scanStatus === 'blocked' || isProjectSkill}
                          ariaLabel={selectedSkill.name}
                          onChange={(on) => { void store.toggleSkill(selectedSkill.id, on).then(() => store.refreshCompiledPrompt(true)); }}
                        />
                        {!selectedSkill.builtin && !isProjectSkill ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-compact btn-subtle"
                              disabled={loadingEdit || savingEdit || deletingSkill}
                              onClick={() => {
                                setConfirmDelete(false);
                                if (editingSkill) setEditingId(null);
                                else void startEditCustomSkill();
                              }}
                            >
                              {loadingEdit ? (isEn ? 'Loading…' : '加载中…') : editingSkill ? (isEn ? 'Cancel' : '取消编辑') : (isEn ? 'Edit' : '编辑')}
                            </button>
                            <InlineConfirmDelete
                              confirming={confirmDelete}
                              busy={deletingSkill}
                              disabled={loadingEdit || savingEdit}
                              isEn={isEn}
                              onArm={() => {
                                setDeleteError('');
                                setConfirmDelete(true);
                              }}
                              onCancel={() => setConfirmDelete(false)}
                              onConfirm={async () => {
                                if (deletingSkill) return;
                                setDeletingSkill(true);
                                setConfirmDelete(false);
                                setDeleteError('');
                                try {
                                  const res = await store.deleteSkill(selectedSkill.id);
                                  if (res.ok) {
                                    setEditingId(null);
                                    setSelectedSkillId(null);
                                    void store.refreshCompiledPrompt(true);
                                  } else {
                                    setDeleteError(res.error || (isEn ? 'Could not delete skill. Try again.' : '删除技能失败，请重试'));
                                  }
                                } finally {
                                  setDeletingSkill(false);
                                }
                              }}
                            />
                          </>
                        ) : null}
                      </div>
                    </div>

                    {deleteError ? (
                      <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78125rem', color: 'var(--danger-ink)' }}>
                        <IconAlertFence size={14} /><span>{deleteError}</span>
                      </div>
                    ) : null}

                    {editingSkill && !selectedSkill.builtin && !isProjectSkill ? (
                      <form onSubmit={(e) => void submitEditCustomSkill(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        <div className="field-shell">
                          <label htmlFor={`${baseId}-edit-name`} className="visually-hidden">{isEn ? 'Skill name' : '技能名称'}</label>
                          <input id={`${baseId}-edit-name`} type="text" className="field-input" value={editName} onChange={(e) => setEditName(e.target.value)} />
                        </div>
                        <div className="field-shell">
                          <label htmlFor={`${baseId}-edit-sum`} className="visually-hidden">{isEn ? 'Skill summary' : '技能摘要'}</label>
                          <input id={`${baseId}-edit-sum`} type="text" className="field-input" value={editSummary} onChange={(e) => setEditSummary(e.target.value)} />
                        </div>
                        <div className="field-shell" style={{ alignItems: 'stretch' }}>
                          <label htmlFor={`${baseId}-edit-body`} className="visually-hidden">{isEn ? 'Skill instructions' : '技能步骤说明'}</label>
                          <textarea id={`${baseId}-edit-body`} className="field-textarea mono" rows={6} value={editContent} onChange={(e) => setEditContent(e.target.value)} />
                        </div>
                        {editError ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.78125rem', color: 'var(--danger-ink)' }}>
                            <IconAlertFence size={14} /><span>{editError}</span>
                          </div>
                        ) : null}
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: '0.8125rem' }}>
                            <ModernSwitch
                              checked={editAutoLoad}
                              onChange={setEditAutoLoad}
                              ariaLabel={isEn ? 'Auto-load in every conversation' : '每次对话自动加载'}
                            />
                            <span>{isEn ? 'Auto-load in every conversation' : '每次对话自动加载'}</span>
                          </div>
                          <button type="submit" className="btn btn-primary btn-compact" disabled={savingEdit || !editName.trim() || !editContent.trim()}>
                            <span>{savingEdit ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Changes' : '保存修改')}</span>
                          </button>
                        </div>
                      </form>
                    ) : (
                      <>
                        <p className="muted-text" style={{ margin: 0, fontSize: '0.84375rem', lineHeight: 1.55 }}>
                          {selectedSkill.summary}
                        </p>
                        {isProjectSkill ? (
                          <div className="stat-tile" style={{ fontSize: '0.78125rem' }}>
                            <span className="muted-text">
                              {isEn
                                ? 'Project-scoped skill (read-only). Edit .Osmat/skills/ directly in the workspace.'
                                : '项目级技能为只读，请在当前工作区 .Osmat/skills/ 目录中直接编辑。'}
                            </span>
                          </div>
                        ) : null}
                      </>
                    )}

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <strong style={{ fontSize: '0.875rem' }}>
                          {isEn ? `Tools (${skillTools.length})` : `包含工具（${skillTools.length}）`}
                        </strong>
                      </div>

                      {skillTools.length === 0 ? (
                        <div className="stat-tile">
                          <span className="muted-text" style={{ fontSize: '0.8125rem' }}>
                            {isEn
                              ? 'This skill provides conversational guidance without requiring dedicated tools.'
                              : '该技能为纯对话策略引导，不额外依赖专用工具。'}
                          </span>
                        </div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          {skillTools.map((tool) => (
                            <div key={tool.name} className="stat-tile" style={{ gap: 4 }}>
                              <code style={{ fontWeight: 600, fontSize: '0.8125rem', color: 'var(--cds-clay-ink)' }}>
                                {tool.name}
                              </code>
                              <span className="muted-text" style={{ fontSize: '0.8125rem', lineHeight: 1.5 }}>
                                {tool.description}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              }

              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="ht-section-card">
                    {visibleSkills.map((skill, idx) => {
                      const scopeBadge = formatSkillScope(skill, isEn);
                      return (
                      <div key={skill.id}>
                        {idx > 0 ? <div className="ht-divider" /> : null}
                        <div className="ht-row" style={{ padding: 0, gap: 0 }}>
                          <button
                            type="button"
                            className="ht-row ht-row-interactive"
                            style={{ flex: 1, minWidth: 0, paddingRight: 10 }}
                            onClick={() => setSelectedSkillId(skill.id)}
                          >
                            <span className="ht-icon-tile">
                              <IconFileText size={15} />
                            </span>
                            <span className="ht-row-main">
                              <span className="ht-row-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <span>{skill.name}</span>
                                <span className={scopeBadge.className}>{scopeBadge.label}</span>
                              </span>
                              <span className="ht-row-detail">{skill.summary}</span>
                            </span>
                            <span className="ht-row-end">
                              <IconChevronRight size={15} />
                            </span>
                          </button>
                          <div style={{ display: 'inline-flex', alignItems: 'center', paddingRight: 16, flexShrink: 0 }}>
                            <ModernSwitch
                              checked={skill.enabled}
                              disabled={skill.scanStatus === 'blocked' || skill.source === 'project'}
                              ariaLabel={`${isEn ? 'Enable' : '启用'} ${skill.name}`}
                              onChange={(on) => { void store.toggleSkill(skill.id, on).then(() => store.refreshCompiledPrompt(true)); }}
                            />
                          </div>
                        </div>
                      </div>
                      );
                    })}
                  </div>

                  {store.connectionMode === 'server-hub' ? (
                    <SkillInstallPanel onInstalled={() => { void store.refreshBootstrap().then(() => store.refreshCompiledPrompt(true)); }} />
                  ) : null}

                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle"
                      onClick={() => setCreatingMode(true)}
                    >
                      <IconPlus size={14} />
                      <span>{isEn ? 'Add Custom Skill' : '添加自定义技能'}</span>
                    </button>
                  </div>
                </div>
              );
            }

            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    <IconCodeLab size={16} />
                    <strong style={{ fontSize: '0.90625rem' }}>
                      {isEn ? `Registered Tools (${displayedTools.length})` : `已注册工具集（共 ${displayedTools.length} 项）`}
                    </strong>
                  </div>
                  <div style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                    <span className="pill pill-ok tabular">
                      {isEn ? `${displayedActiveCount} active` : `当前分层已启用 ${displayedActiveCount} 项`}
                    </span>
                    {displayedDeferredCount > 0 ? (
                      <span className="pill pill-muted tabular">
                        {isEn ? `${displayedDeferredCount} deferred` : `按需加载 ${displayedDeferredCount} 项`}
                      </span>
                    ) : null}
                  </div>
                </div>
                {store.activeSession?.allowedTools && store.activeSession.allowedTools.length > 0 ? (
                  <div className="stat-tile session-allowed-tools-bar" data-session-allowed-tools="true">
                    <div className="session-allowed-tools-content">
                      <span className="muted-text" style={{ fontSize: '0.78125rem' }}>
                        {isEn ? 'Session pre-approved tools:' : '本会话已免确认工具：'}
                      </span>
                      <div className="session-allowed-tools-chips">
                        {store.activeSession.allowedTools.map((toolName) => (
                          <span key={toolName} className="session-allowed-tool-chip" data-allowed-tool={toolName}>
                            <code>{toolName}</code>
                            <button
                              type="button"
                              className="session-allowed-tool-remove"
                              disabled={revokingAllowedTools}
                              aria-label={isEn ? `Revoke ${toolName}` : `撤销 ${toolName} 免确认`}
                              title={isEn ? `Revoke ${toolName}` : `撤销 ${toolName} 免确认`}
                              onClick={() => { void handleRevokeAllowedTools(toolName); }}
                            >
                              <IconClose size={11} />
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle"
                      disabled={revokingAllowedTools}
                      aria-busy={revokingAllowedTools || undefined}
                      onClick={() => { void handleRevokeAllowedTools(); }}
                    >
                      <span>
                        {revokingAllowedTools
                          ? (isEn ? 'Revoking...' : '重置中...')
                          : (isEn ? 'Revoke All' : '重置免确认')}
                      </span>
                    </button>
                  </div>
                ) : null}
                {groupedTools.map(([groupName, items]) => (
                  <section key={groupName} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <h2 style={{ margin: 0, fontSize: '0.84375rem', fontWeight: 600, color: 'var(--remote-secondary)' }}>{groupName}（{items.length}）</h2>
                    <div className="grid-2" style={{ gap: 10 }}>
                      {items.map((schema) => {
                        const isActive = activeToolSet.has(schema.name);
                        const isDeferred = !isActive && deferredToolSet.has(schema.name);
                        const description =
                          schema.description?.trim() ||
                          toolDescriptionMap.get(schema.name) ||
                          (isEn ? 'Runtime tool registered by server' : '服务端注册的运行时工具');
                        return (
                          <div key={schema.name} className="stat-tile" style={{ gap: 4 }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                              <code style={{ fontWeight: 600, fontSize: '0.8125rem', color: 'var(--cds-clay-ink)' }}>{schema.name}</code>
                              {isActive ? (
                                <span className="pill pill-ok">{isEn ? 'Active' : '已启用'}</span>
                              ) : isDeferred ? (
                                <span className="pill pill-muted">{isEn ? 'Deferred' : '按需加载'}</span>
                              ) : null}
                            </div>
                            <span className="muted-text" style={{ fontSize: '0.78125rem' }}>{description}</span>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
            );
          }}
        </ZeroShiftTabs>
      </div>
    </div>
  );
}

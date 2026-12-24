/**
 * Osmat — Bilingual (`zh` / `en`) Tool Catalog Descriptions & Group Classifications (`toolsCatalogMessages.ts`).
 * Split from `PromptSkillsMemoryPage.tsx` and `messages.ts` to keep every module well below 800 lines.
 * Author: Tanner
 */
import type { CompiledPromptToolDescriptor } from '@osmat/protocol';
import type { OsmatLocale } from './messages';

export const TOOL_DESCRIPTIONS_ZH = {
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
  local_mcp: '调用 ~/.Osmat/mcp.json 配置的本地 stdio 或 Streamable HTTP MCP 服务',
  bg_process: '在工作区内启停长运行后台进程（开发服务器/构建/监听），查看实时日志与发送 stdin',
  android_notifications_read: '读取手机端 Tier 0 本地通知缓冲（自动脱敏支付与密码通知）',
  phone_assist_read: '读取手机端 Tier 1 前台识屏文本快照（无需 Shizuku，受收银台围栏保护）',
  dovet_deliver: '通过 Dovet Relay 向手机或电脑交付最终成品文件',
  dovet_inbox: '查看 Dovet 收件箱中跨端分享的文件与消息',
  dovet_pull: '从 Dovet 收件箱拉取文件到手机本地沙箱工作区',
  dovet_rooms: '列出或参与 Dovet 多端/多智能体协作房间',
} as const satisfies Record<string, string>;

export const TOOL_DESCRIPTIONS_EN = {
  glob_files: 'Find workspace files quickly by glob path pattern',
  grep_search: 'Search project source code by keyword or regex with line numbers',
  code_outline: 'Extract classes, functions, interfaces, and symbol outlines from source files',
  symbol_search: 'Search function, class, and type definitions across the workspace by name',
  read_file: 'Read text contents and line ranges from a specified file',
  write_file: 'Create or overwrite a workspace file with an automatic rollback snapshot',
  edit_file: 'Apply targeted replacements to an existing file with a rollback checkpoint',
  delete_file: 'Safely delete a workspace file with an automatic rollback checkpoint',
  list_files: 'List workspace directory structure and file entries',
  exec_shell: 'Run build, test, Git, and other shell commands in the workspace',
  todo_write: 'Record and update multi-step task progress items',
  codemode: 'Run batched computations and workspace orchestration scripts in a restricted sandbox',
  desktop_inspect: 'Enumerate desktop windows, UI trees, and off-screen captures without stealing focus',
  desktop_act: 'Focus desktop windows and invoke UI Automation controls or keyboard/mouse under guardrails',
  web_fetch: 'Fetch public web pages, API docs, or plain text into a structured summary',
  web_search: 'Search public web pages and documentation and return summaries with links',
  skill_view: 'Load the full instructions and guidelines of an enabled skill on demand',
  skill_manage: 'Create, update, or manage custom workspace skill documents (SKILL.md)',
  context_checkpoint: 'Compact the current conversation context while preserving key progress checkpoints',
  tool_search: 'Search and activate deferred extension tools for the current tier on demand',
  delegate_subagent: 'Dispatch an isolated subagent for focused read-only research or targeted code edits',
  phone_screen_launch: 'Launch a target app or virtual display session on the phone',
  phone_screen_observe: 'Inspect the phone UI element index tree and capture the screen to locate controls',
  phone_screen_act: 'Perform guarded tap, input, and swipe actions on the phone by element index',
  android_media_control: 'Control system media playback on the phone (skip, play/pause, volume)',
  termux_exec: 'Run built-in Termux / Shizuku shell diagnostics on the phone',
  memory_manage: 'Read and write private local long-term memory on the device (MEMORY.md / USER.md)',
  pc_list_devices: 'List online desktop workstations (AgentHub Runners) and their workspaces',
  pc_control: 'Delegate commands or remote tasks to a specific online desktop workstation',
  remote_phone_list: 'List online cross-device phone nodes and connected ADB devices',
  remote_phone_control: 'Delegate controlled actions to an online phone node or connected ADB device',
  magpie_mcp: 'Invoke cloud Magpie MCP extension tools and hosted services',
  local_mcp: 'Invoke local stdio or Streamable HTTP MCP services configured in ~/.Osmat/mcp.json',
  bg_process: 'Start or stop long-running workspace background processes, inspect logs, and send stdin',
  android_notifications_read: 'Read the Tier 0 local notification buffer on the phone (auto-redacts payment and password alerts)',
  phone_assist_read: 'Read Tier 1 foreground screen text snapshots on the phone (no Shizuku required, guarded by CashierHardFence)',
  dovet_deliver: 'Deliver final output files to a phone or computer via Dovet Relay',
  dovet_inbox: 'Inspect files and messages shared across devices in the Dovet inbox',
  dovet_pull: 'Pull files from the Dovet inbox into the local phone sandbox workspace',
  dovet_rooms: 'List or join multi-device and multi-agent Dovet collaboration rooms',
} as const satisfies Record<keyof typeof TOOL_DESCRIPTIONS_ZH, string>;

const ANDROID_EXEC_SHELL_DESC = {
  zh: '在手机内置 POSIX 沙箱终端中执行命令、文件操作与脚本诊断',
  en: 'Run commands, file operations, and script diagnostics inside the built-in POSIX sandbox shell on the phone',
} as const;

const ANDROID_NATIVE_TOOL_NAMES = [
  'list_files',
  'read_file',
  'write_file',
  'edit_file',
  'delete_file',
  'grep_search',
  'web_fetch',
  'web_search',
  'skill_view',
  'android_notifications_read',
  'phone_assist_read',
  'exec_shell',
  'termux_exec',
  'phone_screen_launch',
  'phone_screen_observe',
  'phone_screen_act',
  'android_media_control',
  'memory_manage',
  'todo_write',
  'pc_list_devices',
  'pc_control',
  'magpie_mcp',
  'dovet_deliver',
  'dovet_inbox',
  'dovet_pull',
  'dovet_rooms',
] as const satisfies ReadonlyArray<keyof typeof TOOL_DESCRIPTIONS_ZH>;

export const TOOL_GROUPS_ZH = {
  workspace: '工作区代码',
  terminal: '终端与沙箱',
  phone: '手机控屏',
  windows: 'Windows 桌面',
  workstation: '跨端工作站',
  cloud: '云端与互传',
  context: '能力与上下文',
} as const;

export const TOOL_GROUPS_EN = {
  workspace: 'Workspace Code',
  terminal: 'Terminal & Sandbox',
  phone: 'Phone Screen Control',
  windows: 'Windows Desktop',
  workstation: 'Cross-Device Workstations',
  cloud: 'Cloud & Transfer',
  context: 'Capabilities & Context',
} as const;

export function getToolDescription(name: string, locale: OsmatLocale, androidOverride = false): string | undefined {
  if (androidOverride && name === 'exec_shell') return ANDROID_EXEC_SHELL_DESC[locale];
  const map: Record<string, string> = locale === 'en' ? TOOL_DESCRIPTIONS_EN : TOOL_DESCRIPTIONS_ZH;
  return map[name];
}

export function getAndroidNativeToolSchemas(locale: OsmatLocale): ReadonlyArray<CompiledPromptToolDescriptor> {
  return ANDROID_NATIVE_TOOL_NAMES.map((name) => ({
    name,
    description: getToolDescription(name, locale, true) ?? '',
  }));
}

export function classifyToolGroup(name: string, locale: OsmatLocale = 'zh'): string {
  const groups = locale === 'en' ? TOOL_GROUPS_EN : TOOL_GROUPS_ZH;
  if (['list_files', 'glob_files', 'grep_search', 'code_outline', 'symbol_search', 'read_file', 'write_file', 'edit_file', 'delete_file'].includes(name)) {
    return groups.workspace;
  }
  if (['exec_shell', 'bg_process', 'termux_exec', 'codemode', 'delegate_subagent'].includes(name)) {
    return groups.terminal;
  }
  if (name.startsWith('phone_screen_') || name.startsWith('android_') || name === 'phone_assist_read') {
    return groups.phone;
  }
  if (name.startsWith('desktop_')) return groups.windows;
  if (name === 'pc_list_devices' || name === 'pc_control' || name === 'remote_phone_list' || name === 'remote_phone_control') {
    return groups.workstation;
  }
  if (name === 'magpie_mcp' || name === 'local_mcp' || name.startsWith('dovet_')) return groups.cloud;
  return groups.context;
}

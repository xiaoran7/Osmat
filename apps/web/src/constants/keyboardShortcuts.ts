/**
 * Osmat — Central Keyboard Shortcuts Registry & Platform Formatter (`keyboardShortcuts.ts`).
 * Single source of truth for global, navigation, composer, command palette, and panel shortcuts.
 * Author: Tanner
 */

export type ShortcutPlatform = 'mac' | 'other';

export type ShortcutGroupId = 'navigation' | 'chat-composer' | 'command-palette' | 'window-panels';

export type ShortcutKeyToken =
  | 'Mod'
  | 'Ctrl'
  | 'Shift'
  | 'Alt'
  | 'Enter'
  | 'Tab'
  | 'Escape'
  | 'ArrowUp'
  | 'ArrowDown'
  | 'Backspace'
  | 'Delete'
  | 'Space'
  | '/'
  | '.'
  | ','
  | ';'
  | "'"
  | '['
  | ']'
  | '\\'
  | '-'
  | '='
  | '`'
  | '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9'
  | 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'J' | 'K' | 'L' | 'M'
  | 'N' | 'O' | 'P' | 'Q' | 'R' | 'S' | 'T' | 'U' | 'V' | 'W' | 'X' | 'Y' | 'Z'
  | 'F1' | 'F2' | 'F3' | 'F4' | 'F5' | 'F6' | 'F7' | 'F8' | 'F9' | 'F10' | 'F11' | 'F12';

export interface LocalizedText {
  readonly en: string;
  readonly zh: string;
}

export interface ShortcutEntry {
  readonly id: string;
  readonly group: ShortcutGroupId;
  readonly label: LocalizedText;
  readonly bindings: readonly (readonly ShortcutKeyToken[])[];
  readonly keywords: string;
  readonly customizable?: boolean;
}

export interface ShortcutGroupMeta {
  readonly id: ShortcutGroupId;
  readonly label: LocalizedText;
}

export interface FilteredShortcutGroup<T extends ShortcutEntry = ShortcutEntry> {
  readonly group: ShortcutGroupMeta;
  readonly entries: readonly T[];
}

export const SHORTCUT_GROUPS: readonly ShortcutGroupMeta[] = [
  { id: 'navigation', label: { en: 'Navigation', zh: '导航' } },
  { id: 'chat-composer', label: { en: 'Chat & Composer', zh: '对话与输入' } },
  { id: 'command-palette', label: { en: 'Command Palette', zh: '命令面板' } },
  { id: 'window-panels', label: { en: 'Window & Panels', zh: '窗口与面板' } },
];

export const KEYBOARD_SHORTCUTS: readonly ShortcutEntry[] = [
  // Navigation
  {
    id: 'nav-sidebar-search',
    group: 'navigation',
    label: { en: 'Search chats and messages', zh: '搜索会话和消息' },
    bindings: [['Alt', '1'], ['Alt', '2']],
    keywords: 'sidebar search conversations chats list 侧栏 搜索 全部对话 列表',
    customizable: true,
  },
  {
    id: 'nav-open-dovet',
    group: 'navigation',
    label: { en: 'Open Dovet transfer stage', zh: '打开 Dovet 互传舞台' },
    bindings: [['Alt', '3']],
    keywords: 'dovet transfer stage plugin 互传 舞台 插件',
    customizable: true,
  },

  // Chat & Composer
  {
    id: 'composer-send',
    group: 'chat-composer',
    label: { en: 'Send message (or accept autocomplete)', zh: '发送消息（或确认补全）' },
    bindings: [['Enter']],
    keywords: 'send submit prompt message autocomplete 发送 提交 补全',
  },
  {
    id: 'composer-newline',
    group: 'chat-composer',
    label: { en: 'Insert newline in composer', zh: '在输入框中换行' },
    bindings: [['Shift', 'Enter']],
    keywords: 'newline line break composer 换行 输入',
  },
  {
    id: 'composer-model-effort',
    group: 'chat-composer',
    label: { en: 'Switch model & thinking effort', zh: '切换模型与思考强度' },
    bindings: [['Ctrl', 'Shift', 'M']],
    keywords: 'model effort thinking reasoning switch 模型 思考 强度 切换',
    customizable: true,
  },
  {
    id: 'chat-find',
    group: 'chat-composer',
    label: { en: 'Find in current conversation', zh: '在当前对话中查找' },
    bindings: [['Mod', 'F']],
    keywords: 'find search chat timeline messages 查找 搜索 对话',
    customizable: true,
  },
  {
    id: 'composer-autocomplete',
    group: 'chat-composer',
    label: { en: 'Navigate & accept slash or file autocomplete', zh: '切换与确认斜杠或文件补全' },
    bindings: [['ArrowUp'], ['ArrowDown'], ['Tab']],
    keywords: 'slash command file mention autocomplete 补全 斜杠 文件',
  },

  // Command Palette
  {
    id: 'cmdk-toggle',
    group: 'command-palette',
    label: { en: 'Open or close Command Palette', zh: '打开或关闭命令面板' },
    bindings: [['Mod', 'K']],
    keywords: 'command palette quick open search actions 命令面板 快捷命令',
    customizable: true,
  },
  {
    id: 'cmdk-navigate',
    group: 'command-palette',
    label: { en: 'Move selection in Command Palette', zh: '在命令面板中上下选择' },
    bindings: [['ArrowUp'], ['ArrowDown']],
    keywords: 'command palette move select list 上下 选择 列表',
  },
  {
    id: 'cmdk-run',
    group: 'command-palette',
    label: { en: 'Run selected command', zh: '执行当前选中的命令' },
    bindings: [['Enter']],
    keywords: 'command palette run execute confirm 执行 确认',
  },
  {
    id: 'shortcuts-toggle',
    group: 'command-palette',
    label: { en: 'Open or close Keyboard Shortcuts', zh: '打开或关闭快捷键列表' },
    bindings: [['Mod', '/']],
    keywords: 'keyboard shortcuts cheatsheet hotkeys help 快捷键 键盘 帮助',
    customizable: true,
  },

  // Window & Panels
  {
    id: 'panel-left-sidebar',
    group: 'window-panels',
    label: { en: 'Toggle left conversations sidebar', zh: '展开或收起左侧对话栏' },
    bindings: [['Mod', 'B']],
    keywords: 'left sidebar drawer collapse expand 左侧栏 抽屉 收起 展开',
    customizable: true,
  },
  {
    id: 'panel-right-sidebar',
    group: 'window-panels',
    label: { en: 'Toggle right context panel', zh: '展开或收起右侧概览栏' },
    bindings: [['Mod', 'I']],
    keywords: 'right sidebar context overview panel 右侧栏 概览 面板',
    customizable: true,
  },
  {
    id: 'panel-dismiss',
    group: 'window-panels',
    label: { en: 'Dismiss active modal, panel, or overlay', zh: '关闭当前弹窗、面板或返回上级' },
    bindings: [['Escape']],
    keywords: 'escape esc close dismiss back modal dialog 关闭 退出 返回 弹窗',
  },
];

export interface NavigatorPlatformLike {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
}

export function detectShortcutPlatform(nav?: NavigatorPlatformLike | null): ShortcutPlatform {
  const source = nav === undefined ? (typeof navigator !== 'undefined' ? (navigator as NavigatorPlatformLike) : null) : nav;
  if (!source) return 'other';
  const raw = `${source.userAgentData?.platform ?? ''} ${source.platform ?? ''} ${source.userAgent ?? ''}`;
  return /mac|iphone|ipad|ipod/i.test(raw) ? 'mac' : 'other';
}

export function formatShortcutKey(token: ShortcutKeyToken, platform: ShortcutPlatform = detectShortcutPlatform()): string {
  switch (token) {
    case 'Mod':
      return platform === 'mac' ? 'Cmd' : 'Ctrl';
    case 'Alt':
      return platform === 'mac' ? 'Option' : 'Alt';
    case 'Escape':
      return 'Esc';
    case 'ArrowUp':
      return '↑';
    case 'ArrowDown':
      return '↓';
    default:
      return token;
  }
}

export function formatShortcutKeys(
  keys: readonly ShortcutKeyToken[],
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string[] {
  return keys.map((token) => formatShortcutKey(token, platform));
}

export function formatShortcutLabel(
  keys: readonly ShortcutKeyToken[],
  platform: ShortcutPlatform = detectShortcutPlatform(),
): string {
  return formatShortcutKeys(keys, platform).join('+');
}

function buildSearchHaystack(entry: ShortcutEntry, group: ShortcutGroupMeta): string {
  const macBindings = entry.bindings.map((b) => formatShortcutLabel(b, 'mac')).join(' ');
  const otherBindings = entry.bindings.map((b) => formatShortcutLabel(b, 'other')).join(' ');
  const rawTokens = entry.bindings.flat().join(' ');
  return `${entry.label.en} ${entry.label.zh} ${group.label.en} ${group.label.zh} ${entry.keywords} ${macBindings} ${otherBindings} ${rawTokens}`.toLowerCase();
}

export interface ShortcutFilterCapabilities<T extends ShortcutEntry = ShortcutEntry> {
  dovetEnabled?: boolean;
  hasActiveChat?: boolean;
  entries?: readonly T[];
}

export function filterShortcutGroups<T extends ShortcutEntry = ShortcutEntry>(
  query: string,
  capabilities: ShortcutFilterCapabilities<T> = {},
): FilteredShortcutGroup<T>[] {
  const { dovetEnabled = true, hasActiveChat = true, entries } = capabilities;
  const source = (entries ?? KEYBOARD_SHORTCUTS) as readonly T[];
  const q = query.trim().toLowerCase();
  const result: FilteredShortcutGroup<T>[] = [];
  for (const group of SHORTCUT_GROUPS) {
    const matched = source.filter((entry) => {
      if (entry.group !== group.id) return false;
      if (!dovetEnabled && entry.id === 'nav-open-dovet') return false;
      if (!hasActiveChat && entry.id === 'chat-find') return false;
      if (!q) return true;
      return buildSearchHaystack(entry, group).includes(q);
    });
    if (matched.length > 0) {
      result.push({ group, entries: matched });
    }
  }
  return result;
}

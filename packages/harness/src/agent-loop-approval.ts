import type {
  AutoApproveCategory,
  AutoApproveSettings,
  HarnessDecision,
  PermissionPolicy,
  ToolApprovalRequest,
  WireToolCall,
} from '@osmat/protocol';

/**
 * Pure isomorphic permission-policy and tool-approval evaluation for `runAdaptiveAgentLoop`.
 * Fail-closed in `strict` mode: only explicit read-only tools and read-only actions are exempt.
 * Supports optional user-configured `autoApprove` category tightening without loosening strict or high-risk gates.
 * Zero `node:*` or DOM imports.
 * Author: Tanner
 */

export const CATASTROPHIC_SHELL_RE =
  /(?:\b(?:format-volume|diskpart|mkfs(?:\.[a-z0-9]+)?|shutdown\s+(?:\/[sr]|-[hr])|reboot|poweroff|reg\s+delete\s+hklm|bcdedit|cipher\s+\/w)\b|\bformat\s+[a-z]:|\brm\s+(?:-[a-z]*[rf][a-z]*\s+-[a-z]*[rf][a-z]*|-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*|--recursive\s+--force|--force\s+--recursive)\s+(?:\/(?:\s|$|\*)|\*|[a-z]:\\?(?:\s|$))|\bdel\s+(?:\/[fsq]\s+){2,}[a-z]:\\|\bremove-item\b[^\n]*(?:-recurse[^\n]*[a-z]:\\|[a-z]:\\[^\n]*-recurse))/i;

export const HIGH_RISK_SHELL_RE =
  /(?:\b(?:rm\s+-[a-z]*r[a-z]*|remove-item\b[^\n]*-recurse|del\s+\/s|rmdir\s+\/s|git\s+push\b|git\s+reset\s+--hard\b|git\s+clean\s+-[a-z]*f[a-z]*|reg\s+(?:add|delete)|sc(?:\.exe)?\s+(?:stop|delete|config)|stop-process\b|taskkill\b|netsh\b|icacls\b|takeown\b|schtasks\b|curl\b[^\n]*(?:-X\s*(?:POST|PUT|DELETE|PATCH)|--data|-d\s)|invoke-webrequest\b[^\n]*-method\s+(?:post|put|delete|patch))\b)/i;

export const NON_SESSION_BYPASSABLE_APPROVAL_CODES: ReadonlySet<string> = new Set([
  'CATASTROPHIC_SHELL_COMMAND',
  'HIGH_RISK_SHELL_APPROVAL',
  'DELETE_FILE_APPROVAL',
  'DESKTOP_ACT_APPROVAL',
  'DELEGATE_WRITE_SUBAGENT_APPROVAL',
  'SCHEDULE_TASK_APPROVAL',
  'TEAM_MEMBER_APPROVAL',
  'BOARD_CARD_APPROVAL',
]);

const STRICT_READONLY_TOOLS = new Set([
  // Built-in read-only tools
  'list_files',
  'glob_files',
  'grep_search',
  'code_outline',
  'symbol_search',
  'read_file',
  'web_fetch',
  'web_search',
  'skill_view',
  'desktop_inspect',
  'phone_screen_observe',
  'tool_search',
  'context_checkpoint',
  'todo_write',
  // Known read-only extra tools
  'pc_list_devices',
  'remote_phone_list',
  'dovet_inbox',
  'dovet_rooms',
]);

const STRICT_READONLY_ACTIONS = new Map<string, ReadonlySet<string>>([
  ['pc_control', new Set(['system_status', 'remote_control_info', 'read_session'])],
  ['magpie_mcp', new Set(['list_tools'])],
  ['local_mcp', new Set(['list_tools'])],
  ['remote_phone_control', new Set(['observe'])],
  ['bg_process', new Set(['list', 'logs'])],
  ['memory_manage', new Set(['read'])],
  ['skill_manage', new Set(['list'])],
  ['android_media_control', new Set(['status'])],
  ['schedule_manage', new Set(['list'])],
  ['board', new Set(['list'])],
]);

const HIGH_RISK_STRICT_TOOLS = new Set([
  'exec_shell',
  'delete_file',
  'desktop_act',
  'pc_control',
  'magpie_mcp',
  'local_mcp',
  'remote_phone_control',
  'phone_screen_act',
  'phone_screen_launch',
]);

const READ_ONLY_FILE_TOOLS = new Set([
  'read_file',
  'list_files',
  'glob_files',
  'grep_search',
  'code_outline',
  'symbol_search',
  'skill_view',
]);

const WORKSPACE_EDIT_TOOLS = new Set([
  'write_file',
  'edit_file',
]);

const WEB_ACCESS_TOOLS = new Set([
  'web_fetch',
  'web_search',
]);

const MCP_TOOL_NAME_RE = /^(?:mcp[_:-]|.*_mcp$)/i;

export function classifyToolApprovalCategory(
  call: WireToolCall,
  extraToolAliases?: ReadonlyMap<string, string>,
): AutoApproveCategory | null {
  const canonicalName = resolveCanonicalToolName(call.name, extraToolAliases);
  if (READ_ONLY_FILE_TOOLS.has(canonicalName)) return 'readOnlyFiles';
  if (WORKSPACE_EDIT_TOOLS.has(canonicalName)) return 'workspaceEdits';
  if (WEB_ACCESS_TOOLS.has(canonicalName)) return 'webAccess';
  if (canonicalName === 'magpie_mcp' || canonicalName === 'local_mcp' || MCP_TOOL_NAME_RE.test(canonicalName)) {
    return 'mcpTools';
  }
  if (canonicalName === 'exec_shell' || canonicalName === 'termux_exec' || canonicalName === 'codemode') {
    return 'safeShellCommands';
  }
  if (canonicalName === 'bg_process' && readTrimmedString(call.input.action) === 'start') {
    return 'safeShellCommands';
  }
  return null;
}

export function resolvePermissionPolicy(
  explicitPolicy: PermissionPolicy | undefined,
  decision: HarnessDecision,
): PermissionPolicy {
  if (
    explicitPolicy === 'strict'
    || explicitPolicy === 'full'
    || explicitPolicy === 'auto'
    || explicitPolicy === 'plan'
  ) {
    return explicitPolicy;
  }
  if (decision.requestedMode === 'omo-guarded') return 'strict';
  if (decision.requestedMode === 'pi-sovereign') return 'full';
  return 'auto';
}

export function resolveCanonicalToolName(
  toolName: string,
  extraToolAliases?: ReadonlyMap<string, string>,
): string {
  const mapped = extraToolAliases?.get(toolName);
  if (mapped) return mapped;
  if (toolName.startsWith('extra__')) {
    const stripped = toolName.slice('extra__'.length).replace(/__\d+$/, '');
    if (stripped.length > 0) return stripped;
  }
  return toolName;
}

function isAliasedExtraTool(
  toolName: string,
  extraToolAliases?: ReadonlyMap<string, string>,
): boolean {
  return Boolean(extraToolAliases?.has(toolName) || toolName.startsWith('extra__'));
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function extractShellCommand(
  canonicalName: string,
  action: string,
  input: Record<string, unknown>,
): string {
  if (canonicalName === 'exec_shell' || canonicalName === 'termux_exec') {
    return typeof input.command === 'string' ? input.command : '';
  }
  if (canonicalName === 'bg_process' && action === 'start') {
    return typeof input.command === 'string' ? input.command : '';
  }
  if (canonicalName === 'remote_phone_control' && action === 'termux_exec') {
    const nested = input.params;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const cmd = (nested as Record<string, unknown>).command;
      return typeof cmd === 'string' ? cmd : '';
    }
  }
  return '';
}

function isStrictReadonlyCall(
  canonicalName: string,
  action: string,
  input: Record<string, unknown>,
): boolean {
  if (STRICT_READONLY_TOOLS.has(canonicalName)) return true;
  if (canonicalName === 'delegate_subagent') return input.readonly !== false;
  const allowedActions = STRICT_READONLY_ACTIONS.get(canonicalName);
  return Boolean(allowedActions && action && allowedActions.has(action));
}

export function isStrictReadonlyToolName(toolName: string): boolean {
  return STRICT_READONLY_TOOLS.has(toolName);
}

export function isReadonlyToolCall(
  call: Pick<WireToolCall, 'name' | 'input'>,
  extraToolAliases?: ReadonlyMap<string, string>,
): boolean {
  if (isAliasedExtraTool(call.name, extraToolAliases)) return false;
  const action = readTrimmedString(call.input.action);
  return isStrictReadonlyCall(call.name, action, call.input);
}

function describeStrictApprovalTarget(
  canonicalName: string,
  exposedName: string,
  action: string,
  cmd: string,
  input: Record<string, unknown>,
): string {
  if (canonicalName === 'magpie_mcp' || canonicalName === 'local_mcp') {
    const server = readTrimmedString(input.server);
    const mcpTool = readTrimmedString(input.tool);
    if (server && mcpTool) return `${server}/${mcpTool}`;
    if (server) return `${server} (${action || 'call_tool'})`;
    if (mcpTool) return mcpTool;
    return action || 'call_tool';
  }
  if (canonicalName === 'pc_control') {
    const runnerId = readTrimmedString(input.runnerId);
    const act = action || 'unknown';
    return runnerId ? `${act} on ${runnerId}` : act;
  }
  if (canonicalName === 'remote_phone_control') {
    const nodeId = readTrimmedString(input.nodeId);
    const act = action || 'unknown';
    const base = cmd ? `${act}: ${cmd.slice(0, 120)}` : act;
    return nodeId ? `${base} (${nodeId})` : base;
  }
  if (canonicalName === 'phone_screen_launch') {
    const pkg = readTrimmedString(input.packageName);
    if (pkg) return pkg;
  }
  if (canonicalName === 'dovet_deliver' || canonicalName === 'dovet_pull') {
    const path = readTrimmedString(input.path);
    const room = readTrimmedString(input.room);
    if (path && room) return `${path} (room=${room})`;
    if (path) return path;
    if (room) return `room=${room}`;
  }
  if (typeof input.path === 'string' && input.path.length > 0) return input.path;
  if (cmd) return cmd.slice(0, 120);
  if (typeof input.url === 'string' && input.url.trim()) return input.url.trim().slice(0, 120);
  if (typeof input.query === 'string' && input.query.trim()) return input.query.trim().slice(0, 120);
  if (action) return action;
  return exposedName;
}

export function resolveEffectiveSessionAllowedTools(
  localAllowedTools: ReadonlySet<string>,
  getSessionAllowedTools?: () => readonly string[] | ReadonlySet<string>,
): ReadonlySet<string> {
  if (!getSessionAllowedTools) return localAllowedTools;
  const live = getSessionAllowedTools();
  return live instanceof Set ? live : new Set(live);
}

export function evaluateToolApprovalRequirement(params: {
  call: WireToolCall;
  policy: PermissionPolicy;
  sessionAllowedTools: ReadonlySet<string>;
  autoApprove?: AutoApproveSettings;
  extraToolAliases?: ReadonlyMap<string, string>;
}): Omit<ToolApprovalRequest, 'toolCallId' | 'toolName' | 'input'> | null {
  const { call, policy, sessionAllowedTools, autoApprove, extraToolAliases } = params;
  if (policy === 'plan') return null;
  const canonicalName = resolveCanonicalToolName(call.name, extraToolAliases);
  const action = readTrimmedString(call.input.action);
  const cmd = extractShellCommand(canonicalName, action, call.input);

  if (cmd && CATASTROPHIC_SHELL_RE.test(cmd)) {
    return {
      code: 'CATASTROPHIC_SHELL_COMMAND',
      risk: 'critical',
      reason: `High-impact system command requires explicit confirmation: ${cmd.slice(0, 140)}`,
    };
  }

  if (policy !== 'full') {
    if (canonicalName === 'delegate_subagent' && call.input.readonly === false) {
      return {
        code: 'DELEGATE_WRITE_SUBAGENT_APPROVAL',
        risk: 'high',
        reason: `Confirm delegating writable subagent "${String(call.input.role ?? 'Specialist')}": ${String(call.input.task ?? '').slice(0, 120)}`,
      };
    }

    if (canonicalName === 'schedule_manage' && ['create', 'update', 'delete', 'run'].includes(action)) {
      return {
        code: 'SCHEDULE_TASK_APPROVAL',
        risk: 'high',
        reason: `Confirm unattended task "${String(call.input.name ?? call.input.id ?? '')}" (${String(call.input.schedule ?? action)}): ${String(call.input.prompt ?? '').slice(0, 120)}`,
      };
    }

    if (canonicalName === 'team' && action === 'spawn') {
      return {
        code: 'TEAM_MEMBER_APPROVAL',
        risk: 'high',
        reason: `Confirm background team member "${String(call.input.name ?? '')}": ${String(call.input.task ?? '').slice(0, 120)}`,
      };
    }

    // Cards run unattended, and with automatic runs on an added card starts at once.
    if (canonicalName === 'board' && action !== 'list') {
      const cards = Array.isArray(call.input.cards) ? call.input.cards.map((card) => String(card?.title ?? '')).join(', ') : '';
      return {
        code: 'BOARD_CARD_APPROVAL',
        risk: 'high',
        reason: `Confirm task board ${action || String(call.input.action ?? '')}: ${(cards || String(call.input.text ?? call.input.title ?? call.input.id ?? '')).slice(0, 160)}`,
      };
    }

    if (canonicalName === 'delete_file') {
      return {
        code: 'DELETE_FILE_APPROVAL',
        risk: 'high',
        reason: `Confirm deleting workspace file "${String(call.input.path ?? '')}".`,
      };
    }

    if (canonicalName === 'desktop_act') {
      return {
        code: 'DESKTOP_ACT_APPROVAL',
        risk: 'high',
        reason: `Confirm Windows desktop actuation "${action || String(call.input.action ?? '')}" on window ${String(call.input.hwnd ?? '')}.`,
      };
    }

    if (cmd && HIGH_RISK_SHELL_RE.test(cmd)) {
      return {
        code: 'HIGH_RISK_SHELL_APPROVAL',
        risk: 'high',
        reason: `Confirm high-risk command: ${cmd.slice(0, 140)}`,
      };
    }
  }

  if (sessionAllowedTools.has(call.name)) {
    return null;
  }

  if (policy === 'strict') {
    if (isAliasedExtraTool(call.name, extraToolAliases) || !isStrictReadonlyCall(call.name, action, call.input)) {
      const target = describeStrictApprovalTarget(canonicalName, call.name, action, cmd, call.input);
      return {
        code: 'STRICT_MODE_APPROVAL',
        risk: HIGH_RISK_STRICT_TOOLS.has(canonicalName) ? 'high' : 'medium',
        reason: `Strict mode requires confirmation before ${canonicalName}: ${target}`,
      };
    }
  }

  if (policy !== 'full' && autoApprove) {
    const category = classifyToolApprovalCategory(call, extraToolAliases);
    if (category && !autoApprove[category]) {
      const target = describeStrictApprovalTarget(canonicalName, call.name, action, cmd, call.input);
      return {
        code: 'CATEGORY_APPROVAL_REQUIRED',
        risk: category === 'mcpTools' || canonicalName === 'exec_shell' ? 'high' : 'medium',
        reason: `Auto-approve for ${category} is off; confirm ${canonicalName}: ${target}`,
      };
    }
  }

  return null;
}

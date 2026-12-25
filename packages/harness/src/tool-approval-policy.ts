import type {
  AutoApproveCategory,
  AutoApproveSettings,
  HarnessDecision,
  PermissionPolicy,
  ToolApprovalRequest,
  WireToolCall,
} from '@osmat/protocol';

/**
 * Pure isomorphic tool approval policy evaluation (`tool-approval-policy.ts`).
 * Maps tool calls to user-configurable auto-approve categories while keeping
 * catastrophic shell commands and high-impact destructive/unattended actions gated.
 * Author: Tanner
 */

export const CATASTROPHIC_SHELL_RE =
  /(?:\b(?:format-volume|diskpart|mkfs(?:\.[a-z0-9]+)?|shutdown\s+(?:\/[sr]|-[hr])|reboot|poweroff|reg\s+delete\s+hklm|bcdedit|cipher\s+\/w)\b|\bformat\s+[a-z]:|\brm\s+(?:-[a-z]*[rf][a-z]*\s+-[a-z]*[rf][a-z]*|-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*|--recursive\s+--force|--force\s+--recursive)\s+(?:\/(?:\s|$|\*)|\*|[a-z]:\\?(?:\s|$))|\bdel\s+(?:\/[fsq]\s+){2,}[a-z]:\\|\bremove-item\b[^\n]*(?:-recurse[^\n]*[a-z]:\\|[a-z]:\\[^\n]*-recurse))/i;

export const HIGH_RISK_SHELL_RE =
  /(?:\b(?:rm\s+-[a-z]*r|remove-item\b[^\n]*-recurse|del\s+\/s|rmdir\s+\/s|git\s+push\b|git\s+reset\s+--hard\b|git\s+clean\s+-[a-z]*f|reg\s+(?:add|delete)|sc(?:\.exe)?\s+(?:stop|delete|config)|stop-process\b|taskkill\b|netsh\b|icacls\b|takeown\b|schtasks\b|curl\b[^\n]*(?:-X\s*(?:POST|PUT|DELETE|PATCH)|--data|-d\s)|invoke-webrequest\b[^\n]*-method\s+(?:post|put|delete|patch))\b)/i;

export const STRICT_APPROVAL_TOOLS = new Set([
  'write_file',
  'edit_file',
  'delete_file',
  'exec_shell',
  'bg_process',
  'termux_exec',
  'codemode',
  'desktop_act',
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

function extractShellCommand(call: WireToolCall): string {
  const isBgStart =
    call.name === 'bg_process' &&
    typeof call.input.action === 'string' &&
    call.input.action.trim() === 'start';
  if (call.name === 'exec_shell' || call.name === 'termux_exec' || isBgStart) {
    return String(call.input.command ?? '');
  }
  return '';
}

function formatApprovalTarget(call: WireToolCall, cmd: string): string {
  if (typeof call.input.path === 'string' && call.input.path.trim()) return call.input.path;
  if (cmd) return cmd.slice(0, 120);
  if (typeof call.input.url === 'string' && call.input.url.trim()) return call.input.url.slice(0, 120);
  if (typeof call.input.query === 'string' && call.input.query.trim()) return call.input.query.slice(0, 120);
  if (typeof call.input.tool === 'string' && call.input.tool.trim()) {
    const server = typeof call.input.server === 'string' && call.input.server.trim() ? `${call.input.server}:` : '';
    return `${server}${call.input.tool}`;
  }
  if (typeof call.input.action === 'string' && call.input.action.trim()) return call.input.action;
  return call.name;
}

export function classifyToolApprovalCategory(call: WireToolCall): AutoApproveCategory | null {
  if (READ_ONLY_FILE_TOOLS.has(call.name)) return 'readOnlyFiles';
  if (WORKSPACE_EDIT_TOOLS.has(call.name)) return 'workspaceEdits';
  if (WEB_ACCESS_TOOLS.has(call.name)) return 'webAccess';
  if (call.name === 'magpie_mcp' || call.name === 'local_mcp' || MCP_TOOL_NAME_RE.test(call.name)) {
    return 'mcpTools';
  }
  if (call.name === 'exec_shell' || call.name === 'termux_exec' || call.name === 'codemode') {
    return 'safeShellCommands';
  }
  if (call.name === 'bg_process') {
    const action = typeof call.input.action === 'string' ? call.input.action.trim() : '';
    if (action === 'start') return 'safeShellCommands';
  }
  return null;
}

export function resolvePermissionPolicy(
  explicitPolicy: PermissionPolicy | undefined,
  decision: HarnessDecision,
): PermissionPolicy {
  if (explicitPolicy === 'auto' || explicitPolicy === 'full' || explicitPolicy === 'strict') {
    return explicitPolicy;
  }
  if (decision.requestedMode === 'omo-guarded') return 'strict';
  if (decision.requestedMode === 'pi-sovereign') return 'full';
  return 'auto';
}

export function evaluateToolApprovalRequirement(params: {
  call: WireToolCall;
  policy: PermissionPolicy;
  sessionAllowedTools: Set<string>;
  autoApprove?: AutoApproveSettings;
}): Omit<ToolApprovalRequest, 'toolCallId' | 'toolName' | 'input'> | null {
  const { call, policy, sessionAllowedTools, autoApprove } = params;
  const cmd = extractShellCommand(call);

  if (cmd && CATASTROPHIC_SHELL_RE.test(cmd)) {
    return {
      code: 'CATASTROPHIC_SHELL_COMMAND',
      risk: 'critical',
      reason: `High-impact system command requires explicit confirmation: ${cmd.slice(0, 140)}`,
    };
  }

  if (sessionAllowedTools.has(call.name)) return null;
  if (policy === 'full') return null;

  if (call.name === 'delegate_subagent' && call.input.readonly === false) {
    return {
      code: 'DELEGATE_WRITE_SUBAGENT_APPROVAL',
      risk: 'high',
      reason: `Confirm delegating writable subagent "${String(call.input.role ?? 'Specialist')}": ${String(call.input.task ?? '').slice(0, 120)}`,
    };
  }

  if (call.name === 'schedule_manage' && ['create', 'update', 'delete', 'run'].includes(String(call.input.action))) {
    return {
      code: 'SCHEDULE_TASK_APPROVAL',
      risk: 'high',
      reason: `Confirm unattended task "${String(call.input.name ?? call.input.id ?? '')}" (${String(call.input.schedule ?? call.input.action)}): ${String(call.input.prompt ?? '').slice(0, 120)}`,
    };
  }

  if (call.name === 'team' && call.input.action === 'spawn') {
    return {
      code: 'TEAM_MEMBER_APPROVAL',
      risk: 'high',
      reason: `Confirm background team member "${String(call.input.name ?? '')}": ${String(call.input.task ?? '').slice(0, 120)}`,
    };
  }

  // Cards run unattended, and with automatic runs on an added card starts at once.
  if (call.name === 'board' && call.input.action !== 'list') {
    const cards = Array.isArray(call.input.cards) ? call.input.cards.map((card) => String(card?.title ?? '')).join(', ') : '';
    return {
      code: 'BOARD_CARD_APPROVAL',
      risk: 'high',
      reason: `Confirm task board ${String(call.input.action)}: ${(cards || String(call.input.text ?? call.input.title ?? call.input.id ?? '')).slice(0, 160)}`,
    };
  }

  if (call.name === 'delete_file') {
    if (policy === 'strict') {
      return {
        code: 'STRICT_MODE_APPROVAL',
        risk: 'high',
        reason: `Strict mode requires confirmation before delete_file: ${formatApprovalTarget(call, cmd)}`,
      };
    }
    return {
      code: 'DELETE_FILE_APPROVAL',
      risk: 'high',
      reason: `Confirm deleting workspace file "${String(call.input.path ?? '')}".`,
    };
  }

  if (call.name === 'desktop_act') {
    if (policy === 'strict') {
      return {
        code: 'STRICT_MODE_APPROVAL',
        risk: 'high',
        reason: `Strict mode requires confirmation before desktop_act: ${formatApprovalTarget(call, cmd)}`,
      };
    }
    return {
      code: 'DESKTOP_ACT_APPROVAL',
      risk: 'high',
      reason: `Confirm Windows desktop actuation "${String(call.input.action ?? '')}" on window ${String(call.input.hwnd ?? '')}.`,
    };
  }

  if (cmd && HIGH_RISK_SHELL_RE.test(cmd)) {
    if (policy === 'strict') {
      return {
        code: 'STRICT_MODE_APPROVAL',
        risk: call.name === 'exec_shell' ? 'high' : 'medium',
        reason: `Strict mode requires confirmation before ${call.name}: ${cmd.slice(0, 120)}`,
      };
    }
    return {
      code: 'HIGH_RISK_SHELL_APPROVAL',
      risk: 'high',
      reason: `Confirm high-risk command: ${cmd.slice(0, 140)}`,
    };
  }

  if (autoApprove) {
    const category = classifyToolApprovalCategory(call);
    if (category) {
      if (autoApprove[category]) return null;
      const target = formatApprovalTarget(call, cmd);
      if (policy === 'strict' && STRICT_APPROVAL_TOOLS.has(call.name)) {
        return {
          code: 'STRICT_MODE_APPROVAL',
          risk: call.name === 'exec_shell' ? 'high' : 'medium',
          reason: `Strict mode requires confirmation before ${call.name}: ${target}`,
        };
      }
      return {
        code: 'CATEGORY_APPROVAL_REQUIRED',
        risk: category === 'mcpTools' || call.name === 'exec_shell' ? 'high' : 'medium',
        reason: `Auto-approve for ${category} is off; confirm ${call.name}: ${target}`,
      };
    }
  }

  if (policy === 'strict' && STRICT_APPROVAL_TOOLS.has(call.name)) {
    return {
      code: 'STRICT_MODE_APPROVAL',
      risk: call.name === 'exec_shell' ? 'high' : 'medium',
      reason: `Strict mode requires confirmation before ${call.name}: ${formatApprovalTarget(call, cmd)}`,
    };
  }

  return null;
}

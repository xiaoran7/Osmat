/**
 * Isomorphic privacy redaction helpers for sensitive cross-device/private tool outputs.
 * Pure TypeScript ESM (zero `node:*` or DOM imports).
 * Author: Tanner
 */

export const PRIVATE_TOOL_OUTPUT_NAMES = ['pc_control', 'remote_phone_control'] as const;

const PRIVATE_TOOL_OUTPUT_SET = new Set<string>(PRIVATE_TOOL_OUTPUT_NAMES);

export interface ToolOutputRedactionOptions {
  isError?: boolean;
  status?: string;
  maxLength?: number;
}

export function isPrivateToolOutput(toolName: string | undefined | null): boolean {
  if (typeof toolName !== 'string') return false;
  return PRIVATE_TOOL_OUTPUT_SET.has(toolName.trim().toLowerCase());
}

export function formatRedactedToolOutput(
  toolName: string | undefined | null,
  rawContent: string,
  options: ToolOutputRedactionOptions = {},
): string {
  const safeContent = typeof rawContent === 'string' ? rawContent : '';
  if (!isPrivateToolOutput(toolName)) {
    return typeof options.maxLength === 'number' && options.maxLength >= 0
      ? safeContent.slice(0, options.maxLength)
      : safeContent;
  }
  const normalizedName = toolName!.trim().toLowerCase();
  if (safeContent.startsWith('[Redacted ') || safeContent.startsWith('[Folded ')) {
    return safeContent;
  }

  const parts: string[] = [];
  let parsedStatus = options.status;
  try {
    const parsed = JSON.parse(safeContent) as {
      ok?: unknown;
      code?: unknown;
      data?: {
        status?: unknown;
        state?: unknown;
        cursor?: unknown;
        replies?: unknown;
      };
    } | null;
    if (parsed && typeof parsed === 'object') {
      const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : undefined;
      if (typeof data?.status === 'string' && data.status.trim()) {
        parsedStatus = data.status.trim();
      } else if (typeof parsed.ok === 'boolean' && !parsedStatus) {
        parsedStatus = parsed.ok ? 'ok' : 'failed';
      }
      if (typeof data?.state === 'string' && data.state.trim()) {
        parts.push(`state=${data.state.trim()}`);
      }
      if (typeof data?.cursor === 'number' && Number.isSafeInteger(data.cursor)) {
        parts.push(`cursor=${data.cursor}`);
      }
      if (Array.isArray(data?.replies)) {
        parts.push(`replies=${data.replies.length}`);
      }
      if (typeof parsed.code === 'string' && parsed.code.trim()) {
        parts.push(`code=${parsed.code.trim()}`);
      }
    }
  } catch {
    // Non-JSON private output: never include raw text in summary.
  }

  const effectiveStatus = options.isError ? 'failed' : (parsedStatus || 'completed');
  const meta = [`status=${effectiveStatus}`, ...parts].join(', ');
  return `[Redacted ${normalizedName} output: ${meta}]`;
}

export function formatToolEndPreview(
  toolName: string | undefined | null,
  content: string,
  options: ToolOutputRedactionOptions = {},
): string {
  return formatRedactedToolOutput(toolName, content, {
    ...options,
    maxLength: options.maxLength ?? 600,
  });
}

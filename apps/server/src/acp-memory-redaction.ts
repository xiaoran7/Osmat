/**
 * Deterministic private-memory redaction formatter for ACP streams and history (`acp-memory-redaction.ts`).
 * Enforces the Osmat memory privacy invariant: private memory bodies (`MEMORY.md`, `USER.md`, and
 * `memory_manage` tool payloads) are never expanded by default; clients receive only memory name,
 * a short summary, and an on-demand view entrypoint.
 * Author: Tanner
 */

const MEMORY_MANAGE_TOOL_RE = /^(?:extra__)?memory_manage(?:__[a-z0-9_-]+)?$/i;
const TRUNCATED_MEMORY_MARKER_RE =
  /(?:\\?"target\\?"\s*:\s*\\?"(?:MEMORY|USER)\.md\\?"|\\?"(?:memoryMd|userMd|memories|memoryName|memoryBody)\\?"\s*:)/;
const TRUNCATED_TARGET_RE = /\\?"target\\?"\s*:\s*\\?"(MEMORY\.md|USER\.md)\\?"/;
const ALREADY_REDACTED_RAW_RE = /^\s*\{\s*"redacted"\s*:\s*true\b/;
const MAX_REDACTION_SCAN_DEPTH = 4;
export const DEFAULT_MEMORY_VIEW_ENTRYPOINT = 'GET /v1/memory';

export interface RedactedMemoryEnvelope {
  redacted: true;
  name: string;
  summary: string;
  view: string;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function tryParseJsonValue(raw: string | undefined): unknown {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function tryParseJsonRecord(raw: string | undefined): Record<string, unknown> | null {
  return asRecord(tryParseJsonValue(raw));
}

function isRedactedEnvelopeRecord(parsed: Record<string, unknown>): boolean {
  return (
    parsed.redacted === true &&
    typeof parsed.name === 'string' &&
    typeof parsed.view === 'string'
  );
}

function hasDirectMemoryMarker(rec: Record<string, unknown>): boolean {
  if (rec.target === 'MEMORY.md' || rec.target === 'USER.md') return true;
  if (typeof rec.memoryMd === 'string' || typeof rec.userMd === 'string') return true;
  if (Array.isArray(rec.memories)) return true;
  if (typeof rec.memoryName === 'string' || typeof rec.memoryBody === 'string') return true;
  return false;
}

function hasTruncatedMemoryMarker(rawText: string | undefined): boolean {
  if (!rawText) return false;
  const trimmed = rawText.trim();
  if (!trimmed || ALREADY_REDACTED_RAW_RE.test(trimmed)) return false;
  return TRUNCATED_MEMORY_MARKER_RE.test(trimmed);
}

function extractTruncatedTarget(rawText: string | undefined): string | undefined {
  if (!rawText) return undefined;
  return TRUNCATED_TARGET_RE.exec(rawText)?.[1];
}

function findMemoryBearingRecord(val: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > MAX_REDACTION_SCAN_DEPTH || val === null || val === undefined) return null;
  if (typeof val === 'string') {
    if (depth === 0) return null;
    const nested = tryParseJsonValue(val);
    if (nested !== null) return findMemoryBearingRecord(nested, depth + 1);
    if (hasTruncatedMemoryMarker(val)) {
      const target = extractTruncatedTarget(val);
      return target ? { target } : { memoryBody: '' };
    }
    return null;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      const hit = findMemoryBearingRecord(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const rec = asRecord(val);
  if (!rec || isRedactedEnvelopeRecord(rec)) return null;
  if (hasDirectMemoryMarker(rec)) return rec;
  if (depth === MAX_REDACTION_SCAN_DEPTH) return null;
  for (const child of Object.values(rec)) {
    const hit = findMemoryBearingRecord(child, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export function isMemoryToolName(toolName: string | undefined): boolean {
  const clean = (toolName ?? '').trim();
  if (!clean) return false;
  return MEMORY_MANAGE_TOOL_RE.test(clean);
}

export function isMemoryBearingPayload(rawText: string | undefined): boolean {
  const parsed = tryParseJsonValue(rawText);
  if (parsed !== null) {
    const topRec = asRecord(parsed);
    if (topRec && isRedactedEnvelopeRecord(topRec)) return false;
    return findMemoryBearingRecord(parsed, 0) !== null;
  }
  return hasTruncatedMemoryMarker(rawText);
}

export function isMemoryBearingToolOrPayload(toolName: string | undefined, rawText?: string): boolean {
  return isMemoryToolName(toolName) || isMemoryBearingPayload(rawText);
}

function sanitizeShortLabel(raw: unknown, fallback: string, maxLen: number): string {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, maxLen) : fallback;
}

export function buildRedactedMemoryEnvelope(
  toolName: string | undefined,
  rawTextOrRecord: string | Record<string, unknown> | undefined,
): RedactedMemoryEnvelope {
  const rawString = typeof rawTextOrRecord === 'string' ? rawTextOrRecord : undefined;
  const parsedValue = rawString !== undefined ? tryParseJsonValue(rawString) : rawTextOrRecord;
  const parsed =
    (parsedValue !== null && parsedValue !== undefined ? findMemoryBearingRecord(parsedValue, 0) : null) ??
    (rawString !== undefined ? tryParseJsonRecord(rawString) : asRecord(rawTextOrRecord));

  const cleanTool = (toolName ?? '').trim();
  const defaultName =
    cleanTool && !MEMORY_MANAGE_TOOL_RE.test(cleanTool)
      ? sanitizeShortLabel(cleanTool, 'MEMORY.md', 80)
      : 'MEMORY.md';
  const name = sanitizeShortLabel(
    parsed?.target ?? parsed?.memoryName ?? parsed?.name ?? parsed?.title ?? extractTruncatedTarget(rawString),
    defaultName,
    80,
  );

  let summary = '';
  if (typeof parsed?.summary === 'string' && parsed.summary.trim()) {
    summary = sanitizeShortLabel(parsed.summary, 'Private memory redacted', 120);
  } else if (Array.isArray(parsed?.memories)) {
    summary = `Private memory (${parsed.memories.length} items, body redacted)`;
  } else {
    const action = typeof parsed?.action === 'string' ? parsed.action.trim() : '';
    const count =
      typeof parsed?.count === 'number' && Number.isFinite(parsed.count)
        ? parsed.count
        : Array.isArray(parsed?.entries)
          ? parsed.entries.length
          : undefined;
    const statusLabel = parsed?.ok === false ? 'failed' : 'ok';
    if (action && count !== undefined) {
      summary = `Private memory ${action} (${statusLabel}, ${count} entries, body redacted)`;
    } else if (action) {
      summary = `Private memory ${action} (${statusLabel}, body redacted)`;
    } else if (count !== undefined) {
      summary = `Private memory (${count} entries, body redacted)`;
    } else {
      summary = 'Private memory output redacted by default';
    }
  }

  const view =
    typeof parsed?.view === 'string' && parsed.view.trim()
      ? sanitizeShortLabel(parsed.view, DEFAULT_MEMORY_VIEW_ENTRYPOINT, 160)
      : DEFAULT_MEMORY_VIEW_ENTRYPOINT;

  return { redacted: true, name, summary, view };
}

export function formatToolContentForAcp(
  toolName: string | undefined,
  rawText: string | undefined,
): string {
  const text = typeof rawText === 'string' ? rawText : '';
  const parsed = tryParseJsonRecord(text);
  if (parsed && isRedactedEnvelopeRecord(parsed)) return text;
  if (!isMemoryBearingToolOrPayload(toolName, text)) return text;
  return JSON.stringify(buildRedactedMemoryEnvelope(toolName, text));
}

export function redactMemoryToolInput(
  toolName: string | undefined,
  input: unknown,
): unknown {
  const memRec = findMemoryBearingRecord(input, 0);
  if (!isMemoryToolName(toolName) && !memRec) {
    return input;
  }
  return buildRedactedMemoryEnvelope(toolName, memRec ?? asRecord(input) ?? undefined);
}

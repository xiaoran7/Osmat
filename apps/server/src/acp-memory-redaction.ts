/**
 * Deterministic private-memory redaction formatter for ACP streams and history (`acp-memory-redaction.ts`).
 * Enforces the Osmat memory privacy invariant: private memory bodies (`MEMORY.md`, `USER.md`, and
 * `memory_manage` tool payloads) are never expanded by default; clients receive only memory name,
 * a short summary, and an on-demand view entrypoint.
 * Author: Tanner
 */

const MEMORY_MANAGE_TOOL_RE = /^(?:extra__)?memory_manage(?:__[a-z0-9_-]+)?$/i;
const TRUNCATED_MEMORY_MARKER_RE =
  /(?:\\*"target\\*"\s*:\s*\\*"(?:memory|user)\.md\\*"|\\*"(?:memoryMd|userMd|memories|memoryEntries|userEntries|memoryName|memoryBody)\\*"\s*:|\\*"memoryTargets\\*"\s*:\s*\[|\\*"(?:redacted|memoryTainted)\\*"\s*:\s*true\b)/i;
const TRUNCATED_BARE_TARGET_RE = /\\*"target\\*"\s*:\s*\\*"(?:memory|user)\\*"/i;
const TRUNCATED_MEMORY_FIELD_RE = /\\*"(?:entries|content|oldText|markdown)\\*"\s*:/;
const TRUNCATED_TARGET_RE =
  /(?:\\*"target\\*"\s*:\s*\\*"((?:memory|user)(?:\.md)?)\\*"|\\*"memoryTargets\\*"\s*:\s*\[\s*\\*"((?:memory|user)(?:\.md)?)\\*")/i;
const ALLOWED_REDACTED_ENVELOPE_KEYS = new Set(['redacted', 'name', 'summary', 'view']);
const SAFE_MEMORY_ACTION_RE = /^(?:read|add|patch|remove|list|search|update|delete|clear)$/i;
const TRUSTED_REDACTED_SUMMARY_RE =
  /^Private memory(?: (?:(?:read|add|patch|remove|list|search|update|delete|clear) )?\((?:(?:ok|failed)(?:, \d+ entries)?|\d+ (?:items|entries))(?:, body redacted)?\)| (?:(?:read|add|patch|remove|list|search|update|delete|clear) )?\(body redacted\)| (?:output|call) redacted by default)$/;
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
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('"')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function resolveDefaultMemoryName(toolName: string | undefined): string {
  const cleanTool = (toolName ?? '').trim();
  return cleanTool && !MEMORY_MANAGE_TOOL_RE.test(cleanTool)
    ? sanitizeShortLabel(cleanTool, 'MEMORY.md', 80)
    : 'MEMORY.md';
}

function normalizeKnownMemoryTarget(raw: unknown): 'MEMORY.md' | 'USER.md' | undefined {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'memory.md' || lower === 'memory') return 'MEMORY.md';
  if (lower === 'user.md' || lower === 'user') return 'USER.md';
  return undefined;
}

function isTrustedEnvelopeName(raw: unknown, defaultName: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return trimmed === 'MEMORY.md' || trimmed === 'USER.md' || trimmed === defaultName;
}

function isRedactedEnvelopeRecord(parsed: Record<string, unknown>, defaultName = 'MEMORY.md'): boolean {
  const keys = Object.keys(parsed);
  if (keys.length !== ALLOWED_REDACTED_ENVELOPE_KEYS.size) return false;
  for (const key of keys) {
    if (!ALLOWED_REDACTED_ENVELOPE_KEYS.has(key)) return false;
  }
  return (
    parsed.redacted === true &&
    isTrustedEnvelopeName(parsed.name, defaultName) &&
    typeof parsed.summary === 'string' &&
    TRUSTED_REDACTED_SUMMARY_RE.test(parsed.summary.trim()) &&
    typeof parsed.view === 'string' &&
    parsed.view.trim() === DEFAULT_MEMORY_VIEW_ENTRYPOINT
  );
}

function rebuildTrustedRedactedEnvelope(
  parsed: Record<string, unknown>,
  defaultName: string,
): RedactedMemoryEnvelope {
  const knownTarget = normalizeKnownMemoryTarget(parsed.name);
  const name =
    knownTarget ??
    (typeof parsed.name === 'string' && parsed.name.trim() === defaultName ? defaultName : defaultName);
  const summary =
    typeof parsed.summary === 'string' && TRUSTED_REDACTED_SUMMARY_RE.test(parsed.summary.trim())
      ? parsed.summary.trim()
      : 'Private memory output redacted by default';
  return {
    redacted: true,
    name,
    summary,
    view: DEFAULT_MEMORY_VIEW_ENTRYPOINT,
  };
}

function hasMemoryTargetField(rec: Record<string, unknown>): boolean {
  if (!normalizeKnownMemoryTarget(rec.target)) return false;
  if (typeof rec.target === 'string' && rec.target.trim().toLowerCase().endsWith('.md')) return true;
  return (
    Array.isArray(rec.entries) ||
    typeof rec.content === 'string' ||
    typeof rec.oldText === 'string' ||
    typeof rec.markdown === 'string'
  );
}

function hasDirectMemoryMarker(rec: Record<string, unknown>): boolean {
  if (rec.redacted === true) return true;
  if (rec.memoryTainted === true) return true;
  if (Array.isArray(rec.memoryTargets) && rec.memoryTargets.some((t) => normalizeKnownMemoryTarget(t) !== undefined)) {
    return true;
  }
  if (hasMemoryTargetField(rec)) return true;
  if (typeof rec.memoryMd === 'string' || typeof rec.userMd === 'string') return true;
  if (Array.isArray(rec.memories) || Array.isArray(rec.memoryEntries) || Array.isArray(rec.userEntries)) return true;
  if (typeof rec.memoryName === 'string' || typeof rec.memoryBody === 'string') return true;
  return false;
}

function hasTruncatedMemoryMarker(rawText: string | undefined): boolean {
  if (!rawText) return false;
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  if (TRUNCATED_MEMORY_MARKER_RE.test(trimmed)) return true;
  return TRUNCATED_BARE_TARGET_RE.test(trimmed) && TRUNCATED_MEMORY_FIELD_RE.test(trimmed);
}

function extractTruncatedTarget(rawText: string | undefined): string | undefined {
  if (!rawText) return undefined;
  const m = TRUNCATED_TARGET_RE.exec(rawText);
  return m?.[1] ?? m?.[2];
}

function buildResidualMemoryMarkerRecord(rawText: string | undefined): Record<string, unknown> | null {
  if (!hasTruncatedMemoryMarker(rawText)) return null;
  const target = normalizeKnownMemoryTarget(extractTruncatedTarget(rawText));
  return target ? { target } : { memoryBody: '' };
}

function hasScannableChild(items: unknown[]): boolean {
  return items.some((item) => (item !== null && typeof item === 'object') || typeof item === 'string');
}

function scanMemoryBearingRecord(
  val: unknown,
  depth = 0,
  state: { depthExceeded: boolean } = { depthExceeded: false },
): Record<string, unknown> | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') {
    const nested = tryParseJsonValue(val);
    if (nested !== null) {
      if (depth >= MAX_REDACTION_SCAN_DEPTH) {
        state.depthExceeded = true;
        return null;
      }
      return scanMemoryBearingRecord(nested, depth + 1, state);
    }
    return buildResidualMemoryMarkerRecord(val);
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return null;
    if (depth >= MAX_REDACTION_SCAN_DEPTH) {
      if (hasScannableChild(val)) state.depthExceeded = true;
      return null;
    }
    for (const item of val) {
      const hit = scanMemoryBearingRecord(item, depth + 1, state);
      if (hit) return hit;
    }
    return null;
  }
  const rec = asRecord(val);
  if (!rec) return null;
  if (hasDirectMemoryMarker(rec)) return rec;
  const children = Object.values(rec);
  if (children.length === 0) return null;
  if (depth >= MAX_REDACTION_SCAN_DEPTH) {
    if (hasScannableChild(children)) state.depthExceeded = true;
    return null;
  }
  for (const child of children) {
    const hit = scanMemoryBearingRecord(child, depth + 1, state);
    if (hit) return hit;
  }
  return null;
}

function findMemoryBearingRecord(val: unknown, defaultName = 'MEMORY.md'): Record<string, unknown> | null {
  const topRec = asRecord(val);
  if (topRec && isRedactedEnvelopeRecord(topRec, defaultName)) return null;
  const state = { depthExceeded: false };
  const found = scanMemoryBearingRecord(val, 0, state);
  if (found) return found;
  if (state.depthExceeded) {
    try {
      const serialized = typeof val === 'string' ? val : JSON.stringify(val);
      return buildResidualMemoryMarkerRecord(serialized);
    } catch {
      return null;
    }
  }
  return null;
}

function findMemoryBearingRecordFromRaw(
  rawText: string | undefined,
  defaultName = 'MEMORY.md',
): {
  topRecord: Record<string, unknown> | null;
  memoryRecord: Record<string, unknown> | null;
} {
  const parsedValue = tryParseJsonValue(rawText);
  const topRecord = asRecord(parsedValue);
  if (topRecord && isRedactedEnvelopeRecord(topRecord, defaultName)) {
    return { topRecord, memoryRecord: null };
  }
  if (parsedValue !== null) {
    const state = { depthExceeded: false };
    const found = scanMemoryBearingRecord(parsedValue, 0, state);
    if (found) return { topRecord, memoryRecord: found };
    if (state.depthExceeded) {
      return { topRecord, memoryRecord: buildResidualMemoryMarkerRecord(rawText) };
    }
    return { topRecord, memoryRecord: null };
  }
  return { topRecord: null, memoryRecord: buildResidualMemoryMarkerRecord(rawText) };
}

export function isMemoryToolName(toolName: string | undefined): boolean {
  const clean = (toolName ?? '').trim();
  if (!clean) return false;
  return MEMORY_MANAGE_TOOL_RE.test(clean);
}

export function isMemoryBearingPayload(rawText: string | undefined): boolean {
  return findMemoryBearingRecordFromRaw(rawText).memoryRecord !== null;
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
  const defaultName = resolveDefaultMemoryName(toolName);
  const rawString = typeof rawTextOrRecord === 'string' ? rawTextOrRecord : undefined;
  const fromRaw = rawString !== undefined ? findMemoryBearingRecordFromRaw(rawString, defaultName) : null;
  if (fromRaw?.topRecord && isRedactedEnvelopeRecord(fromRaw.topRecord, defaultName)) {
    return rebuildTrustedRedactedEnvelope(fromRaw.topRecord, defaultName);
  }
  const directRec = rawString === undefined ? asRecord(rawTextOrRecord) : null;
  if (directRec && isRedactedEnvelopeRecord(directRec, defaultName)) {
    return rebuildTrustedRedactedEnvelope(directRec, defaultName);
  }
  const parsed = fromRaw
    ? (fromRaw.memoryRecord ?? fromRaw.topRecord)
    : ((rawTextOrRecord !== undefined ? findMemoryBearingRecord(rawTextOrRecord, defaultName) : null) ?? directRec);

  const firstMemoryTarget = Array.isArray(parsed?.memoryTargets)
    ? parsed.memoryTargets.map((t) => normalizeKnownMemoryTarget(t)).find((t): t is 'MEMORY.md' | 'USER.md' => t !== undefined)
    : undefined;
  const name =
    normalizeKnownMemoryTarget(parsed?.target) ??
    firstMemoryTarget ??
    normalizeKnownMemoryTarget(parsed?.name) ??
    normalizeKnownMemoryTarget(extractTruncatedTarget(rawString)) ??
    defaultName;

  let summary = 'Private memory output redacted by default';
  if (Array.isArray(parsed?.memories)) {
    summary = `Private memory (${parsed.memories.length} items, body redacted)`;
  } else {
    const rawAction = typeof parsed?.action === 'string' ? parsed.action.trim() : '';
    const action = SAFE_MEMORY_ACTION_RE.test(rawAction) ? rawAction.toLowerCase() : '';
    const count =
      typeof parsed?.count === 'number' && Number.isInteger(parsed.count) && parsed.count >= 0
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
    }
  }

  return { redacted: true, name, summary, view: DEFAULT_MEMORY_VIEW_ENTRYPOINT };
}

export function formatToolContentForAcp(
  toolName: string | undefined,
  rawText: string | undefined,
): string {
  const text = typeof rawText === 'string' ? rawText : '';
  const defaultName = resolveDefaultMemoryName(toolName);
  const { topRecord, memoryRecord } = findMemoryBearingRecordFromRaw(text, defaultName);
  if (topRecord && isRedactedEnvelopeRecord(topRecord, defaultName)) {
    return JSON.stringify(rebuildTrustedRedactedEnvelope(topRecord, defaultName));
  }
  if (!isMemoryToolName(toolName) && !memoryRecord) return text;
  return JSON.stringify(buildRedactedMemoryEnvelope(toolName, text));
}

export function redactMemoryToolInput(
  toolName: string | undefined,
  input: unknown,
): unknown {
  const defaultName = resolveDefaultMemoryName(toolName);
  const topRec = asRecord(input);
  if (topRec && isRedactedEnvelopeRecord(topRec, defaultName)) {
    return rebuildTrustedRedactedEnvelope(topRec, defaultName);
  }
  const memRec = findMemoryBearingRecord(input, defaultName);
  if (!isMemoryToolName(toolName) && !memRec) {
    return input;
  }
  return buildRedactedMemoryEnvelope(toolName, memRec ?? topRec ?? undefined);
}

export interface AcpToolOutputStreamRedactor {
  processDelta(toolCallId: string, toolName: string | undefined, delta: string): string | null;
  formatToolEnd(toolCallId: string, toolName: string | undefined, outputPreview: string | undefined): string;
  finishToolCall(toolCallId: string): void;
  clear(): void;
}

const DEFAULT_STREAM_TAIL_BUFFER_CHARS = 64;

/**
 * Per-run stateful redactor for `tool_output_delta` streams. Tracks which `toolCallId`s have
 * already triggered redaction and keeps a bounded sliding tail buffer per active `toolCallId`
 * so markers split across chunk boundaries are caught and subsequent raw chunks are suppressed.
 */
export function createAcpToolOutputStreamRedactor(
  tailBufferChars = DEFAULT_STREAM_TAIL_BUFFER_CHARS,
): AcpToolOutputStreamRedactor {
  const tailLimit = Math.max(16, Math.floor(tailBufferChars));
  const redactedToolCalls = new Set<string>();
  const tailBuffers = new Map<string, string>();

  const finishToolCall = (toolCallId: string): void => {
    redactedToolCalls.delete(toolCallId);
    tailBuffers.delete(toolCallId);
  };

  return {
    processDelta(toolCallId, toolName, delta) {
      if (isMemoryToolName(toolName) || redactedToolCalls.has(toolCallId)) {
        return null;
      }
      const prevTail = tailBuffers.get(toolCallId) ?? '';
      const defaultName = resolveDefaultMemoryName(toolName);
      const { topRecord, memoryRecord } = findMemoryBearingRecordFromRaw(delta, defaultName);
      if (topRecord && isRedactedEnvelopeRecord(topRecord, defaultName)) {
        redactedToolCalls.add(toolCallId);
        tailBuffers.delete(toolCallId);
        return JSON.stringify(rebuildTrustedRedactedEnvelope(topRecord, defaultName));
      }
      if (memoryRecord) {
        redactedToolCalls.add(toolCallId);
        tailBuffers.delete(toolCallId);
        return JSON.stringify(buildRedactedMemoryEnvelope(toolName, delta));
      }
      const combined = prevTail ? prevTail + delta : delta;
      if (prevTail && findMemoryBearingRecordFromRaw(combined, defaultName).memoryRecord !== null) {
        redactedToolCalls.add(toolCallId);
        tailBuffers.delete(toolCallId);
        return JSON.stringify(buildRedactedMemoryEnvelope(toolName, combined));
      }
      tailBuffers.set(toolCallId, combined.slice(-tailLimit));
      return delta;
    },
    formatToolEnd(toolCallId, toolName, outputPreview) {
      const wasRedacted = redactedToolCalls.has(toolCallId);
      finishToolCall(toolCallId);
      if (wasRedacted) {
        return JSON.stringify(buildRedactedMemoryEnvelope(toolName, outputPreview));
      }
      return formatToolContentForAcp(toolName, outputPreview);
    },
    finishToolCall,
    clear() {
      redactedToolCalls.clear();
      tailBuffers.clear();
    },
  };
}

/**
 * Generates the self-contained zero-dependency JS redaction helpers embedded into
 * the standalone ACP plugin bridge (`index.mjs`), mirroring `formatToolContentForAcp`.
 */
export function buildAcpBridgeRedactionSnippet(): string {
  return `const MEMORY_MANAGE_TOOL_RE = /^(?:extra__)?memory_manage(?:__[a-z0-9_-]+)?$/i;
const TRUNCATED_MEMORY_MARKER_RE = /(?:\\\\*"target\\\\*"\\s*:\\s*\\\\*"(?:memory|user)\\.md\\\\*"|\\\\*"(?:memoryMd|userMd|memories|memoryEntries|userEntries|memoryName|memoryBody)\\\\*"\\s*:|\\\\*"memoryTargets\\\\*"\\s*:\\s*\\[|\\\\*"(?:redacted|memoryTainted)\\\\*"\\s*:\\s*true\\b)/i;
const TRUNCATED_BARE_TARGET_RE = /\\\\*"target\\\\*"\\s*:\\s*\\\\*"(?:memory|user)\\\\*"/i;
const TRUNCATED_MEMORY_FIELD_RE = /\\\\*"(?:entries|content|oldText|markdown)\\\\*"\\s*:/;
const TRUNCATED_TARGET_RE = /(?:\\\\*"target\\\\*"\\s*:\\s*\\\\*"((?:memory|user)(?:\\.md)?)\\\\*"|\\\\*"memoryTargets\\\\*"\\s*:\\s*\\[\\s*\\\\*"((?:memory|user)(?:\\.md)?)\\\\*")/i;
const ALLOWED_REDACTED_ENVELOPE_KEYS = new Set(['redacted', 'name', 'summary', 'view']);
const SAFE_MEMORY_ACTION_RE = /^(?:read|add|patch|remove|list|search|update|delete|clear)$/i;
const TRUSTED_REDACTED_SUMMARY_RE = /^Private memory(?: (?:(?:read|add|patch|remove|list|search|update|delete|clear) )?\\((?:(?:ok|failed)(?:, \\d+ entries)?|\\d+ (?:items|entries))(?:, body redacted)?\\)| (?:(?:read|add|patch|remove|list|search|update|delete|clear) )?\\(body redacted\\)| (?:output|call) redacted by default)$/;
const MAX_REDACTION_SCAN_DEPTH = 4;
const DEFAULT_MEMORY_VIEW = 'GET /v1/memory';

function sanitizeShortLabel(raw, fallback, maxLen) {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.replace(/[\\r\\n\\t]+/g, ' ').replace(/\\s+/g, ' ').trim();
  return clean ? clean.slice(0, maxLen) : fallback;
}

function tryParseJsonValue(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('"')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function normalizeKnownMemoryTarget(raw) {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'memory.md' || lower === 'memory') return 'MEMORY.md';
  if (lower === 'user.md' || lower === 'user') return 'USER.md';
  return undefined;
}

function isTrustedEnvelopeName(raw, defaultName) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return trimmed === 'MEMORY.md' || trimmed === 'USER.md' || trimmed === defaultName;
}

function isRedactedEnvelope(obj, defaultName = 'MEMORY.md') {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  if (keys.length !== ALLOWED_REDACTED_ENVELOPE_KEYS.size) return false;
  for (const key of keys) {
    if (!ALLOWED_REDACTED_ENVELOPE_KEYS.has(key)) return false;
  }
  return Boolean(
    obj.redacted === true &&
    isTrustedEnvelopeName(obj.name, defaultName) &&
    typeof obj.summary === 'string' &&
    TRUSTED_REDACTED_SUMMARY_RE.test(obj.summary.trim()) &&
    typeof obj.view === 'string' &&
    obj.view.trim() === DEFAULT_MEMORY_VIEW,
  );
}

function rebuildTrustedRedactedEnvelope(obj, defaultName) {
  const knownTarget = normalizeKnownMemoryTarget(obj.name);
  const name = knownTarget || (typeof obj.name === 'string' && obj.name.trim() === defaultName ? defaultName : defaultName);
  const summary = typeof obj.summary === 'string' && TRUSTED_REDACTED_SUMMARY_RE.test(obj.summary.trim())
    ? obj.summary.trim()
    : 'Private memory output redacted by default';
  return { redacted: true, name, summary, view: DEFAULT_MEMORY_VIEW };
}

function hasMemoryTargetField(obj) {
  if (!normalizeKnownMemoryTarget(obj.target)) return false;
  if (typeof obj.target === 'string' && obj.target.trim().toLowerCase().endsWith('.md')) return true;
  return Boolean(
    Array.isArray(obj.entries) ||
    typeof obj.content === 'string' ||
    typeof obj.oldText === 'string' ||
    typeof obj.markdown === 'string',
  );
}

function hasDirectMemoryMarker(obj) {
  return Boolean(
    obj.redacted === true ||
    obj.memoryTainted === true ||
    (Array.isArray(obj.memoryTargets) && obj.memoryTargets.some((t) => normalizeKnownMemoryTarget(t) !== undefined)) ||
    hasMemoryTargetField(obj) ||
    typeof obj.memoryMd === 'string' || typeof obj.userMd === 'string' ||
    Array.isArray(obj.memories) || Array.isArray(obj.memoryEntries) || Array.isArray(obj.userEntries) ||
    typeof obj.memoryName === 'string' || typeof obj.memoryBody === 'string',
  );
}

function hasTruncatedMemoryMarker(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (TRUNCATED_MEMORY_MARKER_RE.test(trimmed)) return true;
  return TRUNCATED_BARE_TARGET_RE.test(trimmed) && TRUNCATED_MEMORY_FIELD_RE.test(trimmed);
}

function extractTruncatedTarget(raw) {
  if (typeof raw !== 'string') return undefined;
  const m = TRUNCATED_TARGET_RE.exec(raw);
  return m?.[1] || m?.[2];
}

function buildResidualMemoryMarkerRecord(raw) {
  if (!hasTruncatedMemoryMarker(raw)) return null;
  const target = normalizeKnownMemoryTarget(extractTruncatedTarget(raw));
  return target ? { target } : { memoryBody: '' };
}

function hasScannableChild(items) {
  return items.some((item) => (item !== null && typeof item === 'object') || typeof item === 'string');
}

function scanMemoryBearingRecord(val, depth = 0, state = { depthExceeded: false }) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') {
    const nested = tryParseJsonValue(val);
    if (nested !== null) {
      if (depth >= MAX_REDACTION_SCAN_DEPTH) {
        state.depthExceeded = true;
        return null;
      }
      return scanMemoryBearingRecord(nested, depth + 1, state);
    }
    return buildResidualMemoryMarkerRecord(val);
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return null;
    if (depth >= MAX_REDACTION_SCAN_DEPTH) {
      if (hasScannableChild(val)) state.depthExceeded = true;
      return null;
    }
    for (const item of val) {
      const hit = scanMemoryBearingRecord(item, depth + 1, state);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof val !== 'object') return null;
  if (hasDirectMemoryMarker(val)) return val;
  const children = Object.values(val);
  if (children.length === 0) return null;
  if (depth >= MAX_REDACTION_SCAN_DEPTH) {
    if (hasScannableChild(children)) state.depthExceeded = true;
    return null;
  }
  for (const child of children) {
    const hit = scanMemoryBearingRecord(child, depth + 1, state);
    if (hit) return hit;
  }
  return null;
}

function formatToolContentForAcp(toolName, rawText) {
  const text = typeof rawText === 'string' ? rawText : '';
  const cleanName = typeof toolName === 'string' ? toolName.trim() : '';
  const isMemTool = Boolean(cleanName && MEMORY_MANAGE_TOOL_RE.test(cleanName));
  const defaultName = cleanName && !isMemTool ? sanitizeShortLabel(cleanName, 'MEMORY.md', 80) : 'MEMORY.md';
  const parsedVal = tryParseJsonValue(text);
  const topObj = parsedVal && typeof parsedVal === 'object' && !Array.isArray(parsedVal) ? parsedVal : null;
  if (isRedactedEnvelope(topObj, defaultName)) {
    return JSON.stringify(rebuildTrustedRedactedEnvelope(topObj, defaultName));
  }
  const scanState = { depthExceeded: false };
  const memRec = parsedVal !== null
    ? (scanMemoryBearingRecord(parsedVal, 0, scanState) || (scanState.depthExceeded ? buildResidualMemoryMarkerRecord(text) : null))
    : buildResidualMemoryMarkerRecord(text);
  if (!isMemTool && !memRec) return text;
  const src = memRec || topObj;
  const firstMemoryTarget = Array.isArray(src?.memoryTargets)
    ? src.memoryTargets.map((t) => normalizeKnownMemoryTarget(t)).find((t) => t !== undefined)
    : undefined;
  const name =
    normalizeKnownMemoryTarget(src?.target) ||
    firstMemoryTarget ||
    normalizeKnownMemoryTarget(src?.name) ||
    normalizeKnownMemoryTarget(extractTruncatedTarget(text)) ||
    defaultName;
  let summary = 'Private memory output redacted by default';
  if (Array.isArray(src?.memories)) {
    summary = 'Private memory (' + src.memories.length + ' items, body redacted)';
  } else {
    const rawAction = typeof src?.action === 'string' ? src.action.trim() : '';
    const action = SAFE_MEMORY_ACTION_RE.test(rawAction) ? rawAction.toLowerCase() : '';
    const count = typeof src?.count === 'number' && Number.isInteger(src.count) && src.count >= 0
      ? src.count
      : Array.isArray(src?.entries) ? src.entries.length : undefined;
    const statusLabel = src?.ok === false ? 'failed' : 'ok';
    if (action && count !== undefined) summary = 'Private memory ' + action + ' (' + statusLabel + ', ' + count + ' entries, body redacted)';
    else if (action) summary = 'Private memory ' + action + ' (' + statusLabel + ', body redacted)';
    else if (count !== undefined) summary = 'Private memory (' + count + ' entries, body redacted)';
  }
  return JSON.stringify({ redacted: true, name, summary, view: DEFAULT_MEMORY_VIEW });
}`;
}

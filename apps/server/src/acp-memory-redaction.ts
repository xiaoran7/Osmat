/**
 * Deterministic private-memory redaction formatter for ACP streams and history (`acp-memory-redaction.ts`).
 * Enforces the Osmat memory privacy invariant: private memory bodies (`MEMORY.md`, `USER.md`, and
 * `memory_manage` tool payloads) are never expanded by default; clients receive only memory name,
 * a short summary, and an on-demand view entrypoint.
 * Author: Tanner
 */

const MEMORY_MANAGE_TOOL_RE = /^(?:extra__)?memory_manage(?:__[a-z0-9_-]+)?$/i;
const TRUNCATED_MEMORY_MARKER_RE =
  /(?:\\*"target\\*"\s*:\s*\\*"(?:MEMORY|USER)\.md\\*"|\\*"(?:memoryMd|userMd|memories|memoryEntries|userEntries|memoryName|memoryBody)\\*"\s*:)/;
const TRUNCATED_TARGET_RE = /\\*"target\\*"\s*:\s*\\*"(MEMORY\.md|USER\.md)\\*"/;
const TRUNCATED_RAW_ENTRIES_RE = /\\*"entries\\*"\s*:/;
const ALREADY_REDACTED_RAW_RE = /^\s*\{\s*"redacted"\s*:\s*true\b/;
const RAW_MEMORY_BODY_KEYS = [
  'memoryBody',
  'memoryMd',
  'userMd',
  'entries',
  'memoryEntries',
  'userEntries',
  'memories',
] as const;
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

function hasRawMemoryBodyKey(rec: Record<string, unknown>): boolean {
  return RAW_MEMORY_BODY_KEYS.some((key) => Object.prototype.hasOwnProperty.call(rec, key));
}

function isRedactedEnvelopeRecord(parsed: Record<string, unknown>): boolean {
  return (
    parsed.redacted === true &&
    typeof parsed.name === 'string' &&
    typeof parsed.view === 'string' &&
    !hasRawMemoryBodyKey(parsed)
  );
}

function hasDirectMemoryMarker(rec: Record<string, unknown>): boolean {
  if (rec.target === 'MEMORY.md' || rec.target === 'USER.md') return true;
  if (typeof rec.memoryMd === 'string' || typeof rec.userMd === 'string') return true;
  if (Array.isArray(rec.memories) || Array.isArray(rec.memoryEntries) || Array.isArray(rec.userEntries)) return true;
  if (typeof rec.memoryName === 'string' || typeof rec.memoryBody === 'string') return true;
  if (rec.redacted === true && hasRawMemoryBodyKey(rec)) return true;
  return false;
}

function hasTruncatedMemoryMarker(rawText: string | undefined): boolean {
  if (!rawText) return false;
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  if (TRUNCATED_MEMORY_MARKER_RE.test(trimmed)) return true;
  return ALREADY_REDACTED_RAW_RE.test(trimmed) && TRUNCATED_RAW_ENTRIES_RE.test(trimmed);
}

function extractTruncatedTarget(rawText: string | undefined): string | undefined {
  if (!rawText) return undefined;
  return TRUNCATED_TARGET_RE.exec(rawText)?.[1];
}

function buildResidualMemoryMarkerRecord(rawText: string | undefined): Record<string, unknown> | null {
  if (!hasTruncatedMemoryMarker(rawText)) return null;
  const target = extractTruncatedTarget(rawText);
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
  if (!rec || isRedactedEnvelopeRecord(rec)) return null;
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

function findMemoryBearingRecord(val: unknown): Record<string, unknown> | null {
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

function findMemoryBearingRecordFromRaw(rawText: string | undefined): {
  topRecord: Record<string, unknown> | null;
  memoryRecord: Record<string, unknown> | null;
} {
  const parsedValue = tryParseJsonValue(rawText);
  const topRecord = asRecord(parsedValue);
  if (topRecord && isRedactedEnvelopeRecord(topRecord)) {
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
  const fromRaw = rawString !== undefined ? findMemoryBearingRecordFromRaw(rawString) : null;
  const parsed = fromRaw
    ? (fromRaw.memoryRecord ?? fromRaw.topRecord)
    : ((rawTextOrRecord !== undefined ? findMemoryBearingRecord(rawTextOrRecord) : null) ?? asRecord(rawTextOrRecord));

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
  const { topRecord, memoryRecord } = findMemoryBearingRecordFromRaw(text);
  if (topRecord && isRedactedEnvelopeRecord(topRecord)) return text;
  if (!isMemoryToolName(toolName) && !memoryRecord) return text;
  return JSON.stringify(buildRedactedMemoryEnvelope(toolName, text));
}

export function redactMemoryToolInput(
  toolName: string | undefined,
  input: unknown,
): unknown {
  const memRec = findMemoryBearingRecord(input);
  if (!isMemoryToolName(toolName) && !memRec) {
    return input;
  }
  return buildRedactedMemoryEnvelope(toolName, memRec ?? asRecord(input) ?? undefined);
}

/**
 * Generates the self-contained zero-dependency JS redaction helpers embedded into
 * the standalone ACP plugin bridge (`index.mjs`), mirroring `formatToolContentForAcp`.
 */
export function buildAcpBridgeRedactionSnippet(): string {
  return `const MEMORY_MANAGE_TOOL_RE = /^(?:extra__)?memory_manage(?:__[a-z0-9_-]+)?$/i;
const TRUNCATED_MEMORY_MARKER_RE = /(?:\\\\*"target\\\\*"\\s*:\\s*\\\\*"(?:MEMORY|USER)\\.md\\\\*"|\\\\*"(?:memoryMd|userMd|memories|memoryEntries|userEntries|memoryName|memoryBody)\\\\*"\\s*:)/;
const TRUNCATED_TARGET_RE = /\\\\*"target\\\\*"\\s*:\\s*\\\\*"(MEMORY\\.md|USER\\.md)\\\\*"/;
const TRUNCATED_RAW_ENTRIES_RE = /\\\\*"entries\\\\*"\\s*:/;
const ALREADY_REDACTED_RAW_RE = /^\\s*\\{\\s*"redacted"\\s*:\\s*true\\b/;
const RAW_MEMORY_BODY_KEYS = ['memoryBody', 'memoryMd', 'userMd', 'entries', 'memoryEntries', 'userEntries', 'memories'];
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

function hasRawMemoryBodyKey(obj) {
  return Boolean(obj && typeof obj === 'object' && !Array.isArray(obj) && RAW_MEMORY_BODY_KEYS.some((k) => Object.prototype.hasOwnProperty.call(obj, k)));
}

function isRedactedEnvelope(obj) {
  return Boolean(obj && typeof obj === 'object' && !Array.isArray(obj) && obj.redacted === true && typeof obj.name === 'string' && typeof obj.view === 'string' && !hasRawMemoryBodyKey(obj));
}

function hasDirectMemoryMarker(obj) {
  return Boolean(
    obj.target === 'MEMORY.md' || obj.target === 'USER.md' ||
    typeof obj.memoryMd === 'string' || typeof obj.userMd === 'string' ||
    Array.isArray(obj.memories) || Array.isArray(obj.memoryEntries) || Array.isArray(obj.userEntries) ||
    typeof obj.memoryName === 'string' || typeof obj.memoryBody === 'string' ||
    (obj.redacted === true && hasRawMemoryBodyKey(obj)),
  );
}

function hasTruncatedMemoryMarker(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (TRUNCATED_MEMORY_MARKER_RE.test(trimmed)) return true;
  return ALREADY_REDACTED_RAW_RE.test(trimmed) && TRUNCATED_RAW_ENTRIES_RE.test(trimmed);
}

function extractTruncatedTarget(raw) {
  if (typeof raw !== 'string') return undefined;
  return TRUNCATED_TARGET_RE.exec(raw)?.[1];
}

function buildResidualMemoryMarkerRecord(raw) {
  if (!hasTruncatedMemoryMarker(raw)) return null;
  const target = extractTruncatedTarget(raw);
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
  if (typeof val !== 'object' || isRedactedEnvelope(val)) return null;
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
  const parsedVal = tryParseJsonValue(text);
  const topObj = parsedVal && typeof parsedVal === 'object' && !Array.isArray(parsedVal) ? parsedVal : null;
  if (isRedactedEnvelope(topObj)) return text;
  const cleanName = typeof toolName === 'string' ? toolName.trim() : '';
  const isMemTool = Boolean(cleanName && MEMORY_MANAGE_TOOL_RE.test(cleanName));
  const scanState = { depthExceeded: false };
  const memRec = parsedVal !== null
    ? (scanMemoryBearingRecord(parsedVal, 0, scanState) || (scanState.depthExceeded ? buildResidualMemoryMarkerRecord(text) : null))
    : buildResidualMemoryMarkerRecord(text);
  if (!isMemTool && !memRec) return text;
  const src = memRec || topObj;
  const defaultName = cleanName && !isMemTool ? sanitizeShortLabel(cleanName, 'MEMORY.md', 80) : 'MEMORY.md';
  const name = sanitizeShortLabel(src?.target ?? src?.memoryName ?? src?.name ?? src?.title ?? extractTruncatedTarget(text), defaultName, 80);
  let summary = 'Private memory output redacted by default';
  if (typeof src?.summary === 'string' && src.summary.trim()) {
    summary = sanitizeShortLabel(src.summary, 'Private memory redacted', 120);
  } else if (Array.isArray(src?.memories)) {
    summary = 'Private memory (' + src.memories.length + ' items, body redacted)';
  } else {
    const action = typeof src?.action === 'string' ? src.action.trim() : '';
    const count = typeof src?.count === 'number' && Number.isFinite(src.count)
      ? src.count
      : Array.isArray(src?.entries) ? src.entries.length : undefined;
    const statusLabel = src?.ok === false ? 'failed' : 'ok';
    if (action && count !== undefined) summary = 'Private memory ' + action + ' (' + statusLabel + ', ' + count + ' entries, body redacted)';
    else if (action) summary = 'Private memory ' + action + ' (' + statusLabel + ', body redacted)';
    else if (count !== undefined) summary = 'Private memory (' + count + ' entries, body redacted)';
  }
  const view = typeof src?.view === 'string' && src.view.trim()
    ? sanitizeShortLabel(src.view, DEFAULT_MEMORY_VIEW, 160)
    : DEFAULT_MEMORY_VIEW;
  return JSON.stringify({ redacted: true, name, summary, view });
}`;
}

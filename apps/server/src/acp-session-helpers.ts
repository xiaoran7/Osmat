/**
 * ACP Session ID Normalization, History Redaction & Loop-Entry Mapping (`acp-session-helpers.ts`).
 * Extracted from `acp-server.ts` for strict single-file hygiene (<= 800 lines).
 * Author: Tanner
 */
import { createInterface, type Interface } from 'node:readline';
import {
  MAX_IMAGE_FILE_BYTES,
  MAX_IMAGE_TOTAL_BYTES,
  type ResolvedHarnessMode,
  type SessionTreeEntry,
  type WireImageAttachment,
} from '@osmat/protocol';
import { formatToolContentForAcp, redactMemoryToolInput } from './acp-memory-redaction.js';
import type { AcpHistoryItem, AcpHistoryKind } from './acp-server.js';
import { sanitizeIncomingImages } from './product-run-stream.js';

export const OSMAT_SESSION_PREFIX = 'osmat_';
export const DEFAULT_ACP_IMAGE_PROMPT = '请分析附带的图片。';

export interface AcpPromptPayload {
  text: string;
  images?: WireImageAttachment[];
  rawImageCount: number;
}

export function asObject(val: unknown): Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

export function readStringParam(params: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = params[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

export function readAcpMetaString(params: Record<string, unknown>, key: string): string {
  const meta = asObject(params._meta);
  const val = meta[key];
  return typeof val === 'string' && val.trim() ? val.trim() : '';
}

function normalizePromptImageBlock(
  item: unknown,
): { mediaType: string; dataBase64: string; name?: string } | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  const type = typeof rec.type === 'string' ? rec.type.trim().toLowerCase() : '';
  if (type && type !== 'image') return null;
  const source = asObject(rec.source);
  const mediaType =
    typeof rec.mediaType === 'string'
      ? rec.mediaType
      : typeof rec.mimeType === 'string'
        ? rec.mimeType
        : typeof source.media_type === 'string'
          ? source.media_type
          : typeof source.mediaType === 'string'
            ? source.mediaType
            : '';
  const dataBase64 =
    typeof rec.dataBase64 === 'string'
      ? rec.dataBase64
      : typeof rec.data === 'string'
        ? rec.data
        : typeof source.data === 'string'
          ? source.data
          : '';
  if (!mediaType.trim() || !dataBase64.trim()) return null;
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined;
  return { mediaType, dataBase64, ...(name ? { name } : {}) };
}

export function extractPromptPayload(params: Record<string, unknown>): AcpPromptPayload {
  let text = '';
  let rawImageCount = 0;
  const rawImages: Array<{ mediaType: string; dataBase64: string; name?: string }> = [];
  if (typeof params.prompt === 'string') {
    text = params.prompt.trim();
  } else if (Array.isArray(params.prompt)) {
    const textParts: string[] = [];
    for (const item of params.prompt) {
      if (typeof item === 'string') {
        if (item) textParts.push(item);
        continue;
      }
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === 'string' && rec.text) textParts.push(rec.text);
        const type = typeof rec.type === 'string' ? rec.type.trim().toLowerCase() : '';
        const img = normalizePromptImageBlock(rec);
        if (img) {
          rawImageCount += 1;
          rawImages.push(img);
        } else if (type === 'image') {
          rawImageCount += 1;
        }
      }
    }
    text = textParts.join('\n').trim();
  } else if (typeof params.text === 'string') {
    text = params.text.trim();
  }
  if (Array.isArray(params.images)) {
    for (const item of params.images) {
      rawImageCount += 1;
      const img = normalizePromptImageBlock(item);
      if (img) rawImages.push(img);
    }
  }
  const images = rawImages.length > 0 ? sanitizeIncomingImages(rawImages) : undefined;
  return images ? { text, images, rawImageCount } : { text, rawImageCount };
}

/**
 * Generates the self-contained zero-dependency JS prompt/image extraction helpers embedded into
 * the standalone ACP plugin bridge (`index.mjs`), mirroring `extractPromptPayload` + `sanitizeIncomingImages`.
 */
export function buildAcpBridgePromptSnippet(): string {
  return `const VALID_ACP_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_ACP_IMAGE_FILE_BYTES = ${MAX_IMAGE_FILE_BYTES};
const MAX_ACP_IMAGE_TOTAL_BYTES = ${MAX_IMAGE_TOTAL_BYTES};

function normalizePromptImageBlock(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
  if (type && type !== 'image') return null;
  const source = item.source && typeof item.source === 'object' && !Array.isArray(item.source) ? item.source : {};
  const mediaType = typeof item.mediaType === 'string' ? item.mediaType
    : typeof item.mimeType === 'string' ? item.mimeType
      : typeof source.media_type === 'string' ? source.media_type
        : typeof source.mediaType === 'string' ? source.mediaType : '';
  const dataBase64 = typeof item.dataBase64 === 'string' ? item.dataBase64
    : typeof item.data === 'string' ? item.data
      : typeof source.data === 'string' ? source.data : '';
  if (!mediaType.trim() || !dataBase64.trim()) return null;
  const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined;
  return name ? { mediaType, dataBase64, name } : { mediaType, dataBase64 };
}

function sanitizeAcpImages(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out = [];
  let total = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const mediaType = typeof item.mediaType === 'string' ? item.mediaType.trim().toLowerCase() : '';
    const dataBase64 = typeof item.dataBase64 === 'string' ? item.dataBase64.replace(/\\s+/g, '') : '';
    if (!VALID_ACP_IMAGE_MIMES.has(mediaType) || !dataBase64) continue;
    const bytes = Buffer.byteLength(dataBase64, 'base64');
    total += bytes;
    if (bytes > MAX_ACP_IMAGE_FILE_BYTES || total > MAX_ACP_IMAGE_TOTAL_BYTES) return undefined;
    out.push({
      mediaType,
      dataBase64,
      ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim().slice(0, 120) } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function extractPromptPayload(params) {
  let text = '';
  let rawImageCount = 0;
  const rawImages = [];
  if (typeof params?.prompt === 'string') {
    text = params.prompt.trim();
  } else if (Array.isArray(params?.prompt)) {
    const parts = [];
    for (const item of params.prompt) {
      if (typeof item === 'string') {
        if (item) parts.push(item);
        continue;
      }
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        if (typeof item.text === 'string' && item.text) parts.push(item.text);
        const type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
        const img = normalizePromptImageBlock(item);
        if (img) {
          rawImageCount += 1;
          rawImages.push(img);
        } else if (type === 'image') {
          rawImageCount += 1;
        }
      }
    }
    text = parts.join('\\n').trim();
  } else if (typeof params?.text === 'string') {
    text = params.text.trim();
  }
  if (Array.isArray(params?.images)) {
    for (const item of params.images) {
      rawImageCount += 1;
      const img = normalizePromptImageBlock(item);
      if (img) rawImages.push(img);
    }
  }
  const images = rawImages.length > 0 ? sanitizeAcpImages(rawImages) : undefined;
  return images ? { text, images, rawImageCount } : { text, rawImageCount };
}`;
}

export function isCancelRpcLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('session/cancel')) return false;
  try {
    const parsed = JSON.parse(trimmed) as { method?: unknown };
    return parsed !== null && typeof parsed === 'object' && parsed.method === 'session/cancel';
  } catch {
    return false;
  }
}

export function normalizeAcpSessionId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.startsWith(OSMAT_SESSION_PREFIX) ? trimmed : `${OSMAT_SESSION_PREFIX}${trimmed}`;
}

export function resolveWireSessionId(rawWireSessionId: string, canonicalSessionId: string): string {
  const trimmed = rawWireSessionId.trim();
  return trimmed || canonicalSessionId;
}

export function resolveAcpSession<T>(
  sessions: Map<string, T>,
  rawSessionId: string,
): { sessionId: string; session: T } | undefined {
  const trimmed = rawSessionId.trim();
  if (!trimmed) return undefined;
  const direct = sessions.get(trimmed);
  if (direct !== undefined) return { sessionId: trimmed, session: direct };
  if (!trimmed.startsWith(OSMAT_SESSION_PREFIX)) {
    const canonical = `${OSMAT_SESSION_PREFIX}${trimmed}`;
    const prefixed = sessions.get(canonical);
    if (prefixed !== undefined) return { sessionId: canonical, session: prefixed };
  }
  return undefined;
}

export function normalizeAcpHistoryKind(kind: string | undefined, role?: string): AcpHistoryKind {
  if (kind === 'thinking' || kind === 'agent_thought_chunk') return 'thinking';
  if (kind === 'tool' || kind === 'tool_call' || kind === 'tool_call_update' || kind === 'tool_result') return 'tool';
  if (kind === 'message' || kind === 'user_message' || kind === 'agent_message_chunk') return 'message';
  return role === 'tool' ? 'tool' : 'message';
}

export function normalizeAcpHistoryStatus(
  status: string | undefined,
  isError?: boolean,
): 'completed' | 'failed' | 'running' {
  if (isError === true) return 'failed';
  const normalized = (status ?? '').trim().toLowerCase();
  if (normalized === 'failed' || normalized === 'blocked' || normalized === 'error') return 'failed';
  if (normalized === 'running' || normalized === 'in_progress' || normalized === 'pending') return 'running';
  return 'completed';
}

export function serializeToolEntryContentForAcp(entry: Pick<SessionTreeEntry, 'kind' | 'toolName' | 'content' | 'toolInput'>): string {
  const rawContent = typeof entry.content === 'string' ? entry.content : '';
  if (entry.kind === 'tool_call' && !rawContent.trim() && entry.toolInput !== undefined) {
    const redactedInput = redactMemoryToolInput(entry.toolName, entry.toolInput);
    const serialized = typeof redactedInput === 'string' ? redactedInput : JSON.stringify(redactedInput);
    return formatToolContentForAcp(entry.toolName, serialized);
  }
  return formatToolContentForAcp(entry.toolName, rawContent);
}

export function redactAcpHistoryItem(item: AcpHistoryItem): AcpHistoryItem {
  const kind = normalizeAcpHistoryKind(item.kind, item.role);
  const rawText = typeof item.text === 'string' ? item.text : (item.content ?? '');
  const status = normalizeAcpHistoryStatus(item.status);
  if (kind === 'tool') {
    const toolLabel = item.label || item.toolName || 'tool';
    const redacted = formatToolContentForAcp(item.toolName || item.label, rawText);
    return {
      ...item,
      role: 'tool',
      kind: 'tool',
      label: toolLabel,
      text: redacted,
      content: redacted,
      status,
    };
  }
  return {
    ...item,
    kind,
    text: rawText,
    content: rawText,
    status,
  };
}

export function redactAcpHistoryItems(items: AcpHistoryItem[]): AcpHistoryItem[] {
  return items.map(redactAcpHistoryItem);
}

export function isVisibleAcpMessageEntry(
  entry: Pick<SessionTreeEntry, 'kind' | 'toolStatus'> & { role?: string },
): boolean {
  const role = (entry.kind as string) === 'message' ? entry.role : entry.kind;
  if (role !== 'user' && role !== 'assistant') return false;
  if (entry.toolStatus === 'blocked') return false;
  if (role === 'assistant' && entry.toolStatus === 'failed') return false;
  return true;
}

/**
 * Generates the self-contained zero-dependency JS history visibility & projection helpers
 * embedded into the standalone ACP plugin bridge (`index.mjs`), mirroring
 * `isVisibleAcpMessageEntry` and `appendLoopEntriesToAcpHistory`.
 */
export function buildAcpBridgeHistoryFilterSnippet(): string {
  return `function isVisibleAcpMessageEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const role = entry.kind === 'message' ? entry.role : entry.kind;
  if (role !== 'user' && role !== 'assistant') return false;
  if (entry.toolStatus === 'blocked') return false;
  if (role === 'assistant' && entry.toolStatus === 'failed') return false;
  return true;
}

function normalizeHistoryStatus(status, isError) {
  if (isError === true) return 'failed';
  const s = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (s === 'failed' || s === 'blocked' || s === 'error') return 'failed';
  if (s === 'running' || s === 'in_progress' || s === 'pending') return 'running';
  return 'completed';
}

function formatToolEntryContent(entry) {
  const rawContent = typeof entry?.content === 'string' ? entry.content : '';
  if (entry?.kind === 'tool_call' && !rawContent.trim() && entry?.toolInput !== undefined) {
    const serialized = typeof entry.toolInput === 'string' ? entry.toolInput : JSON.stringify(entry.toolInput);
    return formatToolContentForAcp(entry.toolName, serialized);
  }
  return formatToolContentForAcp(entry?.toolName, rawContent);
}

function projectEntriesToAcpHistory(entries) {
  const items = [];
  for (const entry of entries) {
    if (!entry) continue;
    const role = entry.kind === 'message' ? entry.role : entry.kind;
    if (role === 'user' || role === 'assistant') {
      if (!isVisibleAcpMessageEntry(entry)) continue;
      if (role === 'assistant' && typeof entry.thinking === 'string' && entry.thinking) {
        items.push({
          ...(typeof entry.id === 'string' && entry.id ? { id: entry.id + '_th' } : {}),
          role: 'assistant',
          kind: 'thinking',
          text: entry.thinking,
          content: entry.thinking,
          status: 'completed',
        });
      }
      if (entry.content) {
        items.push({
          ...(typeof entry.id === 'string' && entry.id ? { id: entry.id } : {}),
          role,
          kind: 'message',
          text: entry.content,
          content: entry.content,
          status: 'completed',
        });
      }
    } else if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
      const text = formatToolEntryContent(entry);
      const toolLabel = entry.toolName || 'tool';
      items.push({
        ...(typeof entry.id === 'string' && entry.id ? { id: entry.id } : {}),
        role: 'tool',
        kind: 'tool',
        label: toolLabel,
        title: toolLabel,
        toolName: entry.toolName,
        text,
        content: text,
        status: normalizeHistoryStatus(entry.toolStatus, entry.isError),
      });
    }
  }
  return items;
}`;
}

export function appendLoopEntriesToAcpHistory(params: {
  history: AcpHistoryItem[];
  entries: SessionTreeEntry[];
  resolvedMode: ResolvedHarnessMode;
  fallbackModelId: string;
}): void {
  const { history, entries, resolvedMode, fallbackModelId } = params;
  for (const entry of entries) {
    if (entry.kind === 'assistant') {
      if (!isVisibleAcpMessageEntry(entry)) continue;
      if (entry.thinking) {
        history.push({
          id: `${entry.id}_th`,
          role: 'assistant',
          kind: 'thinking',
          text: entry.thinking,
          content: entry.thinking,
          status: 'completed',
          timestamp: entry.timestamp,
          harnessMode: resolvedMode,
          modelId: entry.modelId || fallbackModelId,
        });
      }
      if (entry.content) {
        history.push({
          id: entry.id,
          role: 'assistant',
          kind: 'message',
          text: entry.content,
          content: entry.content,
          status: 'completed',
          timestamp: entry.timestamp,
          harnessMode: resolvedMode,
          modelId: entry.modelId || fallbackModelId,
        });
      }
    } else if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
      const formatted = serializeToolEntryContentForAcp(entry);
      history.push({
        id: entry.id,
        role: 'tool',
        kind: 'tool',
        label: entry.toolName || 'tool',
        text: formatted,
        content: formatted,
        timestamp: entry.timestamp,
        toolName: entry.toolName,
        toolCallId: entry.toolCallId,
        status: normalizeAcpHistoryStatus(entry.toolStatus, entry.isError),
        harnessMode: resolvedMode,
        modelId: entry.modelId || fallbackModelId,
      });
    }
  }
}

export interface AcpStdioHandler {
  handleRpcLine(line: string, onEmit?: (jsonLine: string) => void): Promise<string[]>;
  abortAllActiveRuns(): number;
  dispose?: () => void | Promise<void>;
}

export interface AttachAcpStdioOptions {
  registerSignals?: boolean;
  exit?: (code: number) => void;
  shutdownTimeoutMs?: number;
}

const DEFAULT_ACP_SHUTDOWN_TIMEOUT_MS = 3_000;

/**
 * Attaches a non-blocking newline-delimited JSON-RPC 2.0 stdio loop to `OsmatAcpServer`.
 * `OsmatAcpServer.handleRpcLine` synchronously captures cancel generations and sequences
 * `session/prompt` per session via `sessionLocks`, allowing non-prompt RPCs and other sessions
 * to run concurrently. Closing `input` or receiving `SIGINT`/`SIGTERM` runs idempotent async
 * disposal with a bounded exit deadline before terminating.
 */
export function attachAcpStdioServer(
  acp: AcpStdioHandler,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  options?: AttachAcpStdioOptions,
): Interface {
  const rl = createInterface({ input, crlfDelay: Infinity });
  const exitFn = options?.exit ?? ((code: number) => process.exit(code));
  const timeoutMs =
    typeof options?.shutdownTimeoutMs === 'number' &&
    Number.isFinite(options.shutdownTimeoutMs) &&
    options.shutdownTimeoutMs >= 0
      ? options.shutdownTimeoutMs
      : DEFAULT_ACP_SHUTDOWN_TIMEOUT_MS;
  let rlClosed = false;
  let disposePromise: Promise<void> | null = null;
  let exitScheduled = false;
  let signalsRegistered = false;

  const writeLine = (outLine: string): void => {
    if (output.writable) output.write(`${outLine}\n`);
  };

  const unregisterSignals = (): void => {
    if (!signalsRegistered) return;
    signalsRegistered = false;
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };

  const shutdown = (exitCode?: number): void => {
    if (!rlClosed) {
      rlClosed = true;
      rl.close();
    }
    if (!disposePromise) {
      try {
        const res = acp.dispose ? acp.dispose() : acp.abortAllActiveRuns();
        disposePromise = Promise.resolve(res).then(
          () => undefined,
          () => undefined,
        );
      } catch {
        disposePromise = Promise.resolve();
      }
      void disposePromise.finally(() => {
        if (!exitScheduled) unregisterSignals();
      });
    }
    if (typeof exitCode === 'number' && !exitScheduled) {
      exitScheduled = true;
      let exited = false;
      const finishExit = (): void => {
        if (exited) return;
        exited = true;
        clearTimeout(timer);
        unregisterSignals();
        exitFn(exitCode);
      };
      const timer = setTimeout(finishExit, timeoutMs);
      void disposePromise.finally(finishExit);
    }
  };

  const onSigInt = (): void => shutdown(130);
  const onSigTerm = (): void => shutdown(143);

  if (options?.registerSignals) {
    signalsRegistered = true;
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void acp.handleRpcLine(trimmed, writeLine).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : 'ACP internal error';
      writeLine(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: msg } }));
    });
  });
  rl.on('close', () => shutdown());
  return rl;
}

/**
 * ACP Plugin Bridge Session Fetch, Tool Stream & Usage Projection Snippets (`acp-bridge-stream-helpers.ts`).
 * Generates self-contained zero-dependency JS helpers embedded into the standalone
 * ACP plugin bridge (`index.mjs`), keeping `osmat-acp-plugin-bridge.ts` <= 800 lines.
 * Author: Tanner
 */

/**
 * Generates the zero-dependency JS Hub error parser helpers embedded into
 * the standalone ACP plugin bridge (`index.mjs`), preserving Hub `code`,
 * `message`, and `error` fields with a clean HTTP status fallback.
 */
export function buildAcpBridgeHubErrorSnippet(): string {
  return `function formatHubError(data, status, fallback) {
  const code = typeof data?.code === 'string' && data.code.trim() ? data.code.trim() : '';
  const message = typeof data?.message === 'string' && data.message.trim() ? data.message.trim() : '';
  const error = typeof data?.error === 'string' && data.error.trim() ? data.error.trim() : '';
  const detail = message || error;
  const suffix = ' (HTTP ' + status + ')';
  if (code && detail) {
    return (detail.includes(code) ? detail : code + ': ' + detail) + suffix;
  }
  if (detail) return detail + suffix;
  if (code) return code + suffix;
  return fallback + suffix;
}

async function readHubErrorMessage(res, fallback) {
  const data = await res.json().catch(() => null);
  return formatHubError(data, res.status, fallback);
}`;
}

/**
 * Generates `fetchHubActiveSession(sid, timeoutMs, fallback)` for `agenthub/history` and `session/load`,
 * mapping HTTP 404 to JSON-RPC `-32004` and other Hub failures, invalid JSON, or timeouts to `-32000`.
 */
export function buildAcpBridgeSessionFetchSnippet(): string {
  return `async function fetchHubActiveSession(sid, timeoutMs, fallback = 'Osmat Hub request failed') {
  try {
    const r = await hubFetch('/v1/sessions/' + encodeURIComponent(sid) + '?branch=active', { method: 'GET' }, timeoutMs);
    if (!r.ok) {
      if (r.status === 404) {
        return { ok: false, code: -32004, message: 'Session not found: ' + sid };
      }
      return {
        ok: false,
        code: -32000,
        message: await readHubErrorMessage(r, fallback),
      };
    }
    let data = null;
    try {
      data = await r.json();
    } catch {
      return { ok: false, code: -32000, message: 'Invalid JSON response from Osmat Hub' };
    }
    if (!data || typeof data !== 'object' || !data.session || typeof data.session !== 'object') {
      return { ok: false, code: -32000, message: 'Invalid session payload from Osmat Hub' };
    }
    return { ok: true, session: data.session };
  } catch (err) {
    const isTimeout = Boolean(err && typeof err === 'object' && err.name === 'AbortError');
    const msg = isTimeout
      ? 'Osmat Hub request timed out'
      : (err instanceof Error && err.message ? err.message : String(err || 'Osmat Hub request failed'));
    return { ok: false, code: -32000, message: msg };
  }
}`;
}

/**
 * Generates bridge SSE event translation helpers (`createBridgeToolStreamTracker` with
 * per-`toolCallId` taint tracking and 128-char cross-chunk tail overlap redaction matching
 * `acp-stream-guard.ts`, plus `buildBridgeUsageUpdatePayload` matching `buildAcpUsageUpdatePayload`).
 */
export function buildAcpBridgeStreamHelpersSnippet(): string {
  return `const CROSS_CHUNK_TAIL_CHARS = 128;
const CROSS_CHUNK_HEAD_SCAN_CHARS = 256;

function isMemoryBearingPayload(rawText, defaultName = 'MEMORY.md') {
  if (typeof rawText !== 'string' || !rawText) return false;
  const parsedVal = tryParseJsonValue(rawText);
  const topObj = parsedVal && typeof parsedVal === 'object' && !Array.isArray(parsedVal) ? parsedVal : null;
  if (isRedactedEnvelope(topObj, defaultName)) return false;
  if (parsedVal !== null) {
    const state = { depthExceeded: false };
    return Boolean(
      scanMemoryBearingRecord(parsedVal, 0, state) ||
        (state.depthExceeded ? buildResidualMemoryMarkerRecord(rawText) : null),
    );
  }
  return Boolean(buildResidualMemoryMarkerRecord(rawText));
}

function finiteNonNegative(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : undefined;
}

function resolveBridgeUsageTotalInput(usage, protocol) {
  const explicitTotal = finiteNonNegative(usage.totalInputTokens);
  if (explicitTotal !== undefined) return explicitTotal;
  const cacheInput = finiteNonNegative(usage.cacheInputTokens);
  if (cacheInput !== undefined) return cacheInput;
  const input = finiteNonNegative(usage.inputTokens) ?? 0;
  if (protocol === 'anthropic-messages') {
    return input + (finiteNonNegative(usage.cacheReadTokens) ?? 0) + (finiteNonNegative(usage.cacheWriteTokens) ?? 0);
  }
  return input;
}

function buildBridgeUsageUpdatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const cumulative = payload.usage && typeof payload.usage === 'object' && !Array.isArray(payload.usage)
    ? payload.usage
    : null;
  const explicitSize = finiteNonNegative(payload.size)
    ?? finiteNonNegative(payload.contextWindow)
    ?? (cumulative ? finiteNonNegative(cumulative.contextWindow) : undefined);
  if (!cumulative) {
    const explicitUsed = finiteNonNegative(payload.used);
    if (explicitUsed === undefined) return null;
    return {
      used: explicitUsed,
      ...(explicitSize !== undefined ? { size: explicitSize } : {}),
    };
  }
  const protocol = typeof payload.protocolUsed === 'string' ? payload.protocolUsed : '';
  const inputTokens = finiteNonNegative(cumulative.inputTokens) ?? 0;
  const outputTokens = finiteNonNegative(cumulative.outputTokens) ?? 0;
  const cacheReadTokens = finiteNonNegative(cumulative.cacheReadTokens) ?? 0;
  const cacheWriteTokens = finiteNonNegative(cumulative.cacheWriteTokens) ?? 0;
  const cumulativeTotalInputTokens = resolveBridgeUsageTotalInput(cumulative, protocol);
  const cumulativeTotalTokens = finiteNonNegative(cumulative.totalTokens) ?? (cumulativeTotalInputTokens + outputTokens);
  const contextUsage = payload.lastTurnUsage && typeof payload.lastTurnUsage === 'object' && !Array.isArray(payload.lastTurnUsage)
    ? payload.lastTurnUsage
    : cumulative;
  const contextTotalInputTokens = resolveBridgeUsageTotalInput(contextUsage, protocol);
  const contextOutputTokens = finiteNonNegative(contextUsage.outputTokens) ?? 0;
  const used = finiteNonNegative(payload.used) ?? (contextTotalInputTokens + contextOutputTokens);
  return {
    used,
    ...(explicitSize !== undefined ? { size: explicitSize } : {}),
    usage: {
      inputTokens,
      totalInputTokens: cumulativeTotalInputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: cumulativeTotalTokens,
      ...(explicitSize !== undefined ? { contextWindow: explicitSize } : {}),
      ...(typeof cumulative.reported === 'boolean' ? { reported: cumulative.reported } : {}),
    },
  };
}

function createBridgeToolStreamTracker(pushUpdate) {
  const toolNamesByCallId = new Map();
  const taintedToolCalls = new Set();
  const taintedToolTargets = new Map();
  const tailByCallId = new Map();

  const markTainted = (callId, target) => {
    taintedToolCalls.add(callId);
    tailByCallId.delete(callId);
    if (target && !taintedToolTargets.has(callId)) {
      taintedToolTargets.set(callId, target);
    }
  };

  const resolveCallId = (payload) => {
    const rawCallId = payload?.toolCallId || payload?.callId || payload?.id;
    const callKey = typeof rawCallId === 'string' ? rawCallId.trim() : '';
    return callKey || 'tool';
  };

  return {
    onToolStart(payload) {
      const toolCallId = resolveCallId(payload);
      const toolTitle = typeof payload?.toolName === 'string' && payload.toolName.trim()
        ? payload.toolName.trim()
        : 'tool';
      toolNamesByCallId.set(toolCallId, toolTitle);
      const toolInput = payload?.input !== undefined ? payload.input : payload?.toolInput;
      const taint = inspectMemoryToolCallTaint(payload?.toolName, toolInput);
      if (taint.tainted) {
        markTainted(toolCallId, taint.target);
      }
      pushUpdate('tool_call', { toolCallId, title: toolTitle, status: 'in_progress' });
    },

    onToolOutputDelta(payload) {
      const delta = typeof payload?.delta === 'string' ? payload.delta : '';
      if (!delta) return;
      const callId = resolveCallId(payload);
      const toolName = (typeof payload?.toolName === 'string' && payload.toolName.trim())
        ? payload.toolName.trim()
        : (toolNamesByCallId.get(callId) || '');
      if (isMemoryToolName(toolName) || taintedToolCalls.has(callId)) {
        markTainted(callId);
        return;
      }
      const prevTail = tailByCallId.get(callId) || '';
      const overlap = prevTail ? prevTail + delta.slice(0, CROSS_CHUNK_HEAD_SCAN_CHARS) : '';
      const deltaHit = isMemoryBearingPayload(delta);
      const overlapHit = !deltaHit && Boolean(overlap) && isMemoryBearingPayload(overlap);
      if (deltaHit || overlapHit) {
        const hitText = deltaHit ? delta : overlap;
        const redactedText = formatTaintedToolContentForAcp(toolName, hitText);
        const parsedEnv = tryParseJsonValue(redactedText);
        const resolvedTarget = findReferencedMemoryTarget(hitText) || normalizeKnownMemoryTarget(parsedEnv?.name);
        markTainted(callId, resolvedTarget);
        pushUpdate('tool_call_update', {
          toolCallId: callId,
          ...(toolName ? { toolName } : {}),
          status: 'in_progress',
          content: [{ type: 'content', content: { type: 'text', text: redactedText } }],
        });
        return;
      }
      const nextTail = delta.length >= CROSS_CHUNK_TAIL_CHARS
        ? delta.slice(-CROSS_CHUNK_TAIL_CHARS)
        : (prevTail + delta).slice(-CROSS_CHUNK_TAIL_CHARS);
      tailByCallId.set(callId, nextTail);
      pushUpdate('tool_call_update', {
        toolCallId: callId,
        ...(toolName ? { toolName } : {}),
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: formatToolContentForAcp(toolName, delta) } }],
      });
    },

    onToolEnd(payload) {
      const toolCallId = resolveCallId(payload);
      const resolvedToolName = (typeof payload?.toolName === 'string' && payload.toolName.trim())
        ? payload.toolName.trim()
        : (toolNamesByCallId.get(toolCallId) || '');
      toolNamesByCallId.delete(toolCallId);
      const wasTainted = isMemoryToolName(resolvedToolName) || taintedToolCalls.delete(toolCallId);
      const hintedTarget = taintedToolTargets.get(toolCallId);
      taintedToolTargets.delete(toolCallId);
      tailByCallId.delete(toolCallId);
      const rawText = String(payload?.outputPreview || payload?.preview || payload?.output || '');
      const text = wasTainted
        ? formatTaintedToolContentForAcp(resolvedToolName, rawText, hintedTarget)
        : formatToolContentForAcp(resolvedToolName, rawText);
      pushUpdate('tool_call_update', {
        toolCallId,
        status: payload?.isError || payload?.ok === false ? 'failed' : 'completed',
        content: [{ type: 'content', content: { type: 'text', text } }],
      });
    },

    closeOpenTools(reason) {
      for (const toolCallId of toolNamesByCallId.keys()) {
        pushUpdate('tool_call_update', {
          toolCallId,
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: reason } }],
        });
      }
      toolNamesByCallId.clear();
      taintedToolCalls.clear();
      taintedToolTargets.clear();
      tailByCallId.clear();
    },
  };
}`;
}

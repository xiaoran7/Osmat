import type {
  ClaimReceiptCheck,
  HashlinePreview,
  SessionTreeEntry
} from '@osmat/protocol';

const HASHLINE_ALPHABET = 'BCDFGHJKLMNPQRST';

const ECHOED_HASHLINE_PREFIX_RE = /^\s*\d+#[A-Za-z]{2}\|/;

const COMPLETION_CLAIM_RE =
  /(?:已完成|测试通过|全部通过|修复完毕|编译通过|验证通过|构建成功|\ball\s+tests?\s+pass(?:ed|ing)?\b|\btests?\s+pass(?:ed|ing)?\b|\bverified\b|\bfix\s+complete\b|\bbuild\s+succeeded\b)/i;

const EXPLICIT_TEST_CLAIM_RE =
  /(?:测试通过|全部通过|编译通过|验证通过|\ball\s+tests?\s+pass(?:ed|ing)?\b|\btests?\s+pass(?:ed|ing)?\b|\bverified\b|\bbuild\s+succeeded\b)/i;

const EDIT_TOOL_NAME_RE = /^(?:edit|edit_file|write|hashline_edit|patch_file|write_file|delete_file)$/i;

const SHELL_TOOL_NAME_RE =
  /^(?:bash|shell|sh|powershell|cmd|exec_shell|termux_exec|verify_receipt|run_command)$/i;

const VERIFY_COMMAND_RE =
  /(?:\b(?:test|vitest|jest|pytest|mocha|tsc|typecheck|check|build|verify|assert|lint|node)\b|verify_receipt|单测|测试|类型检查|校验)/i;

const SLEEP_POLLING_RE =
  /(?:\bsleep\s+(?:['"]?\d*\.?\d+['"]?|-\w+|\$\w+)|\btimeout\s+\/t\s+\d+|\bStart-Sleep\b|\bping\s+-[nc]\s+[3-9]\d*\s+(?:127\.0\.0\.1|localhost)\b|\bwhile\s+(?:true|:|1)\b[\s\S]*?\bsleep\b)/i;

const UNICODE_WS_CHAR_RE = /\s/;

/**
 * Clean-room 2-character content-addressed line hash using 32-bit FNV-1a + avalanche mix
 * mapped onto a 16-consonant uppercase alphabet (formatting `12#KP|line content`).
 * Zero regex passes & zero temporary strings: hashes normalized code units directly in 1 pass.
 */
export function computeLineHash2(line: string): string {
  let hash = 0x811c9dc5;
  let started = false;
  let pendingSpace = false;
  const len = line.length;

  for (let i = 0; i < len; i += 1) {
    const cc = line.charCodeAt(i);
    if (cc === 13) continue; // strip '\r' (exact parity with replace(/\r/g, ''))
    const isWs = cc <= 32
      ? (cc === 32 || (cc >= 9 && cc <= 12))
      : (cc >= 160 && (cc === 160 || cc === 0xfeff || cc === 0x2028 || cc === 0x2029 || UNICODE_WS_CHAR_RE.test(line[i]!)));
    if (isWs) {
      if (started) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      hash ^= 32;
      hash = Math.imul(hash, 0x01000193);
      pendingSpace = false;
    }
    started = true;
    hash ^= cc;
    hash = Math.imul(hash, 0x01000193);
  }

  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;

  const byte = hash & 0xff;
  return HASHLINE_ALPHABET[(byte >>> 4) & 0x0f]! + HASHLINE_ALPHABET[byte & 0x0f]!;
}

/**
 * Formats file text into 1-indexed `LINE#HASH|content` preview anchors.
 */
export function formatHashlines(filePath: string, content: string): HashlinePreview {
  const normalized = content.indexOf('\r') === -1
    ? content
    : content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.length === 0) {
    return { filePath, lines: [] };
  }
  const rawLines = normalized.split('\n');
  const count = rawLines.length;
  const lines = new Array<HashlinePreview['lines'][number]>(count);
  for (let idx = 0; idx < count; idx += 1) {
    const lineText = rawLines[idx]!;
    const lineNumber = idx + 1;
    const hash2 = computeLineHash2(lineText);
    lines[idx] = {
      lineNumber,
      hash2,
      content: lineText,
      formatted: `${lineNumber}#${hash2}|${lineText}`
    };
  }
  return { filePath, lines };
}

/**
 * Formats file text directly to `LINE#HASH|content\n...` string without allocating per-line objects.
 */
export function formatHashlinesText(content: string): string {
  const normalized = content.indexOf('\r') === -1
    ? content
    : content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.length === 0) return '';
  const rawLines = normalized.split('\n');
  const count = rawLines.length;
  const out = new Array<string>(count);
  for (let idx = 0; idx < count; idx += 1) {
    const lineText = rawLines[idx]!;
    out[idx] = `${idx + 1}#${computeLineHash2(lineText)}|${lineText}`;
  }
  return out.join('\n');
}

function renderSurroundingPreview(lines: string[], centerOneBased: number): string {
  if (lines.length === 0) {
    return '';
  }
  const clampedCenter = Math.min(Math.max(1, centerOneBased), lines.length);
  const startIdx = Math.max(0, clampedCenter - 1 - 2);
  const endIdx = Math.min(lines.length - 1, clampedCenter - 1 + 2);
  const slice: string[] = [];
  for (let i = startIdx; i <= endIdx; i += 1) {
    const text = lines[i] ?? '';
    slice.push(`${i + 1}#${computeLineHash2(text)}|${text}`);
  }
  return slice.join('\n');
}

/**
 * Verifies a 1-indexed line's 2-character hash before applying an edit.
 * Automatically strips echoed `LINE#HASH|` prefixes produced by fast/weak models,
 * and returns a fresh ±2 surrounding `LINE#HASH|` snippet on hash mismatch.
 */
export function verifyAndApplyHashlineEdit(
  originalContent: string,
  lineNumber: number,
  expectedHash2: string,
  replacementLine: string
): {
  ok: boolean;
  updatedContent?: string;
  mismatchPreview?: string;
  autoCorrected?: boolean;
} {
  const hasCrlf = originalContent.includes('\r\n');
  const lineJoiner = hasCrlf ? '\r\n' : '\n';
  const normalized = originalContent.indexOf('\r') === -1
    ? originalContent
    : originalContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.length === 0 ? [] : normalized.split('\n');

  if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > lines.length) {
    return {
      ok: false,
      mismatchPreview: renderSurroundingPreview(lines, lineNumber)
    };
  }

  const targetLine = lines[lineNumber - 1]!;
  const actualHash2 = computeLineHash2(targetLine);
  const expectedClean = expectedHash2.trim().toUpperCase();

  if (actualHash2 !== expectedClean) {
    return {
      ok: false,
      mismatchPreview: renderSurroundingPreview(lines, lineNumber)
    };
  }

  const normalizedReplacement = replacementLine.indexOf('\r') === -1
    ? replacementLine
    : replacementLine.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const replacementSegments = normalizedReplacement.split('\n');
  let autoCorrected = false;

  const cleanedSegments = replacementSegments.map((segment) => {
    if (ECHOED_HASHLINE_PREFIX_RE.test(segment)) {
      autoCorrected = true;
      return segment.replace(ECHOED_HASHLINE_PREFIX_RE, '');
    }
    return segment;
  });

  if (cleanedSegments.length <= 1024) {
    lines.splice(lineNumber - 1, 1, ...cleanedSegments);
    return { ok: true, updatedContent: lines.join(lineJoiner), autoCorrected };
  }

  const nextLines = new Array<string>(lines.length - 1 + cleanedSegments.length);
  for (let i = 0; i < lineNumber - 1; i += 1) nextLines[i] = lines[i]!;
  for (let i = 0; i < cleanedSegments.length; i += 1) nextLines[lineNumber - 1 + i] = cleanedSegments[i]!;
  for (let i = lineNumber; i < lines.length; i += 1) nextLines[i - 1 + cleanedSegments.length] = lines[i]!;

  return {
    ok: true,
    updatedContent: nextLines.join(lineJoiner),
    autoCorrected
  };
}

function extractCommandText(entry: SessionTreeEntry): string {
  const fromInput =
    typeof entry.toolInput?.command === 'string'
      ? entry.toolInput.command
      : typeof entry.toolInput?.cmd === 'string'
        ? entry.toolInput.cmd
        : '';
  if (fromInput.trim().length > 0) {
    return fromInput.trim();
  }
  if (entry.toolName === 'verify_receipt') {
    return 'verify_receipt';
  }
  return entry.title?.trim() ?? '';
}

function inferExitCode(entry: SessionTreeEntry): number {
  if (typeof entry.toolInput?.exitCode === 'number') {
    return entry.toolInput.exitCode;
  }
  if (entry.toolStatus === 'failed' || entry.toolStatus === 'blocked' || entry.isError === true) {
    return 1;
  }
  const match = entry.content?.match(/["']?\bexit(?:Code|_code|\s+code)?["']?\s*[:=]\s*(-?\d+)/i);
  if (match && match[1] !== undefined) {
    return Number.parseInt(match[1], 10);
  }
  return 0;
}

/**
 * Clean-room Claim-Receipt Verifier: blocks premature completion or "tests pass" claims
 * when file mutations occurred without a subsequent passing verification command.
 */
export function verifyClaimReceipt(
  assistantReply: string,
  entries: SessionTreeEntry[]
): ClaimReceiptCheck {
  const claimDetected = COMPLETION_CLAIM_RE.test(assistantReply);
  const explicitTestClaim = EXPLICIT_TEST_CLAIM_RE.test(assistantReply);

  let lastEditIdx = -1;
  let lastEditEntryId: string | undefined;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    // A codemode batch can fail after an earlier write has committed.
    const hasDiffMutation = entry.diffStat !== undefined && entry.kind === 'tool_result';
    if (entry.toolStatus === 'blocked' || (entry.toolStatus === 'failed' && !hasDiffMutation)) {
      continue;
    }
    const isEditTool =
      (entry.kind === 'tool_call' || entry.kind === 'tool_result') &&
      Boolean(entry.toolName && EDIT_TOOL_NAME_RE.test(entry.toolName));
    if (isEditTool || hasDiffMutation) {
      lastEditIdx = i;
      lastEditEntryId = entry.id;
      break;
    }
  }

  let lastVerifyCommand: string | undefined;
  let lastVerifyExitCode: number | undefined;
  let verifyRanAfterEdit = false;

  // Pair shell tool_call and completed tool_result entries (supporting non-adjacent/interleaved logs):
  // prefer exact toolCallId match, then fall back to the most recent unmatched compatible toolName.
  const pendingCallsById = new Map<string, { entry: SessionTreeEntry; index: number }>();
  const pendingCalls: Array<{ entry: SessionTreeEntry; index: number }> = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.kind !== 'tool_call' && entry.kind !== 'tool_result') {
      continue;
    }
    if (entry.toolName && !SHELL_TOOL_NAME_RE.test(entry.toolName)) {
      continue;
    }

    if (entry.kind === 'tool_call') {
      const pending = { entry, index: i };
      pendingCalls.push(pending);
      if (entry.toolCallId) {
        pendingCallsById.set(entry.toolCallId, pending);
      }
      continue;
    }

    if (entry.toolStatus === 'running') {
      continue;
    }

    let matchedCall: { entry: SessionTreeEntry; index: number } | undefined;
    if (entry.toolCallId) {
      const byId = pendingCallsById.get(entry.toolCallId);
      if (byId) {
        matchedCall = byId;
        pendingCallsById.delete(entry.toolCallId);
        const idx = pendingCalls.indexOf(byId);
        if (idx >= 0) pendingCalls.splice(idx, 1);
      }
    }
    if (!matchedCall) {
      for (let j = pendingCalls.length - 1; j >= 0; j -= 1) {
        const cand = pendingCalls[j]!;
        if (entry.toolCallId && cand.entry.toolCallId && cand.entry.toolCallId !== entry.toolCallId) {
          continue;
        }
        if (entry.toolName && cand.entry.toolName && entry.toolName !== cand.entry.toolName) {
          continue;
        }
        matchedCall = cand;
        pendingCalls.splice(j, 1);
        if (cand.entry.toolCallId) pendingCallsById.delete(cand.entry.toolCallId);
        break;
      }
    }

    const command = (matchedCall ? extractCommandText(matchedCall.entry) : '') || extractCommandText(entry);
    const toolName = matchedCall?.entry.toolName ?? entry.toolName ?? '';
    if (!VERIFY_COMMAND_RE.test(`${command} ${toolName}`)) {
      continue;
    }

    lastVerifyCommand = command || toolName || 'verify';
    lastVerifyExitCode = inferExitCode(entry);
    verifyRanAfterEdit = (matchedCall ? matchedCall.index : i) > lastEditIdx;
  }

  if (!claimDetected) {
    return {
      claimDetected: false,
      verificationRanAfterLastEdit: verifyRanAfterEdit && lastVerifyExitCode === 0,
      lastEditEntryId,
      lastVerifyCommand,
      lastVerifyExitCode,
      passed: true,
      message: '回复未触发完结/测试通过断言，无需阻断。'
    };
  }

  if (lastEditIdx >= 0) {
    const succeeded = verifyRanAfterEdit && lastVerifyExitCode === 0;
    return {
      claimDetected: true,
      verificationRanAfterLastEdit: succeeded,
      lastEditEntryId,
      lastVerifyCommand,
      lastVerifyExitCode,
      passed: succeeded,
      message: succeeded
        ? `Claim-Receipt 验真通过：编辑节点 ${lastEditEntryId} 后已成功执行 "${lastVerifyCommand}" (exit=0)。`
        : !verifyRanAfterEdit
          ? `Claim-Receipt 拦截：编辑节点 ${lastEditEntryId} 后尚未运行任何 test/check/build/verify 验证命令。`
          : `Claim-Receipt 拦截：验证命令 "${lastVerifyCommand}" 未通过 (exit=${lastVerifyExitCode ?? 1})。`
    };
  }

  if (explicitTestClaim && lastVerifyCommand === undefined) {
    return {
      claimDetected: true,
      verificationRanAfterLastEdit: false,
      passed: false,
      message: 'Claim-Receipt 拦截：声明测试/验证通过，但会话中无任何验证命令执行记录。'
    };
  }

  const noEditPassed = lastVerifyExitCode === undefined || lastVerifyExitCode === 0;
  return {
    claimDetected: true,
    verificationRanAfterLastEdit: lastVerifyExitCode === 0,
    lastVerifyCommand,
    lastVerifyExitCode,
    passed: noEditPassed,
    message: noEditPassed
      ? 'Claim-Receipt 验真通过：无未验证的文件写入变更。'
      : `Claim-Receipt 拦截：验证命令 "${lastVerifyCommand}" 退出码异常 (${lastVerifyExitCode})。`
  };
}

/**
 * Deterministic guard helpers for Read-Before-Write Lock, Repeat-Call Circuit Breaker,
 * and No-Sleep Polling rejection.
 */
export function verifyReadBeforeWriteLock(
  targetFilePath: string,
  entries: SessionTreeEntry[]
): { allowed: boolean; reason: string } {
  const normalizedTarget = targetFilePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').trim();
  let hasPriorRead = false;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (
      (entry.toolName !== 'read' && entry.toolName !== 'read_file') ||
      entry.toolStatus === 'failed' ||
      entry.toolStatus === 'blocked' ||
      entry.toolStatus === 'running'
    ) {
      continue;
    }
    const rawPath = String(entry.toolInput?.filePath ?? entry.toolInput?.path ?? '');
    const readPath = (rawPath.indexOf('\\') === -1 ? rawPath : rawPath.replace(/\\/g, '/'))
      .replace(/^(?:\.\/)+/, '')
      .trim();
    const headerMatch = entry.kind === 'tool_result' && typeof entry.content === 'string'
      ? /^\[([^\s\]]+)\s+lines\s+\d+-\d+\/\d+/.exec(entry.content)
      : null;
    const headerPath = headerMatch?.[1]?.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').trim() ?? '';
    if ((readPath && readPath === normalizedTarget) || (headerPath && headerPath === normalizedTarget)) {
      hasPriorRead = true;
      break;
    }
  }
  return hasPriorRead
    ? { allowed: true, reason: `已持有 ${normalizedTarget} 的先读令牌。` }
    : { allowed: false, reason: `Read-Before-Write 拦截：修改 ${normalizedTarget} 前必须先读取最新内容。` };
}

export function checkNoSleepPollingCommand(command: string): { allowed: boolean; reason?: string } {
  if (SLEEP_POLLING_RE.test(command)) {
    return {
      allowed: false,
      reason: 'No-Sleep-Polling 拦截：禁止通过 sleep 循环轮询后台任务，请改用事件回调或超时通知。'
    };
  }
  return { allowed: true };
}

import type { WireTokenUsage } from './m1.js';

/**
 * Osmat — Pure Run Error Classification (`run-error.ts`).
 * Zero-dependency isomorphic classifier shared by `@osmat/harness`, `@osmat/server`, and `@osmat/web`.
 * Author: Tanner
 */

export type RunErrorCode =
  | 'no_model'
  | 'auth'
  | 'rate_limit'
  | 'timeout_network'
  | 'context_limit'
  | 'payload_too_large'
  | 'unknown';

export const RUN_ERROR_CODES = [
  'no_model',
  'auth',
  'rate_limit',
  'timeout_network',
  'context_limit',
  'payload_too_large',
  'unknown',
] as const;

const RUN_ERROR_CODE_SET: ReadonlySet<string> = new Set(RUN_ERROR_CODES);

export interface RunErrorClassificationInput {
  code?: string;
  message?: string;
  statusCode?: number;
}

export interface RunErrorSseEvent {
  type: 'run_error';
  sessionId: string;
  turn: number;
  message: string;
  code?: string;
  statusCode?: number;
  aborted?: boolean;
  usage?: WireTokenUsage;
  lastTurnUsage?: WireTokenUsage;
}

const NO_MODEL_RE =
  /no model selected|no model configured|configure an api endpoint or select a model|尚未配置可用模型/i;

const EXHAUSTED_QUOTA = /\b(?:usage[_ -]?limit[_ -]?(?:reached|exceeded)|insufficient_quota|quota_exceeded|quota_exhausted|billing_hard_limit_reached)\b|(?:hit|reached|exceeded) (?:your |the )?(?:current )?(?:usage limit|quota)\b|额度(?:已)?(?:用尽|耗尽|不足)/i;

export function isQuotaExhausted(value: unknown): boolean {
  return typeof value === 'string' && EXHAUSTED_QUOTA.test(value);
}

const AUTH_RE =
  /(?:\b(?:http|status(?:\s*code)?|error)\s*[:=#]?\s*(?:401|403)\b|\b(?:401|403)\s+(?:unauthorized|forbidden|authentication|permission|invalid)\b|(?:invalid|missing|expired|incorrect|revoked|unauthorized|bad)\s+(?:api[\s_-]?key|auth(?:entication|orization)?|token|credentials?)|authentication_error|permission_error|invalid_api_key|\bunauthorized\b|\bforbidden\b|access\s+denied|api[\s_-]?key\s+(?:is\s+)?(?:invalid|missing|required|expired|incorrect))/i;

const RATE_LIMIT_RE =
  /(?:\b(?:http|status(?:\s*code)?|error)\s*[:=#]?\s*(?:429|529)\b|\b(?:429|529)\b|rate[\s_-]?limit|too many requests|quota[\s_-]?exceeded|insufficient_quota|exceeded.*quota|overloaded_error|\boverloaded\b|throttl)/i;

const CONTEXT_LIMIT_RE =
  /(?:context_length_exceeded|prompt is too long|maximum context length|too many tokens|exceeds.*context window|input.*too long|request_too_large|max_tokens.*exceeded|token limit)/i;

const PAYLOAD_TOO_LARGE_RE =
  /(?:\b(?:http|status(?:\s*code)?|error)\s*[:=#]?\s*413\b|\bpayload[_ -]?too[_ -]?large\b|request body exceeds|decompressed request body exceeds|\bentity too large\b)/i;

const TIMEOUT_NETWORK_RE =
  /(?:\b(?:http|status(?:\s*code)?|error)\s*[:=#]?\s*(?:408|502|503|504)\b|\b(?:408|502|503|504)\s+(?:request\s+timeout|bad\s+gateway|service\s+unavailable|gateway\s+timeout)\b|timed?\s*out|timeout|econnrefused|econnreset|etimedout|enotfound|ehostunreach|enetunreach|socket hang up|fetch failed|failed to fetch|network\s*error|connection\s*(?:refused|reset|closed|dropped|lost|error)|stream interrupted|bad gateway|service unavailable|gateway timeout|连接中断)/i;

export function isRunErrorCode(value: unknown): value is RunErrorCode {
  return typeof value === 'string' && RUN_ERROR_CODE_SET.has(value);
}

export function isModelSettingsRecoverableError(code: RunErrorCode): boolean {
  return code === 'no_model' || code === 'auth' || code === 'rate_limit';
}

export function classifyRunError(input: RunErrorClassificationInput): RunErrorCode {
  const rawCode = input.code?.trim();
  if (isRunErrorCode(rawCode) && rawCode !== 'unknown') {
    return rawCode;
  }

  const status = typeof input.statusCode === 'number' && Number.isFinite(input.statusCode)
    ? Math.trunc(input.statusCode)
    : undefined;
  const message = input.message ?? '';

  if (NO_MODEL_RE.test(message)) return 'no_model';
  if (status === 401 || status === 403 || AUTH_RE.test(message)) return 'auth';
  if (status === 429 || status === 529 || RATE_LIMIT_RE.test(message) || isQuotaExhausted(message)) return 'rate_limit';
  if (CONTEXT_LIMIT_RE.test(message)) return 'context_limit';
  if (status === 413 || PAYLOAD_TOO_LARGE_RE.test(message)) return 'payload_too_large';
  if (
    status === 408 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    TIMEOUT_NETWORK_RE.test(message)
  ) {
    return 'timeout_network';
  }

  return 'unknown';
}

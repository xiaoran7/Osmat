/**
 * One-click Model Provider Connection Test (`modelConnectionTest.ts`).
 * Validates endpoint reachability and authentication via `probeEndpointModels`,
 * reports latency in milliseconds, redacts secrets, and returns clear localized (EN/ZH) feedback.
 * Author: Tanner
 */
import { redactUrlSecretsInMessage } from '@osmat/plugins/http-resilience';
import type { ModelDescriptor } from '@osmat/protocol';
import { probeEndpointModels } from './productConfigActions';

export type ConnectionTestStatusKind = 'ok' | 'auth' | 'timeout' | 'unreachable' | 'empty' | 'invalid';

export interface ConnectionTestResult {
  ok: boolean;
  aborted?: boolean;
  latencyMs: number;
  modelCount: number;
  models: ModelDescriptor[];
  kind: ConnectionTestStatusKind;
  headline: string;
  detail: string;
}

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function redactSecretFromText(text: string, secret?: string): string {
  let out = redactUrlSecretsInMessage(text).replace(/\b(Bearer\s+)[^\s'",;)}\]]+/gi, '$1***');
  const trimmed = (secret ?? '').trim();
  if (trimmed.length >= 6) {
    out = out.split(trimmed).join('***');
  }
  return out;
}

const AUTH_STATUS_RE = /(?:^|[^\d:])(?:401|403)(?!\d)/;
const NOT_FOUND_STATUS_RE = /(?:^|[^\d:])404(?!\d)/;

function classifyFailure(
  rawError: string,
  isEn: boolean,
  apiKeyOptional?: boolean,
): { kind: ConnectionTestStatusKind; headline: string; detail: string } {
  const lower = rawError.toLowerCase();

  if (
    AUTH_STATUS_RE.test(lower) ||
    lower.includes('unauthorized') ||
    lower.includes('forbidden') ||
    lower.includes('invalid api key') ||
    lower.includes('鉴权')
  ) {
    return {
      kind: 'auth',
      headline: isEn ? 'Authentication failed' : '鉴权失败',
      detail: isEn
        ? 'The endpoint rejected the credentials (HTTP 401/403). Check or update your API key.'
        : '接口拒绝了当前凭据（HTTP 401/403），请检查或重新填写 API Key。',
    };
  }

  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('超时')) {
    return {
      kind: 'timeout',
      headline: isEn ? 'Connection timed out' : '连接超时',
      detail: isEn
        ? 'The endpoint did not respond in time. Verify network access, proxy, or local server status.'
        : '模型接口响应超时，请检查网络连接、代理设置或本地服务是否已启动。',
    };
  }

  if (lower.includes('未返回可用') || lower.includes('no chat models') || lower.includes('0 models')) {
    return {
      kind: 'empty',
      headline: isEn ? 'Connected, no chat models found' : '已连通，但无可用对话模型',
      detail: isEn
        ? 'The endpoint responded, but no chat-capable models were listed. Check provider model availability.'
        : '接口响应正常，但未返回可用对话模型，请确认服务端已加载模型。',
    };
  }

  if (NOT_FOUND_STATUS_RE.test(lower)) {
    return {
      kind: 'unreachable',
      headline: isEn ? 'Endpoint not found (HTTP 404)' : '接口路径不存在（HTTP 404）',
      detail: isEn
        ? 'The /v1/models path was not found. Double-check the API Base URL.'
        : '未找到 /v1/models 接口，请核对模型接口地址是否正确。',
    };
  }

  return {
    kind: 'unreachable',
    headline: isEn ? 'Connection failed' : '连接失败',
    detail:
      rawError ||
      (apiKeyOptional
        ? isEn
          ? 'Could not reach the local server. Make sure the service is running on the configured port.'
          : '无法连接到本地服务，请确认对应程序已启动且端口一致。'
        : isEn
          ? 'Could not reach the provider endpoint. Verify the URL and network connection.'
          : '无法连接到模型接口，请检查接口地址与网络连接。'),
  };
}

export async function testModelProviderConnection(params: {
  baseUrl: string;
  apiKey?: string;
  clearApiKey?: boolean;
  savedMaskedKey?: string;
  profileId?: string;
  apiKeyOptional?: boolean;
  isEn: boolean;
  signal?: AbortSignal;
}): Promise<ConnectionTestResult> {
  const cleanUrl = params.baseUrl.trim();
  if (!cleanUrl) {
    return {
      ok: false,
      latencyMs: 0,
      modelCount: 0,
      models: [],
      kind: 'invalid',
      headline: params.isEn ? 'Missing API Base URL' : '未填写模型接口地址',
      detail: params.isEn
        ? 'Pick a provider preset or enter an API Base URL before testing.'
        : '请先选择服务商预设或填写模型接口地址后再测试连接。',
    };
  }

  const startedAt = nowMs();
  const outcome = await probeEndpointModels({
    baseUrl: cleanUrl,
    apiKey: params.clearApiKey ? '' : (params.apiKey ?? '').trim(),
    clearApiKey: params.clearApiKey,
    savedMaskedKey: params.savedMaskedKey,
    profileId: params.profileId,
    signal: params.signal,
  });
  const latencyMs = Math.max(1, Math.round(nowMs() - startedAt));

  if (outcome.aborted) {
    return {
      ok: false,
      aborted: true,
      latencyMs,
      modelCount: 0,
      models: [],
      kind: 'unreachable',
      headline: '',
      detail: '',
    };
  }

  if (outcome.ok && outcome.models.length > 0) {
    return {
      ok: true,
      latencyMs,
      modelCount: outcome.models.length,
      models: outcome.models,
      kind: 'ok',
      headline: params.isEn
        ? `Connected (${latencyMs} ms)`
        : `连接成功（${latencyMs} ms）`,
      detail: params.isEn
        ? `Authenticated and discovered ${outcome.models.length} available model${outcome.models.length === 1 ? '' : 's'}.`
        : `鉴权与连通性校验通过，共发现 ${outcome.models.length} 个可用模型。`,
    };
  }

  const safeRawError = redactSecretFromText(outcome.error ?? '', params.apiKey);
  const classified = classifyFailure(safeRawError, params.isEn, params.apiKeyOptional);
  return {
    ok: false,
    latencyMs,
    modelCount: 0,
    models: [],
    kind: classified.kind,
    headline: params.isEn
      ? `${classified.headline} (${latencyMs} ms)`
      : `${classified.headline}（${latencyMs} ms）`,
    detail: classified.detail,
  };
}

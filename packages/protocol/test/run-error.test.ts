/**
 * Osmat — Unit tests for pure structured run error classification (`run-error.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  classifyRunError,
  isModelSettingsRecoverableError,
  isRunErrorCode,
  RUN_ERROR_CODES,
} from '../src/run-error.js';

describe('@osmat/protocol classifyRunError', () => {
  it('honors explicit known RunErrorCode values while re-classifying unknown', () => {
    for (const code of RUN_ERROR_CODES) {
      expect(isRunErrorCode(code)).toBe(true);
      if (code !== 'unknown') {
        expect(classifyRunError({ code, message: 'arbitrary text' })).toBe(code);
      }
    }
    expect(isRunErrorCode('not_a_code')).toBe(false);
    expect(classifyRunError({ code: 'unknown', message: 'HTTP 429 Too Many Requests' })).toBe('rate_limit');
  });

  it('classifies no_model errors from message or code', () => {
    expect(classifyRunError({ code: 'no_model' })).toBe('no_model');
    expect(classifyRunError({ message: 'No model selected or discovered. Configure an API endpoint or select a model in Settings.' })).toBe('no_model');
    expect(classifyRunError({ message: '尚未配置可用模型。请前往模型设置。' })).toBe('no_model');
  });

  it('classifies auth errors from HTTP status or message', () => {
    expect(classifyRunError({ statusCode: 401, message: 'Request failed' })).toBe('auth');
    expect(classifyRunError({ statusCode: 403, message: 'Access denied' })).toBe('auth');
    expect(classifyRunError({ message: 'HTTP 401 Unauthorized: invalid_api_key' })).toBe('auth');
    expect(classifyRunError({ message: 'Incorrect API key provided' })).toBe('auth');
    expect(classifyRunError({ message: 'authentication_error: expired token' })).toBe('auth');
  });

  it('classifies rate_limit errors from HTTP 429/529 or quota/rate/overloaded messages', () => {
    expect(classifyRunError({ statusCode: 429, message: 'Slow down' })).toBe('rate_limit');
    expect(classifyRunError({ statusCode: 529, message: 'Service temporarily busy' })).toBe('rate_limit');
    expect(classifyRunError({ message: 'HTTP 429 Too Many Requests' })).toBe('rate_limit');
    expect(classifyRunError({ message: 'HTTP 529: Overloaded' })).toBe('rate_limit');
    expect(classifyRunError({ message: 'Wire HTTP 529 upstream busy' })).toBe('rate_limit');
    expect(classifyRunError({ message: 'overloaded_error: Overloaded' })).toBe('rate_limit');
    expect(classifyRunError({ message: 'Overloaded' })).toBe('rate_limit');
    expect(classifyRunError({ message: 'You exceeded your current quota (insufficient_quota)' })).toBe('rate_limit');
    expect(classifyRunError({ message: 'rate_limit_exceeded for model' })).toBe('rate_limit');
  });

  it('classifies context_limit errors from token overflow messages while classifying HTTP 413 payload errors as payload_too_large', () => {
    expect(classifyRunError({ message: 'context_length_exceeded: maximum context length is 128000' })).toBe('context_limit');
    expect(classifyRunError({ message: 'Prompt is too long for this model' })).toBe('context_limit');
    expect(classifyRunError({ statusCode: 413, message: 'maximum context length is 128000' })).toBe('context_limit');

    expect(classifyRunError({ code: 'payload_too_large', message: 'Request body exceeds 32 MiB limit.' })).toBe('payload_too_large');
    expect(classifyRunError({ statusCode: 413, message: 'Payload error' })).toBe('payload_too_large');
    expect(classifyRunError({ statusCode: 413 })).toBe('payload_too_large');
    expect(classifyRunError({ message: 'Request body exceeds 32 MiB limit.' })).toBe('payload_too_large');
    expect(classifyRunError({ message: 'HTTP 413 Payload Too Large' })).toBe('payload_too_large');
  });

  it('classifies timeout_network errors from gateway status or transport failures', () => {
    for (const statusCode of [408, 502, 503, 504]) {
      expect(classifyRunError({ statusCode, message: 'Upstream failure' })).toBe('timeout_network');
    }
    expect(classifyRunError({ message: 'Upstream timeout after 30s' })).toBe('timeout_network');
    expect(classifyRunError({ message: 'fetch failed: ECONNREFUSED 127.0.0.1:8080' })).toBe('timeout_network');
    expect(classifyRunError({ message: 'Wire stream error (stream interrupted 3 times in a row)' })).toBe('timeout_network');
    expect(classifyRunError({ message: '连接中断：socket hang up' })).toBe('timeout_network');
  });

  it('falls back to unknown for unmatched errors and identifies model-settings recoverable codes', () => {
    expect(classifyRunError({ message: 'Unexpected JSON parse error' })).toBe('unknown');
    expect(classifyRunError({})).toBe('unknown');

    expect(isModelSettingsRecoverableError('no_model')).toBe(true);
    expect(isModelSettingsRecoverableError('auth')).toBe(true);
    expect(isModelSettingsRecoverableError('rate_limit')).toBe(true);
    expect(isModelSettingsRecoverableError('timeout_network')).toBe(false);
    expect(isModelSettingsRecoverableError('context_limit')).toBe(false);
    expect(isModelSettingsRecoverableError('payload_too_large')).toBe(false);
    expect(isModelSettingsRecoverableError('unknown')).toBe(false);
  });
});

/**
 * Regression tests for classifyRemoteCommandResult handling of local-direct
 * HTTP 504 command_timeout (indeterminate) and HTTP 503 pre-delivery transient errors (not_delivered).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { classifyRemoteCommandResult } from '../src/lib/remoteCommandRetry';

describe('classifyRemoteCommandResult local-direct error contracts', () => {
  it('classifies HTTP 504 command_timeout as indeterminate so callers reconcile by clientCmdId', () => {
    const classified = classifyRemoteCommandResult({
      result: {
        ok: false,
        status: 504,
        data: null,
        errorCode: 'command_timeout',
        errorMessage: 'command_timeout',
      },
      command: { action: 'send_prompt', text: 'hello' },
      hubSessionId: 'hub_1',
      clientCmdId: 'cmd_timeout_1',
      deliveredQuestionId: () => undefined,
    });

    expect(classified.ok).toBe(false);
    expect(classified.status).toBe(504);
    expect(classified.outcome).toBe('indeterminate');
    expect(classified.errorCode).toBe('command_outcome_unknown');
    expect(classified.clientCmdId).toBe('cmd_timeout_1');
  });

  it('classifies HTTP 503 pre-delivery transient daemon errors as not_delivered while keeping unknown 503 indeterminate', () => {
    for (const code of ['daemon_starting', 'host_queue_timeout', 'host_not_running', 'runner_offline', 'agenthub_not_configured']) {
      const classified = classifyRemoteCommandResult({
        result: {
          ok: false,
          status: 503,
          data: null,
          errorCode: code,
          errorMessage: code,
        },
        command: { action: 'send_prompt', text: 'hello' },
        hubSessionId: 'hub_1',
        clientCmdId: `cmd_${code}`,
        deliveredQuestionId: () => undefined,
      });

      expect(classified.ok).toBe(false);
      expect(classified.status).toBe(503);
      expect(classified.outcome).toBe('not_delivered');
      expect(classified.errorCode).toBe(code);
      expect(classified.clientCmdId).toBe(`cmd_${code}`);
    }

    const unknown503 = classifyRemoteCommandResult({
      result: {
        ok: false,
        status: 503,
        data: null,
        errorCode: 'upstream_overloaded',
      },
      command: { action: 'send_prompt', text: 'hello' },
      hubSessionId: 'hub_1',
      clientCmdId: 'cmd_unknown_503',
      deliveredQuestionId: () => undefined,
    });
    expect(unknown503.outcome).toBe('indeterminate');
  });
});

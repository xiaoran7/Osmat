/**
 * Unit and HTTP route regression tests for active run config validation on steer
 * (`steer-config.ts`, `product-run-registry.ts`, `routes-product-runtime.ts`).
 * Author: Tanner
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { ProductRunRegistry } from '../src/product-run-registry.js';
import {
  findSteerConfigMismatch,
  parseExpectedSteerConfig,
  resolveEffectiveHarnessMode,
  type SteerRunConfig,
} from '../src/steer-config.js';

describe('steer-config pure helpers', () => {
  it('parses valid, omitted, and malformed expectedConfig payloads', () => {
    expect(parseExpectedSteerConfig(undefined)).toEqual({ ok: true, config: undefined });
    expect(parseExpectedSteerConfig(null)).toEqual({ ok: true, config: undefined });
    expect(parseExpectedSteerConfig({
      modelId: '  anthropic/claude-opus-4-6  ',
      effort: '',
      harnessMode: 'auto',
      permissionPolicy: 'plan',
    })).toEqual({
      ok: true,
      config: {
        modelId: 'anthropic/claude-opus-4-6',
        effort: '',
        harnessMode: 'auto',
        permissionPolicy: 'plan',
      },
    });
    expect(parseExpectedSteerConfig({ modelId: '   ', effort: 'high' })).toEqual({
      ok: true,
      config: { effort: 'high' },
    });
    expect(parseExpectedSteerConfig('bad')).toEqual({ ok: false, error: 'invalid_expected_config' });
    expect(parseExpectedSteerConfig([])).toEqual({ ok: false, error: 'invalid_expected_config' });
    expect(parseExpectedSteerConfig({ modelId: 123 })).toEqual({ ok: false, error: 'invalid_expected_config' });
    expect(parseExpectedSteerConfig({ effort: 'invalid-effort' })).toEqual({ ok: false, error: 'invalid_expected_config' });
    expect(parseExpectedSteerConfig({ harnessMode: 'unknown' })).toEqual({ ok: false, error: 'invalid_expected_config' });
    expect(parseExpectedSteerConfig({ permissionPolicy: 'yolo' })).toEqual({ ok: false, error: 'invalid_expected_config' });
  });

  it('normalizes harnessMode with strengthProfile and fails closed when lockedConfig is unset', () => {
    expect(resolveEffectiveHarnessMode('auto', 'strong-pi')).toBe('pi-sovereign');
    expect(resolveEffectiveHarnessMode('auto', 'weak-omo')).toBe('omo-guarded');
    expect(resolveEffectiveHarnessMode('omo-dag', 'weak-omo')).toBe('omo-dag');
    expect(resolveEffectiveHarnessMode('auto', 'auto')).toBe('auto');

    expect(findSteerConfigMismatch(undefined, undefined)).toBeNull();
    expect(findSteerConfigMismatch(undefined, { modelId: 'm1' })).toBe('uninitialized');
    expect(findSteerConfigMismatch(undefined, {})).toBe('uninitialized');
  });

  it('matches both requested and resolved model, effort, and harnessMode without false positives', () => {
    const locked: SteerRunConfig = {
      modelId: 'anthropic/claude-opus-4-6',
      requestedModelId: 'opus-alias',
      effort: 'medium',
      requestedEffort: '',
      harnessMode: 'pi-sovereign',
      requestedHarnessMode: 'auto',
      permissionPolicy: 'auto',
    };

    expect(findSteerConfigMismatch(locked, {
      modelId: 'opus-alias',
      effort: '',
      harnessMode: 'auto',
      permissionPolicy: 'auto',
    })).toBeNull();
    expect(findSteerConfigMismatch(locked, {
      modelId: 'anthropic/claude-opus-4-6',
      effort: 'medium',
      harnessMode: 'pi-sovereign',
      permissionPolicy: 'auto',
    })).toBeNull();

    expect(findSteerConfigMismatch(locked, { modelId: 'openai/gpt-5' })).toBe('modelId');
    expect(findSteerConfigMismatch(locked, { effort: 'high' })).toBe('effort');
    expect(findSteerConfigMismatch(locked, { harnessMode: 'omo-guarded' })).toBe('harnessMode');
    expect(findSteerConfigMismatch(locked, { permissionPolicy: 'plan' })).toBe('permissionPolicy');
  });
});

describe('ProductRunRegistry.enqueueSteer config enforcement', () => {
  it('enforces fail-closed validation when expectedConfig is present and preserves omission compatibility', () => {
    const registry = new ProductRunRegistry();
    const ctrl = registry.registerRun('run_cfg', 'sess_cfg');

    // Pre-setup: fail closed when expectedConfig is provided, allow when omitted.
    expect(registry.enqueueSteer('run_cfg', { role: 'user', content: 'early' }, { modelId: 'm1' })).toEqual({
      error: 'steer_config_mismatch',
      status: 409,
      mismatchField: 'uninitialized',
    });
    expect(registry.enqueueSteer('run_cfg', { role: 'user', content: 'legacy' })).toEqual({
      queuedCount: 1,
      sessionId: 'sess_cfg',
    });

    ctrl.lockedConfig = {
      modelId: 'm1',
      requestedModelId: 'm1',
      effort: 'medium',
      requestedEffort: 'medium',
      harnessMode: 'pi-sovereign',
      requestedHarnessMode: 'auto',
      permissionPolicy: 'auto',
    };

    expect(registry.enqueueSteer('run_cfg', { role: 'user', content: 'match' }, {
      modelId: 'm1', effort: 'medium', harnessMode: 'auto', permissionPolicy: 'auto',
    })).toEqual({ queuedCount: 2, sessionId: 'sess_cfg' });

    expect(registry.enqueueSteer('run_cfg', { role: 'user', content: 'bad model' }, { modelId: 'm2' })).toEqual({
      error: 'steer_config_mismatch',
      status: 409,
      mismatchField: 'modelId',
    });
  });
});

describe('POST /v1/runs/:runId/steer config validation route', () => {
  it('accepts matching and omitted expectedConfig, rejects mismatched fields with 409, and rejects malformed payloads with 400', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'osmat-steer-cfg-'));
    const headers = { 'Content-Type': 'application/json' };
    const receivedSteers: string[] = [];
    const results: Array<{ label: string; status: number; error?: string; mismatchField?: string }> = [];
    let url = '';
    let turnCount = 0;

    const server = createOsmatServer({
      port: 0,
      dataDir: join(dir, 'data'),
      workspaceDir: dir,
      skipAdbProbe: true,
      streamTurnOverride: async (req) => {
        turnCount += 1;
        for (const msg of req.messages) {
          if (msg.role === 'user' && msg.content !== 'Start task') receivedSteers.push(msg.content);
        }
        if (turnCount === 1) {
          const cases: Array<{ label: string; body: Record<string, unknown> }> = [
            {
              label: 'malformed',
              body: { message: 'bad payload', expectedConfig: { harnessMode: 'bogus' } },
            },
            {
              label: 'mismatch_model',
              body: {
                message: 'wrong model',
                expectedConfig: { modelId: 'openai/gpt-5', effort: '', harnessMode: 'auto', permissionPolicy: 'auto' },
              },
            },
            {
              label: 'mismatch_effort',
              body: {
                message: 'wrong effort',
                expectedConfig: { modelId: 'anthropic/claude-opus-4-6', effort: 'high', harnessMode: 'auto', permissionPolicy: 'auto' },
              },
            },
            {
              label: 'mismatch_harness',
              body: {
                message: 'wrong harness',
                expectedConfig: { modelId: 'anthropic/claude-opus-4-6', effort: '', harnessMode: 'omo-guarded', permissionPolicy: 'auto' },
              },
            },
            {
              label: 'mismatch_permission',
              body: {
                message: 'wrong permission',
                expectedConfig: { modelId: 'anthropic/claude-opus-4-6', effort: '', harnessMode: 'auto', permissionPolicy: 'plan' },
              },
            },
            {
              label: 'match_auto',
              body: {
                message: 'matched auto steer',
                steerId: 'steer-match',
                expectedConfig: { modelId: 'anthropic/claude-opus-4-6', effort: '', harnessMode: 'auto', permissionPolicy: 'auto' },
              },
            },
            {
              label: 'omitted_legacy',
              body: { message: 'legacy omitted steer', steerId: 'steer-legacy' },
            },
          ];

          for (const testCase of cases) {
            const res = await fetch(`${url}/v1/runs/steer-cfg-run/steer`, {
              method: 'POST',
              headers,
              body: JSON.stringify(testCase.body),
            });
            const data = await res.json() as { error?: string; mismatchField?: string };
            results.push({ label: testCase.label, status: res.status, error: data.error, mismatchField: data.mismatchField });
          }
        }
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'end_turn',
          text: 'reply',
          thinking: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          ttftMs: 1,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    try {
      url = (await server.start(0, '127.0.0.1')).url;
      const response = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          runId: 'steer-cfg-run',
          modelId: 'anthropic/claude-opus-4-6',
          harnessMode: 'auto',
          permissionPolicy: 'auto',
          effort: '',
          prompt: 'Start task',
          maxTurns: 3,
        }),
      });
      const stream = await response.text();
      expect(stream).toContain('event: run_done');

      expect(results).toEqual([
        { label: 'malformed', status: 400, error: 'invalid_expected_config', mismatchField: undefined },
        { label: 'mismatch_model', status: 409, error: 'steer_config_mismatch', mismatchField: 'modelId' },
        { label: 'mismatch_effort', status: 409, error: 'steer_config_mismatch', mismatchField: 'effort' },
        { label: 'mismatch_harness', status: 409, error: 'steer_config_mismatch', mismatchField: 'harnessMode' },
        { label: 'mismatch_permission', status: 409, error: 'steer_config_mismatch', mismatchField: 'permissionPolicy' },
        { label: 'match_auto', status: 200, error: undefined, mismatchField: undefined },
        { label: 'omitted_legacy', status: 200, error: undefined, mismatchField: undefined },
      ]);

      expect(receivedSteers).toEqual(['matched auto steer', 'legacy omitted steer']);
    } finally {
      await server.shutdown();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

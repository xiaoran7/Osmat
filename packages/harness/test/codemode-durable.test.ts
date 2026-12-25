import { describe, expect, it, vi } from 'vitest';
import type { CodemodeJournalEntry, ParkedRunTicket, SessionTreeEntry } from '@osmat/protocol';
import * as codemodeModule from '../src/codemode.js';
import {
  DurableParkError,
  compileToolsToTypeDeclarations,
  createGuardedToolsProxy,
  executeCodemodePreset,
  executeCustomCodemodeScript,
  getDefaultCodemodeTools,
  getPresetCodemodeSource,
  parkRunOnSignal,
  parseSpecWeightGrams,
  resumeParkedRunWithSignal,
  sliceTranscriptWithGap,
  stableJson,
} from '../src/index.js';

function makeEntries(count: number): SessionTreeEntry[] {
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    return {
      id: `entry-${String(n).padStart(2, '0')}`,
      parentId: idx === 0 ? null : `entry-${String(idx).padStart(2, '0')}`,
      timestamp: new Date(1_765_000_000_000 + n * 1000).toISOString(),
      kind: n % 2 === 0 ? 'assistant' : 'tool_result',
      harnessMode: 'pi-sovereign',
      title: `Step ${n}`,
      content: `Transcript payload for step ${n} with streaming chunks coalesced.`,
      tokenEstimate: 120 + n * 10,
    };
  });
}

describe('@osmat/harness — Codemode .d.ts Compiler & Guarded Proxy', () => {
  it('compiles compact declare const tools .d.ts within inlineBudgetChars and preserves replaySafety & defensive copies', () => {
    const tools = getDefaultCodemodeTools();
    expect(tools).toHaveLength(8);
    expect(new Set(tools.map((t) => t.namespace))).toEqual(new Set(['mobile', 'core', 'agenthub', 'magpie', 'mcp']));

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get('ui_compact_query')?.replaySafety).toBe('safe');
    expect(byName.get('commerce_fetch_sku')?.replaySafety).toBe('safe');
    expect(byName.get('read_file')?.replaySafety).toBe('safe');
    expect(byName.get('tap_norm_anchor')?.replaySafety).toBe('unsafe');
    expect(byName.get('ui_scroll_vscreen')?.replaySafety).toBe('unsafe');
    expect(byName.get('media_transport')?.replaySafety).toBe('unsafe');

    tools[0]!.name = 'mutated';
    expect(getDefaultCodemodeTools()[0]!.name).toBe('ui_compact_query');

    const freshTools = getDefaultCodemodeTools();
    const defaultBundle = compileToolsToTypeDeclarations(freshTools);
    expect(defaultBundle.dtsSource).toContain('declare const tools: {');
    expect(defaultBundle.dtsSource.length).toBeLessThanOrEqual(1200);
    expect(defaultBundle.includedTools.length).toBeGreaterThan(0);
    expect(defaultBundle.includedTools.length + defaultBundle.overflowTools.length).toBe(8);
    expect(defaultBundle.overflowTools.length).toBeGreaterThan(0);
    expect(defaultBundle.overflowFooter).toBe(
      `// +${defaultBundle.overflowTools.length} more: ${defaultBundle.overflowTools.join(', ')} (use describeTool(name) to expand)`,
    );
    expect(defaultBundle.dtsSource.endsWith(defaultBundle.overflowFooter)).toBe(true);
    expect(defaultBundle.savingsPct).toBeGreaterThanOrEqual(65);

    const fullBundle = compileToolsToTypeDeclarations(freshTools, 2800);
    expect(fullBundle.includedTools).toHaveLength(8);
    expect(fullBundle.overflowTools).toEqual([]);
    expect(fullBundle.overflowFooter).toBe('');

    const customBundle = compileToolsToTypeDeclarations(
      [
        { name: 'read_file', namespace: 'core', replaySafety: 'safe', jsonSchemaBytes: 320, description: 'Read file', inputType: '{ path: string }', outputType: 'string' },
        { name: 'write_file', namespace: 'core', replaySafety: 'unsafe', jsonSchemaBytes: 360, description: 'Write file', inputType: '{ path: string }', outputType: 'void' },
      ],
      8000,
    );
    expect(customBundle.includedTools).toEqual(['read_file', 'write_file']);

    const emptyBundle = compileToolsToTypeDeclarations([]);
    expect(emptyBundle.dtsSource).toBe('declare const tools: {};');
    expect(emptyBundle.savingsPct).toBe(0);
  });

  it('replays journal steps without re-executing unsafe handlers and catches tool typos/mutations via Proxy lockdown', () => {
    const unsafeTapSpy = vi.fn(() => ({ result: { tapped: true, target: 'btn' }, durationMs: 6.0 }));
    const journal: CodemodeJournalEntry[] = [];
    const proxy = createGuardedToolsProxy(
      getDefaultCodemodeTools(),
      { tap_norm_anchor: unsafeTapSpy },
      journal,
      new Map([[1, { seq: 1, toolName: 'tap_norm_anchor', result: { tapped: true, target: 'btn' }, resultPreview: '{"tapped":true}' }]]),
    );
    proxy.tap_norm_anchor!({ x: 0.5, y: 0.5, target: 'btn' });
    expect(unsafeTapSpy).not.toHaveBeenCalled();
    expect(journal[0]?.replayedFromJournal).toBe(true);
    expect(journal[0]?.durationMs).toBe(0.4);

    const typoProxy = createGuardedToolsProxy(getDefaultCodemodeTools(), {}, []);
    expect(() => typoProxy.completelyUnrelatedMethodName!()).toThrow(
      new TypeError('tools.completelyUnrelatedMethodName does not exist.'),
    );
    expect(() => {
      (typoProxy as Record<string, unknown>).injected = () => {};
    }).toThrow(TypeError);
  });
});

describe('@osmat/harness — Custom Codemode Sandbox, Crash Replay & Security Guards', () => {
  it('parses weight specs and round-trips preset sources across custom sandbox, crash replay, and Levenshtein typo guard', async () => {
    expect(parseSpecWeightGrams('500g*2袋')).toBe(1000);
    expect(parseSpecWeightGrams('1.5kg')).toBe(1500);
    expect(parseSpecWeightGrams('250g*4')).toBe(1000);

    const skuSource = getPresetCodemodeSource('sku_unit_price_compare');
    const skuCustom = await executeCustomCodemodeScript(skuSource);
    const skuPreset = executeCodemodePreset('sku_unit_price_compare');
    expect(skuCustom.ok).toBe(true);
    expect(skuCustom.executedCode).toBe(skuSource);
    expect(skuCustom.journal).toHaveLength(3);
    expect(skuCustom.consoleLogs?.[0]).toContain('Evaluated 15 SKUs');
    expect(JSON.parse(skuCustom.finalOutput)).toEqual(JSON.parse(skuPreset.finalOutput));
    const parsedSku = JSON.parse(skuCustom.finalOutput) as { evaluatedSkus: number; top3: Array<{ skuId: string; unitPricePer100g: number }> };
    expect(parsedSku.evaluatedSkus).toBe(15);
    expect(parsedSku.top3[0]?.skuId).toBe('PDD-303');
    expect(parsedSku.top3[0]?.unitPricePer100g).toBe(1.43);

    const vscreenSource = getPresetCodemodeSource('vscreen_scroll_anchor');
    const vscreenFresh = await executeCustomCodemodeScript(vscreenSource);
    expect(vscreenFresh.ok).toBe(true);
    const parsedVscreen = JSON.parse(vscreenFresh.finalOutput) as { matched: boolean; anchorNorm: [number, number]; popupsDismissed: number };
    expect(parsedVscreen.matched).toBe(true);
    expect(parsedVscreen.anchorNorm).toEqual([0.52, 0.38]);
    expect(parsedVscreen.popupsDismissed).toBe(2);

    const vscreenReplay = await executeCustomCodemodeScript(vscreenSource, { simulateCrashReplay: true });
    expect(vscreenReplay.ok).toBe(true);
    expect(vscreenReplay.journal[0]?.toolName).toBe('ui_compact_query');
    expect(vscreenReplay.journal[0]?.replayedFromJournal).toBe(true);
    expect(vscreenReplay.journal[0]?.durationMs).toBe(0.4);
    expect(vscreenReplay.journal.slice(1).every((j) => j.replayedFromJournal === false)).toBe(true);
    expect(vscreenReplay.journal.filter((j) => j.replaySafety === 'unsafe' && j.replayedFromJournal)).toHaveLength(0);
    expect(vscreenReplay.totalDurationMs).toBeLessThan(vscreenFresh.totalDurationMs);

    const typoCustom = await executeCustomCodemodeScript(getPresetCodemodeSource('typo_proxy_guard'));
    expect(typoCustom.ok).toBe(false);
    expect(typoCustom.journal).toHaveLength(0);
    expect(typoCustom.errorHint).toBe('TypeError: tools.uiCompactQuery does not exist. Did you mean tools.ui_compact_query?');
  });

  it('executes custom Promise.all scripts and bounds console output to 20 lines x 240 chars', async () => {
    const customCode = [
      'const [jd, pdd] = await Promise.all([',
      "  tools.commerce_fetch_sku({ platform: 'jd', keyword: '燕麦' }),",
      "  tools.commerce_fetch_sku({ platform: 'pdd', keyword: '燕麦' })",
      ']);',
      'const familyPacks = [...jd, ...pdd]',
      '  .map((s) => ({ id: s.skuId, grams: parseSpecWeightGrams(s.spec), net: s.listPriceYuan - s.couponYuan }))',
      '  .filter((s) => s.grams >= 1500 && s.net <= 36);',
      'const avgNet = Number((familyPacks.reduce((acc, x) => acc + x.net, 0) / familyPacks.length).toFixed(2));',
      'return { count: familyPacks.length, avgNet, ids: familyPacks.map((x) => x.id) };',
    ].join('\n');

    const res = await executeCustomCodemodeScript(customCode);
    expect(res.ok).toBe(true);
    expect(res.journal).toHaveLength(2);
    expect(res.finalOutput).toContain('\n  "count":');
    const data = JSON.parse(res.finalOutput) as { count: number; ids: string[] };
    expect(data.count).toBeGreaterThanOrEqual(4);
    expect(data.ids).toContain('PDD-303');
    expect(res.telemetry.codemodeTurns).toBe(1);
    expect(res.telemetry.contextSavedPct).toBeGreaterThan(80);

    const noisy = await executeCustomCodemodeScript([
      "console.log('alpha', 42);",
      "console.info('beta', { ok: true });",
      "console.warn('gamma', 'x'.repeat(300));",
      'for (let i = 0; i < 25; i += 1) { console.log(`extra-${i}`); }',
      "return 'ok';",
    ].join('\n'));
    expect(noisy.ok).toBe(true);
    expect(noisy.finalOutput).toBe('ok');
    expect(noisy.consoleLogs).toHaveLength(20);
    expect(noisy.consoleLogs?.[0]).toBe('alpha 42');
    expect(noisy.consoleLogs?.[1]).toBe('beta {"ok":true}');
    expect(noisy.consoleLogs?.[2]?.length).toBe(240);
    expect(noisy.consoleLogs?.[2]?.endsWith('...')).toBe(true);
  });

  it('enforces maxToolCalls circuit breaker (default 24, catch-swallow resistant custom budget) and timeoutMs', async () => {
    const defaultBreak = await executeCustomCodemodeScript(
      "for (let i = 0; i < 30; i += 1) { await tools.read_file({ path: 'src/index.ts' }); } return 'unreachable';",
    );
    expect(defaultBreak.ok).toBe(false);
    expect(defaultBreak.journal).toHaveLength(24);
    expect(defaultBreak.errorHint).toBe('RangeError: Codemode call budget exceeded (max 24)');

    const customBreak = await executeCustomCodemodeScript(
      "for (let i = 0; i < 10; i += 1) { try { await tools.read_file({ path: 'a.ts' }); } catch {} } return 'swallowed';",
      { maxToolCalls: 4 },
    );
    expect(customBreak.ok).toBe(false);
    expect(customBreak.journal).toHaveLength(4);
    expect(customBreak.errorHint).toBe('RangeError: Codemode call budget exceeded (max 4)');

    const hung = await executeCustomCodemodeScript('await new Promise(() => {});', { timeoutMs: 35 });
    expect(hung.ok).toBe(false);
    expect(hung.errorHint).toContain('TimeoutError');

    const assertHostConstructorsRestored = (): void => {
      const regularFn = () => {};
      const asyncFn = async () => {};
      const genFn = function* () {};
      const asyncGenFn = async function* () {};
      expect(regularFn.constructor).toBe(Function);
      expect(typeof asyncFn.constructor).toBe('function');
      expect(asyncFn.constructor.name).toBe('AsyncFunction');
      expect(typeof genFn.constructor).toBe('function');
      expect(genFn.constructor.name).toBe('GeneratorFunction');
      expect(typeof asyncGenFn.constructor).toBe('function');
      expect(asyncGenFn.constructor.name).toBe('AsyncGeneratorFunction');
    };
    assertHostConstructorsRestored();

    const hungReplay = await executeCustomCodemodeScript('await new Promise(() => {});', {
      timeoutMs: 30,
      simulateCrashReplay: true,
    });
    expect(hungReplay.ok).toBe(false);
    expect(hungReplay.errorHint).toContain('TimeoutError');
    assertHostConstructorsRestored();

    // Use a controlled deferred tool callback instead of ambient timers so concurrent and late-settling tests are deterministic.
    const createDeferred = () => {
      let resolve!: (value: unknown) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<unknown>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const originalBuildHandlers = codemodeModule.buildDefaultCodemodeHandlers;
    const controlledGates = new Map<string, Promise<unknown>>();
    const handlerSpy = vi.spyOn(codemodeModule, 'buildDefaultCodemodeHandlers').mockImplementation(() => {
      const base = originalBuildHandlers();
      return {
        ...base,
        read_file: (args) => {
          const gate = controlledGates.get(String(args.path ?? ''));
          if (gate) return { result: gate, durationMs: 1 };
          return base.read_file!(args);
        },
      };
    });

    try {
      // Concurrent overlapping runs: when one times out, prototypes stay locked until the active run completes.
      const concurrentGate = createDeferred();
      controlledGates.set('gate-concurrent', concurrentGate.promise);
      const slowEscapeAttempt = [
        "await tools.read_file({ path: 'gate-concurrent' });",
        "const k = 'con' + 'structor';",
        "return (() => {})[k]('return 1')();",
      ].join('\n');
      const activeConcurrentPromise = executeCustomCodemodeScript(slowEscapeAttempt, { timeoutMs: 400 });
      const timedOutConcurrent = await executeCustomCodemodeScript('await new Promise(() => {});', { timeoutMs: 25 });
      expect(timedOutConcurrent.ok).toBe(false);
      expect(timedOutConcurrent.errorHint).toContain('TimeoutError');
      concurrentGate.resolve({ content: 'ok', totalLines: 1 });
      const activeConcurrent = await activeConcurrentPromise;
      expect(activeConcurrent.ok).toBe(false);
      expect(activeConcurrent.errorHint).toContain('SecurityError');
      assertHostConstructorsRestored();

      // Late-settling timed-out runner must not double-decrement lock depth while a subsequent run is active.
      const lateSettleGate = createDeferred();
      const activeRunGate = createDeferred();
      controlledGates.set('gate-late-settle', lateSettleGate.promise);
      controlledGates.set('gate-active-run', activeRunGate.promise);
      const lateTimedOut = await executeCustomCodemodeScript(
        "await tools.read_file({ path: 'gate-late-settle' }); return 'late';",
        { timeoutMs: 20 },
      );
      expect(lateTimedOut.ok).toBe(false);
      expect(lateTimedOut.errorHint).toContain('TimeoutError');
      assertHostConstructorsRestored();

      const activeDuringLateSettlePromise = executeCustomCodemodeScript(
        [
          "await tools.read_file({ path: 'gate-active-run' });",
          "const k = 'con' + 'structor';",
          "return (async () => {})[k]('return 1')();",
        ].join('\n'),
        { timeoutMs: 500 },
      );
      // Settle the previously timed-out runner while the new run is active, then let the active run proceed.
      lateSettleGate.resolve({ content: 'late', totalLines: 1 });
      await Promise.resolve();
      await Promise.resolve();
      activeRunGate.resolve({ content: 'active', totalLines: 1 });
      const activeDuringLateSettle = await activeDuringLateSettlePromise;
      expect(activeDuringLateSettle.ok).toBe(false);
      expect(activeDuringLateSettle.errorHint).toContain('SecurityError');
      assertHostConstructorsRestored();

      // Late rejection from a timed-out runner must be absorbed without triggering UnhandledRejection.
      const lateRejectGate = createDeferred();
      controlledGates.set('gate-late-reject', lateRejectGate.promise);
      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const lateRejectTimedOut = await executeCustomCodemodeScript(
          "await tools.read_file({ path: 'gate-late-reject' }); return 'unreachable';",
          { timeoutMs: 20 },
        );
        expect(lateRejectTimedOut.ok).toBe(false);
        expect(lateRejectTimedOut.errorHint).toContain('TimeoutError');
        lateRejectGate.reject(new Error('late-boom'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandledRejections).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
      assertHostConstructorsRestored();
    } finally {
      handlerSpy.mockRestore();
    }
  });

  it('rejects static, macrotask, unicode-escape, and computed-constructor RCE escapes and shadows ambient globals', async () => {
    const forbiddenSnippets = [
      "const fs = await import('node:fs'); return fs;",
      "return eval('2 + 2');",
      "return new Function('return 1')();",
      "return new WebSocket('wss://evil.example');",
      'return new XMLHttpRequest();',
      "return localStorage.getItem('token');",
      "return indexedDB.open('vault');",
      'const p = ({}).__proto__; return p;',
      "return ({}).constructor.constructor('return process')();",
      "return (() => {}).constructor('return globalThis')();",
      "return tools['constructor'];",
      "setTimeout(() => {}, 0); return 'escaped';",
      "return AbortSignal.timeout(10);",
      "return new AbortController().signal;",
      "const k = 'con' + 'structor'; return ({})[k][k]('return process')();",
      "const k = 'con' + 'structor'; return (async () => {})[k]('return globalThis')();",
      "const k = 'con' + 'structor'; return tools[k];",
      "return \\u0065val('2 + 2');",
    ];

    for (const snippet of forbiddenSnippets) {
      const blocked = await executeCustomCodemodeScript(snippet);
      expect(blocked.ok).toBe(false);
      expect(blocked.journal).toHaveLength(0);
      expect(blocked.errorHint).toContain('SecurityError');
    }

    const shadowProbe = await executeCustomCodemodeScript(
      'return { w: typeof window, d: typeof document, g: typeof globalThis, s: typeof self, p: typeof process, f: typeof fetch };',
    );
    expect(shadowProbe.ok).toBe(true);
    expect(JSON.parse(shadowProbe.finalOutput)).toEqual({
      w: 'undefined',
      d: 'undefined',
      g: 'undefined',
      s: 'undefined',
      p: 'undefined',
      f: 'undefined',
    });

    const runtimeFetchAttempt = await executeCustomCodemodeScript("return await fetch('https://example.com');");
    expect(runtimeFetchAttempt.ok).toBe(false);
    expect(runtimeFetchAttempt.errorHint).toContain('TypeError');
  });

  it('re-executes instead of returning stale cache when argsKey diverges and matches canonical key order', async () => {
    const readSpy = vi.fn((args: Record<string, unknown>) => ({
      result: { content: `fresh:${String(args.path)}`, totalLines: 1 },
      durationMs: 2.5,
    }));
    const journal: CodemodeJournalEntry[] = [];
    const proxy = createGuardedToolsProxy(
      getDefaultCodemodeTools(),
      { read_file: readSpy },
      journal,
      new Map([
        [1, {
          seq: 1,
          toolName: 'read_file',
          argsKey: stableJson({ path: 'a.ts', startLine: 1 }),
          result: { content: 'cached:a.ts', totalLines: 1 },
          resultPreview: '{"content":"cached:a.ts"}',
        }],
        [2, {
          seq: 2,
          toolName: 'read_file',
          argsKey: stableJson({ path: 'b.ts', startLine: 1 }),
          result: { content: 'cached:b.ts', totalLines: 1 },
          resultPreview: '{"content":"cached:b.ts"}',
        }],
      ]),
    );

    // Same arguments with different key order still hit the canonical argsKey cache.
    const sameOrderRes = proxy.read_file!({ startLine: 1, path: 'a.ts' }) as { content: string };
    expect(sameOrderRes.content).toBe('cached:a.ts');
    expect(journal[0]?.replayedFromJournal).toBe(true);
    expect(readSpy).not.toHaveBeenCalled();

    // Diverged arguments must bypass priorJournal and execute fresh.
    const divergedRes = proxy.read_file!({ path: 'c.ts', startLine: 1 }) as { content: string };
    expect(divergedRes.content).toBe('fresh:c.ts');
    expect(journal[1]?.replayedFromJournal).toBe(false);
    expect(readSpy).toHaveBeenCalledTimes(1);

    const originalBuildHandlers = codemodeModule.buildDefaultCodemodeHandlers;
    let customReadCalls = 0;
    const spy = vi.spyOn(codemodeModule, 'buildDefaultCodemodeHandlers').mockImplementation(() => {
      const base = originalBuildHandlers();
      return {
        ...base,
        read_file: (args) => {
          customReadCalls += 1;
          return { result: { content: `run-${customReadCalls}:${String(args.path)}`, totalLines: 1 }, durationMs: 2.5 };
        },
      };
    });
    try {
      const customDiverged = await executeCustomCodemodeScript(
        "const r = await tools.read_file({ path: 'dynamic-' + String(Math.random()) }); return r.content;",
        { simulateCrashReplay: true },
      );
      expect(customDiverged.ok).toBe(true);
      expect(customReadCalls).toBe(2);
      expect(customDiverged.journal[0]?.replayedFromJournal).toBe(false);
      expect(customDiverged.finalOutput).toContain('run-2:dynamic-');
    } finally {
      spy.mockRestore();
    }
  });

  it('stops simulateCrashReplay dry passes before unsafe tools across custom scripts, presets, first-call unsafe, and Promise.all', async () => {
    const originalBuildHandlers = codemodeModule.buildDefaultCodemodeHandlers;
    const tapSpy = vi.fn((args: Record<string, unknown>) => ({
      result: { tapped: true, target: String(args.target ?? 'btn') },
      durationMs: 6.1,
    }));
    const mediaSpy = vi.fn((args: Record<string, unknown>) => ({
      result: { ok: true, trackTitle: String(args.action ?? 'play') },
      durationMs: 3.2,
    }));
    const spy = vi.spyOn(codemodeModule, 'buildDefaultCodemodeHandlers').mockImplementation(() => {
      const base = originalBuildHandlers();
      return {
        ...base,
        tap_norm_anchor: tapSpy,
        media_transport: mediaSpy,
      };
    });

    try {
      // 1. Safe prefix + trailing unsafe tap_norm_anchor: safe call replays, unsafe executes exactly once.
      const trailingTap = await executeCustomCodemodeScript(
        [
          "const snap = await tools.ui_compact_query({ surface: 'vscreen', attempt: 1 });",
          "return await tools.tap_norm_anchor({ x: 0.5, y: 0.5, target: snap.popup ? snap.popup.id : 'btn' });",
        ].join('\n'),
        { simulateCrashReplay: true },
      );
      expect(trailingTap.ok).toBe(true);
      expect(tapSpy).toHaveBeenCalledTimes(1);
      expect(trailingTap.journal.map((j) => j.replayedFromJournal)).toEqual([true, false]);

      // 2. First call is unsafe (media_transport): dry pass stops with empty journal, executes once.
      const firstUnsafe = await executeCustomCodemodeScript(
        "return await tools.media_transport({ action: 'pause' });",
        { simulateCrashReplay: true },
      );
      expect(firstUnsafe.ok).toBe(true);
      expect(mediaSpy).toHaveBeenCalledTimes(1);
      expect(firstUnsafe.journal.map((j) => j.replayedFromJournal)).toEqual([false]);

      // 3. Parallel Promise.all mixing safe and unsafe calls: zero unsafe execution during dry pass.
      tapSpy.mockClear();
      const parallelMix = await executeCustomCodemodeScript(
        [
          'const [readRes, tapRes] = await Promise.all([',
          "  tools.read_file({ path: 'a.ts' }),",
          "  tools.tap_norm_anchor({ x: 0.2, y: 0.3, target: 'parallel-btn' }),",
          ']);',
          'return { readRes, tapRes };',
        ].join('\n'),
        { simulateCrashReplay: true },
      );
      expect(parallelMix.ok).toBe(true);
      expect(tapSpy).toHaveBeenCalledTimes(1);
      expect(parallelMix.journal.map((j) => j.replayedFromJournal)).toEqual([true, false]);

      // 4. executeCodemodePreset('vscreen_scroll_anchor', { simulateCrashReplay: true }) replays only safe prefix.
      const presetReplay = executeCodemodePreset('vscreen_scroll_anchor', { simulateCrashReplay: true });
      expect(presetReplay.ok).toBe(true);
      expect(presetReplay.journal[0]?.toolName).toBe('ui_compact_query');
      expect(presetReplay.journal[0]?.replayedFromJournal).toBe(true);
      expect(presetReplay.journal.slice(1).every((j) => j.replayedFromJournal === false)).toBe(true);
      expect(presetReplay.journal.filter((j) => j.replaySafety === 'unsafe' && j.replayedFromJournal)).toHaveLength(0);
      expect(presetReplay.journal.filter((j) => j.toolName === 'tap_norm_anchor')).toHaveLength(2);
      expect(presetReplay.journal.filter((j) => j.toolName === 'ui_scroll_vscreen')).toHaveLength(3);

      // 5. All-safe preset keeps Math.max(1, dryJournal.length - 1) checkpoint so final safe call runs fresh.
      const skuPresetReplay = executeCodemodePreset('sku_unit_price_compare', { simulateCrashReplay: true });
      expect(skuPresetReplay.ok).toBe(true);
      expect(skuPresetReplay.journal.map((j) => j.replayedFromJournal)).toEqual([true, true, false]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('@osmat/harness — Durable ToolPark & Gap-Aware Transcript Slicing', () => {
  it('suspends runs with activeMemoryBytes=0, resumes once on signal, and rejects expired, blank, or replayed resumes', () => {
    const ticket = parkRunOnSignal({
      runId: 'run-checkout-09',
      sessionId: 'sess-mobile-01',
      reason: 'cashier_handoff',
      checkpointStep: 4,
      replaySafety: 'unsafe',
    });
    expect(ticket.activeMemoryBytes).toBe(0);
    expect(ticket.status).toBe('parked');
    expect(ticket.parkId).toBe('park-run-checkout-09-s4');
    expect(ticket.wakeSignalKey).toContain('cashier_handoff');
    expect(ticket.resumedAt).toBeUndefined();

    const resumed = resumeParkedRunWithSignal(ticket, '{"ownerConfirmed":true,"sig":"ecdsa-p256"}');
    expect(ticket.status).toBe('parked');
    expect(resumed.status).toBe('resumed');
    expect(resumed.activeMemoryBytes).toBe(0);
    expect(resumed.signalPayload).toContain('ecdsa-p256');
    expect(resumed.resumedAt).toBeTruthy();

    // Double-resume replay must throw typed DurableParkError
    expect(() => resumeParkedRunWithSignal(resumed, 'sig_replay')).toThrow(/already been resumed/);
    try {
      resumeParkedRunWithSignal(resumed, 'sig_replay');
      expect.unreachable('Expected DurableParkError');
    } catch (err) {
      expect(err).toBeInstanceOf(DurableParkError);
      expect((err as DurableParkError).code).toBe('already_resumed');
    }

    const expired: ParkedRunTicket = { ...ticket, status: 'expired' };
    expect(() => resumeParkedRunWithSignal(expired, 'ok')).toThrow(/expired/);
    try {
      resumeParkedRunWithSignal(expired, 'ok');
      expect.unreachable('Expected DurableParkError');
    } catch (err) {
      expect(err).toBeInstanceOf(DurableParkError);
      expect((err as DurableParkError).code).toBe('park_expired');
    }

    expect(() => resumeParkedRunWithSignal(ticket, '   ')).toThrow(/Signal payload required/);
    try {
      resumeParkedRunWithSignal(ticket, '   ');
      expect.unreachable('Expected DurableParkError');
    } catch (err) {
      expect(err).toBeInstanceOf(DurableParkError);
      expect((err as DurableParkError).code).toBe('invalid_signal');
    }
  });

  it('inserts typed gap item, keeps newest maxWindow entries, and bounds 200k-char entry summaries', () => {
    const entries = makeEntries(12);

    const gapped = sliceTranscriptWithGap(entries, 'sess-subway-01', 3, 5);
    expect(gapped.hasGap).toBe(true);
    expect(gapped.totalEntries).toBe(12);
    expect(gapped.windowMin).toBe(8);
    expect(gapped.windowMax).toBe(12);
    expect(gapped.items).toHaveLength(6);

    const gapItem = gapped.items[0]!;
    expect(gapItem.kind).toBe('gap');
    expect(gapItem.gapAfterSeq).toBe(3);
    expect(gapItem.gapUpToSeq).toBe(7);
    expect(gapItem.summary).toContain('seq 4..7');

    const retained = gapped.items.slice(1);
    expect(retained.map((i) => i.seq)).toEqual([8, 9, 10, 11, 12]);
    expect(retained.every((i) => i.kind === 'entry' && (i.coalescedDeltas ?? 0) >= 1)).toBe(true);

    const contiguous = sliceTranscriptWithGap(entries, 'sess-subway-01', 9);
    expect(contiguous.hasGap).toBe(false);
    expect(contiguous.items.map((i) => i.seq)).toEqual([10, 11, 12]);

    const empty = sliceTranscriptWithGap([], 'sess-empty', 0);
    expect(empty.hasGap).toBe(false);
    expect(empty.items).toEqual([]);

    const hugeSlice = sliceTranscriptWithGap(
      [
        {
          id: 'e-huge',
          parentId: null,
          timestamp: '2026-12-05T00:00:00.000Z',
          kind: 'tool_result',
          harnessMode: 'pi-sovereign',
          title: 'Tool Result',
          content: '   alpha   beta   gamma   ' + 'x'.repeat(200_000),
        },
      ],
      'sess-huge',
      0,
      1,
    );
    expect(hugeSlice.items[0]?.summary?.endsWith('...')).toBe(true);
    expect(hugeSlice.items[0]?.summary).toContain('alpha beta gamma');
    expect((hugeSlice.items[0]?.summary ?? '').length).toBeLessThan(120);
  });
});

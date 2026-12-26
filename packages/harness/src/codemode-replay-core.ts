import type { CodemodeJournalEntry, CodemodeToolSpec } from '@osmat/protocol';
import { stableJson } from './agent-tools.js';
import type { PriorJournalSeed, ToolHandlerMap } from './codemode.js';

export interface CrashReplayDryPassRecorder {
  readonly dryJournal: CodemodeJournalEntry[];
  readonly dryBoundaryErr: Error;
  readonly recordingHandlers: ToolHandlerMap;
  buildPriorJournal(): Map<number, PriorJournalSeed> | undefined;
}

export function createCrashReplayDryPassRecorder(
  specs: readonly CodemodeToolSpec[],
  baseHandlers: ToolHandlerMap
): CrashReplayDryPassRecorder {
  const dryJournal: CodemodeJournalEntry[] = [];
  const seedResults = new Map<number, unknown>();
  const seedArgsKeys = new Map<number, string>();
  const specByName = new Map(specs.map((s) => [s.name, s]));
  const dryBoundaryErr = new Error('Codemode dry pass stopped before unsafe tool.');
  let dryStoppedBeforeUnsafe = false;
  let seedSeq = 0;

  const recordingHandlers: ToolHandlerMap = {};
  for (const [name, fn] of Object.entries(baseHandlers)) {
    const isUnsafe = specByName.get(name)?.replaySafety === 'unsafe';
    recordingHandlers[name] = (args) => {
      if (dryStoppedBeforeUnsafe || isUnsafe) {
        dryStoppedBeforeUnsafe = true;
        throw dryBoundaryErr;
      }
      seedSeq += 1;
      const out = fn(args);
      seedArgsKeys.set(seedSeq, stableJson(args));
      seedResults.set(seedSeq, out.result);
      return out;
    };
  }

  return {
    dryJournal,
    dryBoundaryErr,
    recordingHandlers,
    buildPriorJournal() {
      if (dryJournal.length === 0) return undefined;
      const checkpointLimit = dryStoppedBeforeUnsafe ? dryJournal.length : Math.max(1, dryJournal.length - 1);
      const priorJournal = new Map<number, PriorJournalSeed>();
      for (const entry of dryJournal) {
        if (entry.seq <= checkpointLimit) {
          priorJournal.set(entry.seq, {
            seq: entry.seq,
            toolName: entry.toolName,
            argsKey: seedArgsKeys.get(entry.seq),
            result: seedResults.get(entry.seq),
            resultPreview: entry.resultPreview
          });
        }
      }
      return priorJournal;
    }
  };
}

export interface GuardedToolsProxyCoreOptions<TMethod = (args?: Record<string, unknown>) => unknown> {
  specs: readonly CodemodeToolSpec[];
  handlers: ToolHandlerMap;
  journalOut: CodemodeJournalEntry[];
  findClosestSuggestion: (unknownProp: string, knownTools: string[]) => string | null;
  priorJournal?: ReadonlyMap<number, PriorJournalSeed>;
  onBeforePropLookup?: (prop: string) => void;
  beforeInvoke?: (currentSeqCount: number) => void;
  normalizeArgs?: (rawArgs: Record<string, unknown>) => Record<string, unknown>;
  wrapInvoker?: (invoke: (rawArgs?: Record<string, unknown>) => unknown) => TMethod;
}

export function createGuardedToolsProxyCore<TMethod = (args?: Record<string, unknown>) => unknown>(
  options: GuardedToolsProxyCoreOptions<TMethod>
): Record<string, TMethod> {
  const {
    specs,
    handlers,
    journalOut,
    findClosestSuggestion,
    priorJournal,
    onBeforePropLookup,
    beforeInvoke,
    normalizeArgs,
    wrapInvoker
  } = options;
  const specByName = new Map(specs.map((s) => [s.name, s]));
  const knownNames = specs.map((s) => s.name);
  const backing = Object.freeze(Object.create(null) as Record<string, unknown>);
  let seqCounter = 0;

  return new Proxy(backing, {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined;
      onBeforePropLookup?.(prop);
      const spec = specByName.get(prop);
      const handler = handlers[prop];
      if (!spec || !handler) {
        const suggestion = findClosestSuggestion(prop, knownNames);
        throw new TypeError(`tools.${prop} does not exist.${suggestion ? ` Did you mean tools.${suggestion}?` : ''}`);
      }
      const invoke = (rawArgs: Record<string, unknown> = {}): unknown => {
        beforeInvoke?.(seqCounter);
        const seq = ++seqCounter;
        const args = normalizeArgs ? normalizeArgs(rawArgs) : rawArgs;
        const argsPreview = JSON.stringify(args);
        const cached = priorJournal?.get(seq);
        if (cached && cached.toolName === prop && (cached.argsKey === undefined || cached.argsKey === stableJson(args))) {
          journalOut.push({
            seq,
            toolName: prop,
            argsPreview,
            replayedFromJournal: true,
            replaySafety: spec.replaySafety,
            durationMs: 0.4,
            resultPreview: cached.resultPreview
          });
          return cached.result;
        }
        const { result, durationMs } = handler(args);
        const serialized = JSON.stringify(result);
        const resultPreview = serialized.length > 96 ? `${serialized.slice(0, 93)}...` : serialized;
        journalOut.push({
          seq,
          toolName: prop,
          argsPreview,
          replayedFromJournal: false,
          replaySafety: spec.replaySafety,
          durationMs,
          resultPreview
        });
        return result;
      };
      return wrapInvoker ? wrapInvoker(invoke) : invoke;
    },
    set() { throw new TypeError('Cannot mutate locked-down codemode tools surface.'); },
    deleteProperty() { throw new TypeError('Cannot delete properties from locked-down codemode tools surface.'); },
    defineProperty() { throw new TypeError('Cannot define properties on locked-down codemode tools surface.'); }
  }) as Record<string, TMethod>;
}

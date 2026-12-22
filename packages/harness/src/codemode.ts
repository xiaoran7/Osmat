import type {
  CodemodeDeclarationBundle,
  CodemodeExecutionResult,
  CodemodeJournalEntry,
  CodemodePresetId,
  CodemodeToolSpec
} from '@osmat/protocol';
import { getPresetCodemodeSource } from './codemode-custom.js';

const DEFAULT_CODEMODE_TOOLS: readonly CodemodeToolSpec[] = [
  { name: 'ui_compact_query', namespace: 'mobile', replaySafety: 'safe', jsonSchemaBytes: 760, description: 'Query compact screen nodes without screenshot bloat.', inputType: '{ surface?: "main" | "vscreen"; attempt?: number }', outputType: '{ popup?: { id: string; closeNorm: [number, number] }; nodes: Array<{ id: string; label: string; anchorNorm: [number, number] }> }' },
  { name: 'ui_scroll_vscreen', namespace: 'mobile', replaySafety: 'unsafe', jsonSchemaBytes: 650, description: 'Scroll isolated background VirtualDisplay.', inputType: '{ direction: "up" | "down"; distanceNorm: number; step?: number }', outputType: '{ scrolled: boolean; offsetNorm: number }' },
  { name: 'tap_norm_anchor', namespace: 'mobile', replaySafety: 'unsafe', jsonSchemaBytes: 680, description: 'Tap normalized [0..1] non-payment UI anchor.', inputType: '{ x: number; y: number; target: string }', outputType: '{ tapped: boolean; target: string }' },
  { name: 'commerce_fetch_sku', namespace: 'mcp', replaySafety: 'safe', jsonSchemaBytes: 890, description: 'Fetch SKU specs, prices, and active coupons.', inputType: '{ platform: "taobao" | "jd" | "pdd"; keyword: string }', outputType: 'Array<{ skuId: string; platform: string; title: string; spec: string; listPriceYuan: number; couponYuan: number }>' },
  { name: 'media_transport', namespace: 'mobile', replaySafety: 'unsafe', jsonSchemaBytes: 580, description: 'Control Android MediaSession playback.', inputType: '{ action: "play" | "pause" | "next" | "previous" }', outputType: '{ ok: boolean; trackTitle: string }' },
  { name: 'read_file', namespace: 'core', replaySafety: 'safe', jsonSchemaBytes: 540, description: 'Read UTF-8 workspace file slice.', inputType: '{ path: string; startLine?: number; endLine?: number }', outputType: '{ content: string; totalLines: number }' },
  { name: 'agenthub_preview', namespace: 'agenthub', replaySafety: 'safe', jsonSchemaBytes: 690, description: 'Inspect remote workstation build preview.', inputType: '{ workspaceId: string; branch?: string }', outputType: '{ status: "idle" | "building" | "ready"; previewUrl: string }' },
  { name: 'memory_search', namespace: 'magpie', replaySafety: 'safe', jsonSchemaBytes: 730, description: 'Search read-only Magpie session memory.', inputType: '{ query: string; limit?: number }', outputType: 'Array<{ id: string; summary: string; score: number }>' }
];

export function getDefaultCodemodeTools(): CodemodeToolSpec[] {
  return DEFAULT_CODEMODE_TOOLS.map((tool) => ({ ...tool }));
}

function formatSingleToolDeclaration(tool: CodemodeToolSpec): string {
  return `  /** ${tool.description} */\n  ${tool.name}(args: ${tool.inputType}): Promise<${tool.outputType}>;`;
}

function formatOverflowFooter(overflowTools: string[]): string {
  return overflowTools.length === 0
    ? ''
    : `// +${overflowTools.length} more: ${overflowTools.join(', ')} (use describeTool(name) to expand)`;
}

const DECL_PREFIX_LEN = 'declare const tools: {\n'.length;
const DECL_SUFFIX_LEN = '\n};'.length;
const FOOTER_FIXED_LEN = '// +'.length + ' more: '.length + ' (use describeTool(name) to expand)'.length;

export function compileToolsToTypeDeclarations(
  tools: CodemodeToolSpec[],
  inlineBudgetChars = 1200
): CodemodeDeclarationBundle {
  const budget = Math.max(120, Math.floor(inlineBudgetChars));
  const totalTools = tools.length;
  if (totalTools === 0) {
    const emptySource = 'declare const tools: {};';
    return {
      dtsSource: emptySource, includedTools: [], overflowTools: [], overflowFooter: '',
      jsonSchemaTokens: 0, dtsTokens: Math.ceil(emptySource.length / 4), savingsPct: 0
    };
  }

  // O(N) suffix char lengths so we evaluate exact budget fit in O(1) per tool without intermediate joins.
  const suffixNameChars = new Int32Array(totalTools + 1);
  let totalJsonBytes = 0;
  for (let i = totalTools - 1; i >= 0; i -= 1) {
    const t = tools[i]!;
    suffixNameChars[i] = suffixNameChars[i + 1]! + t.name.length;
    totalJsonBytes += Math.max(0, Number(t.jsonSchemaBytes) || 0);
  }

  const includedBlocks: string[] = [];
  const includedTools: string[] = [];
  const overflowTools: string[] = [];
  let includedBlocksChars = 0;
  let overflowTriggered = false;

  for (let i = 0; i < totalTools; i += 1) {
    const tool = tools[i]!;
    if (overflowTriggered) {
      overflowTools.push(tool.name);
      continue;
    }
    const block = formatSingleToolDeclaration(tool);
    const nextBlocksChars = includedBlocks.length === 0
      ? block.length
      : includedBlocksChars + 1 + block.length;
    const bodyLen = DECL_PREFIX_LEN + nextBlocksChars + DECL_SUFFIX_LEN;
    const remCount = totalTools - 1 - i;
    let candidateLen = bodyLen;
    if (remCount > 0) {
      const remDigits = remCount < 10 ? 1 : remCount < 100 ? 2 : remCount < 1000 ? 3 : String(remCount).length;
      const footerLen = FOOTER_FIXED_LEN + remDigits + suffixNameChars[i + 1]! + (remCount - 1) * 2;
      candidateLen += 1 + footerLen;
    }

    if (candidateLen <= budget) {
      includedBlocks.push(block);
      includedTools.push(tool.name);
      includedBlocksChars = nextBlocksChars;
    } else {
      overflowTriggered = true;
      overflowTools.push(tool.name);
    }
  }

  const overflowFooter = formatOverflowFooter(overflowTools);
  const declBody = includedBlocks.length > 0
    ? `declare const tools: {\n${includedBlocks.join('\n')}\n};`
    : 'declare const tools: {};';
  const dtsSource = overflowFooter ? `${declBody}\n${overflowFooter}` : declBody;

  const jsonSchemaTokens = Math.ceil(totalJsonBytes / 4);
  const dtsTokens = Math.ceil(dtsSource.length / 4);
  const rawSavings = jsonSchemaTokens > 0 ? ((jsonSchemaTokens - dtsTokens) / jsonSchemaTokens) * 100 : 0;

  return {
    dtsSource, includedTools, overflowTools, overflowFooter,
    jsonSchemaTokens, dtsTokens, savingsPct: Number(Math.max(0, rawSavings).toFixed(1))
  };
}

let levPrevBuf = new Int32Array(128);
let levCurrBuf = new Int32Array(128);

export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  const alen = a.length;
  const blen = b.length;
  if (alen === 0) return blen;
  if (blen === 0) return alen;

  const needed = blen + 1;
  if (levPrevBuf.length < needed) {
    levPrevBuf = new Int32Array(needed * 2);
    levCurrBuf = new Int32Array(needed * 2);
  }
  let prev = levPrevBuf;
  let curr = levCurrBuf;
  for (let j = 0; j <= blen; j += 1) prev[j] = j;

  for (let i = 1; i <= alen; i += 1) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= blen; j += 1) {
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + (ca === b.charCodeAt(j - 1) ? 0 : 1);
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[blen]!;
}

export function findClosestToolSuggestion(unknownProp: string, knownTools: string[]): string | null {
  const lowerProp = unknownProp.toLowerCase();
  const snakeProp = unknownProp.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const sameSnake = snakeProp === lowerProp;
  let bestName: string | null = null;
  let bestDistance = 4;

  for (const candidate of knownTools) {
    const lowerCandidate = candidate.toLowerCase();
    let dist = bestDistance;
    if (Math.abs(lowerProp.length - lowerCandidate.length) < bestDistance) {
      dist = levenshteinDistance(lowerProp, lowerCandidate);
    }
    if (!sameSnake && Math.abs(snakeProp.length - lowerCandidate.length) < Math.min(dist, bestDistance)) {
      const snakeDist = levenshteinDistance(snakeProp, lowerCandidate);
      if (snakeDist < dist) dist = snakeDist;
    }
    if (dist <= 3 && dist < bestDistance) {
      bestDistance = dist;
      bestName = candidate;
      if (dist === 0) break;
    }
  }
  return bestName;
}

export function canonicalizeCodemodeArgs(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalizeCodemodeArgs(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs: string[] = [];
  for (const key of keys) {
    if (record[key] !== undefined) pairs.push(`${JSON.stringify(key)}:${canonicalizeCodemodeArgs(record[key])}`);
  }
  return `{${pairs.join(',')}}`;
}

export interface PriorJournalSeed {
  seq: number;
  toolName: string;
  canonicalArgs?: string;
  result: unknown;
  resultPreview: string;
}
export type ToolHandlerMap = Record<string, (args: Record<string, unknown>) => { result: unknown; durationMs: number }>;

export function createGuardedToolsProxy(
  specs: CodemodeToolSpec[],
  handlers: ToolHandlerMap,
  journalOut: CodemodeJournalEntry[],
  priorJournal?: ReadonlyMap<number, PriorJournalSeed>
): Record<string, (args?: Record<string, unknown>) => unknown> {
  const specByName = new Map(specs.map((s) => [s.name, s]));
  const knownNames = specs.map((s) => s.name);
  const backing = Object.freeze(Object.create(null) as Record<string, unknown>);
  let seqCounter = 0;

  return new Proxy(backing, {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined;
      const spec = specByName.get(prop);
      const handler = handlers[prop];
      if (!spec || !handler) {
        const suggestion = findClosestToolSuggestion(prop, knownNames);
        throw new TypeError(`tools.${prop} does not exist.${suggestion ? ` Did you mean tools.${suggestion}?` : ''}`);
      }
      return (rawArgs: Record<string, unknown> = {}): unknown => {
        const seq = ++seqCounter;
        const argsPreview = JSON.stringify(rawArgs);
        const canonicalArgs = canonicalizeCodemodeArgs(rawArgs);
        const cached = priorJournal?.get(seq);
        if (
          cached &&
          cached.toolName === prop &&
          (cached.canonicalArgs === undefined || cached.canonicalArgs === canonicalArgs)
        ) {
          journalOut.push({
            seq, toolName: prop, argsPreview, replayedFromJournal: true,
            replaySafety: spec.replaySafety, durationMs: 0.4, resultPreview: cached.resultPreview
          });
          return cached.result;
        }
        const { result, durationMs } = handler(rawArgs);
        const serialized = JSON.stringify(result);
        const resultPreview = serialized.length > 96 ? `${serialized.slice(0, 93)}...` : serialized;
        journalOut.push({ seq, toolName: prop, argsPreview, replayedFromJournal: false, replaySafety: spec.replaySafety, durationMs, resultPreview });
        return result;
      };
    },
    set() { throw new TypeError('Cannot mutate locked-down codemode tools surface.'); },
    deleteProperty() { throw new TypeError('Cannot delete properties from locked-down codemode tools surface.'); },
    defineProperty() { throw new TypeError('Cannot define properties on locked-down codemode tools surface.'); }
  }) as Record<string, (args?: Record<string, unknown>) => unknown>;
}

interface RawSkuRecord {
  skuId: string; platform: 'taobao' | 'jd' | 'pdd'; title: string; spec: string; listPriceYuan: number; couponYuan: number;
}

const SKU_FIXTURES: Record<'taobao' | 'jd' | 'pdd', readonly RawSkuRecord[]> = {
  taobao: [
    { skuId: 'TB-101', platform: 'taobao', title: '桂格有机纯燕麦片双袋装', spec: '500g*2袋', listPriceYuan: 29.9, couponYuan: 5 },
    { skuId: 'TB-102', platform: 'taobao', title: '西麦高纤即食燕麦家庭桶', spec: '1.5kg', listPriceYuan: 36.8, couponYuan: 6 },
    { skuId: 'TB-103', platform: 'taobao', title: '欧扎克纯燕麦便携装', spec: '250g*4', listPriceYuan: 31.5, couponYuan: 4 },
    { skuId: 'TB-104', platform: 'taobao', title: '皇室澳洲进口快熟燕麦', spec: '400g*3罐', listPriceYuan: 39.9, couponYuan: 8 },
    { skuId: 'TB-105', platform: 'taobao', title: '农科院胚芽燕麦片礼盒', spec: '600g*2盒', listPriceYuan: 34.0, couponYuan: 3 }
  ],
  jd: [
    { skuId: 'JD-201', platform: 'jd', title: '桂格醇香燕麦量贩装', spec: '1kg*2袋', listPriceYuan: 42.9, couponYuan: 10 },
    { skuId: 'JD-202', platform: 'jd', title: '西麦有机纯燕麦罐装', spec: '750g', listPriceYuan: 22.8, couponYuan: 3 },
    { skuId: 'JD-203', platform: 'jd', title: '卡尔顿烘焙燕麦脆片', spec: '350g*4袋', listPriceYuan: 38.5, couponYuan: 5 },
    { skuId: 'JD-204', platform: 'jd', title: '捷森进口全谷物燕麦', spec: '500g*3罐', listPriceYuan: 44.0, couponYuan: 9 },
    { skuId: 'JD-205', platform: 'jd', title: '北大荒黑土地纯燕麦', spec: '2.5kg', listPriceYuan: 45.9, couponYuan: 8 }
  ],
  pdd: [
    { skuId: 'PDD-301', platform: 'pdd', title: '阴山优麦有机裸燕麦片', spec: '500g*2袋', listPriceYuan: 21.9, couponYuan: 4 },
    { skuId: 'PDD-302', platform: 'pdd', title: '张家口坝上高寒裸燕麦', spec: '1.2kg', listPriceYuan: 24.5, couponYuan: 5 },
    { skuId: 'PDD-303', platform: 'pdd', title: '塞北雪全胚芽即食燕麦', spec: '900g*2桶', listPriceYuan: 31.8, couponYuan: 6 },
    { skuId: 'PDD-304', platform: 'pdd', title: '轻食代餐纯燕麦小袋装', spec: '300g*5袋', listPriceYuan: 28.9, couponYuan: 3 },
    { skuId: 'PDD-305', platform: 'pdd', title: '高原有机钢切燕麦粒', spec: '800g', listPriceYuan: 23.6, couponYuan: 2 }
  ]
};

export function parseSpecWeightGrams(spec: string): number {
  const match = /(\d+(?:\.\d+)?)\s*(kg|g|千克|克)\s*(?:[*x×]\s*(\d+))?/i.exec(spec);
  if (!match) throw new Error(`Unrecognized weight spec: ${spec}`);
  const baseVal = Number.parseFloat(match[1]!);
  const unitGrams = match[2]!.toLowerCase() === 'kg' || match[2] === '千克' ? 1000 : 1;
  const multiplier = match[3] ? Number.parseInt(match[3], 10) : 1;
  return Math.round(baseVal * unitGrams * multiplier);
}

export function buildDefaultCodemodeHandlers(): ToolHandlerMap {
  return {
    commerce_fetch_sku: (args) => {
      const platform = (args.platform as 'taobao' | 'jd' | 'pdd') ?? 'taobao';
      return { result: (SKU_FIXTURES[platform] ?? []).map((item) => ({ ...item })), durationMs: platform === 'jd' ? 7.8 : 8.4 };
    },
    ui_compact_query: (args) => {
      const attempt = typeof args.attempt === 'number' ? args.attempt : 1;
      if (attempt === 1) return { result: { popup: { id: 'daily_checkin_modal', closeNorm: [0.89, 0.16] }, nodes: [] }, durationMs: 5.6 };
      if (attempt === 3) return { result: { popup: { id: 'study_reminder_banner', closeNorm: [0.91, 0.22] }, nodes: [] }, durationMs: 5.4 };
      if (attempt >= 4) {
        return { result: { nodes: [{ id: 'chapter_04', label: '第4章 分布式一致性与幂等日志', anchorNorm: [0.52, 0.38] }] }, durationMs: 5.8 };
      }
      return { result: { nodes: [{ id: `chapter_0${attempt}`, label: `第${attempt}章 基础导论`, anchorNorm: [0.5, 0.72] }] }, durationMs: 5.2 };
    },
    ui_scroll_vscreen: (args) => {
      const step = typeof args.step === 'number' ? args.step : 1;
      return { result: { scrolled: true, offsetNorm: Number((step * 0.28).toFixed(2)) }, durationMs: 6.4 };
    },
    tap_norm_anchor: (args) => ({ result: { tapped: true, target: String(args.target ?? 'anchor') }, durationMs: 6.1 }),
    media_transport: (args) => ({ result: { ok: true, trackTitle: String(args.action ?? 'next') }, durationMs: 3.2 }),
    read_file: (args) => ({ result: { content: `// workspace slice: ${String(args.path ?? 'index.ts')}`, totalLines: 1 }, durationMs: 2.5 }),
    agenthub_preview: () => ({ result: { status: 'ready', previewUrl: 'https://hub.example.internal' }, durationMs: 9.1 }),
    memory_search: (args) => ({
      result: [{ id: 'mem-01', summary: `Read-only memory match for ${String(args.query ?? 'osmat')}`, score: 0.94 }],
      durationMs: 4.7
    })
  };
}

function executePresetBody(
  presetId: CodemodePresetId,
  tools: Record<string, (args?: Record<string, unknown>) => unknown>
): string {
  if (presetId === 'sku_unit_price_compare') {
    const allSkus: RawSkuRecord[] = [];
    for (const platform of ['taobao', 'jd', 'pdd'] as const) {
      allSkus.push(...(tools.commerce_fetch_sku!({ platform, keyword: '有机纯燕麦片' }) as RawSkuRecord[]));
    }
    const ranked = allSkus
      .map((item) => {
        const totalGrams = parseSpecWeightGrams(item.spec);
        const netCents = Math.round(item.listPriceYuan * 100) - Math.round(item.couponYuan * 100);
        const exactPer100g = netCents / totalGrams;
        const unitPricePer100g = Number(exactPer100g.toFixed(2));
        return {
          skuId: item.skuId, platform: item.platform, title: item.title, spec: item.spec,
          totalGrams, netPriceYuan: netCents / 100, unitPricePer100g,
          unitLabel: `¥${unitPricePer100g.toFixed(2)}/100g`, exactPer100g
        };
      })
      .sort((a, b) => a.exactPer100g - b.exactPer100g)
      .slice(0, 3)
      .map(({ exactPer100g: _exact, ...clean }, idx) => ({ rank: idx + 1, ...clean }));
    return JSON.stringify({ evaluatedSkus: allSkus.length, metric: '¥/100g', top3: ranked });
  }

  if (presetId === 'vscreen_scroll_anchor') {
    let popupsDismissed = 0;
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const snap = tools.ui_compact_query!({ surface: 'vscreen', attempt }) as {
        popup?: { id: string; closeNorm: [number, number] };
        nodes: Array<{ id: string; label: string; anchorNorm: [number, number] }>;
      };
      if (snap.popup) {
        tools.tap_norm_anchor!({ x: snap.popup.closeNorm[0], y: snap.popup.closeNorm[1], target: snap.popup.id });
        popupsDismissed += 1;
      }
      const hit = snap.nodes.find((n) => n.id === 'chapter_04');
      if (hit) {
        return `{"matched":true,"chapterId":"${hit.id}","title":"${hit.label}","anchorNorm":[${hit.anchorNorm[0]}, ${hit.anchorNorm[1]}],"attemptsUsed":${attempt},"maxAttempts":8,"popupsDismissed":${popupsDismissed}}`;
      }
      tools.ui_scroll_vscreen!({ direction: 'down', distanceNorm: 0.6, step: attempt });
    }
    return '{"matched":false}';
  }

  tools.uiCompactQuery!({ surface: 'vscreen' });
  return '';
}

export function executeCodemodePreset(
  presetId: CodemodePresetId,
  options?: { simulateCrashReplay?: boolean }
): CodemodeExecutionResult {
  const specs = getDefaultCodemodeTools();
  const executedCode = getPresetCodemodeSource(presetId);
  const warmStartMs = 1.8;

  if (presetId === 'typo_proxy_guard') {
    const journal: CodemodeJournalEntry[] = [];
    const proxy = createGuardedToolsProxy(specs, buildDefaultCodemodeHandlers(), journal);
    try {
      executePresetBody(presetId, proxy);
    } catch (err) {
      const errorHint = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      return {
        ok: false, presetId, executedCode, consoleLogs: ['Testing guarded Proxy against camelCase tool typo...'],
        warmStartMs, totalDurationMs: 2.1, journal,
        finalOutput: 'Blocked by lockdown + Proxy capability guard before host invocation.',
        errorHint,
        telemetry: {
          classicReactTurns: 3, classicContextTokens: 4200, classicEstimatedLatencyMs: 4500,
          codemodeTurns: 1, codemodeContextTokens: 42, contextSavedPct: 99, latencySavedPct: 71.1
        }
      };
    }
  }

  let priorJournal: Map<number, PriorJournalSeed> | undefined;
  if (options?.simulateCrashReplay) {
    const dryJournal: CodemodeJournalEntry[] = [];
    const seedResults = new Map<number, unknown>();
    let seedSeq = 0;
    const recordingHandlers: ToolHandlerMap = {};
    for (const [name, fn] of Object.entries(buildDefaultCodemodeHandlers())) {
      recordingHandlers[name] = (args) => {
        seedSeq += 1;
        const out = fn(args);
        seedResults.set(seedSeq, out.result);
        return out;
      };
    }
    executePresetBody(presetId, createGuardedToolsProxy(specs, recordingHandlers, dryJournal));
    const checkpointLimit = Math.max(1, dryJournal.length - 1);
    priorJournal = new Map<number, PriorJournalSeed>();
    for (const entry of dryJournal) {
      if (entry.seq <= checkpointLimit) {
        let canonicalArgs = entry.argsPreview;
        try { canonicalArgs = canonicalizeCodemodeArgs(JSON.parse(entry.argsPreview)); } catch { /* keep raw */ }
        priorJournal.set(entry.seq, {
          seq: entry.seq, toolName: entry.toolName, canonicalArgs,
          result: seedResults.get(entry.seq), resultPreview: entry.resultPreview
        });
      }
    }
  }

  const journal: CodemodeJournalEntry[] = [];
  const finalOutput = executePresetBody(presetId, createGuardedToolsProxy(specs, buildDefaultCodemodeHandlers(), journal, priorJournal));
  const totalDurationMs = Number((warmStartMs + journal.reduce((sum, item) => sum + item.durationMs, 0)).toFixed(2));

  const isSku = presetId === 'sku_unit_price_compare';
  const classicReactTurns = isSku ? 12 : 8;
  const classicContextTokens = isSku ? 24800 : 11800;
  const classicEstimatedLatencyMs = isSku ? 18600 : 11200;
  const codemodeContextTokens = isSku ? 165 : 58;
  const contextSavedPct = Number((((classicContextTokens - codemodeContextTokens) / classicContextTokens) * 100).toFixed(1));
  const latencySavedPct = Number((((classicEstimatedLatencyMs - (1350 + totalDurationMs)) / classicEstimatedLatencyMs) * 100).toFixed(1));

  return {
    ok: true, presetId, executedCode, warmStartMs, totalDurationMs, journal, finalOutput,
    telemetry: {
      classicReactTurns, classicContextTokens, classicEstimatedLatencyMs,
      codemodeTurns: 1, codemodeContextTokens, contextSavedPct, latencySavedPct
    }
  };
}

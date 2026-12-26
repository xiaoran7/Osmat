import type {
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireToolCall,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import { formatHashlines, verifyAndApplyHashlineEdit } from '../../src/index.js';

export const CLAUDE_MODEL: ModelDescriptor = {
  id: 'claude-sonnet-4.6',
  displayName: 'Claude Sonnet 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 96,
  tierReasons: ['frontier tool use'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

export function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Osmat v2 Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'hybrid-auto',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: 'Follow strict UTF-8 LF rules.',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: ['magpie'],
    ...overrides,
  };
}

export function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

export function createV2Workspace(seed: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(seed));
  let tokSeq = 0;
  const normPath = (p: string) => p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');

  const workspace: WorkspaceOperations = {
    rootDir: '/workspace/osmat-v2',
    async listFiles(subPath) {
      const prefix = subPath ? `${subPath.replace(/^\/+|\/+$/g, '')}/` : '';
      return Array.from(files.entries())
        .filter(([p]) => !prefix || p.startsWith(prefix))
        .map(([path, text]) => ({ path, sizeBytes: text.length, updatedAt: '2026-12-04T00:00:00.000Z', lineCount: text.split('\n').length }));
    },
    async readFile({ path, offsetLine = 1, limitLines = 5000, withHashlines }) {
      const norm = normPath(path);
      const content = files.get(norm);
      if (content === undefined) {
        return { ok: false, path: norm, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0, truncated: false, lineEnding: 'LF', readToken: '', error: `ENOENT: "${norm}"` };
      }
      const allLines = content.split('\n');
      const startIdx = Math.max(0, offsetLine - 1);
      const slice = allLines.slice(startIdx, startIdx + limitLines);
      const joined = slice.join('\n');
      const truncated = startIdx + slice.length < allLines.length;
      tokSeq += 1;
      return {
        ok: true, path: norm, content: joined, totalLines: allLines.length, returnedLines: slice.length,
        startLine: startIdx + 1, endLine: startIdx + slice.length, truncated,
        ...(truncated ? { nextOffsetLine: startIdx + slice.length + 1 } : {}),
        lineEnding: 'LF', readToken: `rtok-${tokSeq}`,
        ...(withHashlines ? { hashlineFormatted: formatHashlines(norm, joined).lines.map((l) => l.formatted).join('\n') } : {}),
      };
    },
    async writeFile({ path, content }) {
      const norm = normPath(path);
      const existed = files.has(norm);
      files.set(norm, content);
      tokSeq += 1;
      const additions = content.split('\n').length;
      return {
        ok: true, path: norm, bytesWritten: content.length, created: !existed, lineEnding: 'LF',
        diffStat: { additions, deletions: 0, patch: `@@ +1,${additions} @@` }, nextReadToken: `rtok-${tokSeq}`,
      };
    },
    async editFile({ path, oldText, newText, startAnchor }) {
      const norm = normPath(path);
      const current = files.get(norm);
      if (current === undefined) {
        return { ok: false, path: norm, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'ENOENT' };
      }
      if (startAnchor) {
        const match = /^(\d+)#([A-Za-z]{2})$/.exec(startAnchor.trim());
        const applied = verifyAndApplyHashlineEdit(current, match ? Number(match[1]) : -1, match?.[2] ?? 'ZZ', newText ?? '');
        if (!applied.ok || applied.updatedContent === undefined) {
          return { ok: false, path: norm, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, freshHashWindow: applied.mismatchPreview ?? '', error: 'Hash mismatch' };
        }
        files.set(norm, applied.updatedContent);
        tokSeq += 1;
        return { ok: true, path: norm, lineEndingPreserved: 'LF', diffStat: { additions: 1, deletions: 1, patch: '' }, nextReadToken: `rtok-${tokSeq}` };
      }
      if (!oldText || !current.includes(oldText)) {
        return { ok: false, path: norm, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'oldText not found' };
      }
      files.set(norm, current.replace(oldText, newText ?? ''));
      tokSeq += 1;
      return { ok: true, path: norm, lineEndingPreserved: 'LF', diffStat: { additions: 1, deletions: 1, patch: '' }, nextReadToken: `rtok-${tokSeq}` };
    },
    async execShell({ command }) {
      return { ok: true, command, exitCode: 0, stdout: `ran: ${command}`, stderr: '', truncated: false, durationMs: 12, timedOut: false, treeKilled: false, windowsHideApplied: true };
    },
  };

  return { workspace, files };
}

export function createScriptedStream(steps: Array<(req: WireTurnRequest, turnIdx: number) => Partial<WireTurnResult>>) {
  const requests: WireTurnRequest[] = [];
  let idx = 0;
  const streamTurn: WireStreamFn = async (req) => {
    requests.push(req);
    const stepFn = steps[idx++];
    if (!stepFn) throw new Error(`Unexpected extra turn #${idx}`);
    const partial = stepFn(req, idx - 1);
    return {
      ok: true,
      protocolUsed: req.model.preferredWireApi,
      stopReason: partial.toolCalls && partial.toolCalls.length > 0 ? 'tool_use' : 'end_turn',
      text: '',
      thinking: '',
      toolCalls: [],
      resolvedModel: req.model.id,
      resolvedProvider: req.model.provider,
      ttftMs: 25,
      usage: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 80, cacheWriteTokens: 0 },
      ...partial,
    };
  };
  return { streamTurn, requests };
}

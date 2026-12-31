import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { WireTurnRequest } from '@osmat/protocol';
import { createOsmatServer } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';

const modelId = 'anthropic/claude-opus-4-6';
const first = 'Use short headings';
const endpoint = 'http://127.0.0.1:1';
const headers = { 'Content-Type': 'application/json' };

describe('Workspace memory', () => {
  it('consolidates local messages, recalls in another stream and respects edits and clearing', async () => {
    const calls: WireTurnRequest[] = [];
    const srv = createOsmatServer({
      port: 0, skipAdbProbe: true, magpieUrl: endpoint, workspaceDir: tmpdir(),
      fetchImpl: async () => new Response('{"data":[]}', { status: 200 }),
      streamTurnOverride: async req => {
        calls.push(req);
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn',
          text: req.sessionId.startsWith('dream-') ? JSON.stringify({ summary: first }) : 'Reply only',
          thinking: 'hidden', toolCalls: [], resolvedModel: modelId, resolvedProvider: 'anthropic', ttftMs: 1,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    srv.productStore.updateSettings({ upstreamBaseUrl: endpoint });
    const { url } = await srv.start(0, '127.0.0.1');
    const api = url + '/v1/memory/dream';
    const post = (body: object) => fetch(api, { method: 'POST', headers, body: JSON.stringify(body) });
    const turn = async (sessionId: string, prompt: string) => {
      const res = await fetch(url + '/v1/runs/stream', {
        method: 'POST', headers, body: JSON.stringify({ sessionId, prompt, modelId, upstreamBaseUrl: endpoint }),
      });
      expect(await res.text()).not.toContain('run_error');
    };
    try {
      expect((await fetch(api + '?workspacePath=unregistered')).status).toBe(403);
      await turn('one', 'I prefer short headings in my documents');
      await turn('two', 'sk-' + 'SensitiveExample'.repeat(2));
      const data = await (await post({ action: 'run', modelId })).json();
      expect(data.memory.text).toBe(first);
      expect(data.memory.sources.map((s: { sessionId: string }) => s.sessionId)).toEqual(['one']);
      const dream = calls.at(-1)!;
      expect(dream.tools).toEqual([]);
      expect(dream.messages[0]!.content).toContain('short headings');
      expect(dream.messages[0]!.content).not.toMatch(/SensitiveExample|Reply only|hidden/);
      expect((await (await post({ action: 'run', modelId })).json()).error).toBe('no_new_turns');
      await turn('three', 'Review this');
      expect(calls.at(-1)!.messages.at(-1)!.content).toContain(first);
      expect(JSON.stringify(srv.productStore.getSession('three'))).not.toContain(first);
      const edited = await (await post({ action: 'edit', revision: data.memory.revision, text: 'Long headings' })).json();
      expect((await post({ action: 'edit', revision: data.memory.revision, text: 'Stale' })).status).toBe(409);
      await turn('four', 'Review more');
      expect(calls.at(-1)!.messages.at(-1)!.content).toContain('Long headings');
      await post({ action: 'edit', revision: edited.memory.revision, text: '' });
      expect((await (await post({ action: 'run', modelId })).json()).error).toBe('no_new_turns');
      await turn('five', 'Next');
      expect(calls.at(-1)!.messages.at(-1)!.content).not.toContain('headings');
    } finally {
      await srv.shutdown();
    }
  });

  it('recalls a synonym, ages out details, and supports disabling recall without losing the summary', async () => {
    const store = new ProductStore({ workspaceRoot: tmpdir() });
    const dreams = store.dreams;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const session = store.createSession({ title: 'Style' });
      store.appendSessionEntries(session.sessionId, [{
        kind: 'user', content: 'Heading color', parentId: null, id: 'style', harnessMode: 'pi-sovereign',
        timestamp: new Date().toISOString(),
      }]);
      await dreams.run(tmpdir(), async () => JSON.stringify({
        summary: 'Design system', topics: [
          { fact: 'Dark blue', keys: ['标题', 'heading'] },
          { fact: 'Do not leak ' + 'sk-' + 'SensitiveExample'.repeat(2), keys: ['heading'] },
        ],
      }));
      expect(dreams.view(tmpdir()).topics).toHaveLength(1);
      expect(dreams.context(tmpdir(), '标题')).toContain('Dark blue');
      expect(dreams.context(tmpdir(), 'HEADING')).toContain('Dark blue');
      expect(dreams.context(tmpdir(), 'Unrelated')).not.toContain('Dark blue');
      dreams.change(tmpdir(), 1, { recall: false });
      expect(dreams.context(tmpdir(), 'heading')).toBe('');
      dreams.change(tmpdir(), 2, { recall: true });
      vi.setSystemTime(Date.now() + 91 * 86_400_000);
      expect(dreams.context(tmpdir(), '标题')).not.toContain('Dark blue');
      expect(dreams.context(tmpdir(), '标题')).toContain('Design system');
    } finally {
      store.close();
      vi.useRealTimers();
    }
  });

  it('keeps the scheduled idle summary on time when recall is disabled', async () => {
    const root = tmpdir();
    const store = new ProductStore({ workspaceRoot: root });
    const { dreams } = store;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const { sessionId } = store.createSession({ title: 'Style' });
      store.appendSessionEntries(sessionId, [{
        id: 'style', parentId: null, timestamp: new Date().toISOString(),
        kind: 'user', harnessMode: 'pi-sovereign', content: 'Use blue headings',
      }]);
      const summarize = vi.fn(async () => '{"summary":"Blue headings"}');
      dreams.change(root, 0, { automatic: true });
      dreams.schedule(root, summarize);
      await vi.advanceTimersByTimeAsync(60_000);
      dreams.change(root, 1, { recall: false });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(summarize).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(summarize).toHaveBeenCalledTimes(1);
      expect(dreams.view(root)).toMatchObject({ automatic: true, recall: false, text: 'Blue headings' });
      expect(dreams.context(root)).toBe('');
    } finally {
      store.close();
      vi.useRealTimers();
    }
  });

  it('debounces idle runs, filters other scopes, survives restart, and fences failed or stale writes', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-dream-'));
    const root = join(dataDir, 'work');
    let store = new ProductStore({ dataDir, workspaceRoot: root });
    try {
      const dreams = store.dreams;
      const add = (sessionId: string, workspacePath: string, agentId: string, content: string) => {
        store.createSession({ sessionId, workspacePath, agentId });
        store.appendSessionEntries(sessionId, [{
          id: sessionId + '-user', parentId: null, timestamp: new Date().toISOString(),
          kind: 'user', harnessMode: 'pi-sovereign', content, memoryWorkspace: workspacePath,
        }]);
      };
      add('a', root, 'osmat', 'blue');
      add('b', dataDir, 'osmat', 'other project');
      add('c', root, 'remote', 'private');
      add('d', dataDir, 'osmat', 'moved');
      store.updateSession('d', { workspacePath: root });
      const summarize = vi.fn(async (_input: string) => '{"summary":"Blue"}');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      dreams.schedule(root, summarize);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(summarize).not.toHaveBeenCalled();
      dreams.change(root, 0, { automatic: true });
      dreams.schedule(root, summarize);
      await vi.advanceTimersByTimeAsync(90_000);
      dreams.schedule(root, summarize);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(summarize).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(summarize).toHaveBeenCalledTimes(1);
      expect(JSON.parse(summarize.mock.calls[0]![0]).messages).toEqual(['blue']);
      expect(dreams.context(dataDir)).toBe('');
      await vi.advanceTimersByTimeAsync(100);
      add('e', root, 'osmat', 'now red');
      expect(await dreams.run(root, async () => 'malformed')).toBe('dream_failed');
      expect(dreams.context(root)).toContain('Blue');
      const pending = dreams.run(root, async () => '{"summary":"Red"}');
      dreams.change(root, dreams.view(root).revision, { text: 'Corrected' });
      expect(await pending).toBe('conflict');
      vi.useRealTimers();
      await store.flush();
      store.close();
      store = new ProductStore({ dataDir, workspaceRoot: root });
      expect(store.dreams.view(root)).toMatchObject({ text: 'Corrected', automatic: true, sources: [] });
    } finally {
      vi.useRealTimers();
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('drops secret config snippets and synthetic guard turns before calling the model', async () => {
    const root = mkdtempSync(join(tmpdir(), 'osmat-dream-secret-'));
    const store = new ProductStore({ workspaceRoot: root });
    try {
      const session = store.createSession({ title: 'Secrets' });
      const ts = new Date().toISOString();
      store.appendSessionEntries(session.sessionId, [
        { id: 'u1', parentId: null, timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: 'Keep headings concise' },
        { id: 'u2', parentId: 'u1', timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: '{"api_key": "cfg-live-1234567890abcdef", "password": "hunter2hunter2"}' },
        { id: 'u3', parentId: 'u2', timestamp: ts, kind: 'user', toolStatus: 'blocked', title: 'Announced Step Gate', harnessMode: 'pi-sovereign', content: 'Continue with the next announced step now without pausing.' },
        { id: 'u4', parentId: 'u3', timestamp: ts, kind: 'user', toolStatus: 'blocked', title: 'Todo Continuation Gate', harnessMode: 'pi-sovereign', content: '[GUARD:boulder-todo-continuation] Unfinished checklist items remain.' },
      ]);
      const summarize = vi.fn(async () => '```json\n{"summary":"Concise headings"}\n```');
      expect(await store.dreams.run(root, summarize)).toBeUndefined();
      expect(store.dreams.view(root).text).toBe('Concise headings');
      expect(summarize).toHaveBeenCalledTimes(1);
      const input = summarize.mock.calls[0]![0];
      expect(input).toContain('Keep headings concise');
      expect(input).not.toMatch(/cfg-live-1234567890abcdef|hunter2hunter2|GUARD:|announced step/i);

      const guardRoot = mkdtempSync(join(tmpdir(), 'osmat-dream-guard-'));
      const guardSession = store.createSession({ title: 'Guard workspace', workspacePath: guardRoot });
      store.appendSessionEntries(guardSession.sessionId, [
        { id: 'g2', parentId: null, timestamp: ts, kind: 'user', toolStatus: 'blocked', memoryWorkspace: guardRoot, harnessMode: 'pi-sovereign', content: 'Continue with the next step', title: 'Announced Step Gate' },
      ]);
      const guardFn = vi.fn(async () => '{"summary":"Should not run"}');
      expect(await store.dreams.run(guardRoot, guardFn)).toBe('no_new_turns');
      expect(guardFn).not.toHaveBeenCalled();
      rmSync(guardRoot, { recursive: true, force: true });
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('discards in-flight summaries when the source session is deleted and survives corrupt JSON on startup', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-dream-inflight-'));
    const root = join(dataDir, 'work');
    let store = new ProductStore({ dataDir, workspaceRoot: root });
    try {
      store.createSession({ sessionId: 'src', workspacePath: root });
      store.appendSessionEntries('src', [{
        id: 'm1', parentId: null, timestamp: new Date().toISOString(),
        kind: 'user', harnessMode: 'pi-sovereign', content: 'Remember blue theme', memoryWorkspace: root,
      }]);
      let release!: (value: string) => void;
      const pending = store.dreams.run(root, () => new Promise<string>(resolve => { release = resolve; }));
      store.deleteSession('src');
      release('{"summary":"Leaked from deleted session"}');
      expect(await pending).toBe('conflict');
      expect(store.dreams.view(root).text).toBe('');
      await store.flush();
      store.close();

      writeFileSync(join(dataDir, 'workspace-summaries.json'), '{"a":');
      store = new ProductStore({ dataDir, workspaceRoot: root });
      expect(store.dreams.view(root).text).toBe('');
      expect(readdirSync(dataDir).some(name => name.startsWith('workspace-summaries.json.corrupt.'))).toBe(true);
    } finally {
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reads activeLeafId from in-memory summaries without calling getSession or evicting hotSessions', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-dream-hot-'));
    const root = join(dataDir, 'work');
    const otherRoot = join(dataDir, 'other');
    const store = new ProductStore({ dataDir, workspaceRoot: root });
    try {
      const oldTs = '2026-01-01T00:00:00.000Z';
      for (let i = 0; i < 40; i += 1) {
        const id = `hist-${i}`;
        store.createSession({ sessionId: id, workspacePath: root, agentId: 'osmat' });
        store.appendSessionEntries(id, [{
          id: `${id}-u1`, parentId: null, timestamp: oldTs,
          kind: 'user', harnessMode: 'pi-sovereign', content: `History ${i}`, memoryWorkspace: root,
        }]);
      }
      store.dreams.change(root, 0, { text: 'Baseline summary' });
      const freshTs = new Date(Date.now() + 60_000).toISOString();
      store.createSession({ sessionId: 'other-hot', workspacePath: otherRoot, agentId: 'osmat' });
      store.appendSessionEntries('other-hot', [{
        id: 'other-u1', parentId: null, timestamp: freshTs,
        kind: 'user', harnessMode: 'pi-sovereign', content: 'Active in another workspace', memoryWorkspace: otherRoot,
      }]);
      store.appendSessionEntries('hist-0', [{
        id: 'hist-0-u2', parentId: 'hist-0-u1', timestamp: freshTs,
        kind: 'user', harnessMode: 'pi-sovereign', content: 'Prefer concise headings', memoryWorkspace: root,
      }]);
      await store.flush();

      const hotSessions = store['history'].sessions;
      expect(hotSessions.has('other-hot')).toBe(true);
      expect(hotSessions.has('hist-0')).toBe(true);

      const getSessionSpy = vi.spyOn(store, 'getSession');
      const res = await store.dreams.run(root, async () => JSON.stringify({ summary: 'Concise headings' }));
      expect(res).toBeUndefined();
      expect(store.dreams.view(root).text).toBe('Concise headings');
      expect(getSessionSpy).not.toHaveBeenCalled();
      expect(hotSessions.has('other-hot')).toBe(true);
    } finally {
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('returns conflict when activeLeafId switches or workspace session membership changes mid-run', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-dream-conflict-'));
    const root = join(dataDir, 'work');
    const otherRoot = join(dataDir, 'other');
    const store = new ProductStore({ dataDir, workspaceRoot: root });
    try {
      const ts = new Date().toISOString();
      store.createSession({ sessionId: 'branch-src', workspacePath: root, agentId: 'osmat' });
      store.appendSessionEntries('branch-src', [
        { id: 'e1', parentId: null, timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: 'Root prompt', memoryWorkspace: root },
        { id: 'e2', parentId: 'e1', timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: 'Branch A', memoryWorkspace: root },
        { id: 'e3', parentId: 'e1', timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: 'Branch B', memoryWorkspace: root },
      ]);

      // Mid-run activeLeafId branch switch
      let release!: (value: string) => void;
      let pending = store.dreams.run(root, () => new Promise<string>(resolve => { release = resolve; }));
      store.updateSession('branch-src', { activeLeafId: 'e2' });
      release('{"summary":"Stale branch"}');
      expect(await pending).toBe('conflict');
      expect(store.dreams.view(root).text).toBe('');

      // Mid-run session addition
      pending = store.dreams.run(root, () => new Promise<string>(resolve => { release = resolve; }));
      store.createSession({ sessionId: 'added-mid-run', workspacePath: root, agentId: 'osmat' });
      release('{"summary":"Missed new session"}');
      expect(await pending).toBe('conflict');
      expect(store.dreams.view(root).text).toBe('');

      // Mid-run workspace move
      pending = store.dreams.run(root, () => new Promise<string>(resolve => { release = resolve; }));
      store.updateSession('added-mid-run', { workspacePath: otherRoot });
      release('{"summary":"Moved session"}');
      expect(await pending).toBe('conflict');
      expect(store.dreams.view(root).text).toBe('');

      // Mid-run activeLeafId transition from undefined (follow latest) to null (explicit empty root)
      store.updateSession('branch-src', { activeLeafId: '' });
      expect(store.listSessionSummaries().find(s => s.sessionId === 'branch-src')?.activeLeafId).toBeUndefined();
      pending = store.dreams.run(root, () => new Promise<string>(resolve => { release = resolve; }));
      store.updateSession('branch-src', { activeLeafId: null });
      release('{"summary":"Stale root switch"}');
      expect(await pending).toBe('conflict');
      expect(store.dreams.view(root).text).toBe('');
    } finally {
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects hyphen-ended JWT secrets in user turns, dream summaries, topics, and manual edits', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-dream-jwt-'));
    const root = join(dataDir, 'work');
    const store = new ProductStore({ dataDir, workspaceRoot: root });
    try {
      const dreams = store.dreams;
      const minStructuredJwt = ['eyJ1234567890', '1234567890', '123456789-'].join('.');
      const minHarnessJwt = ['eyJ123456', '123456', '12345-'].join('.');
      const longHyphenJwt = ['eyJ123456789012', '123456789012', '12345678901--'].join('.');
      const ts = new Date().toISOString();

      store.createSession({ sessionId: 'secret-only', workspacePath: root, agentId: 'osmat' });
      store.appendSessionEntries('secret-only', [
        { id: 'u1', parentId: null, timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: `token ${minStructuredJwt}`, memoryWorkspace: root },
        { id: 'u2', parentId: 'u1', timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: `short ${minHarnessJwt}.`, memoryWorkspace: root },
        { id: 'u3', parentId: 'u2', timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: `multi ${longHyphenJwt}`, memoryWorkspace: root },
      ]);

      // All secret-bearing turns must be excluded from evidence
      const summarizeEmpty = vi.fn(async () => '{"summary":"Should not run"}');
      expect(await dreams.run(root, summarizeEmpty)).toBe('no_new_turns');
      expect(summarizeEmpty).not.toHaveBeenCalled();

      // Manual edit containing a hyphen-ended JWT must be rejected
      expect(dreams.change(root, 0, { text: `Remember ${minStructuredJwt}` })).toBe('invalid_summary');
      expect(dreams.view(root).text).toBe('');

      // Safe turn runs summarization, but model output containing hyphen-ended JWTs in summary or topics must not persist
      store.createSession({ sessionId: 'safe-turn', workspacePath: root, agentId: 'osmat' });
      store.appendSessionEntries('safe-turn', [
        { id: 's1', parentId: null, timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: 'Prefer concise checklists', memoryWorkspace: root },
      ]);

      const capturedInputs: string[] = [];
      const badSummaryRes = await dreams.run(root, async (input) => {
        capturedInputs.push(input);
        return JSON.stringify({ summary: `Leaked ${minStructuredJwt}` });
      });
      expect(badSummaryRes).toBe('dream_failed');
      expect(capturedInputs[0]).toContain('Prefer concise checklists');
      expect(capturedInputs[0]).not.toContain('eyJ');
      expect(dreams.view(root).text).toBe('');

      // Clean summary with a hyphen-ended JWT in a topic drops the secret topic while keeping safe topics
      const okRes = await dreams.run(root, async () => JSON.stringify({
        summary: 'Prefer concise checklists',
        topics: [
          { fact: 'Use bullet checklists', keys: ['checklist'] },
          { fact: `Token ${minHarnessJwt}`, keys: ['checklist'] },
        ],
      }));
      expect(okRes).toBeUndefined();
      expect(dreams.view(root).text).toBe('Prefer concise checklists');
      expect(dreams.view(root).topics.map(t => t.fact)).toEqual(['Use bullet checklists']);
    } finally {
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('excludes sessions matching the exclusion predicate on manual and automatic runs even for legacy turns', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-dream-exclude-'));
    const root = join(dataDir, 'work');
    const store = new ProductStore({ dataDir, workspaceRoot: root });
    try {
      store.dreams.setSessionExcluded(sessionId => sessionId === 'bot-legacy');
      const ts = new Date().toISOString();
      store.createSession({ sessionId: 'bot-legacy', workspacePath: root, agentId: 'osmat' });
      store.appendSessionEntries('bot-legacy', [
        { id: 'b1', parentId: null, timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: 'Legacy bot turn without memoryWorkspace' },
        { id: 'b2', parentId: 'b1', timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: 'Legacy bot turn stamped with workspace', memoryWorkspace: root },
      ]);
      store.createSession({ sessionId: 'plain-chat', workspacePath: root, agentId: 'osmat' });
      store.appendSessionEntries('plain-chat', [
        { id: 'p1', parentId: null, timestamp: ts, kind: 'user', harnessMode: 'pi-sovereign', content: 'Ordinary user preference' },
      ]);

      const summarize = vi.fn(async () => '{"summary":"Ordinary preference"}');
      expect(await store.dreams.run(root, summarize)).toBeUndefined();
      expect(summarize).toHaveBeenCalledTimes(1);
      expect(JSON.parse(summarize.mock.calls[0]![0]).messages).toEqual(['Ordinary user preference']);
      expect(store.dreams.view(root).sources.map(s => s.sessionId)).toEqual(['plain-chat']);

      // Subsequent bot-only turns must not trigger manual or automatic dream summarization.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.advanceTimersByTime(1_000);
      store.appendSessionEntries('bot-legacy', [
        { id: 'b3', parentId: 'b2', timestamp: new Date().toISOString(), kind: 'user', harnessMode: 'pi-sovereign', content: 'Another private bot turn', memoryWorkspace: root },
      ]);
      expect(await store.dreams.run(root, summarize)).toBe('no_new_turns');
      store.dreams.change(root, store.dreams.view(root).revision, { automatic: true });
      store.dreams.schedule(root, summarize);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(summarize).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('purgeSession aborts in-flight runs, clears timers, and scrubs contaminated workspace-summaries.json', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-dream-purge-'));
    const root = join(dataDir, 'work');
    const cleanRoot = join(dataDir, 'clean');
    const summariesPath = join(dataDir, 'workspace-summaries.json');
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    const cleanKey = process.platform === 'win32' ? cleanRoot.toLowerCase() : cleanRoot;
    writeFileSync(summariesPath, JSON.stringify({
      [key]: {
        automatic: true,
        recall: true,
        text: 'Leaked bot secret',
        topics: [{ fact: 'Secret fact', keys: ['secret'], since: Date.now() }],
        updatedAt: '2026-01-01T00:00:00.000Z',
        sources: ['bot-contaminated'],
        revision: 3,
      },
      [cleanKey]: {
        automatic: false,
        recall: true,
        text: 'Unrelated workspace summary',
        topics: [],
        updatedAt: '2026-01-01T00:00:00.000Z',
        sources: ['other-plain'],
        revision: 1,
      },
    }));
    const store = new ProductStore({ dataDir, workspaceRoot: root });
    try {
      store.createSession({ sessionId: 'bot-contaminated', workspacePath: root, agentId: 'osmat' });
      store.appendSessionEntries('bot-contaminated', [{
        id: 'bc1', parentId: null, timestamp: '2026-01-02T00:00:00.000Z',
        kind: 'user', harnessMode: 'pi-sovereign', content: 'Old legacy bot message', memoryWorkspace: root,
      }]);

      let release!: (value: string) => void;
      const pending = store.dreams.run(root, () => new Promise<string>(resolve => { release = resolve; }));
      expect(store.dreams.purgeSession('unknown-session')).toBe(false);
      expect(store.dreams.purgeSession('bot-contaminated')).toBe(true);
      release('{"summary":"Should be discarded"}');
      expect(await pending).toBe('conflict');

      expect(store.dreams.view(root)).toMatchObject({ text: '', topics: [], sources: [], automatic: true, revision: 4 });
      expect(store.dreams.context(root, 'secret')).toBe('');
      expect(store.dreams.view(cleanRoot).text).toBe('Unrelated workspace summary');

      // Reload from disk to confirm atomic persistence and verify legacy turns do not re-harvest.
      await store.flush();
      store.close();
      const reloaded = new ProductStore({ dataDir, workspaceRoot: root });
      try {
        expect(reloaded.dreams.view(root)).toMatchObject({ text: '', topics: [], sources: [], automatic: true, revision: 4 });
        expect(reloaded.dreams.view(cleanRoot).text).toBe('Unrelated workspace summary');
        const summarize = vi.fn(async () => '{"summary":"Should not reharvest"}');
        expect(await reloaded.dreams.run(root, summarize)).toBe('no_new_turns');
        expect(summarize).not.toHaveBeenCalled();
      } finally {
        reloaded.close();
      }
    } finally {
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

import { afterEach, expect, it, vi } from 'vitest';
import { estimateTextTokens, type PersistentChatSession, type SessionTreeEntry, type SkillDocument } from '@osmat/protocol';
import { appendLiveEntry, getSessionActiveBranchEntries, mergeStreamingSessionHistory } from '../src/state/productSessionTree';
import { createBranchSwitcher } from '../src/state/useProductStoreAux';
import {
  fetchCheckpointDiffs, fetchProductBootstrap, fetchProductSession, loadSkillForEdit, patchProductSkill,
} from '../src/state/productApiClient';
import { computeContextUsageBreakdown } from '../src/components/ComposerContextRing';
import type { OsmatProductStore } from '../src/types/product';

afterEach(() => vi.unstubAllGlobals());

function entry(id: string, parentId: string | null, kind: SessionTreeEntry['kind'] = 'assistant'): SessionTreeEntry {
  return { id, parentId, kind, timestamp: '2026-12-21T00:00:00Z', harnessMode: 'pi-sovereign' };
}
function session(entries: SessionTreeEntry[], activeLeafId?: string | null) {
  return { sessionId: 's', entries, activeLeafId } as PersistentChatSession;
}
const tree = [entry('root', null, 'user'), entry('a', 'root'), entry('b', 'root')];
const branch = (s: PersistentChatSession) => getSessionActiveBranchEntries(s.entries, s.activeLeafId).map(e => e.id);

it('distinguishes an explicitly cleared branch from an unspecified latest leaf', () => {
  const cleared = session(tree, null);
  expect(branch(cleared)).toEqual([]);
  expect(branch(session(tree))).toEqual(['root', 'b']);
  expect(appendLiveEntry(cleared, entry('new', null)).entries.at(-1)?.parentId).toBeNull();
});

it('links a replay to the selected branch before or after hydration and keeps the tool call fallback', () => {
  const fresh = session(tree, 'a');
  const call = entry('call', null, 'tool_call');
  const result = entry('result', 'call', 'tool_result');
  const hydrated = appendLiveEntry(fresh, call);
  expect(branch(hydrated)).toEqual(['root', 'a', 'call']);
  const cold = appendLiveEntry(appendLiveEntry(session([]), call), result);
  expect(branch(mergeStreamingSessionHistory(fresh, cold, [call, result]))).toEqual(['root', 'a', 'call', 'result']);
  const orphan = { ...result, parentId: null, toolCallId: 'call' };
  const firstResult = appendLiveEntry(session([]), orphan);
  expect(firstResult.entries[0]?.parentId).toBe('call');
  const persistedCall = { ...call, id: 'persisted-call', parentId: 'a', toolCallId: 'call' };
  const loaded = session([...tree, persistedCall], persistedCall.id);
  expect(branch(appendLiveEntry(loaded, orphan))).toEqual(['root', 'a', 'persisted-call', 'result']);
  expect(branch(mergeStreamingSessionHistory(loaded, firstResult, [orphan]))).toEqual(['root', 'a', 'persisted-call', 'result']);
  expect(branch(mergeStreamingSessionHistory(hydrated, firstResult, [result]))).toEqual(['root', 'a', 'call', 'result']);
});

it('keeps newer server progress when another local branch or a replayed ancestor is present', () => {
  const live = entry('live', 'a');
  const fresh = session([...tree, live, entry('new', 'live')], 'new');
  const old = entry('local', 'b');
  expect(branch(mergeStreamingSessionHistory(fresh, session([...tree, live, old], 'local'), [live])))
    .toEqual(['root', 'a', 'live', 'new']);
  expect(branch(mergeStreamingSessionHistory(fresh, session([...tree, old], 'local'), [old])))
    .toEqual(['root', 'a', 'live', 'new']);
});

async function connect() {
  vi.stubGlobal('fetch', async () => Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} }));
  expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');
}

it('loads all branches and serializes rapid selections, keeping the last confirmed leaf after PATCH failure', async () => {
  await connect();
  let sessions = [session(tree, 'a')];
  const toast = vi.fn();
  const switchLeaf = createBranchSwitcher(change => {
    sessions = typeof change === 'function' ? change(sessions) : change;
  }, toast);
  const first = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ session: sessions[0] }))
    .mockReturnValueOnce(first.promise).mockResolvedValueOnce(Response.json({ session: session(tree, 'a') }))
    .mockResolvedValueOnce(Response.json({ ok: false }, { status: 500 }));
  vi.stubGlobal('fetch', fetch);
  expect((await fetchProductSession('s'))?.entries).toEqual(tree);
  expect(fetch.mock.calls[0]![0]).toMatch(/\/sessions\/s$/);
  const toB = switchLeaf('s', 'b');
  const toA = switchLeaf('s', 'a');
  expect(fetch).toHaveBeenCalledTimes(2);
  first.resolve(Response.json({ session: session(tree, 'b') }));
  await Promise.all([toB, toA]);
  expect(sessions[0]?.activeLeafId).toBe('a');
  await switchLeaf('s', 'b');
  expect(sessions[0]?.activeLeafId).toBe('a');
  expect(toast).toHaveBeenCalledOnce();
});

it('discards delayed skill A when switching to B, rejects missing bodies and reports failed saves', async () => {
  await connect();
  const a = { id: 'a', content: '' } as SkillDocument;
  const b = { ...a, id: 'b' };
  const late = Promise.withResolvers<Response>();
  const request = new AbortController();
  const current = new AbortController().signal;
  const fetch = vi.fn().mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(Response.json({ skills: [{ ...b, content: 'body B' }] }))
    .mockResolvedValueOnce(Response.json({ skills: [b] }))
    .mockResolvedValue(Response.json({ ok: false }, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  const pending = loadSkillForEdit(a, request.signal);
  request.abort();
  expect(await loadSkillForEdit(b, current)).toMatchObject({ id: 'b', content: 'body B' });
  late.resolve(Response.json({ skills: [{ ...a, content: 'body A' }] }));
  expect(await pending).toBeNull();
  expect(await loadSkillForEdit(b, current)).toBeNull();
  expect(await loadSkillForEdit(b, current)).toBeNull();
  expect(await patchProductSkill('b', { content: 'edited' })).toMatchObject({ ok: false });
});

it('keeps context estimates and fetches only the requested session’s diffs after a failure', async () => {
  await connect();
  const content = '步骤 step'.repeat(100);
  const usage = (skill: Partial<SkillDocument>) => computeContextUsageBreakdown({
    models: [], skills: [{ enabled: true, autoLoad: true, ...skill }],
  } as unknown as OsmatProductStore, '');
  expect(usage({ content: '', contentTokenEstimate: estimateTextTokens(content) })).toEqual(usage({ content }));
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ checkpoints: [
      { checkpointId: '1', sessionId: 'a b', diffPatch: '+ok' },
      { checkpointId: '2', sessionId: 'other', diffPatch: '+other' },
    ] }));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  expect(await fetchCheckpointDiffs('a b', signal)).toBeNull();
  expect(await fetchCheckpointDiffs('a b', signal)).toEqual(new Map([['1', '+ok']]));
  expect(fetch.mock.calls[1]![0]).toMatch(/checkpoints\?sessionId=a%20b$/);
});

/**
 * Regression tests for local runner /api/events 256-row journal cap pagination,
 * has_more inference, explicit has_more preservation, and snapshot_required resets.
 * Author: Tanner
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchSessionEventsSince } from '@xiaoran7/agenthub-remote-core';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import {
  LOCAL_RUNNER_EVENTS_MAX_LIMIT,
  translateLocalEventsResponse,
} from '../src/local-runner-protocol.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function makeJournalEvents(total: number, hubSessionId = 'hub_pag') {
  return Array.from({ length: total }, (_, idx) => {
    const cursor = idx + 1;
    const isLast = cursor === total;
    return {
      cursor,
      payload: {
        type: 'event',
        event: isLast
          ? { kind: 'turn/completed', hub_session_id: hubSessionId, turn_id: 'turn_pag' }
          : { kind: 'item/delta', hub_session_id: hubSessionId, delta: `d-${cursor}` },
      },
    };
  });
}

describe('translateLocalEventsResponse 256-cap boundary', () => {
  it('caps effectiveLimit to LOCAL_RUNNER_EVENTS_MAX_LIMIT when runner omits has_more', () => {
    expect(LOCAL_RUNNER_EVENTS_MAX_LIMIT).toBe(256);

    const fullPage = makeJournalEvents(256);
    const overLimit = translateLocalEventsResponse(
      { type: 'events', result: { status: 'events', cursor: 256, events: fullPage } },
      'runner_cap',
      0,
      1000,
      'hub_pag',
    );
    expect(overLimit.body.has_more).toBe(true);
    expect(overLimit.body.cursor).toBe(256);

    const partialPage = makeJournalEvents(255);
    const underCap = translateLocalEventsResponse(
      { type: 'events', result: { status: 'events', cursor: 255, events: partialPage } },
      'runner_cap',
      0,
      1000,
      'hub_pag',
    );
    expect(underCap.body.has_more).toBe(false);

    const explicitFalse = translateLocalEventsResponse(
      { type: 'events', result: { status: 'events', cursor: 256, has_more: false, events: fullPage } },
      'runner_cap',
      0,
      1000,
      'hub_pag',
    );
    expect(explicitFalse.body.has_more).toBe(false);

    const explicitTrue = translateLocalEventsResponse(
      { type: 'events', result: { status: 'events', cursor: 1, has_more: true, events: makeJournalEvents(1) } },
      'runner_cap',
      0,
      1000,
      'hub_pag',
    );
    expect(explicitTrue.body.has_more).toBe(true);

    const snapReq = translateLocalEventsResponse(
      { type: 'events', result: { status: 'snapshot_required', snapshot: { cursor: 340, sessions: [] } } },
      'runner_cap',
      50,
      1000,
      'hub_pag',
    );
    expect(snapReq.body).toMatchObject({
      ok: true,
      local_direct: true,
      truncated: true,
      snapshot_required: true,
      events: [],
      cursor: 340,
      server_cursor: 340,
      has_more: false,
    });

    // Entire 256-event page belongs to another session and omits result.cursor:
    // cursor & server_cursor still advance to 256 with has_more=true.
    const otherSessionOnly = translateLocalEventsResponse(
      { type: 'events', result: { status: 'events', events: makeJournalEvents(256, 'hub_other') } },
      'runner_cap',
      0,
      1000,
      'hub_target',
    );
    expect(otherSessionOnly.body).toMatchObject({
      ok: true,
      local_direct: true,
      events: [],
      cursor: 256,
      server_cursor: 256,
      has_more: true,
    });
  });
});

describe('LocalOsmatRunnerDirectClient.fetchLocalEventsFallback pagination', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  });

  async function startMockRunner(
    handler: (url: URL) => { status: number; body: Record<string, unknown> },
  ): Promise<{ client: LocalOsmatRunnerDirectClient; runnerId: string }> {
    const runnerId = 'runner_events_cap';
    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/events') {
        const out = handler(url);
        res.writeHead(out.status, JSON_HEADERS);
        res.end(JSON.stringify(out.body));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    servers.push(mockRunner);
    await new Promise<void>((done) => mockRunner.listen(0, '127.0.0.1', () => done()));
    const port = (mockRunner.address() as AddressInfo).port;
    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port, deviceId: runnerId, hostGeneration: 'gen-1' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });
    return { client, runnerId };
  }

  it('paginates a 340-event backlog with limit=1000 across two pages to turn/completed', async () => {
    const journal = makeJournalEvents(340);
    const seenRequests: Array<{ after: number; limit: number }> = [];

    const { client, runnerId } = await startMockRunner((url) => {
      const after = Number(url.searchParams.get('after') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '200');
      seenRequests.push({ after, limit });
      const effectiveCap = Math.max(1, Math.min(256, limit));
      const slice = journal.filter((ev) => ev.cursor > after).slice(0, effectiveCap);
      const cursor = slice.length > 0 ? slice[slice.length - 1]!.cursor : after;
      return {
        status: 200,
        body: { type: 'events', result: { status: 'events', cursor, events: slice } },
      };
    });

    const page1 = await client.fetchLocalEventsFallback(runnerId, 0, 1000, 'hub_pag');
    expect(page1.status).toBe(200);
    expect((page1.body.events as unknown[]).length).toBe(256);
    expect(page1.body.cursor).toBe(256);
    expect(page1.body.has_more).toBe(true);

    const page2 = await client.fetchLocalEventsFallback(runnerId, 256, 1000, 'hub_pag');
    expect(page2.status).toBe(200);
    expect((page2.body.events as unknown[]).length).toBe(84);
    expect(page2.body.cursor).toBe(340);
    expect(page2.body.has_more).toBe(false);

    expect(seenRequests).toEqual([
      { after: 0, limit: 256 },
      { after: 256, limit: 256 },
    ]);

    seenRequests.length = 0;
    let accumulated: Array<{ cursor: number; payload: Record<string, unknown> }> = [];
    const syncRes = await fetchSessionEventsSince({
      startCursor: 0,
      pageLimit: 1000,
      getAccumulated: () => accumulated as never,
      setAccumulated: (next) => { accumulated = next as never; },
      requestPage: async (pageAfter) => {
        const res = await client.fetchLocalEventsFallback(runnerId, pageAfter, 1000, 'hub_pag');
        return {
          events: (res.body.events as Array<{ cursor: number; payload: Record<string, unknown> }>) ?? [],
          truncated: res.body.truncated === true,
          has_more: res.body.has_more === true,
        } as never;
      },
    });

    expect(syncRes.nextHttpCursor).toBe(340);
    expect(accumulated).toHaveLength(340);
    expect((accumulated[339]?.payload?.event as Record<string, unknown>)?.kind).toBe('turn/completed');
    expect(seenRequests).toEqual([
      { after: 0, limit: 256 },
      { after: 256, limit: 256 },
    ]);
  });

  it('terminates cleanly on an exact 256-event backlog without infinite polling', async () => {
    const journal = makeJournalEvents(256);
    const seenAfter: number[] = [];

    const { client, runnerId } = await startMockRunner((url) => {
      const after = Number(url.searchParams.get('after') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '200');
      seenAfter.push(after);
      const effectiveCap = Math.max(1, Math.min(256, limit));
      const slice = journal.filter((ev) => ev.cursor > after).slice(0, effectiveCap);
      const cursor = slice.length > 0 ? slice[slice.length - 1]!.cursor : after;
      return {
        status: 200,
        body: { type: 'events', result: { status: 'events', cursor, events: slice } },
      };
    });

    let accumulated: Array<{ cursor: number; payload: Record<string, unknown> }> = [];
    const syncRes = await fetchSessionEventsSince({
      startCursor: 0,
      pageLimit: 1000,
      getAccumulated: () => accumulated as never,
      setAccumulated: (next) => { accumulated = next as never; },
      requestPage: async (pageAfter) => {
        const res = await client.fetchLocalEventsFallback(runnerId, pageAfter, 1000, 'hub_pag');
        return {
          events: (res.body.events as Array<{ cursor: number; payload: Record<string, unknown> }>) ?? [],
          truncated: res.body.truncated === true,
          has_more: res.body.has_more === true,
        } as never;
      },
    });

    expect(syncRes.nextHttpCursor).toBe(256);
    expect(accumulated).toHaveLength(256);
    expect(seenAfter).toEqual([0, 256]);
  });

  it('honors explicit has_more=false on a full 256-event page and recovers from snapshot_required', async () => {
    const journal = makeJournalEvents(300);
    const seenAfter: number[] = [];

    const { client, runnerId } = await startMockRunner((url) => {
      const after = Number(url.searchParams.get('after') ?? '0');
      seenAfter.push(after);
      if (after === 999) {
        return {
          status: 200,
          body: { type: 'events', result: { status: 'snapshot_required', snapshot: { cursor: 300, sessions: [] } } },
        };
      }
      if (after === 500) {
        const slice = journal.slice(0, 256);
        return {
          status: 200,
          body: { type: 'events', result: { status: 'events', cursor: 256, has_more: false, events: slice } },
        };
      }
      const slice = journal.filter((ev) => ev.cursor > after).slice(0, 256);
      const cursor = slice.length > 0 ? slice[slice.length - 1]!.cursor : after;
      return {
        status: 200,
        body: { type: 'events', result: { status: 'events', cursor, events: slice } },
      };
    });

    const explicitFalseRes = await client.fetchLocalEventsFallback(runnerId, 500, 1000, 'hub_pag');
    expect((explicitFalseRes.body.events as unknown[]).length).toBe(256);
    expect(explicitFalseRes.body.has_more).toBe(false);

    seenAfter.length = 0;
    let accumulated: Array<{ cursor: number; payload: Record<string, unknown> }> = [];
    const resetRes = await fetchSessionEventsSince({
      startCursor: 999,
      pageLimit: 1000,
      getAccumulated: () => accumulated as never,
      setAccumulated: (next) => { accumulated = next as never; },
      requestPage: async (pageAfter) => {
        const res = await client.fetchLocalEventsFallback(runnerId, pageAfter, 1000, 'hub_pag');
        return {
          events: (res.body.events as Array<{ cursor: number; payload: Record<string, unknown> }>) ?? [],
          truncated: res.body.truncated === true,
          has_more: res.body.has_more === true,
        } as never;
      },
    });

    expect(resetRes.truncatedReset).toBe(true);
    expect(resetRes.nextHttpCursor).toBe(300);
    expect(accumulated).toHaveLength(300);
    expect((accumulated[299]?.payload?.event as Record<string, unknown>)?.kind).toBe('turn/completed');
    expect(seenAfter).toEqual([999, 0, 256]);
  });

  it('advances cursor across full pages of other-session events and caps empty skips at 8 raw pages', async () => {
    const seenAfter: number[] = [];
    let matchAtCursor = 520;
    let omitTopLevelCursor = true;
    let snapshotAfterCursor: number | null = null;

    const { client, runnerId } = await startMockRunner((url) => {
      const after = Number(url.searchParams.get('after') ?? '0');
      const limit = Math.max(1, Math.min(256, Number(url.searchParams.get('limit') ?? '256')));
      seenAfter.push(after);
      if (snapshotAfterCursor !== null && after >= snapshotAfterCursor) {
        return {
          status: 200,
          body: { type: 'events', result: { status: 'snapshot_required', snapshot: { cursor: 600, sessions: [] } } },
        };
      }
      const total = matchAtCursor > 0 ? matchAtCursor : 2560;
      const end = Math.min(total, after + limit);
      const events = [];
      for (let c = after + 1; c <= end; c += 1) {
        const isTarget = matchAtCursor > 0 && c >= 513;
        const isLast = isTarget && c === matchAtCursor;
        events.push({
          cursor: c,
          payload: {
            type: 'event',
            event: isLast
              ? { kind: 'turn/completed', hub_session_id: 'hub_target', turn_id: 't_cross' }
              : { kind: 'item/delta', hub_session_id: isTarget ? 'hub_target' : 'hub_other', delta: `d-${c}` },
          },
        });
      }
      const result: Record<string, unknown> = { status: 'events', events };
      if (!omitTopLevelCursor) result.cursor = end;
      return { status: 200, body: { type: 'events', result } };
    });

    // 1) Skips 2 full 256-event pages of hub_other (even with result.cursor omitted) and delivers 513..520
    let accumulated: Array<{ cursor: number; payload: Record<string, unknown> }> = [];
    const syncRes = await fetchSessionEventsSince({
      startCursor: 0,
      pageLimit: 1000,
      getAccumulated: () => accumulated as never,
      setAccumulated: (next) => { accumulated = next as never; },
      requestPage: async (pageAfter) => {
        const res = await client.fetchLocalEventsFallback(runnerId, pageAfter, 1000, 'hub_target');
        // Mirror agenthubRemoteClient history_cursor_stalled invariant
        const evs = (res.body.events as Array<{ cursor: number; payload: Record<string, unknown> }>) ?? [];
        if (res.body.truncated !== true && res.body.has_more === true && !evs.some((e) => e.cursor > pageAfter)) {
          throw new Error('history_cursor_stalled');
        }
        return { events: evs, truncated: res.body.truncated === true, has_more: res.body.has_more === true } as never;
      },
    });
    expect(seenAfter).toEqual([0, 256, 512]);
    expect(syncRes.nextHttpCursor).toBe(520);
    expect(accumulated.map((e) => e.cursor)).toEqual([513, 514, 515, 516, 517, 518, 519, 520]);
    expect((accumulated[7]?.payload?.event as Record<string, unknown>)?.kind).toBe('turn/completed');

    // 2) 10 consecutive full pages of hub_other -> stops at 8 raw pages (cursor=2048) and signals snapshot recovery
    matchAtCursor = 0;
    omitTopLevelCursor = false;
    seenAfter.length = 0;
    const capped = await client.fetchLocalEventsFallback(runnerId, 0, 1000, 'hub_target');
    expect(capped.status).toBe(200);
    expect(seenAfter).toEqual([0, 256, 512, 768, 1024, 1280, 1536, 1792]);
    expect(capped.body.events).toEqual([]);
    expect(capped.body.cursor).toBe(2048);
    expect(capped.body.server_cursor).toBe(2048);
    expect(capped.body.truncated).toBe(true);
    expect(capped.body.snapshot_required).toBe(true);
    expect(capped.body.has_more).toBe(false);

    // 3) snapshot_required encountered after skipping an empty other-session page still propagates cleanly
    seenAfter.length = 0;
    snapshotAfterCursor = 256;
    const snapAfterSkip = await client.fetchLocalEventsFallback(runnerId, 0, 1000, 'hub_target');
    expect(seenAfter).toEqual([0, 256]);
    expect(snapAfterSkip.body).toMatchObject({
      ok: true,
      truncated: true,
      snapshot_required: true,
      events: [],
      cursor: 600,
      server_cursor: 600,
      has_more: false,
    });
  });

  it('invalidates snapshot caches and signals snapshot_required on 8-page cap and non-advancing cursor, but not on normal empty pages', async () => {
    let snapshotCalls = 0;
    let mode: 'cap' | 'stalled' | 'normal_empty' = 'cap';
    const runnerId = 'runner_snap_invalidation';
    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/snapshot') {
        snapshotCalls += 1;
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'snapshot',
          result: { cursor: 2048, sessions: [{ hub_session_id: 'hub_target', agent: 'codex', execution_state: 'idle' }] },
        }));
        return;
      }
      if (url.pathname === '/api/events') {
        const after = Number(url.searchParams.get('after') ?? '0');
        if (mode === 'stalled') {
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({
            type: 'events',
            result: { status: 'events', cursor: after, has_more: true, events: [] },
          }));
          return;
        }
        if (mode === 'normal_empty') {
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify({
            type: 'events',
            result: { status: 'events', cursor: after + 10, has_more: false, events: [] },
          }));
          return;
        }
        const events = makeJournalEvents(256, 'hub_other').map((ev, idx) => ({ ...ev, cursor: after + idx + 1 }));
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({
          type: 'events',
          result: { status: 'events', cursor: after + 256, events },
        }));
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    servers.push(mockRunner);
    await new Promise<void>((done) => mockRunner.listen(0, '127.0.0.1', () => done()));
    const port = (mockRunner.address() as AddressInfo).port;
    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port, deviceId: runnerId, hostGeneration: 'gen-1' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    });

    // Warm light snapshot cache via enrichRemoteSessionsResponse
    await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [{ id: runnerId }], sessions: [] });
    expect(snapshotCalls).toBe(1);
    await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [{ id: runnerId }], sessions: [] });
    expect(snapshotCalls).toBe(1);

    // 1) Normal empty page with has_more=false does NOT invalidate snapshot cache or set snapshot_required
    mode = 'normal_empty';
    const normalEmpty = await client.fetchLocalEventsFallback(runnerId, 100, 1000, 'hub_target');
    expect(normalEmpty.body.truncated).toBeUndefined();
    expect(normalEmpty.body.snapshot_required).toBeUndefined();
    expect(normalEmpty.body.has_more).toBe(false);
    expect(normalEmpty.body.cursor).toBe(110);
    await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [{ id: runnerId }], sessions: [] });
    expect(snapshotCalls).toBe(1);

    // 2) 8-page empty cap sets truncated + snapshot_required and invalidates snapshot cache
    mode = 'cap';
    const capped = await client.fetchLocalEventsFallback(runnerId, 0, 1000, 'hub_target');
    expect(capped.body).toMatchObject({
      ok: true,
      local_direct: true,
      truncated: true,
      snapshot_required: true,
      events: [],
      cursor: 2048,
      server_cursor: 2048,
      has_more: false,
    });
    await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [{ id: runnerId }], sessions: [] });
    expect(snapshotCalls).toBe(2);

    // 3) Non-advancing cursor with has_more=true sets truncated + snapshot_required and invalidates snapshot cache
    mode = 'stalled';
    const stalled = await client.fetchLocalEventsFallback(runnerId, 120, 1000, 'hub_target');
    expect(stalled.body).toMatchObject({
      ok: true,
      local_direct: true,
      truncated: true,
      snapshot_required: true,
      events: [],
      cursor: 120,
      server_cursor: 120,
      has_more: false,
    });
    await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [{ id: runnerId }], sessions: [] });
    expect(snapshotCalls).toBe(3);
  });
});

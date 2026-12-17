import { formatOutputSpeed } from "../src/cache.js";
import assert from "node:assert/strict";
import test from "node:test";
import type * as ContractsInsights from "../../contracts/src/insights.js";
import type * as ContractsPlugins from "../../contracts/src/plugins.js";
import type * as ContractsRemote from "../../contracts/src/remote.js";
import {
  ACP_SCHEMA_VERSION,
  REMOTE_PROTOCOL_VERSION,
  buildCommandAttemptKey,
  conversationItems,
  createRafBatcher,
  foldWithCache,
  type ResumableFold,
  emptyRemoteUsageDigest,
  extractReadyRunnerIds,
  extractRunningBackgroundTasksFromItems,
  fetchSessionEventsSince,
  isWebAwaitingPromptDelivery,
  normalizeLatexDelimiters,
  followContentStream,
  openContentStream,
  parseDirectSseBatch,
  reviveContentStreams,
  resolveLiveActivityLabelFromItems,
  shouldShowLowerLiveShimmer,
  splitMarkdownBlocks,
  upsertSnapshotSessions,
  validateAcpJsonRpcResponse,
  validateAcpPluginManifest,
  validateAcpSessionUpdateNotification,
  type AgentPlugin,
  type RemoteBinding,
  type RemoteCommand,
  type RemoteEvent,
  type RemotePendingApproval,
  type RemotePendingQuestion,
  type RemoteReady,
  type RemoteUsageDigest,
  type RemoteUsageSummaryResponse,
} from "../src/index.js";

// Compile-time bidirectional structural parity check against @agent-pulse/contracts
type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : never;

const _parityChecks: [
  AssertEqual<RemoteBinding, ContractsRemote.RemoteBinding>,
  AssertEqual<RemoteCommand, ContractsRemote.RemoteCommand>,
  AssertEqual<RemotePendingApproval, ContractsRemote.RemotePendingApproval>,
  AssertEqual<RemotePendingQuestion, ContractsRemote.RemotePendingQuestion>,
  AssertEqual<RemoteReady, ContractsRemote.RemoteReady>,
  AssertEqual<RemoteUsageDigest, ContractsInsights.RemoteUsageDigest>,
  AssertEqual<
    RemoteUsageSummaryResponse,
    ContractsInsights.RemoteUsageSummaryResponse
  >,
  AssertEqual<AgentPlugin, ContractsPlugins.AgentPlugin>,
] = [true, true, true, true, true, true, true, true];

test("protocol parity and constants remain aligned with @agent-pulse/contracts", () => {
  assert.equal(REMOTE_PROTOCOL_VERSION, "v3");
  assert.equal(ACP_SCHEMA_VERSION, 1);
  assert.equal(_parityChecks.length, 8);
  assert.equal(emptyRemoteUsageDigest("7d").period, "7d");
});

test("golden fold preserves Codex/Claude background launches and closes on explicit background=false", () => {
  const events: RemoteEvent[] = [
    {
      cursor: 1,
      runner_id: "runner-1",
      payload: {
        type: "event",
        event: {
          kind: "item/completed",
          binding: {
            hub_session_id: "hub-1",
            provider_session_id: "prov-1",
            workspace_path: "/repo",
            host_generation: "gen-1",
            control_connected: true,
            execution_state: "running",
            current_turn_id: "turn-1",
          },
          raw: {
            params: {
              turnId: "turn-1",
              item: {
                id: "bg-1",
                type: "commandExecution",
                command: "npm run dev",
                status: "completed",
                aggregatedOutput: "Process running with session ID 42",
              },
            },
          },
        },
      },
    },
    {
      cursor: 2,
      runner_id: "runner-1",
      payload: {
        type: "event",
        event: {
          kind: "turn/completed",
          binding: {
            hub_session_id: "hub-1",
            provider_session_id: "prov-1",
            workspace_path: "/repo",
            host_generation: "gen-1",
            control_connected: true,
            execution_state: "idle",
            current_turn_id: null,
          },
          raw: { params: { turn: { id: "turn-1", status: "completed" } } },
        },
      },
    },
  ];

  const duringBg = conversationItems(events, [], "test:bg-open");
  const bgTool = duringBg.find((item) => item.id === "bg-1");
  assert.equal(bgTool?.status, "running");
  assert.equal(bgTool?.background, true);
  assert.equal(bgTool?.text, "工具执行中…");
  assert.equal(extractRunningBackgroundTasksFromItems(duringBg).length, 1);
  assert.equal(shouldShowLowerLiveShimmer(true), false);

  const closedEvents: RemoteEvent[] = [
    ...events,
    {
      cursor: 3,
      runner_id: "runner-1",
      payload: {
        type: "event",
        event: {
          kind: "item/completed",
          raw: {
            params: {
              item: {
                id: "bg-1",
                type: "commandExecution",
                command: "npm run dev",
                status: "completed",
                background: false,
                aggregatedOutput:
                  "Process running with session ID 42\nProcess exited with code 0",
              },
            },
          },
        },
      },
    },
  ];
  const afterClose = conversationItems(closedEvents, [], "test:bg-closed");
  const closedTool = afterClose.find((item) => item.id === "bg-1");
  assert.equal(closedTool?.status, "completed");
  assert.equal(closedTool?.background, false);
  assert.equal(closedTool?.text, "工具执行已完成");
  assert.equal(extractRunningBackgroundTasksFromItems(afterClose).length, 0);
  assert.equal(shouldShowLowerLiveShimmer(false), true);
});

test("live turn isolation gates optimistic delivery and isolates previous-turn tools", () => {
  assert.equal(
    isWebAwaitingPromptDelivery({
      executionState: "idle",
      hasOptimisticPrompts: true,
      hasInFlightPrompt: true,
      itemGroups: [],
    }),
    true,
  );
  assert.equal(
    isWebAwaitingPromptDelivery({
      executionState: "running",
      hasOptimisticPrompts: true,
      hasInFlightPrompt: true,
      itemGroups: [],
    }),
    false,
  );
  const items = [
    { id: "u1", kind: "user", text: "old prompt" },
    {
      id: "t1",
      kind: "tool",
      title: "run_command",
      command: "npm test",
      status: "completed" as const,
    },
  ];
  assert.equal(
    resolveLiveActivityLabelFromItems(items, null, { isolateEmptyTurn: true }),
    "Thinking",
  );
  assert.equal(resolveLiveActivityLabelFromItems(items, null), "Working");
});

test("LaTeX delimiter normalization and display-math block splitting preserve code spans and fences", () => {
  const md = [
    "Inline \\(E = mc^2\\) and code `\\(literal\\)`.",
    "",
    "```ts",
    "const s = '\\(not_math\\)';",
    "```",
    "",
    "\\[",
    "\\int_0^1 x^2 dx = \\frac{1}{3}",
    "\\]",
  ].join("\n");
  const normalized = normalizeLatexDelimiters(md);
  assert.match(normalized, /\$E = mc\^2\$/);
  assert.match(normalized, /`\\\(literal\\\)`/);
  assert.ok(normalized.includes("const s = '\\(not_math\\)';"));
  assert.match(normalized, /\$\$/);
  const blocks = splitMarkdownBlocks(normalized);
  assert.equal(blocks.length, 3);
});

test("openContentStream supports injected headers, custom streamPath, and fetchImpl", async () => {
  const seen: Array<{ url: string; token: string | null }> = [];
  const encoder = new TextEncoder();
  const receivedIds: string[] = [];
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });

  const handle = openContentStream({
    gatewayBase: "http://127.0.0.1:4391",
    streamPath: "/v3/remote/stream",
    event: "*",
    idleTimeoutMs: 0,
    headers: () => ({ "X-Osmat-Token": "tok-123" }),
    fetchImpl: async (input, init) => {
      const hdrs = new Headers(init?.headers);
      seen.push({ url: String(input), token: hdrs.get("X-Osmat-Token") });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('id: 7\nevent: ready\ndata: {"cursor":7}\n\n'),
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
    onChange(frames) {
      for (const f of frames) {
        if (f.id) receivedIds.push(f.id);
      }
      if (receivedIds.includes("7")) resolveDone();
    },
  });

  await done;
  handle.close();
  assert.equal(seen[0]?.url, "http://127.0.0.1:4391/v3/remote/stream");
  assert.equal(seen[0]?.token, "tok-123");
  assert.deepEqual(receivedIds, ["7"]);
});

test("createRafBatcher flushes via microtask without relying on rAF when hidden", async () => {
  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    hidden: true,
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    const batches: number[][] = [];
    const batcher = createRafBatcher<number>((items) => batches.push(items));
    batcher.push([1]);
    batcher.push([2]);
    await Promise.resolve();
    assert.deepEqual(batches, [[1, 2]]);
    batcher.cancel();
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  }
});

test("ACP contract validators verify manifests, JSON-RPC responses, and session updates", () => {
  assert.equal(
    validateAcpPluginManifest({
      schema_version: 1,
      id: "osmat",
      name: "Osmat Adaptive Agent",
      version: "2.5.5",
      runtime: {
        protocol: "acp",
        command: "node",
        args: ["dist/acp-server.js"],
      },
    }).ok,
    true,
  );
  assert.equal(
    validateAcpPluginManifest({ schema_version: 2, id: "BAD", name: "" }).ok,
    false,
  );
  assert.equal(
    validateAcpJsonRpcResponse({ jsonrpc: "2.0", id: 1, result: { ok: true } })
      .ok,
    true,
  );
  assert.equal(
    validateAcpSessionUpdateNotification({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "osmat_1", update: { sessionUpdate: "plan" } },
    }).ok,
    true,
  );
});

test("followContentStream isolates streamPath keys, broadcasts onConnected to all subscribers, and revives cleanly", async () => {
  const seenUrls: string[] = [];
  const encoder = new TextEncoder();
  const connA: boolean[] = [];
  const connB: boolean[] = [];
  let resolveA!: () => void;
  const gotA = new Promise<void>((r) => {
    resolveA = r;
  });

  const makeFetch = (): typeof fetch => async (input) => {
    seenUrls.push(String(input));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('id: 1\nevent: ready\ndata: {"cursor":1}\n\n'),
        );
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  const unsub1 = followContentStream({
    gatewayBase: "http://127.0.0.1:4999",
    streamPath: "/v3/remote/stream",
    event: "*",
    idleTimeoutMs: 0,
    fetchImpl: makeFetch(),
    onConnected: (c) => {
      connA.push(c);
      if (c) resolveA();
    },
    onChange() {},
  });
  await gotA;

  const unsub2 = followContentStream({
    gatewayBase: "http://127.0.0.1:4999",
    streamPath: "/v3/remote/stream",
    event: "*",
    idleTimeoutMs: 0,
    fetchImpl: makeFetch(),
    onConnected: (c) => connB.push(c),
    onChange() {},
  });
  assert.deepEqual(connA, [true]);
  assert.deepEqual(connB, [true]);
  assert.equal(reviveContentStreams({ force: true }), true);

  const unsubAlt = followContentStream({
    gatewayBase: "http://127.0.0.1:4999",
    streamPath: "/v3/remote/custom-stream",
    event: "*",
    idleTimeoutMs: 0,
    fetchImpl: makeFetch(),
    onChange() {},
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(seenUrls.some((u) => u.endsWith("/v3/remote/custom-stream")));

  unsub1();
  unsub2();
  unsubAlt();
});

test("extractReadyRunnerIds deduplicates ready runners and upsertSnapshotSessions hot-updates titles", () => {
  const readyIds = extractReadyRunnerIds([
    {
      event: "remote",
      data: JSON.stringify({ runner_id: "r1", payload: { type: "ready" } }),
    },
    {
      event: "remote",
      data: JSON.stringify({ runner_id: "r2", payload: { type: "event" } }),
    },
    {
      event: "remote",
      data: JSON.stringify({ runner_id: "r1", payload: { type: "ready" } }),
    },
    {
      event: "remote",
      data: JSON.stringify({ runner_id: "r3", payload: { type: "ready" } }),
    },
  ]);
  assert.deepEqual(readyIds, ["r1", "r3"]);

  const initial = {
    cursor: 1,
    runners: [],
    sessions: [
      {
        runner_id: "r1",
        online: true,
        binding: {
          hub_session_id: "hub-1",
          provider_session_id: "p-1",
          workspace_path: "ws-a",
          host_generation: "g1",
          control_connected: true,
          execution_state: "running",
          current_turn_id: "t1",
        } as RemoteBinding,
      },
    ],
  };
  const updated = upsertSnapshotSessions(initial, [
    {
      runnerId: "r1",
      binding: {
        ...initial.sessions[0]!.binding,
        title: "实时生成的标题",
      } as RemoteBinding,
    },
  ]);
  assert.notEqual(updated, initial);
  assert.equal(
    (updated.sessions[0]!.binding as { title?: string }).title,
    "实时生成的标题",
  );
});

test("buildCommandAttemptKey compacts connect.initial_prompt.attachments base64 payload", () => {
  const bigBase64A = "A".repeat(120_000);
  const bigBase64Same = "A".repeat(120_000);
  const bigBase64Different = "B".repeat(120_000);
  const keyA = buildCommandAttemptKey(
    "r1",
    "hub-1",
    {
      action: "connect",
      mode: "create",
      workspace_path: "/srv/repo",
      initial_prompt: {
        text: "Inspect attachment",
        attachments: [
          { name: "screen.png", media_type: "image/png", data: bigBase64A },
        ],
      },
    },
    "gen-1",
  );
  const keySame = buildCommandAttemptKey(
    "r1",
    "hub-1",
    {
      action: "connect",
      mode: "create",
      workspace_path: "/srv/repo",
      initial_prompt: {
        text: "Inspect attachment",
        attachments: [
          { name: "screen.png", media_type: "image/png", data: bigBase64Same },
        ],
      },
    },
    "gen-1",
  );
  const keyDiff = buildCommandAttemptKey(
    "r1",
    "hub-1",
    {
      action: "connect",
      mode: "create",
      workspace_path: "/srv/repo",
      initial_prompt: {
        text: "Inspect attachment",
        attachments: [
          {
            name: "screen.png",
            media_type: "image/png",
            data: bigBase64Different,
          },
        ],
      },
    },
    "gen-1",
  );
  assert.ok(keyA.length < 400);
  assert.ok(!keyA.includes(bigBase64A.slice(0, 32)));
  assert.equal(keyA, keySame);
  assert.notEqual(keyA, keyDiff);
});

test("foldWithCache retains concurrent session folds and evicts LRU above 16 keys without clearing", () => {
  const cache = new Map<string, ResumableFold<{ count: number }>>();
  let stepsExecuted = 0;
  const makeEvent = (cursor: number): RemoteEvent =>
    ({
      cursor,
      runner_id: "r1",
      payload: { type: "event" },
    }) as unknown as RemoteEvent;

  const ev1 = makeEvent(1);
  const ev2 = makeEvent(2);
  for (let i = 0; i < 16; i++) {
    const res = foldWithCache(
      cache,
      `sess-${i}`,
      [ev1],
      () => ({ count: 0 }),
      (state) => {
        stepsExecuted += 1;
        state.count += 1;
      },
    );
    assert.equal(res.count, 1);
  }
  assert.equal(cache.size, 16);
  assert.equal(stepsExecuted, 16);

  // Touch sess-0 incrementally so it moves to MRU and only runs delta step (ev2)
  const touched = foldWithCache(
    cache,
    "sess-0",
    [ev1, ev2],
    () => ({ count: 0 }),
    (state) => {
      stepsExecuted += 1;
      state.count += 1;
    },
  );
  assert.equal(touched.count, 2);
  assert.equal(stepsExecuted, 17);

  // Adding a 17th distinct key evicts sess-1 (LRU) instead of clearing all 16 entries
  foldWithCache(
    cache,
    "sess-16",
    [ev1],
    () => ({ count: 0 }),
    (state) => {
      stepsExecuted += 1;
      state.count += 1;
    },
  );
  assert.equal(cache.size, 16);
  assert.equal(cache.has("sess-1"), false);
  assert.equal(cache.has("sess-0"), true);
  assert.equal(cache.has("sess-15"), true);
});

test("createRafBatcher attaches visibilitychange listener lazily and detaches on drain or cancel", () => {
  const g = globalThis as {
    document?: unknown;
    requestAnimationFrame?: unknown;
    cancelAnimationFrame?: unknown;
  };
  const prevDoc = g.document;
  const prevRaf = g.requestAnimationFrame;
  const prevCaf = g.cancelAnimationFrame;
  const listeners = new Set<() => void>();
  let hidden = false;
  let scheduledCb: ((ts: number) => void) | undefined;
  let cancelledId: number | undefined;
  g.document = {
    get hidden() {
      return hidden;
    },
    addEventListener(type: string, cb: () => void) {
      if (type === "visibilitychange") listeners.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      if (type === "visibilitychange") listeners.delete(cb);
    },
  };
  g.requestAnimationFrame = (cb: (ts: number) => void) => {
    scheduledCb = cb;
    return 42;
  };
  g.cancelAnimationFrame = (id: number) => {
    cancelledId = id;
  };
  try {
    let flushed: number[] = [];
    const batcher = createRafBatcher<number>((items) => {
      flushed.push(...items);
    });
    assert.equal(listeners.size, 0);
    batcher.push([1]);
    assert.equal(listeners.size, 1);

    // Scheduled animation frame drains and detaches listener
    assert.ok(scheduledCb);
    scheduledCb(16);
    assert.deepEqual(flushed, [1]);
    assert.equal(listeners.size, 0);

    // Cancel also detaches listener cleanly
    flushed = [];
    batcher.push([2]);
    assert.equal(listeners.size, 1);
    batcher.cancel();
    assert.equal(cancelledId, 42);
    assert.equal(listeners.size, 0);
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
    if (prevRaf === undefined) delete g.requestAnimationFrame;
    else g.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete g.cancelAnimationFrame;
    else g.cancelAnimationFrame = prevCaf;
  }
});

test("parseDirectSseBatch reconciles history/snapshot_updated without advancing event cursor, and fetchSessionEventsSince follows has_more", async () => {
  const batch = parseDirectSseBatch(
    [
      {
        id: "50",
        event: "remote",
        data: JSON.stringify({
          cursor: 50,
          runner_id: "r1",
          payload: {
            type: "event",
            event: {
              hub_session_id: "hub-1",
              kind: "history/snapshot_updated",
            },
          },
        }),
      },
    ],
    "r1",
    "hub-1",
  );
  assert.equal(batch.relevant, true);
  assert.equal(batch.needsDetailReconcile, true);
  assert.equal(batch.events.length, 0);

  let accumulated: RemoteEvent[] = [];
  const cursors: number[] = [];
  const res = await fetchSessionEventsSince({
    requestPage: async (after) => {
      cursors.push(after);
      if (after === 0) {
        return {
          events: [
            {
              cursor: 10,
              runner_id: "r1",
              payload: {
                type: "event",
                event: { hub_session_id: "hub-1", kind: "history/snapshot" },
              } as RemoteEvent["payload"],
            },
          ],
          has_more: true,
        };
      }
      return {
        events: [
          {
            cursor: 11,
            runner_id: "r1",
            payload: {
              type: "event",
              event: { hub_session_id: "hub-1", kind: "item/completed" },
            } as RemoteEvent["payload"],
          },
        ],
        has_more: false,
      };
    },
    getAccumulated: () => accumulated,
    setAccumulated: (next) => {
      accumulated = next;
    },
    startCursor: 0,
    pageLimit: 256,
  });
  assert.deepEqual(cursors, [0, 10]);
  assert.equal(res.nextHttpCursor, 11);
  assert.equal(accumulated.length, 2);
});

test("formatOutputSpeed prefers measured decode speed and falls back to floor", () => {
  const measured = formatOutputSpeed({
    decode_out: 800,
    decode_ms: 4000,
    decode_n: 5,
    floor_out: 1000,
    floor_ms: 20000,
    floor_n: 2,
  });
  assert.equal(measured.measured, true);
  assert.equal(measured.label, "实测速度");
  assert.equal(measured.value, "200 tok/s");

  const floorOnly = formatOutputSpeed({
    floor_out: 1500,
    floor_ms: 30000,
    floor_n: 1,
  });
  assert.equal(floorOnly.measured, false);
  assert.equal(floorOnly.label, "吞吐下限");
  assert.equal(floorOnly.value, "≥50.0 tok/s");

  const empty = formatOutputSpeed({});
  assert.equal(empty.value, "--");
});

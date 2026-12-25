import assert from "node:assert/strict";
import test from "node:test";
import {
  extractCommandAttachmentImages,
  parseWireMessageImages,
} from "../src/message-images.js";

import {
  conversationItems,
  pendingOptimisticPrompts,
  pruneOptimisticPrompts,
  rebaseOptimisticPromptsAfterSeed,
  type OptimisticPrompt,
  type RemoteCommandRecord,
  type RemoteEvent,
} from "../src/fold.js";
import { parseDirectSseBatch } from "../src/remote-sse-sync.js";

test("image previews keep file order and stop at the byte budget", () => {
  const files = Array.from({ length: 24 }, (_, index) => ({
    name: `${index}.png`,
    media_type: "image/png",
    encoding: "base64" as const,
    data: "iVBORw0KGgo=",
  }));
  const images = extractCommandAttachmentImages(files);
  assert.deepEqual(images.nonImageLabels, []);
  assert.deepEqual(
    parseWireMessageImages(images.images)?.map((image) => image.name),
    files.map((file) => file.name),
  );
  const large = { ...files[0]!, data: "A".repeat(262_144) };
  assert.equal(parseWireMessageImages(Array(6).fill(large))?.length, 4);
  const original = { ...large, data: "A".repeat(6 * 1024 * 1024) };
  const local = extractCommandAttachmentImages([original, original]);
  assert.equal(local.images?.length, 1);
  assert.equal(local.nonImageLabels.length, 1);
});

test("optimistic prompt guard keeps unseeded prompts until detail.commands observes client_cmd_id or post-seed growth", () => {
  const now = 1_700_000_000_000;
  const prompt: OptimisticPrompt = {
    id: "cmd-fast-1",
    text: "帮我检查日志",
    createdAt: now,
    neededUserRows: 1,
    createdUnseeded: true,
  };
  const historicalUsers = [
    { kind: "user" },
    { kind: "assistant" },
    { kind: "user" },
    { kind: "user" },
  ];

  assert.equal(
    pendingOptimisticPrompts([prompt], historicalUsers, {
      seeded: false,
      commands: [],
    }).length,
    1,
  );
  assert.equal(
    pruneOptimisticPrompts([prompt], historicalUsers, now + 500, {
      seeded: false,
      commands: [],
    }).visible.length,
    1,
  );

  const matchingCmd: RemoteCommandRecord = {
    command: {
      client_cmd_id: "cmd-fast-1",
      hub_session_id: "hub-1",
      host_generation: "gen-1",
      command: { action: "send_prompt", text: "帮我检查日志" },
    },
    receipt: { status: "accepted", result: { turn: { id: "turn-1" } } },
  };
  // Accepted receipt BEFORE the transcript renders the user message must NOT drop the optimistic bubble
  assert.equal(
    pendingOptimisticPrompts([prompt], historicalUsers, {
      seeded: false,
      commands: [matchingCmd],
    }).length,
    1,
  );
  // Once rendered by appendUnansweredPrompts (`cmd-fast-1`) or item/completed (`user:turn-1`), it settles cleanly
  assert.equal(
    pendingOptimisticPrompts([prompt], historicalUsers, {
      seeded: false,
      commands: [matchingCmd],
      renderedItemIds: new Set(["user:turn-1"]),
    }).length,
    0,
  );
  // Rejected receipt clears the optimistic bubble immediately
  assert.equal(
    pendingOptimisticPrompts([prompt], historicalUsers, {
      seeded: false,
      commands: [
        { ...matchingCmd, receipt: { status: "rejected", code: "busy" } },
      ],
    }).length,
    0,
  );

  const rebased = rebaseOptimisticPromptsAfterSeed([prompt], 3);
  assert.equal(rebased[0]?.neededUserRows, 4);
  assert.equal(rebased[0]?.createdUnseeded, false);
  assert.equal(
    pendingOptimisticPrompts(rebased, historicalUsers, {
      seeded: true,
      commands: [],
    }).length,
    1,
  );
  assert.equal(
    pendingOptimisticPrompts(rebased, [...historicalUsers, { kind: "user" }], {
      seeded: true,
      commands: [],
    }).length,
    0,
  );
});

test("mode: create session without history/snapshot (historyIndex === -1) hits incremental transcript fold cache", () => {
  const ev1: RemoteEvent = {
    cursor: 1,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "item/started",
        raw: {
          params: {
            turnId: "turn-1",
            item: { id: "u-1", type: "userMessage", text: "你好" },
          },
        },
      },
    },
  };
  const ev2: RemoteEvent = {
    cursor: 2,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "item/agentMessage/delta",
        raw: {
          params: {
            turnId: "turn-1",
            itemId: "a-1",
            delta: "第一段",
          },
        },
      },
    },
  };
  const ev3: RemoteEvent = {
    cursor: 3,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "item/agentMessage/delta",
        raw: {
          params: {
            turnId: "turn-1",
            itemId: "a-1",
            delta: "第二段",
          },
        },
      },
    },
  };

  const scope = "r1/hub-create-incremental/";
  const firstPass = conversationItems([ev1, ev2], [], scope, "turn-1");
  assert.equal(firstPass.length, 2);
  assert.equal(firstPass[1]?.text, "第一段");

  const secondPass = conversationItems([ev1, ev2, ev3], [], scope, "turn-1");
  assert.equal(secondPass.length, 2);
  assert.equal(secondPass[0], firstPass[0]);
  assert.equal(secondPass[1]?.text, "第一段第二段");
});

test("conversationItems renders awaiting user prompt from atomic connect.initial_prompt command", () => {
  const cmd: RemoteCommandRecord = {
    command: {
      client_cmd_id: "cmd-atomic-fold-1",
      hub_session_id: "hub-atomic-1",
      host_generation: "gen-1",
      command: {
        action: "connect",
        mode: "create",
        workspace_path: "ws-demo-" + "a".repeat(16),
        agent_type: "antigravity",
        initial_prompt: { text: "atomic first prompt" },
      },
    },
    receipt: null,
  };
  const items = conversationItems([], [cmd]);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.id, "cmd-atomic-fold-1");
  assert.equal(items[0]?.kind, "user");
  assert.equal(items[0]?.text, "atomic first prompt");
});

test("turn/started synthesizes user prompt from connect.initial_prompt without duplicating pre-folded userMessage", () => {
  const connectCmd: RemoteCommandRecord = {
    command: {
      client_cmd_id: "cmd-A-init",
      hub_session_id: "hub-A",
      host_generation: "gen-1",
      command: {
        action: "connect",
        mode: "create",
        workspace_path: "ws-demo-" + "a".repeat(16),
        initial_prompt: { text: "初始提示词" },
      },
    },
    receipt: { status: "accepted", result: { turn: { id: "turn-A1" } } },
  };
  const turnStarted: RemoteEvent = {
    cursor: 3,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "turn/started",
        raw: { params: { turn: { id: "turn-A1" } } },
      },
    },
  };
  const agentDone: RemoteEvent = {
    cursor: 4,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "item/completed",
        raw: {
          params: {
            turnId: "turn-A1",
            item: { id: "msg-A1", type: "agentMessage", text: "收到" },
          },
        },
      },
    },
  };

  const rendered = conversationItems(
    [turnStarted, agentDone],
    [connectCmd],
    "replay-",
    "turn-A1",
  );
  const users = rendered.filter((item) => item.kind === "user");
  assert.equal(users.length, 1);
  assert.equal(users[0]?.id, "cmd-A-init");
  assert.equal(users[0]?.text, "初始提示词");

  const preFoldedUser: RemoteEvent = {
    cursor: 2,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "item/completed",
        raw: {
          params: {
            turnId: "turn-A1",
            item: {
              id: "user:turn-A1",
              type: "userMessage",
              text: "初始提示词",
            },
          },
        },
      },
    },
  };
  const deduped = conversationItems(
    [preFoldedUser, turnStarted, agentDone],
    [connectCmd],
    "replay-dedup-",
    "turn-A1",
  );
  assert.equal(deduped.filter((item) => item.kind === "user").length, 1);
});

test("history/snapshot indexes canonical IDs in fold.byId so overlapping deltas and tool completions update in place", () => {
  const snapshot: RemoteEvent = {
    cursor: 11,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "history/snapshot",
        raw: {
          params: {
            items: [
              {
                id: "user-A1",
                role: "user",
                kind: "message",
                text: "检查状态",
              },
              {
                id: "msg-A1",
                role: "assistant",
                kind: "message",
                text: "正在处理 ",
              },
              {
                id: "tool-A1",
                role: "assistant",
                kind: "tool",
                label: "命令执行",
                text: "ls -la",
                status: "running",
              },
              { role: "assistant", kind: "message", text: "无 ID 历史条目" },
            ],
          },
        },
      },
    },
  };
  const assistantDelta: RemoteEvent = {
    cursor: 12,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "item/agentMessage/delta",
        raw: {
          params: {
            turnId: "turn-A1",
            itemId: "msg-A1",
            delta: "已完成。",
          },
        },
      },
    },
  };
  const toolCompleted: RemoteEvent = {
    cursor: 13,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "item/completed",
        raw: {
          params: {
            turnId: "turn-A1",
            item: {
              id: "tool-A1",
              type: "commandExecution",
              command: "ls -la",
              aggregatedOutput: "README.md\n",
              status: "completed",
            },
          },
        },
      },
    },
  };
  const assistantCompleted: RemoteEvent = {
    cursor: 14,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "item/completed",
        raw: {
          params: {
            turnId: "turn-A1",
            item: {
              id: "msg-A1",
              type: "agentMessage",
              text: "正在处理 已完成。",
            },
          },
        },
      },
    },
  };

  const scope = "replay-";
  const mid = conversationItems(
    [snapshot, assistantDelta],
    [],
    scope,
    "turn-A1",
  );
  const midAssistant = mid.filter((item) => item.id === "msg-A1");
  assert.equal(midAssistant.length, 1);
  assert.equal(midAssistant[0]?.text, "正在处理 已完成。");

  const final = conversationItems(
    [snapshot, assistantDelta, toolCompleted, assistantCompleted],
    [],
    scope,
    null,
  );
  const finalAssistant = final.filter((item) => item.id === "msg-A1");
  assert.equal(finalAssistant.length, 1);
  assert.equal(finalAssistant[0]?.text, "正在处理 已完成。");

  const finalTools = final.filter((item) => item.kind === "tool");
  assert.equal(finalTools.length, 1);
  assert.equal(finalTools[0]?.id, "tool-A1");
  assert.equal(finalTools[0]?.status, "completed");
  assert.equal(finalTools[0]?.output, "README.md\n");

  // Snapshot entries without upstream IDs still keep scoped synthetic IDs.
  const synthetic = final.find((item) => item.text === "无 ID 历史条目");
  assert.equal(synthetic?.id, "replay-history-3");
});

test("conversationItems clears turnActive after turn/completed even with stale activeTurnId", () => {
  const started: RemoteEvent = {
    cursor: 1,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "turn/started",
        raw: { params: { turn: { id: "turn-1" } } },
      },
    },
  };
  const delta: RemoteEvent = {
    cursor: 2,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "item/agentMessage/delta",
        raw: {
          params: {
            turnId: "turn-1",
            itemId: "a-1",
            delta: "Done.\n<oai-mem",
          },
        },
      },
    },
  };
  const completed: RemoteEvent = {
    cursor: 3,
    runner_id: "r1",
    payload: {
      type: "event",
      event: {
        kind: "turn/completed",
        raw: { params: { turn: { id: "turn-1", status: "completed" } } },
      },
    },
  };

  const scope = "r1/hub-stale-active-turn/";
  // While turn is active, streaming hides partial `<oai-mem` citation prefix.
  const activePass = conversationItems([started, delta], [], scope, "turn-1");
  assert.equal(activePass[0]?.text, "Done.");

  // Once turn/completed arrives incrementally, stale activeTurnId="turn-1" must not keep turnActive=true.
  const completedPass = conversationItems(
    [started, delta, completed],
    [],
    scope,
    "turn-1",
  );
  assert.equal(completedPass[0]?.text, "Done.\n<oai-mem");

  // A genuinely new unseen activeTurnId="turn-2" still activates streaming mode.
  const nextTurnPass = conversationItems(
    [started, delta, completed],
    [],
    scope,
    "turn-2",
  );
  assert.equal(nextTurnPass[0]?.text, "Done.");
});

test("parseDirectSseBatch scopes session_detached reconcile by hub_session_id", () => {
  const eventBatch = parseDirectSseBatch(
    [
      {
        id: "23",
        event: "remote",
        data: JSON.stringify({
          cursor: 23,
          runner_id: "r1",
          payload: {
            type: "event",
            event: { hub_session_id: "hub-1", kind: "session_detached" },
          },
        }),
      },
    ],
    "r1",
    "hub-1",
  );
  assert.equal(eventBatch.relevant, true);
  assert.equal(eventBatch.needsDetailReconcile, true);
  assert.deepEqual(
    eventBatch.events.map((ev) => ev.cursor),
    [23],
  );

  // Matching top-level session_detached triggers detail reconcile without pushing to events.
  const matchedBatch = parseDirectSseBatch(
    [
      {
        id: "24",
        event: "remote",
        data: JSON.stringify({
          cursor: 24,
          runner_id: "r1",
          payload: { type: "session_detached", hub_session_id: "hub-1" },
        }),
      },
    ],
    "r1",
    "hub-1",
  );
  assert.equal(matchedBatch.relevant, true);
  assert.equal(matchedBatch.needsDetailReconcile, true);
  assert.deepEqual(matchedBatch.events, []);

  // Mismatched same-runner top-level session_detached is ignored.
  const mismatchedBatch = parseDirectSseBatch(
    [
      {
        id: "25",
        event: "remote",
        data: JSON.stringify({
          cursor: 25,
          runner_id: "r1",
          payload: { type: "session_detached", hub_session_id: "hub-2" },
        }),
      },
    ],
    "r1",
    "hub-1",
  );
  assert.equal(mismatchedBatch.relevant, false);
  assert.equal(mismatchedBatch.needsDetailReconcile, false);
  assert.deepEqual(mismatchedBatch.events, []);

  // Missing or empty hub_session_id on top-level session_detached is ignored.
  const missingIdBatch = parseDirectSseBatch(
    [
      {
        id: "26",
        event: "remote",
        data: JSON.stringify({
          cursor: 26,
          runner_id: "r1",
          payload: { type: "session_detached" },
        }),
      },
      {
        id: "27",
        event: "remote",
        data: JSON.stringify({
          cursor: 27,
          runner_id: "r1",
          payload: { type: "session_detached", hub_session_id: "" },
        }),
      },
    ],
    "r1",
    "hub-1",
  );
  assert.equal(missingIdBatch.relevant, false);
  assert.equal(missingIdBatch.needsDetailReconcile, false);
  assert.deepEqual(missingIdBatch.events, []);
});

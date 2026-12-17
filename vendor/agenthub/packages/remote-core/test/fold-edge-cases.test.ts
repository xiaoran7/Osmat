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

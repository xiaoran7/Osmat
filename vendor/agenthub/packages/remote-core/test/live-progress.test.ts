import assert from "node:assert/strict";
import test from "node:test";

import {
  extractLivePlanStepsFromGroups,
  extractRunningBackgroundTasksFromGroups,
  formatElapsedCompact,
  formatWebToolActionPhrase,
  isWebAwaitingPromptDelivery,
  resolveWebLiveActivityLabel,
  resolveWebLiveStatusText,
} from "../src/live-progress.js";

test("extractLivePlanStepsFromGroups extracts update_steps, preserves running background tasks, and picks Thinking/Working", () => {
  const groups = [
    {
      type: "single" as const,
      item: { id: "u1", kind: "user" as const, text: "build" },
    },
    {
      type: "activity_group" as const,
      entries: [
        {
          type: "tool" as const,
          item: {
            id: "t1",
            kind: "tool" as const,
            title: "update_steps",
            text: "done",
            command: JSON.stringify({
              steps: [
                { title: "Build APK", status: "done" },
                { title: "Verify phone", status: "in_progress" },
              ],
            }),
            status: "completed" as const,
          },
        },
        {
          type: "tool" as const,
          item: {
            id: "bg1",
            kind: "tool" as const,
            title: "run_command",
            text: "Tool is running as a background task with task id: conv/task-854",
            status: "running" as const,
            background: true,
          },
        },
      ],
    },
  ];
  const steps = extractLivePlanStepsFromGroups(groups, [], false);
  assert.deepEqual(steps, [
    { step: "Build APK", status: "completed" },
    { step: "Verify phone", status: "in_progress" },
  ]);
  const tasks = extractRunningBackgroundTasksFromGroups(groups);
  assert.deepEqual(
    tasks.map((t) => t.id),
    ["bg1"],
  );
  assert.equal(
    resolveWebLiveStatusText({
      retryingText: null,
      hasRunningTool: false,
      hasActivitySinceUser: false,
    }),
    "Thinking",
  );
  assert.equal(
    resolveWebLiveStatusText({
      retryingText: null,
      hasRunningTool: true,
      hasActivitySinceUser: false,
    }),
    "Working",
  );
});

test("formatWebToolActionPhrase and resolveWebLiveActivityLabel adapt Antigravity, Claude, and Codex", () => {
  assert.equal(
    formatWebToolActionPhrase({
      id: "c1",
      kind: "tool",
      title: "run_command",
      description: "Locate agenthub remote.db path",
      text: "",
      status: "running",
    }),
    "Running locate agenthub remote.db path",
  );
  assert.equal(
    formatWebToolActionPhrase({
      id: "e1",
      kind: "tool",
      title: "文件修改 · inspect_db_session.py",
      text: "",
      status: "running",
    }),
    "Editing inspect_db_session.py",
  );
  assert.equal(
    resolveWebLiveActivityLabel(
      [
        {
          type: "single",
          item: { id: "u1", kind: "user", text: "check" },
        },
        {
          type: "activity_group",
          entries: [
            {
              type: "tool",
              item: {
                id: "e2",
                kind: "tool",
                title: "edit_file",
                command: JSON.stringify({ Path: "/tmp/inspect_db_session.py" }),
                text: "",
                status: "running",
              },
            },
          ],
        },
      ],
      null,
    ),
    "Editing inspect_db_session.py",
  );
  assert.equal(formatElapsedCompact(319), "5m 19s");
});

test("isWebAwaitingPromptDelivery treats trailing pending user item as awaiting delivery while idle", () => {
  assert.equal(
    isWebAwaitingPromptDelivery({
      executionState: "idle",
      hasOptimisticPrompts: false,
      hasInFlightPrompt: true,
      itemGroups: [
        {
          type: "single" as const,
          item: { id: "u1", kind: "user" as const, text: "hi" },
        },
        {
          type: "single" as const,
          item: { id: "a1", kind: "assistant" as const, text: "done" },
        },
        {
          type: "single" as const,
          item: { id: "pending:1", kind: "user" as const, text: "next" },
        },
      ],
    }),
    true,
  );
});

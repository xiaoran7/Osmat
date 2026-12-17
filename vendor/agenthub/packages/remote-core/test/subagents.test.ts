import assert from "node:assert/strict";
import test from "node:test";

import {
  buildSubagentIndex,
  isKnownSubagentSession,
  matchSubagentForToolCall,
  resolveSessionFamily,
  subagentPreviewSessionId,
} from "../src/subagents.js";
import type { RemoteRunner } from "../src/remote-types.js";

test("subagentPreviewSessionId derives canonical preview IDs across engines", () => {
  assert.equal(
    subagentPreviewSessionId(
      { id: "sub-1", provider_session_id: "antigravity_sub-1" },
      "antigravity_root",
      "antigravity",
    ),
    "antigravity_sub-1",
  );
  assert.equal(
    subagentPreviewSessionId(
      { id: "abc123" },
      "claude_parent-uuid",
      "claude_code",
    ),
    "claude_sub_parent-uuid__abc123",
  );
  assert.equal(
    subagentPreviewSessionId({ id: "019c-thread" }, "019c-parent", "codex"),
    "019c-thread",
  );
});

test("buildSubagentIndex resolves family from both parent and child sessions", () => {
  const runners: RemoteRunner[] = [
    {
      runner_id: "dev_1",
      online: true,
      revoked: false,
      hello: {
        host_generation: "g1",
        workspaces: ["ws-demo"],
        discovery: {
          candidates: [
            {
              provider_session_id: "antigravity_parent",
              workspace_path: "ws-demo",
              title: "Teleagent 体验",
              provider: "antigravity",
              subagents: [
                {
                  id: "child-done",
                  provider_session_id: "antigravity_child-done",
                  kind: "research",
                  description: "Inspect API",
                  execution_state: "idle",
                  last_activity_at_ms: 2000,
                },
                {
                  id: "child-live",
                  provider_session_id: "antigravity_child-live",
                  kind: "browser",
                  description: "Verify dashboard",
                  execution_state: "running",
                  last_activity_at_ms: 1000,
                },
              ],
            },
          ],
        },
      },
    },
  ];
  const index = buildSubagentIndex(runners);
  assert.equal(
    isKnownSubagentSession(index, "dev_1", "antigravity_child-live"),
    true,
  );
  assert.equal(
    isKnownSubagentSession(index, "dev_1", "antigravity_parent"),
    false,
  );
  assert.equal(
    isKnownSubagentSession(index, "dev_1", "claude_sub_p1__a1"),
    true,
  );

  const fromParent = resolveSessionFamily(index, "dev_1", "antigravity_parent");
  assert.ok(fromParent);
  assert.equal(fromParent.isViewingSubagent, false);
  assert.equal(fromParent.runningCount, 1);
  // Running subagent sorted first
  assert.equal(
    fromParent.subagents[0]?.previewSessionId,
    "antigravity_child-live",
  );

  const fromChild = resolveSessionFamily(
    index,
    "dev_1",
    "antigravity_child-live",
  );
  assert.ok(fromChild);
  assert.equal(fromChild.isViewingSubagent, true);
  assert.equal(fromChild.parentProviderSessionId, "antigravity_parent");
  assert.equal(fromChild.activeSubagent?.kind, "browser");

  const matched = matchSubagentForToolCall(
    fromParent.subagents,
    "invoke_subagent returned conversationId child-done",
  );
  assert.equal(matched?.subagent.id, "child-done");
});

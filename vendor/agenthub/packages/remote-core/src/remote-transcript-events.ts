import {
  extractCommandAttachmentImages,
  matchesRecentCommandUserItem,
  parseWireMessageImages,
  stripRedundantDehydratedImageLabels,
} from "./message-images.js";
import type {
  ConversationItem,
  PlanStepEntry,
  PlanStepStatus,
  RemoteCommandRecord,
  RemoteEvent,
} from "./remote-types.js";

export function looksLikeBackgroundTaskOutput(raw?: string): boolean {
  if (!raw) return false;
  const lower = raw.toLowerCase();
  return (
    lower.includes("tool is running as a background task") ||
    lower.includes("command running in background") ||
    lower.includes("running in the background") ||
    lower.includes("async agent launched") ||
    (lower.includes("process running with session id ") &&
      !lower.includes("process exited with code "))
  );
}

export function normalizePlanStepStatus(raw?: unknown): PlanStepStatus {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "done" || s === "completed") return "completed";
  if (s === "in_progress" || s === "inprogress" || s === "running") {
    return "in_progress";
  }
  if (s === "failed" || s === "error") return "failed";
  if (s === "skipped") return "skipped";
  return "pending";
}

export interface ConversationFold {
  items: ConversationItem[];
  byId: Map<string, ConversationItem>;
  prompts: Map<string, RemoteCommandRecord>;
  renderedPromptCmdIds: Set<string>;
  promptedTurnIds: Set<string>;
  currentTurnId: string | null;
  lastCompletedTurnId: string | null | undefined;
  seenTurnIds: Set<string>;
  activeTurnId: string | null;
  runningToolsByTurn: Map<string, ConversationItem>;
  runningToolsByCmd: Map<string, ConversationItem>;
  events: RemoteEvent[];
  commandsKey: string;
  scope: string;
  historyIndex: number;
  history: Array<Record<string, unknown>> | undefined;
  historyItemCount: number;
  frozen: WeakSet<ConversationItem>;
  trailingPromptIds: string[];
  planSteps: PlanStepEntry[];
  /** Earliest item index touched since the last incremental render. */
  dirtyFrom?: number;
}

export function markFoldDirty(fold: ConversationFold, index: number): void {
  if (fold.dirtyFrom === undefined || index < fold.dirtyFrom) {
    fold.dirtyFrom = Math.max(0, index);
  }
}

export function mutableItem(
  fold: ConversationFold,
  target: ConversationItem,
): ConversationItem {
  // Fast tail check: 99%+ of streaming deltas update the last 1-2 items.
  const len = fold.items.length;
  let position = -1;
  if (len > 0 && fold.items[len - 1] === target) {
    position = len - 1;
  } else if (len > 1 && fold.items[len - 2] === target) {
    position = len - 2;
  } else {
    position = fold.items.lastIndexOf(target);
  }
  if (position >= 0) {
    markFoldDirty(fold, position);
  }
  if (!fold.frozen.has(target)) return target;
  const copy = { ...target };
  fold.frozen.delete(target);
  fold.byId.set(copy.id, copy);
  if (target.kind === "tool") {
    for (const [key, item] of fold.byId) {
      if (item === target) fold.byId.set(key, copy);
    }
    if (fold.runningToolsByTurn.size > 0) {
      for (const [key, item] of fold.runningToolsByTurn) {
        if (item === target) fold.runningToolsByTurn.set(key, copy);
      }
    }
    if (fold.runningToolsByCmd.size > 0) {
      for (const [key, item] of fold.runningToolsByCmd) {
        if (item === target) fold.runningToolsByCmd.set(key, copy);
      }
    }
  }
  if (position >= 0) fold.items[position] = copy;
  return copy;
}

export function extractEventTurnId(
  params: Record<string, unknown>,
): string | undefined {
  const turnObj = params.turn as { id?: unknown } | undefined;
  if (typeof turnObj?.id === "string" && turnObj.id.length > 0) {
    return turnObj.id;
  }
  if (typeof params.turnId === "string" && params.turnId.length > 0) {
    return params.turnId;
  }
  if (typeof params.turn_id === "string" && params.turn_id.length > 0) {
    return params.turn_id;
  }
  return undefined;
}

interface LiveEventItem {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  aggregatedOutput?: string;
  output?: string;
  name?: string;
  tool?: string;
  toolName?: string;
  server?: string;
  status?: string;
  description?: string;
  background?: boolean;
  path?: string;
  diff?: string;
  patch?: string;
  failureReason?: string;
  input?: { command?: string } | string;
  arguments?: string;
  content?: Array<{ type?: string; text?: string }>;
  images?: unknown;
  summary?: Array<{ text?: string }>;
  changes?: Array<{
    path?: string;
    diff?: string;
    patch?: string;
  }>;
}

function extractReasoningText(item: LiveEventItem | undefined): string {
  if (!item) return "";
  if (typeof item.text === "string" && item.text.trim()) {
    return item.text.trim();
  }
  const parts = Array.isArray(item.summary) ? item.summary : item.content;
  if (Array.isArray(parts) && parts.length > 0) {
    return parts
      .map((part) => (typeof part?.text === "string" ? part.text.trim() : ""))
      .filter((part) => part.length > 0)
      .join("\n");
  }
  return "";
}

function basenameOfPath(rawPath: string): string {
  const clean = rawPath.replace(/[\\/]+$/u, "");
  return clean.split(/[\\/]/u).pop() || rawPath;
}

function extractFileChangeDetails(item: LiveEventItem | undefined): {
  title: string;
  diff: string | undefined;
} {
  const directPath = typeof item?.path === "string" ? item.path.trim() : "";
  const firstChangePath =
    Array.isArray(item?.changes) && typeof item.changes[0]?.path === "string"
      ? item.changes[0].path.trim()
      : "";
  const primaryPath = directPath || firstChangePath;
  const title = primaryPath
    ? `文件修改 · ${basenameOfPath(primaryPath)}`
    : "文件修改";

  if (typeof item?.diff === "string" && item.diff.trim()) {
    return { title, diff: item.diff };
  }
  if (typeof item?.patch === "string" && item.patch.trim()) {
    return { title, diff: item.patch };
  }
  if (Array.isArray(item?.changes) && item.changes.length > 0) {
    const chunks: string[] = [];
    for (const change of item.changes) {
      const rawDiff =
        typeof change?.diff === "string" && change.diff.trim()
          ? change.diff
          : typeof change?.patch === "string" && change.patch.trim()
            ? change.patch
            : "";
      if (!rawDiff) continue;
      const changePath =
        typeof change?.path === "string" ? change.path.trim() : primaryPath;
      if (rawDiff.startsWith("--- ") || !changePath) {
        chunks.push(rawDiff);
      } else if (rawDiff.startsWith("@@")) {
        chunks.push(`--- a/${changePath}\n+++ b/${changePath}\n${rawDiff}`);
      } else {
        chunks.push(rawDiff);
      }
    }
    if (chunks.length > 0) return { title, diff: chunks.join("\n") };
  }
  if (typeof item?.input === "string" && item.input.trim()) {
    return { title, diff: item.input };
  }
  return { title, diff: undefined };
}

function closeOpenThinkingAndToolsOnTurnComplete(fold: ConversationFold): void {
  for (let idx = 0; idx < fold.items.length; idx++) {
    const current = fold.items[idx]!;
    if (
      current.kind === "assistant" &&
      current.text.includes("<thinking>") &&
      !current.text.includes("</thinking>")
    ) {
      mutableItem(fold, current).text = `${current.text}</thinking>`;
    } else if (current.kind === "tool" && current.status === "running") {
      if (
        current.background === true ||
        (current.background !== false &&
          looksLikeBackgroundTaskOutput(current.output ?? current.text))
      ) {
        continue;
      }
      const copy = mutableItem(fold, current);
      copy.status = "completed";
      copy.text = "工具执行已完成";
    }
  }
  fold.runningToolsByTurn.clear();
  fold.runningToolsByCmd.clear();
}

function parseBareCommandJson(
  raw: string,
): { command: string; description: string | undefined } | null {
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith('{"command":') ||
    !trimmed.endsWith("}") ||
    !trimmed.includes('"description":')
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      command?: unknown;
      description?: unknown;
    };
    if (parsed && typeof parsed.command === "string") {
      return {
        command: parsed.command,
        description:
          typeof parsed.description === "string"
            ? parsed.description
            : undefined,
      };
    }
  } catch {
    // ignore malformed json fragment
  }
  return null;
}

export function foldEventsInto(
  fold: ConversationFold,
  events: RemoteEvent[],
  start: number,
): void {
  const {
    items: result,
    byId: items,
    prompts,
    renderedPromptCmdIds,
    runningToolsByTurn,
    runningToolsByCmd,
  } = fold;
  const lookup = (id: string): ConversationItem | undefined => {
    const found = items.get(id);
    return found === undefined ? undefined : mutableItem(fold, found);
  };

  for (let eventIndex = start; eventIndex < events.length; eventIndex++) {
    const native = events[eventIndex]!.payload.event;
    if (!native) continue;
    const p = native.raw?.params ?? {};
    const evtTurnId = extractEventTurnId(p);
    if (evtTurnId) fold.seenTurnIds.add(evtTurnId);

    if (native.kind === "turn/started") {
      const turnId = evtTurnId;
      fold.currentTurnId = turnId ?? null;
      fold.lastCompletedTurnId = undefined;
      const command = prompts.get(turnId ?? "");
      const action = command?.command.command;
      const prompt =
        action?.action === "send_prompt"
          ? action
          : action?.action === "connect"
            ? action.initial_prompt
            : undefined;
      if (command && prompt) {
        const { images, nonImageLabels } = extractCommandAttachmentImages(
          prompt.attachments,
        );
        const attNames = nonImageLabels.join(" ");
        const fullText = [attNames, prompt.text]
          .filter((part) => part && part.trim().length > 0)
          .join("\n");
        if (
          (fullText || images) &&
          !(turnId && items.has(`user:${turnId}`)) &&
          !renderedPromptCmdIds.has(command.command.client_cmd_id)
        ) {
          renderedPromptCmdIds.add(command.command.client_cmd_id);
          if (turnId) fold.promptedTurnIds.add(turnId);
          result.push({
            id: command.command.client_cmd_id,
            kind: "user",
            text: fullText,
            ...(images ? { images } : {}),
          });
        }
      }
    } else if (native.kind === "turn/completed") {
      fold.currentTurnId = null;
      fold.lastCompletedTurnId = evtTurnId ?? null;
      closeOpenThinkingAndToolsOnTurnComplete(fold);
    } else if (native.kind === "turn/plan/updated") {
      const rawPlan = Array.isArray(p.plan)
        ? p.plan
        : Array.isArray(p.steps)
          ? p.steps
          : [];
      const nextSteps: PlanStepEntry[] = [];
      for (const entry of rawPlan) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const rawTitle =
          typeof rec.step === "string"
            ? rec.step
            : typeof rec.title === "string"
              ? rec.title
              : typeof rec.content === "string"
                ? rec.content
                : "";
        const title = rawTitle.trim();
        if (!title) continue;
        nextSteps.push({
          step: title,
          status: normalizePlanStepStatus(rec.status),
        });
      }
      if (nextSteps.length > 0) {
        fold.planSteps = nextSteps;
      }
    }

    const item = p.item as LiveEventItem | undefined;
    const itemId = typeof p.itemId === "string" ? p.itemId : item?.id;
    if (!itemId) continue;
    // Older Claude Runners reused these IDs for every turn. Projected deltas
    // can omit params.turnId, so use the event binding or the turn boundary.
    const turnId =
      evtTurnId ?? native.binding?.current_turn_id ?? fold.currentTurnId;
    const id =
      turnId &&
      (itemId === "claude_msg" ||
        itemId === "claude_thinking" ||
        itemId === "antigravity_msg" ||
        itemId === "antigravity_reason")
        ? `${itemId}:${turnId}`
        : itemId;

    if (
      (native.kind === "item/completed" || native.kind === "item/started") &&
      item?.type === "userMessage"
    ) {
      const userImages = parseWireMessageImages(item.images);
      const existingUser = lookup(id);
      if (existingUser) {
        if (userImages?.length && !existingUser.images?.length) {
          existingUser.images = userImages;
          existingUser.text = stripRedundantDehydratedImageLabels(
            existingUser.text,
            userImages,
          );
        }
        continue;
      }
      const userText =
        item.content
          ?.filter((c) => c.type === "text" && c.text)
          .map((c) => c.text)
          .join("\n") ??
        item.text ??
        "";
      const effectiveTurnId = evtTurnId ?? fold.currentTurnId ?? undefined;
      let lastUserIndex = -1;
      for (let i = result.length - 1; i >= 0; i--) {
        if (result[i]!.kind === "user") {
          lastUserIndex = i;
          break;
        }
      }
      const lastUser = lastUserIndex >= 0 ? result[lastUserIndex] : undefined;
      const hasAssistantAfterLastUser =
        lastUserIndex >= 0 &&
        result.slice(lastUserIndex + 1).some((e) => e.kind === "assistant");
      const matchesRecentCommandUser = Boolean(
        lastUser &&
        matchesRecentCommandUserItem(
          lastUser,
          userText,
          userImages,
          renderedPromptCmdIds,
          hasAssistantAfterLastUser,
        ),
      );
      const alreadyRenderedFromCommand =
        (effectiveTurnId !== undefined &&
          fold.promptedTurnIds.has(effectiveTurnId)) ||
        matchesRecentCommandUser;
      if (alreadyRenderedFromCommand) {
        if (
          lastUser &&
          !hasAssistantAfterLastUser &&
          userImages?.length &&
          !lastUser.images?.length
        ) {
          const copy = mutableItem(fold, lastUser);
          copy.images = userImages;
          copy.text = stripRedundantDehydratedImageLabels(
            copy.text,
            userImages,
          );
        }
      } else if (userText || userImages) {
        const target: ConversationItem = {
          id,
          kind: "user",
          text: userImages
            ? stripRedundantDehydratedImageLabels(userText, userImages)
            : userText,
          ...(userImages ? { images: userImages } : {}),
        };
        items.set(id, target);
        result.push(target);
      }
    } else if (
      native.kind === "item/reasoning/delta" ||
      native.kind === "item/reasoning/textDelta" ||
      native.kind === "item/reasoning/summaryTextDelta"
    ) {
      const deltaText =
        typeof p.delta === "string"
          ? p.delta
          : typeof p.text === "string"
            ? p.text
            : "";
      if (!deltaText) continue;
      const target = lookup(id);
      if (!target) {
        const created: ConversationItem = {
          id,
          kind: "assistant",
          text: `<thinking>${deltaText}`,
        };
        items.set(id, created);
        result.push(created);
      } else if (target.kind === "assistant") {
        if (target.text.endsWith("</thinking>")) {
          target.text = `${target.text.slice(0, -"</thinking>".length)}${deltaText}`;
        } else if (!target.text.includes("<thinking>")) {
          target.text = `<thinking>${deltaText}</thinking>\n\n${target.text}`;
        } else {
          target.text += deltaText;
        }
      }
    } else if (
      (native.kind === "item/started" || native.kind === "item/completed") &&
      (item?.type === "reasoning" || item?.type === "thinking")
    ) {
      const completed = native.kind === "item/completed";
      const failureReason =
        typeof item?.failureReason === "string"
          ? item.failureReason.trim()
          : "";
      const extracted = failureReason || extractReasoningText(item);
      const target = lookup(id);
      if (!target) {
        if (!extracted) continue;
        const created: ConversationItem = {
          id,
          kind: "assistant",
          text: failureReason
            ? failureReason
            : completed
              ? `<thinking>${extracted}</thinking>`
              : `<thinking>${extracted}`,
        };
        items.set(id, created);
        result.push(created);
      } else if (target.kind === "assistant") {
        const prevInner = target.text
          .replace(/^<thinking>/iu, "")
          .replace(/<\/thinking>$/iu, "");
        const body = extracted || prevInner;
        if (body) {
          target.text = failureReason
            ? failureReason
            : completed
              ? `<thinking>${body}</thinking>`
              : `<thinking>${body}`;
        }
      }
    } else if (native.kind === "item/agentMessage/delta") {
      let target = lookup(id);
      const deltaText = typeof p.delta === "string" ? p.delta : "";
      const bare = !target ? parseBareCommandJson(deltaText) : null;
      if (bare) {
        target = {
          id,
          kind: "tool",
          title: "命令执行",
          text: "工具执行中…",
          command: bare.command,
          description: bare.description,
          status: "running",
          turnId: typeof p.turnId === "string" ? p.turnId : undefined,
        };
        items.set(id, target);
        if (target.turnId) runningToolsByTurn.set(target.turnId, target);
        if (bare.command) runningToolsByCmd.set(bare.command, target);
        result.push(target);
        continue;
      }
      if (!target) {
        target = { id, kind: "assistant", text: "" };
        items.set(id, target);
        result.push(target);
      }
      target.text += deltaText;
    } else if (
      native.kind === "item/completed" &&
      item?.type === "agentMessage"
    ) {
      let target = lookup(id);
      const bare = parseBareCommandJson(item.text ?? "");
      if (bare) {
        if (!target) {
          target = {
            id,
            kind: "tool",
            title: "命令执行",
            text: "工具执行已完成",
            command: bare.command,
            description: bare.description,
            status: "completed",
            turnId: typeof p.turnId === "string" ? p.turnId : undefined,
          };
          items.set(id, target);
          result.push(target);
        } else {
          target.kind = "tool";
          target.title = "命令执行";
          target.command = bare.command;
          target.description = bare.description;
          target.status = "completed";
          if (target.turnId) runningToolsByTurn.delete(target.turnId);
          if (target.command) runningToolsByCmd.delete(target.command);
        }
        continue;
      }
      if (!target) {
        target = { id, kind: "assistant", text: "" };
        items.set(id, target);
        result.push(target);
      }
      target.text = item.text ?? target.text;
    } else if (
      native.kind === "item/commandExecution/outputDelta" ||
      native.kind === "item/fileChange/outputDelta"
    ) {
      const deltaOut = typeof p.delta === "string" ? p.delta : "";
      if (!deltaOut) continue;
      const isFile = native.kind === "item/fileChange/outputDelta";
      const target = lookup(id);
      if (!target) {
        const created: ConversationItem = {
          id,
          kind: "tool",
          title: isFile ? "文件修改" : "命令执行",
          text: "工具执行中…",
          output: deltaOut,
          status: "running",
          turnId: evtTurnId,
        };
        items.set(id, created);
        if (!isFile && evtTurnId) runningToolsByTurn.set(evtTurnId, created);
        result.push(created);
      } else if (target.kind === "tool") {
        target.output = (target.output ?? "") + deltaOut;
      }
    } else if (
      (native.kind === "item/completed" || native.kind === "item/started") &&
      item?.type === "commandExecution"
    ) {
      let target = lookup(id);
      const cmd =
        item.command ||
        (typeof item.input === "object" &&
        typeof item.input?.command === "string"
          ? item.input.command
          : "");
      const out = item.aggregatedOutput || item.output || "";
      const label =
        !cmd && typeof item.toolName === "string" && item.toolName.trim()
          ? item.toolName.trim()
          : "命令执行";

      if (!target) {
        const turnId = typeof p.turnId === "string" ? p.turnId : undefined;
        if (turnId && runningToolsByTurn.has(turnId)) {
          const candidate = runningToolsByTurn.get(turnId)!;
          if (!candidate.command || !cmd || candidate.command === cmd) {
            target = mutableItem(fold, candidate);
            items.set(id, target);
          }
        } else if (cmd && runningToolsByCmd.has(cmd)) {
          const candidate = runningToolsByCmd.get(cmd)!;
          if (!turnId || !candidate.turnId || candidate.turnId === turnId) {
            target = mutableItem(fold, candidate);
            items.set(id, target);
          }
        }
      }

      const explicitBgClosed = item.background === false;
      const isBg =
        !explicitBgClosed &&
        item.status !== "failed" &&
        (item.background === true || looksLikeBackgroundTaskOutput(out));
      const effectiveCompleted = native.kind === "item/completed" && !isBg;
      if (!target) {
        target = {
          id,
          kind: "tool",
          title: label,
          text: effectiveCompleted ? "工具执行已完成" : "工具执行中…",
          command: cmd || undefined,
          output: out || undefined,
          description:
            typeof item.description === "string" && item.description.trim()
              ? item.description.trim()
              : undefined,
          status:
            item.status === "failed"
              ? "failed"
              : isBg
                ? "running"
                : native.kind === "item/completed"
                  ? "completed"
                  : "running",
          background: isBg || undefined,
          turnId: typeof p.turnId === "string" ? p.turnId : undefined,
        };
        items.set(id, target);
        if (target.status === "running") {
          if (target.turnId) runningToolsByTurn.set(target.turnId, target);
          if (cmd) runningToolsByCmd.set(cmd, target);
        }
        result.push(target);
      } else {
        if (cmd) {
          target.command = cmd;
          target.title = "命令执行";
        }
        if (out) target.output = out;
        if (typeof item.description === "string" && item.description.trim()) {
          target.description = item.description.trim();
        }
        if (isBg) {
          target.status = "running";
          target.background = true;
        } else if (
          native.kind === "item/completed" ||
          item.status === "failed"
        ) {
          target.status = item.status === "failed" ? "failed" : "completed";
          target.background = false;
          target.text = "工具执行已完成";
          if (target.turnId) runningToolsByTurn.delete(target.turnId);
          if (target.command) runningToolsByCmd.delete(target.command);
          if (cmd) runningToolsByCmd.delete(cmd);
        }
      }
    } else if (
      (native.kind === "item/completed" || native.kind === "item/started") &&
      (item?.type === "fileChange" || item?.type === "fileChangeStart")
    ) {
      const details = extractFileChangeDetails(item);
      let target = lookup(id);
      if (!target) {
        target = {
          id,
          kind: "tool",
          text:
            native.kind === "item/completed" ? "工具执行已完成" : "工具执行中…",
          title: details.title,
        };
        items.set(id, target);
        result.push(target);
      } else {
        target.title = details.title;
        if (native.kind === "item/completed") target.text = "工具执行已完成";
      }
      target.command = details.diff ?? target.command;
      target.output = item?.output ?? target.output;
      target.status =
        item?.status === "failed"
          ? "failed"
          : native.kind === "item/completed"
            ? "completed"
            : "running";
    } else if (
      (native.kind === "item/completed" || native.kind === "item/started") &&
      ["toolCall", "functionCall", "mcpToolCall", "customToolCall"].includes(
        item?.type ?? "",
      )
    ) {
      const label =
        [item?.server, item?.tool ?? item?.name ?? item?.toolName]
          .filter((part) => typeof part === "string" && part.length > 0)
          .join(" · ") || "工具调用";
      const freshOut =
        typeof item?.output === "string" ? item.output : undefined;
      const isToolBg =
        item?.background !== false &&
        item?.status !== "failed" &&
        (item?.background === true || looksLikeBackgroundTaskOutput(freshOut));
      const effectiveCompleted = native.kind === "item/completed" && !isToolBg;
      let target = lookup(id);
      const statusText = effectiveCompleted ? "工具执行已完成" : "工具执行中…";
      if (!target) {
        target = { id, kind: "tool", text: statusText, title: label };
        items.set(id, target);
        result.push(target);
      } else if (effectiveCompleted || isToolBg) {
        target.text = statusText;
      }
      target.title = label;
      const rawInput =
        typeof item?.input === "string" && item.input
          ? item.input
          : typeof item?.arguments === "string" && item.arguments
            ? item.arguments
            : undefined;
      target.command = rawInput ?? target.command;
      target.output = item?.output ?? target.output;
      if (typeof item?.description === "string" && item.description.trim()) {
        target.description = item.description.trim();
      }
      target.status =
        item?.status === "failed"
          ? "failed"
          : isToolBg
            ? "running"
            : native.kind === "item/completed"
              ? "completed"
              : "running";
      if (isToolBg) {
        target.background = true;
      } else if (
        native.kind === "item/completed" ||
        item?.status === "failed"
      ) {
        target.background = false;
      }
    }
  }
}

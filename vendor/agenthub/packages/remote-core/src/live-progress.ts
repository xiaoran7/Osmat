/**
 * Headless live turn progress, tool action phrase formatting, plan checklist extraction,
 * running background-task extraction, turn-scope isolation & shimmer gating.
 * Single source of truth for AgentHub Web, Osmat, and compatible clients.
 * Author: Tanner
 */
import {
  looksLikeBackgroundTaskOutput,
  normalizePlanStepStatus,
} from "./remote-transcript-events.js";
import type {
  ConversationGroup,
  ConversationItem,
  PlanStepEntry,
} from "./remote-types.js";

export function formatElapsedCompact(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function isRedactedPlaceholder(raw?: string | null): boolean {
  if (!raw) return false;
  const t = raw.trim();
  return (
    t === "[local_path_redacted]" ||
    t === "（本机路径已隐藏）" ||
    t === "(本机路径已隐藏)" ||
    t.includes("[local_path_redacted]")
  );
}

function cleanPhraseArg(raw?: string | null): string {
  if (!raw) return "";
  const t = raw.trim();
  return isRedactedPlaceholder(t) ? "" : t;
}

function basenameOf(raw: string): string {
  const clean = raw
    .trim()
    .replace(/^['"]|['"]$/gu, "")
    .replace(/[\\/]+$/u, "");
  if (isRedactedPlaceholder(clean)) return "";
  const parts = clean.split(/[\\/]/u);
  const base = parts[parts.length - 1] || clean;
  return isRedactedPlaceholder(base) ? "" : base;
}

function softenLeadingWord(text: string): string {
  const t = text.trim();
  if (t.length >= 2 && /[A-Z]/u.test(t[0]!) && /[a-z]/u.test(t[1]!)) {
    return t[0]!.toLowerCase() + t.slice(1);
  }
  return t;
}

function compactPhrase(raw: string, maxChars = 52): string {
  const first =
    raw
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";
  const collapsed = first.replace(/\s+/gu, " ");
  return collapsed.length > maxChars
    ? `${collapsed.slice(0, maxChars - 1).trimEnd()}…`
    : collapsed;
}

function extractJsonStringArg(
  raw: string | undefined,
  keys: ReadonlyArray<string>,
): string | null {
  if (!raw) return null;
  const s = raw.indexOf("{");
  const e = raw.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  try {
    const obj = JSON.parse(raw.slice(s, e + 1)) as Record<string, unknown>;
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) {
        return v.trim().replace(/^"|"$/gu, "");
      }
    }
  } catch {
    return null;
  }
  return null;
}

function extractDiffFileName(raw?: string): string | null {
  if (!raw) return null;
  for (const line of raw.split(/\r?\n/u)) {
    const t = line.trim();
    if (t.startsWith("+++ b/")) return basenameOf(t.slice(6));
    if (t.startsWith("+++ ") && t !== "+++ /dev/null") {
      return basenameOf(t.slice(4));
    }
    if (t.startsWith("*** Update File: ")) return basenameOf(t.slice(17));
    if (t.startsWith("*** Add File: ")) return basenameOf(t.slice(14));
  }
  return null;
}

export function formatWebToolActionPhrase(
  item: ConversationItem,
): string | null {
  if (item.kind !== "tool") return null;
  const rawTitle = (item.title ?? "").trim();
  const colonIdx = rawTitle.indexOf(":");
  const headName = (
    colonIdx > 0 ? rawTitle.slice(0, colonIdx) : rawTitle
  ).trim();
  const inlineArg = cleanPhraseArg(
    colonIdx > 0 ? rawTitle.slice(colonIdx + 1) : "",
  );
  const toolKey = headName.toLowerCase();
  const desc = cleanPhraseArg(item.description) || null;
  const cmd = item.command?.trim() || undefined;

  if (toolKey === "update_focus") {
    const focus =
      desc ||
      inlineArg ||
      cleanPhraseArg(extractJsonStringArg(cmd ?? item.text, ["focus"]));
    return focus ? compactPhrase(focus) : null;
  }
  if (
    ["update_steps", "todowrite", "todo_write", "update_plan"].includes(
      toolKey,
    ) ||
    rawTitle.includes("更新执行步骤")
  ) {
    return "Updating steps";
  }
  if (
    [
      "edit_file",
      "write_file",
      "edit",
      "write",
      "multiedit",
      "notebookedit",
      "replace_file_content",
      "multi_replace_file_content",
      "apply_patch",
    ].includes(toolKey) ||
    rawTitle.startsWith("文件修改")
  ) {
    const dotIdx = rawTitle.indexOf("·");
    const fromTitle = cleanPhraseArg(
      dotIdx >= 0 ? rawTitle.slice(dotIdx + 1) : "",
    );
    const file =
      fromTitle ||
      extractDiffFileName(cmd) ||
      (() => {
        const p = extractJsonStringArg(cmd, [
          "Path",
          "TargetFile",
          "file_path",
          "path",
          "notebook_path",
        ]);
        return p ? basenameOf(p) : "";
      })() ||
      (inlineArg ? basenameOf(inlineArg) : "") ||
      (desc ? basenameOf(desc) : "");
    return file ? `Editing ${compactPhrase(file, 40)}` : "Editing files";
  }
  if (
    [
      "read_file",
      "view_file",
      "read",
      "view_file_outline",
      "view_code_item",
    ].includes(toolKey)
  ) {
    const p = extractJsonStringArg(cmd, [
      "Path",
      "AbsolutePath",
      "file_path",
      "path",
    ]);
    const file =
      (p ? basenameOf(p) : "") ||
      (inlineArg ? basenameOf(inlineArg) : "") ||
      (desc ? basenameOf(desc) : "");
    return file ? `Reading ${compactPhrase(file, 40)}` : "Reading files";
  }
  if (
    [
      "grep_search",
      "find_by_name",
      "grep",
      "glob",
      "list_dir",
      "search_web",
      "websearch",
      "search",
    ].includes(toolKey)
  ) {
    const q =
      desc ||
      cleanPhraseArg(
        extractJsonStringArg(cmd, [
          "query",
          "Query",
          "pattern",
          "Pattern",
          "SearchDirectory",
        ]),
      ) ||
      inlineArg;
    return q ? `Searching ${compactPhrase(q, 42)}` : "Searching";
  }
  if (["read_url_content", "webfetch", "fetch"].includes(toolKey)) {
    const url =
      desc ||
      cleanPhraseArg(extractJsonStringArg(cmd, ["url", "Url"])) ||
      inlineArg;
    return url ? `Fetching ${compactPhrase(url, 42)}` : "Fetching page";
  }
  if (["invoke_subagent", "agent", "task"].includes(toolKey)) {
    const target =
      desc ||
      cleanPhraseArg(
        extractJsonStringArg(cmd, ["Role", "description", "prompt"]),
      ) ||
      inlineArg;
    return target
      ? `Running ${compactPhrase(softenLeadingWord(target), 46)}`
      : "Running subagent";
  }
  if (
    [
      "run_command",
      "bash",
      "bashtool",
      "shell",
      "exec_command",
      "terminal",
      "powershell",
    ].includes(toolKey) ||
    rawTitle === "命令执行"
  ) {
    const summary =
      desc ||
      cleanPhraseArg(
        extractJsonStringArg(cmd, ["toolSummary", "description"]),
      ) ||
      inlineArg ||
      cleanPhraseArg(cmd);
    return summary
      ? `Running ${compactPhrase(softenLeadingWord(summary), 48)}`
      : "Running command";
  }
  const fallback =
    desc || inlineArg || (headName && headName !== "工具调用" ? headName : "");
  return fallback
    ? `Running ${compactPhrase(softenLeadingWord(fallback), 48)}`
    : null;
}

export function parsePlanStepsFromTool(
  item: ConversationItem,
): PlanStepEntry[] {
  if (item.kind !== "tool") return [];
  const rawTitle = (item.title ?? "").trim().toLowerCase();
  const isStepTool =
    rawTitle.startsWith("update_steps") ||
    rawTitle.startsWith("todowrite") ||
    rawTitle.startsWith("todo_write") ||
    rawTitle.startsWith("update_plan") ||
    rawTitle.includes("更新执行步骤") ||
    rawTitle.includes("待办");
  const candidate = (item.command || item.text || "").trim();
  if (
    !isStepTool &&
    !candidate.includes('"steps"') &&
    !candidate.includes('"todos"') &&
    !candidate.includes('"plan"')
  ) {
    return [];
  }
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<
      string,
      unknown
    >;
    let rawArr: unknown =
      parsed.steps ?? parsed.todos ?? parsed.plan ?? undefined;
    if (typeof rawArr === "string" && rawArr.trim().startsWith("[")) {
      rawArr = JSON.parse(rawArr);
    }
    if (!Array.isArray(rawArr)) return [];
    const steps: PlanStepEntry[] = [];
    for (const entry of rawArr) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const raw =
        typeof rec.title === "string"
          ? rec.title
          : typeof rec.step === "string"
            ? rec.step
            : typeof rec.content === "string"
              ? rec.content
              : "";
      const step = raw.trim();
      if (!step) continue;
      steps.push({ step, status: normalizePlanStepStatus(rec.status) });
    }
    return steps;
  } catch {
    return [];
  }
}

export function extractLivePlanStepsFromGroups(
  groups: ReadonlyArray<ConversationGroup>,
  eventSteps: ReadonlyArray<PlanStepEntry>,
  isTurnExecuting: boolean,
): PlanStepEntry[] {
  let lastUserIdx = -1;
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i]!;
    if (g.type === "single" && g.item.kind === "user") {
      lastUserIdx = i;
      break;
    }
  }
  let fromTools: PlanStepEntry[] = [];
  for (let i = lastUserIdx + 1; i < groups.length; i++) {
    const g = groups[i]!;
    if (g.type === "activity_group") {
      for (const entry of g.entries) {
        if (entry.type === "tool") {
          const parsed = parsePlanStepsFromTool(entry.item);
          if (parsed.length > 0) fromTools = parsed;
        }
      }
    } else if (g.item.kind === "tool") {
      const parsed = parsePlanStepsFromTool(g.item);
      if (parsed.length > 0) fromTools = parsed;
    }
  }
  const resolved = eventSteps.length > 0 ? [...eventSteps] : fromTools;
  if (resolved.length === 0) return [];
  const hasActive = resolved.some(
    (s) => s.status === "in_progress" || s.status === "pending",
  );
  return isTurnExecuting || hasActive ? resolved : [];
}

export function extractRunningBackgroundTasksFromGroups(
  groups: ReadonlyArray<ConversationGroup>,
): ConversationItem[] {
  const tasks: ConversationItem[] = [];
  const check = (item: ConversationItem) => {
    if (
      item.kind === "tool" &&
      item.status === "running" &&
      (item.background === true ||
        (item.background !== false &&
          looksLikeBackgroundTaskOutput(item.output ?? item.text)))
    ) {
      tasks.push(item);
    }
  };
  for (const g of groups) {
    if (g.type === "activity_group") {
      for (const entry of g.entries) {
        if (entry.type === "tool") check(entry.item);
      }
    } else {
      check(g.item);
    }
  }
  return tasks;
}

export function resolveWebLiveStatusText(opts: {
  retryingText: string | null;
  hasRunningTool: boolean;
  hasActivitySinceUser: boolean;
}): string {
  if (opts.retryingText) return "Reconnecting…";
  if (opts.hasRunningTool || opts.hasActivitySinceUser) return "Working";
  return "Thinking";
}

export function collectCurrentTurnToolsFromGroups(
  groups: ReadonlyArray<ConversationGroup>,
): ConversationItem[] {
  let lastUserIdx = -1;
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i]!;
    if (g.type === "single" && g.item.kind === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const tools: ConversationItem[] = [];
  for (let i = lastUserIdx + 1; i < groups.length; i++) {
    const g = groups[i]!;
    if (g.type === "activity_group") {
      for (const entry of g.entries) {
        if (entry.type === "tool") tools.push(entry.item);
      }
    } else if (g.item.kind === "tool") {
      tools.push(g.item);
    }
  }
  return tools;
}

export function resolveWebLiveActivityLabel(
  groups: ReadonlyArray<ConversationGroup>,
  retryingText: string | null,
): string {
  if (retryingText) return "Reconnecting…";
  const turnTools = collectCurrentTurnToolsFromGroups(groups);
  for (let i = turnTools.length - 1; i >= 0; i--) {
    const t = turnTools[i]!;
    if (
      t.status === "running" &&
      t.background !== true &&
      !(
        t.background !== false &&
        looksLikeBackgroundTaskOutput(t.output ?? t.text)
      )
    ) {
      const phrase = formatWebToolActionPhrase(t);
      if (phrase) return phrase;
    }
  }
  for (let i = turnTools.length - 1; i >= 0; i--) {
    const t = turnTools[i]!;
    if ((t.title ?? "").trim().toLowerCase().startsWith("update_focus")) {
      const phrase = formatWebToolActionPhrase(t);
      if (phrase) return phrase;
    }
  }
  return resolveWebLiveStatusText({
    retryingText: null,
    hasRunningTool: turnTools.some((t) => t.status === "running"),
    hasActivitySinceUser: turnTools.length > 0,
  });
}

export function isWebAwaitingPromptDelivery(opts: {
  executionState?: string | undefined;
  hasOptimisticPrompts: boolean;
  hasInFlightPrompt: boolean;
  itemGroups: ReadonlyArray<ConversationGroup>;
}): boolean {
  if (opts.executionState === "running") return false;
  if (opts.hasOptimisticPrompts) return true;
  if (!opts.hasInFlightPrompt) return false;
  const last = opts.itemGroups[opts.itemGroups.length - 1];
  return Boolean(last && last.type === "single" && last.item.kind === "user");
}

export function shouldShowLowerLiveShimmer(
  hasBackgroundTasks: boolean,
): boolean {
  return !hasBackgroundTasks;
}

export interface FlatLiveToolSnapshot {
  id: string;
  kind?: string | undefined;
  title?: string | undefined;
  text?: string | undefined;
  command?: string | undefined;
  output?: string | undefined;
  description?: string | undefined;
  status?: "running" | "completed" | "failed" | "blocked" | undefined;
  background?: boolean | undefined;
}

export function collectCurrentTurnToolsFromItems(
  items: ReadonlyArray<FlatLiveToolSnapshot>,
  options?: { isolateEmptyTurn?: boolean | undefined } | undefined,
): FlatLiveToolSnapshot[] {
  if (options?.isolateEmptyTurn) return [];
  let lastUserIdx = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i]?.kind === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const tools: FlatLiveToolSnapshot[] = [];
  for (let i = lastUserIdx + 1; i < items.length; i += 1) {
    const it = items[i]!;
    if (!it.kind || it.kind === "tool") tools.push(it);
  }
  return tools;
}

export function extractLivePlanStepsFromItems(
  items: ReadonlyArray<FlatLiveToolSnapshot>,
  eventSteps: ReadonlyArray<PlanStepEntry>,
  isTurnExecuting: boolean,
  options?: { isolateEmptyTurn?: boolean | undefined } | undefined,
): PlanStepEntry[] {
  const turnTools = collectCurrentTurnToolsFromItems(items, options);
  let fromTools: PlanStepEntry[] = [];
  for (const tool of turnTools) {
    const parsed = parsePlanStepsFromTool({
      id: tool.id,
      kind: "tool",
      text: tool.text ?? "",
      title: tool.title,
      command: tool.command,
      output: tool.output,
      description: tool.description,
      status: tool.status === "blocked" ? "running" : tool.status,
      background: tool.background,
    });
    if (parsed.length > 0) fromTools = parsed;
  }
  const resolved = eventSteps.length > 0 ? [...eventSteps] : fromTools;
  if (resolved.length === 0) return [];
  const hasActive = resolved.some(
    (s) => s.status === "in_progress" || s.status === "pending",
  );
  return isTurnExecuting || hasActive ? resolved : [];
}

export function extractRunningBackgroundTasksFromItems(
  items: ReadonlyArray<FlatLiveToolSnapshot>,
): FlatLiveToolSnapshot[] {
  const tasks: FlatLiveToolSnapshot[] = [];
  for (const item of items) {
    if (
      (!item.kind || item.kind === "tool") &&
      item.status === "running" &&
      (item.background === true ||
        (item.background !== false &&
          looksLikeBackgroundTaskOutput(item.output ?? item.text)))
    ) {
      tasks.push(item);
    }
  }
  return tasks;
}

export function resolveLiveActivityLabelFromItems(
  items: ReadonlyArray<FlatLiveToolSnapshot>,
  retryingText: string | null,
  options?: { isolateEmptyTurn?: boolean | undefined } | undefined,
): string {
  if (retryingText) return retryingText;
  const turnTools = collectCurrentTurnToolsFromItems(items, options);
  for (let i = turnTools.length - 1; i >= 0; i -= 1) {
    const t = turnTools[i]!;
    if (
      t.status === "running" &&
      t.background !== true &&
      !(
        t.background !== false &&
        looksLikeBackgroundTaskOutput(t.output ?? t.text)
      )
    ) {
      const phrase = formatWebToolActionPhrase({
        id: t.id,
        kind: "tool",
        text: t.text ?? "",
        title: t.title,
        command: t.command,
        output: t.output,
        description: t.description,
        status: t.status,
        background: t.background,
      });
      if (phrase) return phrase;
    }
  }
  for (let i = turnTools.length - 1; i >= 0; i -= 1) {
    const t = turnTools[i]!;
    if ((t.title ?? "").trim().toLowerCase().startsWith("update_focus")) {
      const phrase = formatWebToolActionPhrase({
        id: t.id,
        kind: "tool",
        text: t.text ?? "",
        title: t.title,
        command: t.command,
        output: t.output,
        description: t.description,
        status: t.status === "blocked" ? "running" : t.status,
        background: t.background,
      });
      if (phrase) return phrase;
    }
  }
  if (turnTools.length > 0) return "Working";
  return "Thinking";
}

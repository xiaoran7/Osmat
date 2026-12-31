import type {
  DiscoveryCandidate,
  MessageImage,
  RemoteCommandRecord,
  RemoteEvent,
} from "./remote-types.js";

const REDACTED_PATH = "[local_path_redacted]";

/**
 * One prompt this device is showing but the transcript does not carry yet.
 *
 * `neededUserRows` is an absolute threshold fixed when the prompt is sent: the
 * transcript must carry at least this many user rows before this prompt counts
 * as absorbed. Prompts created while `seeded === false` mark `createdUnseeded`
 * so their row threshold can rebase once the initial history snapshot lands.
 */
export interface OptimisticPrompt {
  id: string;
  text: string;
  images?: MessageImage[] | undefined;
  createdAt: number;
  neededUserRows: number;
  createdUnseeded?: boolean | undefined;
}

export interface OptimisticUserItemLike {
  kind: string;
  id?: string | undefined;
  text?: string | undefined;
  images?: MessageImage[] | undefined;
}

export interface OptimisticSettlementOptions {
  /** Whether the initial session detail + history fetch has completed. */
  seeded?: boolean | undefined;
  /** Latest session command records from `detail.commands`. */
  commands?: readonly RemoteCommandRecord[] | undefined;
  /** Currently rendered transcript item IDs (e.g. unanswered `client_cmd_id`). */
  renderedItemIds?: ReadonlySet<string> | undefined;
  /** Whether the session is currently idle (not executing a turn). */
  sessionIdle?: boolean | undefined;
}

export interface RebaseOptimisticPromptsOptions {
  commands?: readonly RemoteCommandRecord[] | undefined;
  renderedItemIds?: ReadonlySet<string> | undefined;
  userItems?: ReadonlyArray<OptimisticUserItemLike> | undefined;
  sessionIdle?: boolean | undefined;
}

/** Past this an unconfirmed prompt is a ghost, not a pending send. */
export const OPTIMISTIC_PROMPT_TTL_MS = 90_000;

export function optimisticPromptLanded(
  neededUserRows: number,
  userRowCount: number,
): boolean {
  return userRowCount >= neededUserRows;
}

export function nextOptimisticPromptNeeded(
  pending: number[],
  userRowCount: number,
): number {
  const head = userRowCount + 1;
  const behindQueue =
    (pending.length > 0 ? pending[pending.length - 1]! : 0) + 1;
  return Math.max(head, behindQueue);
}

function normalizeOptimisticText(text?: string): string {
  return (text ?? "").trim().replace(/\s+/g, " ");
}

function hasCommandObservedPrompt(
  prompt: OptimisticPrompt,
  commands?: readonly RemoteCommandRecord[],
  renderedItemIds?: ReadonlySet<string>,
  userItems?: ReadonlyArray<OptimisticUserItemLike>,
  options?: { seeded?: boolean | undefined; sessionIdle?: boolean | undefined },
): boolean {
  if (
    renderedItemIds?.has(prompt.id) ||
    renderedItemIds?.has(`pending:${prompt.id}`)
  ) {
    return true;
  }
  if (!commands || commands.length === 0) return false;
  const match = commands.find((c) => c.command.client_cmd_id === prompt.id);
  if (!match) return false;
  if (match.receipt !== null && match.receipt.status !== "accepted") {
    return true;
  }
  const acceptedTurnId =
    match.receipt?.status === "accepted"
      ? match.receipt.result?.turn?.id
      : undefined;
  if (acceptedTurnId && renderedItemIds?.has(`user:${acceptedTurnId}`)) {
    return true;
  }
  if (
    prompt.createdUnseeded &&
    options?.seeded === true &&
    options?.sessionIdle === true &&
    match.receipt?.status === "accepted" &&
    userItems &&
    userItems.length > 0
  ) {
    const expectedText = normalizeOptimisticText(prompt.text);
    const expectedImageCount = prompt.images?.length ?? 0;
    if (expectedText.length > 0 || expectedImageCount > 0) {
      let userRows = 0;
      for (const item of userItems) {
        if (item.kind !== "user") continue;
        userRows += 1;
        if (
          userRows >= prompt.neededUserRows &&
          normalizeOptimisticText(item.text) === expectedText &&
          (item.images?.length ?? 0) === expectedImageCount
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function rebaseOptimisticPromptsAfterSeed(
  prompts: OptimisticPrompt[],
  seededUserRowCount: number,
  options?: RebaseOptimisticPromptsOptions,
): OptimisticPrompt[] {
  let changed = false;
  let unseededOffset = 0;
  const next: OptimisticPrompt[] = [];
  for (const prompt of prompts) {
    if (!prompt.createdUnseeded) {
      next.push(prompt);
      continue;
    }
    if (
      options &&
      hasCommandObservedPrompt(
        prompt,
        options.commands,
        options.renderedItemIds,
        options.userItems,
        { seeded: true, sessionIdle: options.sessionIdle },
      )
    ) {
      changed = true;
      continue;
    }
    unseededOffset += 1;
    const rebasedNeeded = Math.max(
      prompt.neededUserRows,
      seededUserRowCount + unseededOffset,
    );
    changed = true;
    next.push({
      ...prompt,
      neededUserRows: rebasedNeeded,
      createdUnseeded: false,
    });
  }
  return changed ? next : prompts;
}

export function pendingOptimisticPrompts(
  prompts: OptimisticPrompt[],
  userItems: ReadonlyArray<OptimisticUserItemLike>,
  options?: OptimisticSettlementOptions,
): OptimisticPrompt[] {
  const seeded = options?.seeded ?? true;
  const userRowCount = userItems.filter((item) => item.kind === "user").length;
  return prompts.filter((prompt) => {
    if (
      hasCommandObservedPrompt(
        prompt,
        options?.commands,
        options?.renderedItemIds,
        userItems,
        { seeded, sessionIdle: options?.sessionIdle },
      )
    ) {
      return false;
    }
    if (!seeded || prompt.createdUnseeded) {
      return true;
    }
    return !optimisticPromptLanded(prompt.neededUserRows, userRowCount);
  });
}

export function pruneOptimisticPrompts(
  prompts: OptimisticPrompt[],
  userItems: ReadonlyArray<OptimisticUserItemLike>,
  now: number,
  options?: OptimisticSettlementOptions,
): { visible: OptimisticPrompt[]; kept: OptimisticPrompt[] } {
  const kept = pendingOptimisticPrompts(prompts, userItems, options).filter(
    (prompt) => now - prompt.createdAt <= OPTIMISTIC_PROMPT_TTL_MS,
  );
  return { visible: kept, kept };
}

export function readableRemoteText(value: string): string {
  return value.replaceAll(REDACTED_PATH, "（本机路径已隐藏）");
}

/**
 * Cleans plain-text error banner copy so Markdown inline backticks or control
 * characters forwarded from CLI stderr read cleanly in alert banners.
 */
export function cleanBannerText(value: string): string {
  return readableRemoteText(value)
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function isRedactedPathOnly(value: string): boolean {
  return value.trim() === REDACTED_PATH;
}

export interface RemoteContextUsage {
  used: number;
  window: number;
  source: "reported" | "usage_only";
}

export function inferModelContextWindow(
  model?: string | null,
  provider?: string | null,
): number {
  const m = (model ?? "").toLowerCase();
  if (m.includes("2m")) return 2_000_000;
  if (
    m.includes("1m") ||
    m.startsWith("claude-opus-5") ||
    m.startsWith("claude-sonnet-5") ||
    m.startsWith("claude-fable-5") ||
    m.startsWith("claude-mythos-5") ||
    m.includes("anthropic.claude-sonnet-5") ||
    m.includes("gemini")
  ) {
    return 1_000_000;
  }
  const p = (provider ?? "").toLowerCase();
  if (
    p.includes("antigravity") &&
    !m.includes("claude") &&
    !m.includes("gpt")
  ) {
    return 1_000_000;
  }
  if (m.length > 0 || p.length > 0) {
    return 200_000;
  }
  return 0;
}

/** Only show a percentage when the Host reports actual token use. */
export function latestContextUsage(
  events: RemoteEvent[],
  candidate?: DiscoveryCandidate | null,
): RemoteContextUsage | null {
  const positive = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : undefined;
  const fallbackWindow =
    positive(candidate?.context_window_tokens) ??
    (candidate
      ? inferModelContextWindow(candidate.model, candidate.provider) ||
        undefined
      : undefined);
  for (let index = events.length - 1; index >= 0; index--) {
    const params = events[index]?.payload.event?.raw?.params;
    if (!params) continue;
    const usage = (params.tokenUsage ?? params.token_usage ?? params.usage) as
      Record<string, unknown> | undefined;
    const info = (params.info ?? params.turn) as
      Record<string, unknown> | undefined;
    const last = (usage?.last ??
      usage?.last_token_usage ??
      info?.last_token_usage ??
      info?.usage) as Record<string, unknown> | undefined;
    const values = last ?? usage;
    const used =
      positive(values?.used) ??
      positive(usage?.used) ??
      positive(values?.context_used_tokens) ??
      positive(values?.contextUsedTokens) ??
      positive(values?.input_tokens) ??
      positive(values?.inputTokens) ??
      positive(values?.total_tokens) ??
      positive(values?.totalTokens);
    if (!used) continue;
    const window =
      positive(usage?.window) ??
      positive(values?.window) ??
      positive(usage?.model_context_window) ??
      positive(usage?.modelContextWindow) ??
      positive(usage?.context_window_tokens) ??
      positive(usage?.contextWindowTokens) ??
      positive(info?.model_context_window) ??
      positive(info?.context_window_tokens) ??
      positive(params.model_context_window) ??
      positive(params.context_window_tokens) ??
      fallbackWindow;
    return {
      used,
      window: window ?? 0,
      source: window ? "reported" : "usage_only",
    };
  }
  if (candidate) {
    const window = fallbackWindow ?? 0;
    const explicitUsed = positive(candidate.context_used_tokens);
    if (explicitUsed) {
      return {
        used: explicitUsed,
        window,
        source: window ? "reported" : "usage_only",
      };
    }
    const cumulativePrompt =
      positive(candidate.prompt_tokens) ?? positive(candidate.total_tokens);
    if (cumulativePrompt) {
      const calls = Math.max(
        1,
        positive(candidate.request_count) ?? positive(candidate.calls) ?? 1,
      );
      const estimatedUsed = Math.round(cumulativePrompt / calls);
      const boundedUsed =
        window > 0 ? Math.min(window, estimatedUsed) : estimatedUsed;
      return {
        used: boundedUsed,
        window,
        source: window ? "reported" : "usage_only",
      };
    }
  }
  return null;
}

export function remoteError(error: unknown): string {
  const messages: Record<string, string> = {
    gateway_unreachable: "网关服务暂时无法连接，正在自动重连。",
    request_timeout: "网络请求响应超时，正在自动重试。",
    request_aborted: "请求已取消。",
    payload_too_large: "发送内容或附件体积超过服务器限制，请精简后重试。",
    remote_not_enabled:
      "远程连接尚未启用。请先配置 Gateway 内容存储并连接 Runner。",
    runner_upgrade_required: "请先更新这台电脑上的 AgentHub Runner。",
    runner_offline: "这台电脑已离线，连接恢复后可继续。",
    native_writer_busy:
      "Codex 桌面端或其他应用仍在使用这条会话，请在那里关闭后重试。",
    explicit_control_required: "请主动接管会话后继续。",
    session_control_releasing: "正在归还会话控制，请稍后重试。",
    session_not_started: "请先发送一条消息，保存会话后再归还控制。",
    session_control_lost: "会话连接已失效，请先恢复会话。",
    session_busy_or_unknown: "当前会话仍在执行，或状态尚未确认。",
    approval_not_pending: "这项审批已处理或已过期。",
    host_generation_mismatch: "会话已重新连接，请刷新后重试。",
    command_id_conflict: "请求编号已使用，请刷新后重试。",
    attach_not_supported: "这个来源暂不支持连接正在运行的会话。",
    external_session_not_resumable: "原生会话正在使用中，暂不能恢复。",
    provider_rejected: "原生 Agent 拒绝了请求，请检查本机登录、版本和配置。",
    workspace_not_authorized: "这个工作目录尚未在本机授权。",
    previous_execution_unconfirmed: "上次请求结果尚未确认，已阻止重复执行。",
    slash_not_supported: "暂不支持这个快捷命令，请使用对应按钮。",
    invalid_command_identity: "请求编号或会话编号无效，请刷新后重试。",
    host_lost: "这台电脑上的会话进程已退出，请重新连接。",
    workspace_unavailable: "这个工作目录已经不可用。",
    workspace_required: "请先选择一个工作目录。",
    workspace_limit_exceeded: "工作目录数量已达上限。",
    thread_list_malformed: "本机 Agent 返回的会话列表无法读取。",
    session_already_bound: "该会话已在当前设备上处于连接状态。",
    session_not_bound: "这个会话还没有绑定，请先恢复它。",
    invalid_prompt: "发送的内容为空或过长。",
    approval_session_mismatch: "这项审批属于另一个会话。",
    approval_type_not_supported: "暂不支持这种审批请求。",
    approval_decision_not_available: "这项审批已经处理过了。",
    question_not_pending: "这项提问已处理或已过期。",
    question_session_mismatch: "这项提问属于另一个会话。",
    control_response_failed:
      "电脑端未能接受本次交互回应，请确认本机 Agent 仍在等待输入或刷新后重试。",
    pending_request_not_found: "该审批或提问请求已失效，请刷新会话状态。",
    invalid_daemon_request_id: "交互请求标识无效，请刷新会话后重试。",
    native_id_required: "缺少本机会话编号。",
    native_id_mismatch: "本机会话编号与会话不匹配。",
    native_session_already_bound: "这个本机会话已经绑定过了。",
    resume_workspace_mismatch: "会话的工作目录与所选目录不一致。",
    create_cannot_set_native_id: "新建会话时不能指定本机会话编号。",
    invalid_model: "所选模型不可用。",
    invalid_permission_mode: "所选权限模式不受支持。",
    provider_not_available: "本机没有可用的 Agent 客户端。",
    plugin_disabled: "该智能体插件当前已停用或未启用。",
    plugin_not_found: "本机 Runner 上未找到该智能体插件。",
    plugin_action_timeout: "插件操作等待 Runner 响应超时。",
    plugin_sha256_mismatch: "插件文件 SHA-256 校验失败，已中止安装。",
    deepseek_harness_runtime_not_implemented:
      "DeepSeek Harness 预留接口尚未接入本地运行时。",
    claude_session_not_found: "本机找不到这个 Claude 会话。",
    acp_session_not_found: "本机找不到这个 ACP 会话。",
    antigravity_not_available: "本机没有可用的 Antigravity 客户端或后台服务。",
    antigravity_start_failed:
      "Antigravity 后台服务启动失败，请检查桌面版安装、登录状态和网络。",
    antigravity_daemon_unreachable:
      "Antigravity 后台服务暂时无法连接，请稍后重试。",
    antigravity_session_not_found: "本机找不到这个 Antigravity 会话。",
    fs_action_timeout: "读取电脑目录超时，请稍后重试。",
    invalid_fs_path: "目录路径格式无效。",
    invalid_fs_prefix: "目录筛选前缀无效。",
    invalid_folder_name: "文件夹名称包含非法字符或系统保留名。",
    folder_already_exists: "同名文件夹已存在。",
    path_not_found: "目标目录不存在或已被移动。",
    not_a_directory: "所选路径不是文件夹。",
    permission_denied: "电脑端无权限访问该目录。",
    workspace_path_forbidden: "该系统敏感目录不允许作为工作区。",
    fs_busy: "电脑端正在处理其他目录请求，请稍候重试。",
    connection_replaced: "电脑端连接正在重连，请稍候重试。",
    insights_action_timeout: "读取电脑用量或能力超时，请稍后重试。",
    insights_permission_denied: "当前账号角色无权查看该电脑的用量与能力配置。",
    insights_busy: "电脑端正在汇总用量与能力，请稍候重试。",
    usage_indexing: "电脑正在整理历史用量，请稍后刷新。",
    invalid_insights_result: "电脑端返回的洞察数据格式无效。",
    invalid_usage_period: "不支持的统计周期。",
  };
  return (
    messages[error instanceof Error ? error.message : ""] ??
    "暂时无法完成操作，请检查电脑连接后重试。"
  );
}

export function isTransientRemoteMessage(message: string): boolean {
  return (
    message === "网络请求响应超时，正在自动重试。" ||
    message === "网关服务暂时无法连接，正在自动重连。"
  );
}

export function isTransientRemoteError(error: unknown): boolean {
  if (error instanceof Error) {
    return (
      error.message === "request_timeout" ||
      error.message === "gateway_unreachable"
    );
  }
  return false;
}

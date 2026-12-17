const AGENT_ICONS = {
  claude_code: "claudecode-color",
  coding_assistant: "claudecode-color",
  claude_desktop: "claude-color",
  claude: "claude-color",
  codex: "codex-color",
  antigravity: "antigravity-color",
  deepseek_harness: "deepseek-color",
};

// magpie's family table (internal/agent/icons.go): a model id's prefix names
// its vendor's mark, first match wins.
const MODEL_FAMILIES = [
  ["claude", "claude-color"], ["sonnet", "claude-color"], ["opus", "claude-color"], ["haiku", "claude-color"], ["fable", "claude-color"], ["mythos", "claude-color"],
  ["codex", "codex-color"],
  ["gpt", "openai"], ["o1", "openai"], ["o3", "openai"], ["o4", "openai"],
  ["gemini", "gemini-color"], ["gemma", "gemini-color"],
  ["deepseek", "deepseek-color"],
  ["grok", "xai"],
  ["kimi", "kimi"], ["moonshot", "kimi"],
  ["glm", "zhipu-color"], ["chatglm", "chatglm-color"], ["zhipu", "zhipu-color"],
  ["qwen", "qwen-color"], ["qwq", "qwen-color"],
  ["mistral", "mistral-color"], ["codestral", "mistral-color"], ["devstral", "mistral-color"], ["magistral", "mistral-color"],
  ["minimax", "minimax-color"], ["abab", "minimax-color"],
  ["mimo", "mimocode"], ["xiaomi", "mimocode"],
  ["step", "stepfun-color"],
];

// marks drawn with `currentColor`: as an <img> they paint black, so the dark
// theme inverts them (dashboard.css img.mark.mono)
const MONO_MARKS = new Set(["openai", "grok", "xai", "kimi", "moonshot", "mimocode"]);

function modelIconName(name) {
  let id = String(name || "").toLowerCase().trim();
  // "vendor/model" on a relay: the model's own name decides
  const slash = id.lastIndexOf("/");
  if (slash >= 0) id = id.slice(slash + 1);
  const hit =
    MODEL_FAMILIES.find(([prefix]) => id.startsWith(prefix)) ||
    MODEL_FAMILIES.find(([prefix]) => prefix.length >= 3 && id.includes(prefix));
  return hit ? hit[1] : "";
}

function iconMark(name, size, alt) {
  if (!name) {
    return `<span class="mark none" style="width:${size}px;height:${size}px" aria-hidden="true"></span>`;
  }
  const file = name.endsWith(".png") ? name : `${name}.svg`;
  const mono = MONO_MARKS.has(name.replace(/\.svg$/, "")) ? " mono" : "";
  return `<img class="mark${mono}" src="/icons/${file}" width="${size}" height="${size}" alt="${escapeHtml(alt || "")}" onerror="this.style.display='none'">`;
}

function resolveSafePluginIconUrl(key, rawUrl, preferLocalProxy = false) {
  const safeId = /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(key) ? key : "";
  const candidate = String(rawUrl || "").trim();
  if (safeId && (preferLocalProxy || candidate.startsWith("/api/plugins/icon/"))) {
    return `/api/plugins/icon/${encodeURIComponent(safeId)}`;
  }
  if (!candidate) return "";
  if (/^\/icons\/[a-z0-9._-]+\.(?:svg|png)$/i.test(candidate)) {
    return candidate;
  }
  try {
    const parsed = new URL(candidate, window.location.origin);
    if (
      parsed.origin === window.location.origin &&
      parsed.pathname.startsWith("/api/plugins/icon/")
    ) {
      return parsed.pathname;
    }
    if (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.href;
    }
  } catch (e) {}
  return "";
}

function getAgentIcon(id, size = 18, iconUrl = "") {
  const key = String(id || "").toLowerCase().trim();
  if (Object.hasOwn(AGENT_ICONS, key)) {
    return iconMark(AGENT_ICONS[key], size, providerLabel(key));
  }
  const dyn = dynamicPluginMeta.get(key);
  const rawUrl = iconUrl || (dyn && dyn.iconUrl) || "";
  const safeUrl = resolveSafePluginIconUrl(
    key,
    rawUrl,
    Boolean(dyn && dyn.installed && rawUrl),
  );
  if (safeUrl) {
    return `<img class="mark" src="${escapeHtml(safeUrl)}" width="${size}" height="${size}" alt="${escapeHtml(providerLabel(key))}" referrerpolicy="no-referrer" loading="lazy" onerror="this.style.display='none'">`;
  }
  return iconMark("", size, providerLabel(key));
}

function getModelIcon(name, size = 18) {
  return iconMark(modelIconName(name), size, name);
}

function renderAgents(agents, mode = "data") {
  const container = document.getElementById("agentsGrid");
  const countBadge = document.getElementById("agentsCountBadge");
  if (mode === "loading") {
    if (countBadge) countBadge.textContent = "正在加载…";
    if (container) container.innerHTML = renderAgentSkeleton(4);
    return;
  }
  if (countBadge) {
    const count = agents ? agents.length : 0;
    countBadge.textContent = `${count} 个智能体`;
  }
  if (!container) return;

  if (!agents || agents.length === 0) {
    container.innerHTML = `<div class="empty-state"><b>没有发现可用的智能体</b><span class="why">安装 Claude Code、Codex、Antigravity 或前往设置 › 插件启用外部扩展，刷新后即可在这里看到。</span></div>`;
    return;
  }

  container.innerHTML = agents
    .map((agent) => {
      const isPlugin = !!agent.is_plugin;
      const isReady = isPlugin
        ? !!agent.available || agent.sessions_count > 0
        : agent.installed || agent.sessions_count > 0;
      let tagHtml;
      if (isPlugin) {
        tagHtml = agent.available
          ? `<span class="tag ok">已就绪</span>`
          : `<span class="tag warn">${escapeHtml(agent.runtime_status || "未检测到运行时")}</span>`;
      } else if (agent.id === "deepseek_harness" && !agent.installed) {
        tagHtml = `<span class="tag">待接入</span>`;
      } else {
        tagHtml = isReady
          ? `<span class="tag ok">已就绪</span>`
          : `<span class="tag">未检测到</span>`;
      }
      const sourceTag = isPlugin
        ? `<span class="tag ok">ACP 插件${agent.plugin_version ? ` v${escapeHtml(agent.plugin_version)}` : ""}</span>`
        : `<span class="tag">原生</span>`;
      const pathText = agent.path
        ? escapeHtml(agent.path)
        : "未找到独立可执行文件，可通过命令别名调用";

      return `
      <div class="row">
        <span class="ic">${getAgentIcon(agent.id, 22, agent.icon_url || "")}</span>
        <div class="who">
          <div class="name-line">
            <span class="name">${escapeHtml(agent.name)}</span>
            <span class="tag mono">${escapeHtml(agent.command || agent.id)}</span>
            ${sourceTag}
            ${tagHtml}
          </div>
          <div class="sub flow">
            <span>${escapeHtml(agent.description || "")}</span>
            <span class="mono faint">${pathText}</span>
          </div>
        </div>
        <span class="tag">${agent.sessions_count || 0} 个会话</span>
      </div>
    `;
    })
    .join("");
}

function renderAgentSkeleton(bars = 4) {
  const nameWidths = ["120px", "140px", "110px", "130px"];
  const descWidths = ["65%", "75%", "50%", "60%"];
  const rows = [];
  for (let i = 0; i < bars; i++) {
    const isLast = i === bars - 1;
    rows.push(`
      <div class="row" style="display: flex; align-items: center; gap: 14px; min-height: 52px; ${isLast ? "" : "border-bottom: var(--rule-2);"}">
        <div class="skeleton-bar" style="width: 26px; height: 26px; border-radius: 6px; flex: none;"></div>
        <div class="who" style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px;">
          <div style="display: flex; align-items: center; gap: 8px;">
            <div class="skeleton-bar" style="width: ${nameWidths[i % nameWidths.length]}; height: 15px;"></div>
            <div class="skeleton-bar" style="width: 60px; height: 15px; border-radius: 4px;"></div>
            <div class="skeleton-bar" style="width: 48px; height: 15px; border-radius: 4px;"></div>
          </div>
          <div class="skeleton-bar" style="width: ${descWidths[i % descWidths.length]}; height: 11px;"></div>
        </div>
        <div class="skeleton-bar" style="width: 64px; height: 20px; border-radius: 4px; flex: none;"></div>
      </div>
    `);
  }
  return `<div class="skeleton-card" style="padding: 0 16px; gap: 0;" aria-busy="true" aria-label="正在加载智能体…">${rows.join("")}</div>`;
}

function renderWorkspaceSkeleton(bars = 5) {
  const nameWidths = ["48%", "60%", "42%", "55%", "38%"];
  const pathWidths = ["75%", "65%", "80%", "70%", "60%"];
  const rows = [];
  for (let i = 0; i < bars; i++) {
    const isLast = i === bars - 1;
    rows.push(`
      <div class="row stat" style="display: grid; grid-template-columns: 32px minmax(0, 1fr) 112px 92px; align-items: center; gap: 16px; min-height: 56px; ${isLast ? "" : "border-bottom: var(--rule-2);"}">
        <div class="skeleton-bar" style="width: 32px; height: 32px; border-radius: var(--r-s);"></div>
        <div style="min-width: 0; display: flex; flex-direction: column; gap: 6px;">
          <div class="skeleton-bar" style="width: ${nameWidths[i % nameWidths.length]}; height: 16px;"></div>
          <div class="skeleton-bar" style="width: ${pathWidths[i % pathWidths.length]}; height: 11px;"></div>
        </div>
        <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 5px;">
          <div class="skeleton-bar" style="width: 58px; height: 16px;"></div>
          <div class="skeleton-bar" style="width: 44px; height: 11px;"></div>
        </div>
        <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 5px;">
          <div class="skeleton-bar" style="width: 52px; height: 14px;"></div>
          <div class="skeleton-bar" style="width: 40px; height: 11px;"></div>
        </div>
      </div>
    `);
  }
  return `<div class="skeleton-card" style="padding: 0 16px; gap: 0;" aria-busy="true" aria-label="正在加载工作区…">${rows.join("")}</div>`;
}

// Shimmer skeleton loading placeholder matching user specifications
function renderSkeletonCard(bars = 5) {
  const widths = ["100%", "85%", "92%", "76%", "60%", "80%"];
  const rows = [];
  for (let i = 0; i < bars; i++) {
    const w = widths[i % widths.length];
    rows.push(`<div class="skeleton-row"><div class="skeleton-bar" style="width: ${w};"></div></div>`);
  }
  return `
    <div class="skeleton-card" aria-busy="true" aria-label="正在加载内容…">
      ${rows.join("")}
    </div>
  `;
}

const SESSION_LIST_INITIAL_LIMIT = 60;
const SESSION_LIST_STEP = 80;
const SESSION_DEFER_AFTER_INDEX = 24;
const NATIVE_SESSION_AGENT_ORDER = ["claude_code", "codex", "antigravity", "claude_desktop"];

let activeSessionAgent = (() => {
  try {
    return localStorage.getItem(STORE.sessionAgentFilter || "agenthub_session_agent") || "all";
  } catch (e) {
    return "all";
  }
})();
let sessionVisibleLimit = SESSION_LIST_INITIAL_LIMIT;

function normalizeSessionProvider(item) {
  const rawId = item.provider_session_id || item.session_id || item.id || "";
  const raw = String(item.provider || item.agent_name || "").toLowerCase().trim();
  if (raw === "claude" || raw === "claude_code" || raw === "coding_assistant") return "claude_code";
  if (raw === "claude_desktop") return "claude_desktop";
  if (raw === "codex" || raw === "codex_app_server") return "codex";
  if (raw === "antigravity") return "antigravity";
  if (raw) return raw;
  if (rawId.startsWith("antigravity_")) return "antigravity";
  if (rawId.startsWith("claude_")) return "claude_code";
  return "codex";
}

function selectSessionAgent(agentId) {
  const next = agentId || "all";
  if (activeSessionAgent === next) return;
  activeSessionAgent = next;
  sessionVisibleLimit = SESSION_LIST_INITIAL_LIMIT;
  pickedSessions.clear();
  try {
    localStorage.setItem(STORE.sessionAgentFilter || "agenthub_session_agent", next);
  } catch (e) {}
  filterSessionsList();
}

function clearSessionFilters() {
  const inp = document.getElementById("sessionSearchInput");
  if (inp) inp.value = "";
  activeSessionAgent = "all";
  sessionVisibleLimit = SESSION_LIST_INITIAL_LIMIT;
  pickedSessions.clear();
  try {
    localStorage.setItem(STORE.sessionAgentFilter || "agenthub_session_agent", "all");
  } catch (e) {}
  filterSessionsList();
}

function buildSessionAgentBuckets(baseSessions) {
  const counts = new Map();
  for (const s of baseSessions) {
    const p = normalizeSessionProvider(s);
    counts.set(p, (counts.get(p) || 0) + 1);
  }
  const coreAgents = ["claude_code", "codex", "antigravity"];
  const ordered = [];
  for (const id of coreAgents) {
    ordered.push({ id, count: counts.get(id) || 0 });
  }
  if ((counts.get("claude_desktop") || 0) > 0) {
    ordered.push({ id: "claude_desktop", count: counts.get("claude_desktop") || 0 });
  }
  const extraIds = [...counts.keys()]
    .filter((id) => !NATIVE_SESSION_AGENT_ORDER.includes(id) && (counts.get(id) || 0) > 0)
    .sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0) || a.localeCompare(b));
  for (const id of extraIds) {
    ordered.push({ id, count: counts.get(id) || 0 });
  }
  return ordered;
}

function reconcileActiveSessionAgent(baseSessions) {
  if (!Array.isArray(baseSessions) || baseSessions.length === 0) {
    return [];
  }
  const ordered = buildSessionAgentBuckets(baseSessions);
  if (activeSessionAgent !== "all" && !ordered.some((a) => a.id === activeSessionAgent)) {
    activeSessionAgent = "all";
    try {
      localStorage.setItem(STORE.sessionAgentFilter || "agenthub_session_agent", "all");
    } catch (e) {}
  }
  return ordered;
}

function renderSessionAgentTabs(baseSessions) {
  const bar = document.getElementById("sessionAgentTabs");
  if (!bar) return;
  if (!Array.isArray(baseSessions) || baseSessions.length === 0) {
    bar.innerHTML = "";
    bar.hidden = true;
    return;
  }

  const ordered = reconcileActiveSessionAgent(baseSessions);
  const allSelected = activeSessionAgent === "all";
  const allIcon = `<span class="agent-pill-ic all" aria-hidden="true"><svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="6" height="6" rx="1.5"/><rect x="11" y="3" width="6" height="6" rx="1.5"/><rect x="3" y="11" width="6" height="6" rx="1.5"/><rect x="11" y="11" width="6" height="6" rx="1.5"/></svg></span>`;
  const pills = [
    `<button type="button" class="agent-pill${allSelected ? " on" : ""}" aria-pressed="${allSelected}" data-agent="all" onclick="selectSessionAgent(this.dataset.agent)">
      ${allIcon}
      <span class="agent-pill-name">全部</span>
      <span class="agent-pill-cnt">${baseSessions.length.toLocaleString()}</span>
    </button>`,
    ...ordered.map((a) => {
      const on = activeSessionAgent === a.id;
      const safeId = escapeHtml(a.id);
      const label = escapeHtml(providerLabel(a.id));
      return `<button type="button" class="agent-pill${on ? " on" : ""}" aria-pressed="${on}" data-agent="${safeId}" onclick="selectSessionAgent(this.dataset.agent)">
        <span class="agent-pill-ic" aria-hidden="true">${getAgentIcon(a.id, 16)}</span>
        <span class="agent-pill-name">${label}</span>
        <span class="agent-pill-cnt">${a.count.toLocaleString()}</span>
      </button>`;
    }),
  ];

  bar.hidden = false;
  bar.innerHTML = pills.join("");
}

function formatSessionRelativeTime(item) {
  if (item.relative_time) return item.relative_time;
  const ts = sessionRecencyValue(item);
  if (ts) {
    const ms = ts < 10000000000 ? ts * 1000 : ts;
    const date = new Date(ms);
    const diffMin = Math.round((Date.now() - ms) / 60000);
    if (diffMin < 1) return "刚刚";
    if (diffMin < 60) return `${diffMin} 分钟前`;
    if (diffMin < 1440) return `${Math.floor(diffMin / 60)} 小时前`;
    return `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
  return item.created_at || "最近";
}

// Flat chronological session list classified by Agent with brand icons.
// Workspace grouping and subagent rows are intentionally omitted.
function renderSessions(sessions, mode = "data") {
  const container = document.getElementById("sessionsContainer");
  const badge = document.getElementById("sessionCountBadge");
  if (!container) return;

  const allBase = dedupeSessions(
    lastGoodSessions.length ? lastGoodSessions : allSessionsData,
  );
  const dedupedSessions = dedupeSessions(sessions || []);
  const q = (document.getElementById("sessionSearchInput")?.value || "").trim();
  const isFiltered = Boolean(q) || activeSessionAgent !== "all";

  if (mode === "pending" || mode === "loading") {
    const bar = document.getElementById("sessionAgentTabs");
    if (bar) bar.hidden = true;
    container.innerHTML = renderSkeletonCard(5);
    if (badge) badge.textContent = "正在加载…";
    syncSessionPickUi();
    return;
  }

  renderSessionAgentTabs(allBase.length ? allBase : dedupedSessions);

  if (dedupedSessions.length === 0) {
    if (isFiltered && allBase.length > 0) {
      const activeName =
        activeSessionAgent === "all" ? "" : providerLabel(activeSessionAgent);
      const emptyMsg = q
        ? `未找到与 "${escapeHtml(q)}" 匹配的${activeName ? ` ${escapeHtml(activeName)}` : ""}会话`
        : `暂无 ${escapeHtml(activeName)} 的历史会话`;
      container.innerHTML = `
        <div class="empty-state">
          <b>${emptyMsg}</b>
          <span class="why">可切换上方 Agent 分类或清除搜索条件查看全部历史会话。</span>
          <button type="button" class="text action retry" onclick="clearSessionFilters()">
            <span>查看全部会话</span>
          </button>
        </div>
      `;
      if (badge) {
        badge.textContent = `0 / ${allBase.length.toLocaleString()} 个历史会话`;
      }
      syncSessionPickUi();
      return;
    }

    container.innerHTML = `
      <div class="empty-state">
        <b>还没有可读取的会话</b>
        <span class="why">运行任意原生智能体或前往设置 › 插件启用 ACP 扩展，对话结束后会话就会出现在这里。如果刚结束的会话还没出现，稍等几秒再看。</span>
        <button class="text action retry" onclick="refreshDashboard(true)">
          <svg class="ic" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 3v4h-4M2.5 17v-4h4"/><path d="M3 9.5a7 7 0 0 1 13-2.5M17 10.5a7 7 0 0 1-13 2.5"/></g></svg>
          <span>重新读取</span>
        </button>
      </div>
    `;
    if (badge) badge.textContent = "0 个历史会话";
    pickedSessions.clear();
    syncSessionPickUi();
    return;
  }

  if (badge) {
    if (isFiltered && allBase.length > 0) {
      badge.textContent = `${dedupedSessions.length.toLocaleString()} / ${allBase.length.toLocaleString()} 个历史会话`;
    } else {
      badge.textContent = `${dedupedSessions.length.toLocaleString()} 个历史会话`;
    }
  }

  // Strictly sorted newest-first across all workspaces
  const sortedSessions = [...dedupedSessions].sort(sessionRecency);
  const limit = q ? Math.max(200, sessionVisibleLimit) : sessionVisibleLimit;
  const visibleItems = sortedSessions.slice(0, limit);
  const hiddenCount = Math.max(0, sortedSessions.length - visibleItems.length);

  const itemsHtml = visibleItems
    .map((item, index) => {
      const rawId = item.provider_session_id || item.session_id || item.id || "";
      const hasId = !!rawId && rawId !== "unknown";
      const prompt = escapeHtml(
        cleanSessionTitleText(
          item.prompt || item.title || item.first_prompt || item.name || "",
        ) || "无标题会话",
      );
      const rawProvider = normalizeSessionProvider(item);
      const agentName = providerLabel(rawProvider);
      const timeStr = formatSessionRelativeTime(item);

      const inputTok = Number(item.input_tokens) || 0;
      const cacheWriteTok = Number(item.cache_write_tokens) || 0;
      const completionTok = Number(item.completion_tokens) || 0;
      const cacheReadTok = Number(item.cache_read_tokens) || 0;
      const netTokens =
        Number(item.total_tokens) ||
        (inputTok > 0 || cacheWriteTok > 0 || completionTok > 0
          ? inputTok + cacheWriteTok + completionTok
          : (Number(item.prompt_tokens) || 0) + completionTok);

      const modelName = escapeHtml(item.model || item.model_name || "");
      const wsPath = item.workspace_path || item.cwd || "";
      const wsLeaf = wsPath ? pathLeaf(wsPath) : item.workspace_name || "";
      const fullId = hasId ? escapeHtml(rawId) : "";
      const deletable =
        rawProvider === "claude_code" ||
        rawProvider === "claude_desktop" ||
        rawProvider === "codex" ||
        rawProvider === "antigravity";
      const picked = pickedSessions.has(rawId);

      const tokenTooltipParts = [];
      if (netTokens > 0) tokenTooltipParts.push(`净消耗 ${fmtN(netTokens)}`);
      if (inputTok > 0) tokenTooltipParts.push(`输入 ${fmtN(inputTok)}`);
      if (cacheWriteTok > 0) tokenTooltipParts.push(`缓存写 ${fmtN(cacheWriteTok)}`);
      if (completionTok > 0) tokenTooltipParts.push(`输出 ${fmtN(completionTok)}`);
      if (cacheReadTok > 0) tokenTooltipParts.push(`${cacheWriteTok > 0 ? "缓存读" : "缓存"} ${fmtN(cacheReadTok)}`);
      const rowTitle = [
        agentName,
        wsPath,
        modelName,
        tokenTooltipParts.join(" · "),
        fullId,
      ]
        .filter(Boolean)
        .join(" · ");

      const metaParts = [];
      metaParts.push(`<span class="sess-agent-name">${escapeHtml(agentName)}</span>`);
      if (wsLeaf && wsLeaf !== "默认工作区") {
        metaParts.push(
          `<span class="sess-ws" title="${escapeHtml(wsPath || wsLeaf)}">${escapeHtml(wsLeaf)}</span>`,
        );
      }
      if (netTokens > 0) {
        metaParts.push(`<span class="sess-tok">${fmtN(netTokens)} Tokens</span>`);
      }
      if (cacheReadTok > 0) {
        metaParts.push(`<span class="sess-cache">缓存 ${fmtN(cacheReadTok)}</span>`);
      }

      const deleteBtn = deletable
        ? `<button type="button" class="text icon sm-del" title="删除这个会话" aria-label="删除这个会话" onclick="event.stopPropagation();askDeleteSessions(this.closest('.row.sess').dataset.id)">
             <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>
           </button>`
        : `<span class="sm-del-space" aria-hidden="true"></span>`;
      const check = deletable
        ? `<input type="checkbox" class="sm-check" ${picked ? "checked" : ""} aria-label="选择这个会话" onclick="event.stopPropagation()" onchange="pickSession(this.closest('.row.sess').dataset.id, this.checked)">`
        : `<span class="sm-check-space"></span>`;
      const deferredClass = index >= SESSION_DEFER_AFTER_INDEX ? " sess-deferred" : "";

      return `
        <div class="row sess${deferredClass}" data-id="${fullId}" data-agent="${escapeHtml(rawProvider)}" title="${escapeHtml(rowTitle)}">
          ${check}
          <span class="sess-agent-ic" aria-hidden="true">${getAgentIcon(rawProvider, 18)}</span>
          <div class="who">
            <div class="name" title="${prompt}">${prompt}</div>
            <div class="sub sess-meta">${metaParts.join('<span class="sess-sep" aria-hidden="true">·</span>')}</div>
          </div>
          ${modelName ? `<span class="model" title="${modelName}">${modelName}</span>` : ""}
          <time class="when">${escapeHtml(timeStr)}</time>
          ${deleteBtn}
        </div>
      `;
    })
    .join("");

  const moreHtml =
    hiddenCount > 0
      ? `<button type="button" class="row sess-more" onclick="expandSessionList()">
           <span>展开更多会话（剩余 ${hiddenCount.toLocaleString()} 个）</span>
         </button>`
      : "";

  container.innerHTML = `<div class="list sessions-flat">${itemsHtml}${moreHtml}</div>`;
  sessionsRenderedAt = Date.now();
  syncSessionPickUi();
}

function expandSessionList() {
  sessionVisibleLimit += SESSION_LIST_STEP;
  filterSessionsList();
}

function cleanSessionTitleText(raw) {
  const s = String(raw || "");
  if (!s.trim()) return "";
  const cmdMatch = /<command-name>\s*([^<]+?)\s*<\/command-name>/i.exec(s);
  let cleaned = s
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, " ")
    .replace(/<command-args>([\s\S]*?)<\/command-args>/gi, " $1 ")
    .replace(/<command-name>\s*([^<]+?)\s*<\/command-name>/gi, " $1 ")
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9_-]*(?:\s[^>]*)?>/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned && cmdMatch) cleaned = cmdMatch[1].trim();
  return cleaned;
}

function sessionRecencyValue(s) {
  return (
    s.last_activity_at_ms ||
    s.time_updated ||
    s.updatedAt ||
    s.recencyAt ||
    s.createdAt ||
    0
  );
}

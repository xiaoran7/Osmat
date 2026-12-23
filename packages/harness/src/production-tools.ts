import type {
  AndroidMediaControlAction,
  CodeOutlineSymbol,
  DeclarativeMemoryStorePort,
  DesktopActAction,
  DesktopInspectAction,
  ExtendedHostToolHandlers,
  FileCheckpointRecord,
  GrepSearchMatch,
  HarnessDecision,
  MemoryTargetFile,
  SkillCategory,
  SkillsRegistryPort,
  SymbolSearchHit,
  TerminalEngineKind,
  TodoChecklistItem,
  TodoChecklistStatus,
  WireImageAttachment,
  WireToolCall,
  WorkspaceOperations,
} from '@osmat/protocol';
import { checkNoSleepPollingCommand } from './omo-guards.js';
import { globToRegExp } from './production-tool-schemas.js';

export {
  PRODUCTION_CODEMODE_DTS,
  buildExtendedDeviceAndStateSchemas,
  buildSearchToolSchemas,
  buildToolSearchSchema,
  buildUnifiedDiffPatch,
  globToRegExp,
} from './production-tool-schemas.js';

/**
 * Osmat v2.0 Extended Production Tool Dispatcher (tools #2-#3, #8, #10-#19).
 * Browser & Node isomorphic TypeScript (zero `node:*` imports).
 * Author: Tanner
 */

export interface ToolDispatchOutcome {
  toolStatus: 'completed' | 'blocked' | 'failed';
  isError: boolean;
  recoverable?: boolean;
  content: string;
  images?: WireImageAttachment[];
  diffStat?: { additions: number; deletions: number; patch?: string };
  checkpoint?: FileCheckpointRecord;
  todosUpdated?: TodoChecklistItem[];
  pauseForApproval?: { code: string; reason: string };
  guardTriggered?: string;
  modifiedPath?: string;
  modifiedPaths?: string[];
  readPath?: string;
  invalidateFileCaches?: boolean;
}

const ISO_OUTLINE_LINE_RE =
  /^\s*(export\s+(?:default\s+)?)?(?:async\s+)?(?:(function|class|interface|type|enum|const|struct|trait|impl|fn|def)\s+([A-Za-z_][A-Za-z0-9_]*))/;

function extractIsomorphicOutline(content: string): CodeOutlineSymbol[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const symbols: CodeOutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const m = ISO_OUTLINE_LINE_RE.exec(line);
    if (!m) continue;
    const rawKind = m[2]!;
    const name = m[3]!;
    const kind: CodeOutlineSymbol['kind'] =
      rawKind === 'fn' || rawKind === 'def'
        ? 'function'
        : (rawKind as CodeOutlineSymbol['kind']);
    symbols.push({
      name,
      kind,
      line: i + 1,
      exported: Boolean(m[1]) || /^\s*pub(?:\([^)]*\))?\s+/.test(line),
      signature: line.trim().slice(0, 140),
    });
    if (symbols.length >= 200) break;
  }
  return symbols;
}

const RECOVERABLE_PHONE_ACT_CODES = new Set([
  'NOT_FOUND',
  'STALE_ELEMENT',
  'USER_UNLOCK_REQUIRED',
  'SHIZUKU_DISARMED',
]);

const CASHIER_ACTION_RE =
  /(?:立即支付|确认付款|确认支付|立即付款|去支付|去付款|一键支付|免密支付|输入支付密码|请输入支付密码|塞钱进红包|(?:支付|付款)\s*[¥￥$]|\b(?:pay\s+now|confirm\s+payment|submit\s+payment)\b)/i;

function isSafeIsomorphicPublicUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    /^\d+$/.test(host) ||
    /^0x[0-9a-f]+$/i.test(host) ||
    /^0\d+(?:\.\d+){1,3}$/.test(host)
  ) {
    return false;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (octets.some((n) => n < 0 || n > 255)) return false;
    const [a, b] = [octets[0]!, octets[1]!];
    if (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return false;
    }
    return true;
  }
  if (host.includes(':')) {
    const lower = host.split('%')[0]!;
    if (
      lower === '::' ||
      lower === '::1' ||
      /^0+(?::0+)*:(?:0+|0*1)$/.test(lower) ||
      /^::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})?$/.test(lower) ||
      /^::\d+\.\d+\.\d+\.\d+$/.test(lower) ||
      lower.startsWith('::ffff:') ||
      lower.startsWith('64:ff9b:') ||
      lower.startsWith('2001:0:') ||
      lower.startsWith('2001::') ||
      lower.startsWith('2002:') ||
      /^f[cd][0-9a-f]{0,2}:/.test(lower) ||
      /^fe[89abcf][0-9a-f]:/.test(lower) ||
      /^ff[0-9a-f]{2}:/.test(lower)
    ) {
      return false;
    }
  }
  return true;
}

async function readBoundedResponseText(resp: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const raw = await resp.text();
    return raw.length > maxBytes ? { text: raw.slice(0, maxBytes), truncated: true } : { text: raw, truncated: false };
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parts: string[] = [];
  let totalBytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (totalBytes + value.byteLength > maxBytes) {
        const remain = maxBytes - totalBytes;
        if (remain > 0) {
          parts.push(decoder.decode(value.subarray(0, remain), { stream: false }));
          totalBytes += remain;
        } else {
          parts.push(decoder.decode());
        }
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      parts.push(decoder.decode(value, { stream: true }));
      totalBytes += value.byteLength;
    }
    if (!truncated) parts.push(decoder.decode());
  } finally {
    reader.releaseLock();
  }
  return { text: parts.join(''), truncated };
}

function defaultPhoneActHint(code: string): string {
  switch (code) {
    case 'NOT_FOUND':
      return 'Target element not found on current screen. Call phone_screen_observe to inspect fresh indexed nodes.';
    case 'STALE_ELEMENT':
      return 'UI tree changed since last observation. Call phone_screen_observe for updated element indices.';
    case 'USER_UNLOCK_REQUIRED':
      return 'Device keyguard is locked. Ask the user to unlock the screen, then retry.';
    case 'SHIZUKU_DISARMED':
      return 'Shizuku service is not armed yet. Ask the user to grant/arm Shizuku or probe again once enabled.';
    default:
      return 'Re-observe the screen state before retrying.';
  }
}

function stripHtmlToReadableText(rawHtml: string): string {
  return rawHtml
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function desktopActError(input: Record<string, unknown>): string | undefined {
  const { action, value, keys, mode, button } = input;
  if ((typeof value === 'string' && value.includes('\0')) || (typeof keys === 'string' && keys.includes('\0'))) {
    return 'Windows input cannot contain U+0000.';
  }
  if (action === 'set_value_uia' && typeof value !== 'string') {
    return 'set_value_uia requires a string value. Use "" only to clear the field.';
  }
  if (action === 'set_value_uia' || action === 'invoke_uia') {
    if (![input.refId, input.automationId, input.name].some(v => typeof v === 'string' && v.trim())) {
      return 'A UIA selector (refId, automationId or name) is required.';
    }
  }
  if (action === 'send_keys') {
    if (typeof keys !== 'string' || !keys.length) return 'send_keys requires a non-empty keys string.';
    if (mode !== undefined && mode !== 'text' && mode !== 'hotkey') return 'Invalid send_keys mode.';
  }
  if (action === 'click_point' && button !== undefined && button !== 'left' && button !== 'right' && button !== 'double') {
    return 'Invalid click_point button.';
  }
  if (action === 'scroll_point') {
    const deltas = [input.deltaX, input.deltaY].filter(v => v !== undefined);
    if (!deltas.every(Number.isFinite) || !deltas.some(v => Math.round(Number(v)) !== 0)) {
      return 'scroll_point requires a non-zero deltaX or deltaY.';
    }
  }
}

export async function dispatchDesktopTool(
  name: 'desktop_inspect' | 'desktop_act',
  input: Record<string, unknown>,
  hostHandlers: ExtendedHostToolHandlers | undefined,
  allowImages: boolean,
): Promise<ToolDispatchOutcome> {
  if (name === 'desktop_inspect') {
    const action: DesktopInspectAction =
      input.action === 'inspect_uia' || input.action === 'capture_window' ? input.action : 'list_windows';
    const hwnd = typeof input.hwnd === 'string' && input.hwnd.trim() ? input.hwnd.trim() : undefined;
    if (hostHandlers?.desktopInspect) {
      const res = { ...(await hostHandlers.desktopInspect({ action, hwnd })) };
      const ok = res.ok !== false;
      let images: WireImageAttachment[] | undefined;
      if (typeof res.screenshotPngBase64 === 'string' && res.screenshotPngBase64) {
        const b64 = res.screenshotPngBase64;
        delete res.screenshotPngBase64;
        if (allowImages) {
          res.screenshotAttached = true;
          images = [{ mediaType: 'image/png', dataBase64: b64, name: `window-${hwnd ?? 'capture'}.png` }];
        }
      }
      return { toolStatus: ok ? 'completed' : 'failed', isError: !ok, ...(images ? { images } : {}), content: JSON.stringify(res) };
    }
    return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: false, action, driverAvailable: false, detail: 'Windows Desktop UIA/PrintWindow host driver is not attached.' }) };
  }

  const validActs = new Set<DesktopActAction>(['focus_window', 'invoke_uia', 'set_value_uia', 'click_point', 'scroll_point', 'drag_point', 'send_keys']);
  const rawAct = typeof input.action === 'string' ? input.action : '';
  if (!validActs.has(rawAct as DesktopActAction)) {
    return { toolStatus: 'failed', isError: true, content: `Unsupported desktop_act action "${rawAct}".` };
  }
  const hwnd = typeof input.hwnd === 'string' || typeof input.hwnd === 'number' ? String(input.hwnd).trim() : '';
  if (!/^\d+$/.test(hwnd) || !Number.isSafeInteger(Number(hwnd)) || Number(hwnd) <= 0) {
    return { toolStatus: 'failed', isError: true, content: 'desktop_act requires a valid window handle "hwnd".' };
  }
  const error = desktopActError(input);
  if (error) return { toolStatus: 'failed', isError: true, content: error };
  if (hostHandlers?.desktopAct) {
    const res = await hostHandlers.desktopAct({
      action: rawAct as DesktopActAction,
      hwnd,
      refId: typeof input.refId === 'string' ? input.refId : undefined,
      automationId: typeof input.automationId === 'string' ? input.automationId : undefined,
      name: typeof input.name === 'string' ? input.name : undefined,
      value: typeof input.value === 'string' ? input.value : undefined,
      x: typeof input.x === 'number' ? input.x : undefined,
      y: typeof input.y === 'number' ? input.y : undefined,
      toX: typeof input.toX === 'number' ? input.toX : undefined,
      toY: typeof input.toY === 'number' ? input.toY : undefined,
      deltaY: typeof input.deltaY === 'number' ? input.deltaY : undefined,
      deltaX: typeof input.deltaX === 'number' ? input.deltaX : undefined,
      button: input.button === 'right' || input.button === 'double' ? input.button : 'left',
      keys: typeof input.keys === 'string' ? input.keys : undefined,
      mode: input.mode === 'hotkey' ? 'hotkey' : 'text',
    });
    const ok = res.ok !== false;
    return { toolStatus: ok ? 'completed' : 'failed', isError: !ok, content: JSON.stringify(res) };
  }
  return { toolStatus: 'failed', isError: true, content: JSON.stringify({ ok: false, action: rawAct, driverAvailable: false, error: 'Windows desktop actuation driver is not attached in this runtime.' }) };
}

export async function dispatchExtendedProductionTool(params: {
  call: WireToolCall;
  decision: HarnessDecision;
  workspace: WorkspaceOperations;
  hostHandlers?: ExtendedHostToolHandlers;
  memoryStore: DeclarativeMemoryStorePort;
  skillsRegistry: SkillsRegistryPort;
  signal?: AbortSignal;
}): Promise<ToolDispatchOutcome | null> {
  const { call, decision, workspace, hostHandlers, memoryStore, skillsRegistry, signal } = params;
  const input = call.input;

  if (call.name === 'glob_files') {
    const pattern = String(input.pattern ?? '**/*').trim() || '**/*';
    const subPath = typeof input.subPath === 'string' && input.subPath.trim() ? input.subPath.trim() : undefined;
    if (hostHandlers?.globFiles) {
      const hostRes = await hostHandlers.globFiles({ pattern, subPath });
      const files = Array.isArray(hostRes) ? hostRes : hostRes.files;
      return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: true, pattern, count: files.length, files }) };
    }
    const entries = await workspace.listFiles(subPath);
    const re = globToRegExp(pattern);
    const subPrefix = subPath ? `${subPath}/` : '';
    const matched: string[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const raw = entries[i]!.path;
      const p = raw.indexOf('\\') === -1 ? raw : raw.replace(/\\/g, '/');
      if (re.test(p)) {
        matched.push(p);
      } else if (subPrefix && p.startsWith(subPrefix) && re.test(p.slice(subPrefix.length))) {
        matched.push(p);
      }
    }
    return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: true, pattern, count: matched.length, files: matched }) };
  }

  if (call.name === 'grep_search') {
    const query = String(input.query ?? '');
    if (!query) return { toolStatus: 'failed', isError: true, content: 'grep_search requires a non-empty "query".' };
    const isRegex = Boolean(input.isRegex);
    const subPath = typeof input.subPath === 'string' && input.subPath.trim() ? input.subPath.trim() : undefined;
    const maxResults = Math.max(1, Math.min(500, typeof input.maxResults === 'number' ? input.maxResults : 50));

    if (hostHandlers?.grepSearch) {
      const hostRes = await hostHandlers.grepSearch({ query, isRegex, subPath, maxResults });
      const matches = Array.isArray(hostRes) ? hostRes : hostRes.matches;
      return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: true, query, count: matches.length, matches }) };
    }

    if (!isRegex && query.indexOf('\n') !== -1) {
      return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: true, query, count: 0, truncated: false, matches: [] }) };
    }

    let matcher: RegExp;
    let preFilter: RegExp | null;
    try {
      matcher = isRegex ? new RegExp(query) : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      // Skip whole-file preFilter when regex uses '$' line-end anchors so CRLF '\r\n' files never false-negative.
      preFilter = isRegex ? (query.includes('$') ? null : new RegExp(query, 'm')) : matcher;
    } catch (err) {
      return { toolStatus: 'failed', isError: true, content: `Invalid regex "${query}": ${err instanceof Error ? err.message : String(err)}` };
    }

    const files = await workspace.listFiles(subPath);
    const matches: GrepSearchMatch[] = [];
    let truncated = false;
    const BATCH_SIZE = 16;

    for (let base = 0; base < files.length; base += BATCH_SIZE) {
      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
      const batchEnd = Math.min(files.length, base + BATCH_SIZE);
      const reads = await Promise.all(
        files.slice(base, batchEnd).map((file) =>
          workspace.readFile({ path: file.path, offsetLine: 1, limitLines: 5000 }).then((readRes) => ({ file, readRes })),
        ),
      );
      for (let r = 0; r < reads.length; r += 1) {
        if (matches.length >= maxResults) {
          truncated = true;
          break;
        }
        const { file, readRes } = reads[r]!;
        if (!readRes.ok) continue;
        if (readRes.truncated) truncated = true;
        if (preFilter && !preFilter.test(readRes.content)) continue;
        const text = readRes.content;
        let lineNum = 1;
        let pos = 0;
        while (pos <= text.length) {
          const nl = text.indexOf('\n', pos);
          const rawSlice = nl === -1 ? text.slice(pos) : text.slice(pos, nl);
          const lineText = rawSlice.endsWith('\r') ? rawSlice.slice(0, -1) : rawSlice;
          if (matcher.test(lineText)) {
            matches.push({ path: file.path, line: lineNum, text: lineText.slice(0, 240) });
            if (matches.length >= maxResults) {
              truncated = true;
              break;
            }
          }
          if (nl === -1) break;
          pos = nl + 1;
          lineNum += 1;
        }
      }
    }
    return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: true, query, count: matches.length, truncated, matches }) };
  }

  if (call.name === 'code_outline') {
    const rawPath = String(input.path ?? '').trim();
    if (!rawPath) return { toolStatus: 'failed', isError: true, content: 'code_outline requires a non-empty "path".' };
    if (hostHandlers?.codeOutline) {
      const res = await hostHandlers.codeOutline({ path: rawPath });
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }
    const readRes = await workspace.readFile({ path: rawPath, offsetLine: 1, limitLines: 4000, withHashlines: false });
    if (!readRes.ok) {
      return { toolStatus: 'failed', isError: true, content: JSON.stringify({ ok: false, path: rawPath, symbols: [], error: readRes.error ?? 'Read failed' }) };
    }
    const symbols = extractIsomorphicOutline(readRes.content);
    return {
      toolStatus: 'completed',
      isError: false,
      content: JSON.stringify({ ok: true, path: readRes.path, totalLines: readRes.totalLines, count: symbols.length, symbols }),
    };
  }

  if (call.name === 'symbol_search') {
    const query = String(input.query ?? '').trim();
    if (!query) return { toolStatus: 'failed', isError: true, content: 'symbol_search requires a non-empty "query".' };
    const subPath = typeof input.subPath === 'string' && input.subPath.trim() ? input.subPath.trim() : undefined;
    const maxResults = Math.max(1, Math.min(200, typeof input.maxResults === 'number' ? input.maxResults : 40));
    if (hostHandlers?.symbolSearch) {
      const res = await hostHandlers.symbolSearch({ query, subPath, maxResults });
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }
    const lowerQ = query.toLowerCase();
    const files = await workspace.listFiles(subPath);
    const hits: SymbolSearchHit[] = [];
    let truncated = false;
    for (const f of files) {
      if (!/\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|kt|java|go)$/i.test(f.path)) continue;
      const readRes = await workspace.readFile({ path: f.path, offsetLine: 1, limitLines: 2500, withHashlines: false });
      if (!readRes.ok) continue;
      for (const sym of extractIsomorphicOutline(readRes.content)) {
        if (sym.name.toLowerCase().includes(lowerQ)) {
          hits.push({ path: f.path, name: sym.name, kind: sym.kind, line: sym.line, exported: sym.exported, signature: sym.signature });
          if (hits.length >= maxResults) {
            truncated = true;
            break;
          }
        }
      }
      if (truncated) break;
    }
    return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: true, query, count: hits.length, truncated, hits }) };
  }

  if (call.name === 'termux_exec') {
    const command = String(input.command ?? '');
    const sleepCheck = checkNoSleepPollingCommand(command);
    if (decision.enabledGuards.includes('no-sleep-polling-guard') && !sleepCheck.allowed) {
      return {
        toolStatus: 'blocked',
        isError: true,
        guardTriggered: 'no-sleep-polling-guard',
        content: `[GUARD:no-sleep-polling-guard] ${sleepCheck.reason ?? 'Sleep polling loops are prohibited.'}`,
      };
    }
    const engine: TerminalEngineKind =
      input.engine === 'shizuku-shell' || input.engine === 'builtin-shell' || input.engine === 'termux'
        ? input.engine
        : 'termux';
    const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : undefined;

    if (hostHandlers?.execTermux) {
      const res = await hostHandlers.execTermux({ command, cwd, engine });
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, invalidateFileCaches: true, content: JSON.stringify(res) };
    }

    return {
      toolStatus: 'failed',
      isError: true,
      content: JSON.stringify({
        ok: false,
        code: 'TERMUX_BRIDGE_UNAVAILABLE',
        engine,
        error: 'Embedded Android Termux bridge is not attached in this host runtime; use exec_shell for workspace commands.',
      }),
    };
  }

  if (call.name === 'phone_screen_launch') {
    const packageName = String(input.packageName ?? '').trim();
    const displayMode = input.displayMode === 'main_screen' ? 'main_screen' : 'virtual_display';
    if (hostHandlers?.phoneScreenLaunch) {
      const res = await hostHandlers.phoneScreenLaunch({ packageName, displayMode });
      const ok = res.ok !== false;
      return { toolStatus: ok ? 'completed' : 'failed', isError: !ok, content: JSON.stringify(res) };
    }
    return {
      toolStatus: 'completed',
      isError: false,
      recoverable: true,
      content: JSON.stringify({
        ok: false,
        recoverable: true,
        code: 'SHIZUKU_DISARMED',
        packageName,
        displayMode,
        hint: 'Phone screen bridge not connected in this host; connect Android Edge or arm Shizuku.',
      }),
    };
  }

  if (call.name === 'phone_screen_observe') {
    const displayId = typeof input.displayId === 'number' ? input.displayId : undefined;
    const includeScreenshot = Boolean(input.includeScreenshot);
    if (hostHandlers?.phoneScreenObserve) {
      const rawRes = { ...(await hostHandlers.phoneScreenObserve({ displayId, includeScreenshot })) };
      let guardTriggered: string | undefined;
      let images: WireImageAttachment[] | undefined;
      if ('screenshotBase64' in rawRes && typeof rawRes.screenshotBase64 === 'string' && rawRes.screenshotBase64) {
        if (decision.enabledGuards.includes('multimodal-context-firewall')) {
          delete rawRes.screenshotBase64;
          rawRes.multimodalFirewallStripped = true;
          guardTriggered = 'multimodal-context-firewall';
        } else {
          const b64 = rawRes.screenshotBase64;
          delete rawRes.screenshotBase64;
          rawRes.screenshotAttached = true;
          images = [{ mediaType: 'image/png', dataBase64: b64, name: 'phone-screen.png' }];
        }
      }
      return {
        toolStatus: 'completed',
        isError: false,
        ...(guardTriggered ? { guardTriggered } : {}),
        ...(images ? { images } : {}),
        content: JSON.stringify(rawRes),
      };
    }
    return {
      toolStatus: 'completed',
      isError: false,
      recoverable: true,
      content: JSON.stringify({
        ok: false,
        recoverable: true,
        code: 'SHIZUKU_DISARMED',
        hint: 'Android UI observer bridge not attached; verify device connection or arm Shizuku.',
      }),
    };
  }

  if (call.name === 'phone_screen_act') {
    const actions = Array.isArray(input.actions) ? input.actions.map((a) => String(a)) : [];
    const displayId = typeof input.displayId === 'number' ? input.displayId : undefined;

    if (actions.some((act) => CASHIER_ACTION_RE.test(act))) {
      const reason = 'CashierHardFence triggered: payment action intercepted and handed off to owner on physical main screen.';
      return {
        toolStatus: 'blocked',
        isError: false,
        recoverable: false,
        guardTriggered: 'financial-checkout-fence',
        pauseForApproval: { code: 'CASHIER_HARD_FENCE_BLOCKED', reason },
        content: JSON.stringify({ ok: false, recoverable: false, code: 'CASHIER_HARD_FENCE_BLOCKED', hint: reason }),
      };
    }

    if (hostHandlers?.phoneScreenAct) {
      const res = await hostHandlers.phoneScreenAct({ actions, displayId });
      const code = String(res.code ?? (res.ok ? 'OK' : 'EXECUTION_FAILED'));

      if (code === 'CASHIER_HARD_FENCE_BLOCKED' || res.cashierBlocked === true) {
        const reason =
          res.hint ??
          'CashierHardFence triggered: payment/checkout screen blocked from automated actuation and handed off to physical main screen.';
        return {
          toolStatus: 'blocked',
          isError: false,
          recoverable: false,
          guardTriggered: 'financial-checkout-fence',
          pauseForApproval: { code: 'CASHIER_HARD_FENCE_BLOCKED', reason },
          content: JSON.stringify({ ...res, ok: false, recoverable: false, code: 'CASHIER_HARD_FENCE_BLOCKED', hint: reason }),
        };
      }

      if (!res.ok && (res.recoverable === true || RECOVERABLE_PHONE_ACT_CODES.has(code))) {
        return {
          toolStatus: 'completed',
          isError: false,
          recoverable: true,
          content: JSON.stringify({ ...res, ok: false, recoverable: true, code, hint: res.hint ?? defaultPhoneActHint(code) }),
        };
      }

      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }

    return {
      toolStatus: 'completed',
      isError: false,
      recoverable: true,
      content: JSON.stringify({ ok: false, recoverable: true, code: 'SHIZUKU_DISARMED', hint: defaultPhoneActHint('SHIZUKU_DISARMED') }),
    };
  }

  if (call.name === 'android_media_control') {
    const validActions = new Set(['status', 'play_pause', 'next', 'previous', 'volume_up', 'volume_down']);
    const action: AndroidMediaControlAction = validActions.has(String(input.action))
      ? (String(input.action) as AndroidMediaControlAction)
      : 'status';
    if (hostHandlers?.androidMediaControl) {
      const res = await hostHandlers.androidMediaControl({ action });
      const ok = res.ok !== false;
      return { toolStatus: ok ? 'completed' : 'failed', isError: !ok, content: JSON.stringify(res) };
    }
    return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: false, action, detail: 'Android MediaSession host bridge is not connected.' }) };
  }

  if (call.name === 'desktop_inspect' || call.name === 'desktop_act') {
    return dispatchDesktopTool(call.name, input, hostHandlers, !decision.enabledGuards.includes('multimodal-context-firewall'));
  }

  if (call.name === 'todo_write') {
    const rawTodos = Array.isArray(input.todos) ? input.todos : [];
    const normalizedTodos: TodoChecklistItem[] = rawTodos.map((item, idx) => {
      const rec = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const rawStatus = String(rec.status ?? 'pending');
      const status: TodoChecklistStatus = rawStatus === 'in_progress' || rawStatus === 'completed' ? rawStatus : 'pending';
      return {
        id: String(rec.id ?? `todo-${idx + 1}`).trim() || `todo-${idx + 1}`,
        title: String(rec.title ?? `Step ${idx + 1}`).trim(),
        status,
      };
    });
    hostHandlers?.onTodoUpdate?.(normalizedTodos);
    const counts = {
      pending: normalizedTodos.filter((t) => t.status === 'pending').length,
      in_progress: normalizedTodos.filter((t) => t.status === 'in_progress').length,
      completed: normalizedTodos.filter((t) => t.status === 'completed').length,
    };
    return { toolStatus: 'completed', isError: false, todosUpdated: normalizedTodos, content: JSON.stringify({ ok: true, count: normalizedTodos.length, counts, todos: normalizedTodos }) };
  }

  if (call.name === 'memory_manage') {
    const action = input.action === 'add' || input.action === 'patch' || input.action === 'remove' ? input.action : 'read';
    const target: MemoryTargetFile = input.target === 'USER.md' ? 'USER.md' : 'MEMORY.md';
    const res = memoryStore.mutate({
      action,
      target,
      content: typeof input.content === 'string' ? input.content : undefined,
      oldText: typeof input.oldText === 'string' ? input.oldText : undefined,
    });
    if (res.ok && action !== 'read') hostHandlers?.onMemoryMutated?.(res.state);
    const { state, entries, ...receipt } = res;
    const query = String(input.query ?? '').toLowerCase().trim();
    const result = action === 'read'
      ? { ...receipt, entries: query ? entries.filter(text => text.toLowerCase().includes(query)) : entries }
      : receipt;
    return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(result) };
  }

  if (call.name === 'skill_view') {
    const skillId = String(input.skillId ?? input.id ?? '').trim();
    const skill = skillsRegistry.view(skillId);
    if (!skill) {
      return { toolStatus: 'failed', isError: true, content: JSON.stringify({ ok: false, error: `Skill "${skillId}" not found.`, available: skillsRegistry.list().map((s) => s.id) }) };
    }
    return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: true, skill }) };
  }

  if (call.name === 'skill_manage') {
    const action = String(input.action ?? 'list');
    if (action === 'list') {
      const skills = skillsRegistry.list();
      return { toolStatus: 'completed', isError: false, content: JSON.stringify({ ok: true, count: skills.length, skills }) };
    }
    if (action === 'create') {
      const res = skillsRegistry.create({
        id: typeof input.id === 'string' ? input.id : undefined,
        name: String(input.name ?? input.id ?? 'Custom Skill'),
        category: typeof input.category === 'string' ? (input.category as SkillCategory) : 'custom',
        summary: String(input.summary ?? input.name ?? ''),
        content: String(input.content ?? ''),
      });
      if (res.ok) hostHandlers?.onSkillMutated?.(skillsRegistry.list());
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }
    if (action === 'patch') {
      const res = skillsRegistry.patch(String(input.id ?? ''), {
        ...(typeof input.name === 'string' ? { name: input.name } : {}),
        ...(typeof input.category === 'string' ? { category: input.category as SkillCategory } : {}),
        ...(typeof input.summary === 'string' ? { summary: input.summary } : {}),
        ...(typeof input.content === 'string' ? { content: input.content } : {}),
        ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
        ...(typeof input.autoLoad === 'boolean' ? { autoLoad: input.autoLoad } : {}),
      });
      if (res.ok) hostHandlers?.onSkillMutated?.(skillsRegistry.list());
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }
    if (action === 'toggle') {
      const skillId = String(input.id ?? '').trim();
      const existing = skillsRegistry.view(skillId);
      const nextEnabled = typeof input.enabled === 'boolean' ? input.enabled : !(existing?.enabled ?? true);
      const res = skillsRegistry.toggle(skillId, nextEnabled);
      if (res.ok) hostHandlers?.onSkillMutated?.(skillsRegistry.list());
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }
    if (action === 'delete') {
      const res = skillsRegistry.delete(String(input.id ?? ''));
      if (res.ok) hostHandlers?.onSkillMutated?.(skillsRegistry.list());
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }
    return { toolStatus: 'failed', isError: true, content: `Unsupported skill_manage action "${action}".` };
  }

  if (call.name === 'web_fetch') {
    const url = String(input.url ?? '').trim();
    const maxChars = Math.max(500, Math.min(100_000, typeof input.maxChars === 'number' ? input.maxChars : 16_000));
    if (hostHandlers?.webFetch) {
      const res = await hostHandlers.webFetch({ url, maxChars });
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }
    if (!isSafeIsomorphicPublicUrl(url)) {
      return { toolStatus: 'blocked', isError: true, content: JSON.stringify({ ok: false, url, blocked: true, code: 'SSRF_BLOCKED', error: 'Only safe public http(s) URLs are allowed.' }) };
    }
    let currentUrl = url;
    let resp: Response | undefined;
    let settled = false;
    for (let hop = 0; hop <= 3; hop += 1) {
      const hopTimeout = AbortSignal.timeout(15_000);
      const hopSignal = signal ? AbortSignal.any([signal, hopTimeout]) : hopTimeout;
      resp = await globalThis.fetch(currentUrl, { redirect: 'manual', signal: hopSignal });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => undefined);
        const loc = resp.headers.get('location');
        if (!loc) { settled = true; break; }
        if (hop >= 3) {
          return { toolStatus: 'failed', isError: true, content: JSON.stringify({ ok: false, url, error: 'Too many redirects.' }) };
        }
        const nextUrl = new URL(loc, currentUrl).toString();
        if (!isSafeIsomorphicPublicUrl(nextUrl)) {
          return { toolStatus: 'blocked', isError: true, content: JSON.stringify({ ok: false, url, blocked: true, code: 'SSRF_BLOCKED', error: 'Redirect to private/local URL blocked.' }) };
        }
        currentUrl = nextUrl;
        continue;
      }
      settled = true;
      break;
    }
    if (!resp || !settled) {
      return { toolStatus: 'failed', isError: true, content: JSON.stringify({ ok: false, url, error: 'Too many redirects.' }) };
    }
    const contentType = resp.headers.get('content-type') ?? 'text/plain';
    const { text: rawBody, truncated: byteTrunc } = await readBoundedResponseText(resp, 1024 * 1024);
    const normalizedBody = /html/i.test(contentType) ? stripHtmlToReadableText(rawBody) : rawBody;
    const truncated = byteTrunc || normalizedBody.length > maxChars;
    const content = normalizedBody.length > maxChars ? normalizedBody.slice(0, maxChars) : normalizedBody;
    return { toolStatus: resp.ok ? 'completed' : 'failed', isError: !resp.ok, content: JSON.stringify({ ok: resp.ok, url: currentUrl, status: resp.status, contentType, truncated, content }) };
  }

  if (call.name === 'web_search') {
    const query = String(input.query ?? '').trim();
    const maxResults = Math.max(1, Math.min(12, typeof input.maxResults === 'number' ? Math.floor(input.maxResults) : 6));
    if (hostHandlers?.webSearch) {
      const res = await hostHandlers.webSearch({ query, maxResults });
      return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(res) };
    }
    return {
      toolStatus: 'failed',
      isError: true,
      content: JSON.stringify({ ok: false, query, results: [], error: 'Web search host executor is not attached in this runtime.' }),
    };
  }

  return null;
}

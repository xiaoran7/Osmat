/**
 * Osmat v2.0.0 Real ADB Screen, Media & Shell Executors (`adb-screen-executor.ts`).
 * - Executes `uiautomator dump`, `#1..#60` XML node parsing, CashierHardFence check,
 *   `input tap/swipe/text/keyevent`, `cmd media_session dispatch`, and allowlisted ADB shell commands
 * - Strictly `windowsHide: true` with bounded timeouts; returns honest `NO_ADB_DEVICE` when unplugged
 * Author: Tanner
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AndroidMediaControlAction,
  AndroidMediaControlResult,
  PhoneScreenActResult,
  PhoneScreenElementNode,
  PhoneScreenLaunchResult,
  PhoneScreenObserveResult,
} from '@osmat/protocol';
import {
  execAdbFile,
  listConnectedAdbDevicesFast,
  redactAdbSerial,
  type AdbCommandRunner,
  type AdbExecResult,
} from './android-apk-inspector.js';

export const NO_ADB_DEVICE_HINT =
  'No Android device connected over ADB. Connect USB/Wireless ADB or run directly on the Android client.';
export const NO_ADB_TERMINAL_STDERR =
  'No Android ADB device attached to host; open Osmat on your Android phone to use on-device Shizuku / Termux directly.';

const ADB_EXEC_TIMEOUT_MS = 8_000;
const ADB_MAX_BUFFER = 2 * 1024 * 1024;
const PKG_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/;
const CASHIER_RE =
  /(?:立即支付|确认付款|确认支付|立即付款|免密支付|输入支付密码|收银台|\b(?:pay\s+now|confirm\s+payment|submit\s+payment)\b)/i;
const ADB_FORBIDDEN_METACHAR_RE = /[\r\n\0;|&`$<>(){}\\]/;
const ADB_SAFE_FIRST_TOKEN_RE = /^[A-Za-z0-9._-]+$/;
const BLOCKED_ADB_FIRST_TOKENS = new Set([
  'rm', 'rmdir', 'mkfs', 'dd', 'reboot', 'shutdown', 'poweroff', 'fastboot',
  'su', 'magisk', 'flash_image', 'recovery', 'sh', 'ash', 'bash', 'dash', 'zsh',
  'eval', 'exec', 'source', 'chroot', 'mount', 'umount', 'insmod', 'rmmod', 'setenforce',
  'toybox', 'busybox', 'env', 'nice', 'nohup', 'setsid', 'timeout', 'stdbuf', 'xargs',
]);
const BLOCKED_ADB_SHELL_RE =
  /\b(?:rm\s+-[a-zA-Z]*r[a-zA-Z]*f?|mkfs|dd\s+if=|reboot|shutdown|poweroff|fastboot|su\b|magisk|flash_image|toybox\b|busybox\b|pm\s+(?:uninstall|clear|disable|install))\b/i;
const BLOCKED_FIND_FLAGS_RE = /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fprint0?|fls)\b/i;

export interface IndexedAdbNode extends PhoneScreenElementNode {
  cx: number;
  cy: number;
}

export interface AdbExecutorOptions {
  skipAdbProbe?: boolean;
  adbBinPath?: string;
  adbRunner?: AdbCommandRunner;
  signal?: AbortSignal;
}

let CACHED_ADB_BIN_PATH: string | null = null;

function resolveAdbBin(explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  if (CACHED_ADB_BIN_PATH !== null) return CACHED_ADB_BIN_PATH;
  const envAdb = process.env.ADB_PATH?.trim();
  if (envAdb && existsSync(envAdb)) { CACHED_ADB_BIN_PATH = envAdb; return envAdb; }
  const sdkRoot =
    process.env.ANDROID_HOME?.trim() ||
    process.env.ANDROID_SDK_ROOT?.trim() ||
    (process.platform === 'win32' && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk')
      : '');
  if (sdkRoot) {
    const candidate = join(sdkRoot, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
    if (existsSync(candidate)) { CACHED_ADB_BIN_PATH = candidate; return candidate; }
  }
  CACHED_ADB_BIN_PATH = 'adb';
  return 'adb';
}

export async function runAdbCommand(
  args: string[],
  opts: AdbExecutorOptions = {},
  timeoutMs = ADB_EXEC_TIMEOUT_MS,
): Promise<AdbExecResult> {
  if (opts.signal?.aborted) {
    return { stdout: '', stderr: 'Command aborted', exitCode: 130, aborted: true, timedOut: false };
  }
  const command = resolveAdbBin(opts.adbBinPath);
  return execAdbFile(
    { command, args, windowsHide: true, timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) },
    ADB_MAX_BUFFER,
    opts.adbRunner,
  );
}

export async function resolveOnlineAdbSerial(opts: AdbExecutorOptions = {}): Promise<string | null> {
  if (opts.signal?.aborted) return null;
  if (opts.skipAdbProbe && !opts.adbRunner) return null;
  const devices = await listConnectedAdbDevicesFast({
    skipAdbProbe: false,
    adbBinPath: opts.adbBinPath,
    adbRunner: opts.adbRunner,
    signal: opts.signal,
  });
  const online = devices.find((d) => d.state === 'device');
  return online ? online.serial : null;
}

export function isSafeAdbShellCommand(command: string): { safe: boolean; reason?: string } {
  if (ADB_FORBIDDEN_METACHAR_RE.test(command)) {
    return {
      safe: false,
      reason: 'ADB shell command rejected: newline, chaining, expansion, redirection, or subshell metacharacters are forbidden.',
    };
  }
  const trimmed = command.trim();
  if (!trimmed) return { safe: false, reason: 'Empty ADB shell command.' };
  const firstToken = (trimmed.split(/\s+/, 1)[0] ?? '').toLowerCase();
  if (!ADB_SAFE_FIRST_TOKEN_RE.test(firstToken) || BLOCKED_ADB_FIRST_TOKENS.has(firstToken) || BLOCKED_ADB_SHELL_RE.test(trimmed)) {
    return { safe: false, reason: 'Destructive, subshell, or root-escalation ADB shell command blocked by host allowlist.' };
  }
  if (firstToken === 'find' && BLOCKED_FIND_FLAGS_RE.test(trimmed)) {
    return { safe: false, reason: 'Destructive or command-executing find flags (-delete/-exec) blocked by host allowlist.' };
  }
  return { safe: true };
}

const XML_ATTR_SCAN_RE = /\b(package|text|content-desc|resource-id|class|clickable|focusable|bounds)="([^"]*)"/gi;
const BOUNDS_RE = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/;
const EDIT_TEXT_RE = /EditText/i;

function decodeXmlAttrVal(raw: string): string {
  if (raw.indexOf('&') === -1) return raw.trim();
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

export function parseUiAutomatorXml(xml: string, maxNodes = 60): {
  nodes: IndexedAdbNode[];
  foregroundPackage?: string;
  cashierDetected: boolean;
} {
  const nodes: IndexedAdbNode[] = [];
  let foregroundPackage: string | undefined;
  let cashierDetected = CASHIER_RE.test(xml);

  let cursor = xml.indexOf('<node');
  while (cursor !== -1 && nodes.length < maxNodes) {
    const afterName = xml.charCodeAt(cursor + 5);
    if (afterName !== 32 && afterName !== 9 && afterName !== 10 && afterName !== 13 && afterName !== 62 && afterName !== 47) {
      cursor = xml.indexOf('<node', cursor + 5);
      continue;
    }
    const endTag = xml.indexOf('>', cursor + 5);
    if (endTag === -1) break;
    const tag = xml.slice(cursor, endTag + 1);
    cursor = xml.indexOf('<node', endTag + 1);

    let pkg = '';
    let text = '';
    let desc = '';
    let resId = '';
    let cls = '';
    let clickable = false;
    let focusable = false;
    let bounds = '';

    XML_ATTR_SCAN_RE.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = XML_ATTR_SCAN_RE.exec(tag)) !== null) {
      const k = am[1]!.toLowerCase();
      const v = am[2]!;
      if (k === 'bounds') bounds = v.trim();
      else if (k === 'text') text = decodeXmlAttrVal(v);
      else if (k === 'content-desc') desc = decodeXmlAttrVal(v);
      else if (k === 'clickable') clickable = v === 'true';
      else if (k === 'focusable') focusable = v === 'true';
      else if (k === 'package') pkg = decodeXmlAttrVal(v);
      else if (k === 'resource-id') resId = decodeXmlAttrVal(v);
      else if (k === 'class') cls = decodeXmlAttrVal(v);
    }

    if (pkg && !foregroundPackage) foregroundPackage = pkg;
    const bMatch = BOUNDS_RE.exec(bounds);
    if (!bMatch) continue;

    const x1 = Number(bMatch[1]), y1 = Number(bMatch[2]), x2 = Number(bMatch[3]), y2 = Number(bMatch[4]);
    if (x2 <= x1 || y2 <= y1) continue;

    let label = text || desc;
    if (!label && resId) {
      const slash = resId.lastIndexOf('/');
      label = slash === -1 ? resId : resId.slice(slash + 1);
    }
    if (!label && !clickable && !focusable) continue;
    if (!cashierDetected && label && CASHIER_RE.test(label)) cashierDetected = true;

    const editable = EDIT_TEXT_RE.test(cls);
    const dot = cls.lastIndexOf('.');
    const shortRole = cls ? (dot === -1 ? cls : cls.slice(dot + 1)) : undefined;
    nodes.push({
      index: nodes.length + 1,
      label: label || shortRole || 'view',
      ...(shortRole ? { role: shortRole } : {}),
      bounds,
      clickable,
      editable,
      cx: Math.round((x1 + x2) / 2),
      cy: Math.round((y1 + y2) / 2),
    });
  }

  return { nodes, foregroundPackage, cashierDetected };
}

export function createAdbPhoneHandlers(opts: AdbExecutorOptions = {}) {
  let cachedNodes: IndexedAdbNode[] = [];
  let lastCashierDetected = false;

  const noDevice = <T extends Record<string, unknown>>(extra: T) => ({
    ok: false,
    recoverable: true,
    code: 'NO_ADB_DEVICE',
    hint: NO_ADB_DEVICE_HINT,
    ...extra,
  });

  const abortedResult = <T extends Record<string, unknown>>(extra: T) => ({
    ok: false,
    recoverable: true,
    aborted: true,
    code: 'ABORTED',
    hint: 'Command aborted',
    ...extra,
  });

  const withCallSignal = (signal?: AbortSignal): AdbExecutorOptions => {
    if (!signal) return opts;
    if (!opts.signal) return { ...opts, signal };
    return { ...opts, signal: AbortSignal.any([opts.signal, signal]) };
  };

  return {
    async phoneScreenLaunch(params: {
      packageName: string;
      displayMode?: 'main_screen' | 'virtual_display';
      signal?: AbortSignal;
    }): Promise<PhoneScreenLaunchResult | Record<string, unknown>> {
      const callOpts = withCallSignal(params.signal);
      const displayMode = params.displayMode === 'main_screen' ? 'main_screen' : 'virtual_display';
      if (callOpts.signal?.aborted) return abortedResult({ packageName: params.packageName, displayMode, status: 'aborted' });
      const serial = await resolveOnlineAdbSerial(callOpts);
      if (callOpts.signal?.aborted) return abortedResult({ packageName: params.packageName, displayMode, status: 'aborted' });
      if (!serial) return noDevice({ packageName: params.packageName, displayMode });
      if (!PKG_NAME_RE.test(params.packageName)) {
        return { ok: false, packageName: params.packageName, displayMode, status: 'invalid_package', hint: 'Invalid Android package name.' };
      }
      const res = await runAdbCommand(
        ['-s', serial, 'shell', 'monkey', '-p', params.packageName, '-c', 'android.intent.category.LAUNCHER', '1'],
        callOpts,
      );
      if (res.aborted || callOpts.signal?.aborted) {
        return abortedResult({ packageName: params.packageName, displayMode: 'main_screen', displayId: 0, status: 'aborted' });
      }
      return {
        ok: res.exitCode === 0,
        packageName: params.packageName,
        displayMode: 'main_screen',
        displayId: 0,
        status: res.exitCode === 0 ? 'launched_via_adb' : 'launch_failed',
        ...(res.exitCode !== 0 ? { hint: res.stderr.trim() || res.stdout.trim() } : {}),
      };
    },

    async phoneScreenObserve(params: {
      displayId?: number;
      includeScreenshot?: boolean;
      signal?: AbortSignal;
    }): Promise<PhoneScreenObserveResult | Record<string, unknown>> {
      const callOpts = withCallSignal(params.signal);
      if (callOpts.signal?.aborted) return abortedResult({ displayId: params.displayId ?? 0 });
      const serial = await resolveOnlineAdbSerial(callOpts);
      if (callOpts.signal?.aborted) return abortedResult({ displayId: params.displayId ?? 0 });
      if (!serial) return noDevice({ displayId: params.displayId ?? 0 });

      const dump = await runAdbCommand(
        ['-s', serial, 'shell', 'rm -f /data/local/tmp/osmat_ui.xml && uiautomator dump /data/local/tmp/osmat_ui.xml >/dev/null 2>&1 && cat /data/local/tmp/osmat_ui.xml'],
        callOpts,
      );
      if (dump.aborted || callOpts.signal?.aborted) return abortedResult({ displayId: params.displayId ?? 0 });
      if (dump.exitCode !== 0 || !dump.stdout.includes('<hierarchy')) {
        return {
          ok: false,
          recoverable: true,
          code: 'UI_DUMP_FAILED',
          displayId: params.displayId ?? 0,
          hint: dump.stderr.trim() || 'uiautomator dump returned empty hierarchy.',
        };
      }

      const parsed = parseUiAutomatorXml(dump.stdout, 60);
      cachedNodes = parsed.nodes;
      lastCashierDetected = parsed.cashierDetected;
      const elements: PhoneScreenElementNode[] = parsed.nodes.map(({ cx: _cx, cy: _cy, ...pub }) => pub);
      return {
        ok: true,
        displayId: params.displayId ?? 0,
        foregroundPackage: parsed.foregroundPackage,
        elements,
        cashierDetected: parsed.cashierDetected,
        statusBanner: `Observed ${elements.length} UI element(s) on ${redactAdbSerial(serial)}`,
      };
    },

    async phoneScreenAct(params: { actions: string[]; displayId?: number; signal?: AbortSignal }): Promise<PhoneScreenActResult> {
      const callOpts = withCallSignal(params.signal);
      if (params.actions.some((a) => CASHIER_RE.test(a)) || lastCashierDetected) {
        return {
          ok: false,
          recoverable: false,
          cashierBlocked: true,
          code: 'CASHIER_HARD_FENCE_BLOCKED',
          hint: 'CashierHardFence triggered: payment/checkout screen blocked and handed off to physical main screen.',
        };
      }
      if (callOpts.signal?.aborted) return abortedResult({ executedActions: [] });
      const serial = await resolveOnlineAdbSerial(callOpts);
      if (callOpts.signal?.aborted) return abortedResult({ executedActions: [] });
      if (!serial) return noDevice({ executedActions: [] });

      const executed: string[] = [];
      for (const rawAct of params.actions) {
        if (callOpts.signal?.aborted) return abortedResult({ executedActions: executed });
        const cleanAct = rawAct.replace(/[\r\n\0]+/g, ' ').trim();
        if (!cleanAct) continue;

        const tapIdx = /^tap\s+#(\d+)$/i.exec(cleanAct);
        const tapXY = /^tap\s+(\d+)\s+(\d+)$/i.exec(cleanAct);
        const swipe = /^swipe\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)(?:\s+(\d+))?$/i.exec(cleanAct);
        const typeMatch = /^type\s+(?:"([^"]*)"|'([^']*)'|([\s\S]+))$/i.exec(rawAct.trim());
        const keyMatch = /^key\s+([A-Za-z0-9_]+)$/i.exec(cleanAct);

        let shellArgs: string[] | null = null;
        if (tapIdx) {
          const idx = Number(tapIdx[1]);
          const node = cachedNodes.find((n) => n.index === idx);
          if (!node) {
            return { ok: false, recoverable: true, code: 'NOT_FOUND', executedActions: executed, hint: `Element #${idx} not found in last observation; call phone_screen_observe first.` };
          }
          if (CASHIER_RE.test(node.label)) {
            return { ok: false, recoverable: false, cashierBlocked: true, code: 'CASHIER_HARD_FENCE_BLOCKED', executedActions: executed };
          }
          shellArgs = ['input', 'tap', String(node.cx), String(node.cy)];
        } else if (tapXY) {
          shellArgs = ['input', 'tap', tapXY[1]!, tapXY[2]!];
        } else if (swipe) {
          shellArgs = ['input', 'swipe', swipe[1]!, swipe[2]!, swipe[3]!, swipe[4]!, swipe[5] ?? '300'];
        } else if (typeMatch) {
          const rawText = (typeMatch[1] ?? typeMatch[2] ?? typeMatch[3] ?? '')
            .replace(/[\r\n\0]/g, '')
            .replace(/[ \t]/g, '%s')
            .replace(/["'`$\\;&|<>(){}[\]*?~#!]/g, '');
          if (!rawText) {
            return { ok: false, recoverable: true, code: 'EXECUTION_FAILED', executedActions: executed, hint: 'Empty text after shell sanitization.' };
          }
          shellArgs = ['input', 'text', rawText];
        } else if (keyMatch) {
          const k = keyMatch[1]!.toLowerCase();
          const keycode = k === 'enter' ? '66' : k === 'back' ? '4' : k === 'home' ? '3' : k.toUpperCase();
          shellArgs = ['input', 'keyevent', keycode];
        } else {
          return { ok: false, recoverable: true, code: 'EXECUTION_FAILED', executedActions: executed, hint: `Unsupported action syntax: "${cleanAct}".` };
        }

        const stepRes = await runAdbCommand(['-s', serial, 'shell', ...shellArgs], callOpts);
        if (stepRes.aborted) {
          return abortedResult({ executedActions: executed });
        }
        if (stepRes.exitCode !== 0) {
          return { ok: false, recoverable: true, code: 'EXECUTION_FAILED', executedActions: executed, hint: stepRes.stderr.trim() || 'ADB input command failed.' };
        }
        executed.push(cleanAct);
      }

      return { ok: true, code: 'OK', executedActions: executed, displayId: params.displayId ?? 0 };
    },

    async androidMediaControl(params: {
      action: AndroidMediaControlAction;
      signal?: AbortSignal;
    }): Promise<AndroidMediaControlResult | Record<string, unknown>> {
      const callOpts = withCallSignal(params.signal);
      if (callOpts.signal?.aborted) return abortedResult({ action: params.action, detail: 'Command aborted' });
      const serial = await resolveOnlineAdbSerial(callOpts);
      if (callOpts.signal?.aborted) return abortedResult({ action: params.action, detail: 'Command aborted' });
      if (!serial) return noDevice({ action: params.action });

      if (params.action === 'status') {
        const res = await runAdbCommand(['-s', serial, 'shell', 'dumpsys', 'media_session'], callOpts);
        if (res.aborted || callOpts.signal?.aborted) {
          return abortedResult({ action: 'status', detail: 'Command aborted' });
        }
        const playing = /state=PlaybackState\s*\{state=3\b/.test(res.stdout);
        const descMatch = /description=([^\r\n]+)/.exec(res.stdout);
        return {
          ok: res.exitCode === 0,
          action: 'status',
          playing,
          ...(descMatch ? { trackTitle: descMatch[1]!.trim().slice(0, 120) } : {}),
          detail: `Queried media_session over ADB (${redactAdbSerial(serial)})`,
        };
      }

      const cmdArgs =
        params.action === 'play_pause'
          ? ['cmd', 'media_session', 'dispatch', 'play-pause']
          : params.action === 'next'
            ? ['cmd', 'media_session', 'dispatch', 'next']
            : params.action === 'previous'
              ? ['cmd', 'media_session', 'dispatch', 'previous']
              : params.action === 'volume_up'
                ? ['input', 'keyevent', '24']
                : ['input', 'keyevent', '25'];

      const res = await runAdbCommand(['-s', serial, 'shell', ...cmdArgs], callOpts);
      if (res.aborted || callOpts.signal?.aborted) {
        return abortedResult({ action: params.action, detail: 'Command aborted' });
      }
      return {
        ok: res.exitCode === 0,
        action: params.action,
        detail: res.exitCode === 0 ? `Dispatched ${params.action} on ${redactAdbSerial(serial)}` : res.stderr.trim(),
      };
    },
  };
}

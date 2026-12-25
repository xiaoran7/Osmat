/**
 * Local ADB-backed `LocalPhoneExecutorAdapter` extracted from `index.ts` for single-file hygiene
 * and per-request `AbortSignal` propagation across ADB probes and screen/media executors.
 * Author: Tanner
 */
import type { AndroidMediaControlAction } from '@osmat/protocol';
import { createAdbPhoneHandlers } from './adb-screen-executor.js';
import { listConnectedAdbDevicesFast, type AdbCommandRunner } from './android-apk-inspector.js';
import type { LocalPhoneExecutorAdapter } from './cross-device-bridge.js';

const VALID_MEDIA_ACTIONS = new Set<AndroidMediaControlAction>([
  'status',
  'play_pause',
  'next',
  'previous',
  'volume_up',
  'volume_down',
]);

export interface LocalPhoneAdapterOptions {
  skipAdbProbe?: boolean;
  adbBinPath?: string;
  adbRunner?: AdbCommandRunner;
}

function abortedToolResult() {
  return { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' };
}

export function createLocalPhoneExecutorAdapter(
  options: LocalPhoneAdapterOptions = {},
): LocalPhoneExecutorAdapter {
  const adbHandlers = createAdbPhoneHandlers({
    skipAdbProbe: options.skipAdbProbe,
    adbBinPath: options.adbBinPath,
    adbRunner: options.adbRunner,
  });

  return {
    async isAvailable(callOpts?: { signal?: AbortSignal }): Promise<boolean> {
      if (options.skipAdbProbe || callOpts?.signal?.aborted) return false;
      const devs = await listConnectedAdbDevicesFast({
        skipAdbProbe: options.skipAdbProbe,
        adbBinPath: options.adbBinPath,
        adbRunner: options.adbRunner,
        signal: callOpts?.signal,
      }).catch(() => []);
      if (callOpts?.signal?.aborted) return false;
      return devs.some((d) => d.state === 'device');
    },

    async invoke(action, params, callOpts) {
      const signal = callOpts?.signal;
      if (signal?.aborted) return abortedToolResult();

      if (action === 'observe') {
        const data = await adbHandlers.phoneScreenObserve({
          displayId: typeof params.displayId === 'number' ? params.displayId : 0,
          includeScreenshot: params.includeScreenshot === true,
          signal,
        });
        if (signal?.aborted || (data as { aborted?: boolean }).aborted === true) return abortedToolResult();
        return { ok: data.ok !== false, data };
      }

      if (action === 'act') {
        const actions = Array.isArray(params.actions) ? params.actions.map(String) : [];
        const data = await adbHandlers.phoneScreenAct({
          actions,
          displayId: typeof params.displayId === 'number' ? params.displayId : 0,
          signal,
        });
        if (signal?.aborted || (data as { aborted?: boolean }).aborted === true) return abortedToolResult();
        return { ok: data.ok !== false, data };
      }

      if (action === 'launch') {
        const packageName = typeof params.packageName === 'string' ? params.packageName.trim() : '';
        const data = await adbHandlers.phoneScreenLaunch({
          packageName,
          displayMode: params.displayMode === 'virtual_display' ? 'virtual_display' : 'main_screen',
          signal,
        });
        if (signal?.aborted || (data as { aborted?: boolean }).aborted === true) return abortedToolResult();
        return { ok: data.ok !== false, data };
      }

      if (action === 'media') {
        const rawCandidate =
          typeof params.mediaAction === 'string' && params.mediaAction.trim()
            ? params.mediaAction.trim()
            : typeof params.action === 'string' && params.action.trim() && params.action.trim() !== 'media'
              ? params.action.trim()
              : 'status';
        if (!VALID_MEDIA_ACTIONS.has(rawCandidate as AndroidMediaControlAction)) {
          return { ok: false, code: 'INVALID_MEDIA_ACTION', message: `Unsupported mediaAction: "${rawCandidate}".` };
        }
        const data = await adbHandlers.androidMediaControl({
          action: rawCandidate as AndroidMediaControlAction,
          signal,
        });
        if (signal?.aborted || (data as { aborted?: boolean }).aborted === true) return abortedToolResult();
        return { ok: data.ok !== false, data };
      }

      return {
        ok: false,
        code: 'UNSUPPORTED_ADB_ACTION',
        message: `Action "${action}" requires an online same-account Osmat Android node.`,
      };
    },
  };
}

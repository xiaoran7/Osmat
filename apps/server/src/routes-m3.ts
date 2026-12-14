/**
 * Osmat v0.6.0 (Milestone M3) Android Edge APK Audit & ADB Coexistence HTTP Route:
 * - `GET /v1/mobile/apk-status`
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { inspectAndroidEdgeBuild } from './android-apk-inspector.js';
import { sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

export interface OsmatM3RouteOptions {
  apkSearchDir?: string;
  skipAdbProbe?: boolean;
}

export async function handleOsmatM3Route(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  _store: OsmatHubStore,
  options: OsmatM3RouteOptions = {},
): Promise<boolean> {
  const { pathname } = reqUrl;

  if (req.method === 'GET' && pathname === '/v1/mobile/apk-status') {
    const skipParam = reqUrl.searchParams.get('skipAdb');
    const skipAdbProbe =
      options.skipAdbProbe ?? (skipParam === '1' || skipParam === 'true');
    const report = await inspectAndroidEdgeBuild({
      apkSearchDir: options.apkSearchDir,
      skipAdbProbe,
    });
    sendJson(res, 200, { ...report, ok: true, report });
    return true;
  }

  return false;
}

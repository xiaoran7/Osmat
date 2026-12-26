/**
 * Osmat Versioned Config Backup & Previewed Restore HTTP Routes (`routes-config-backup.ts`).
 * - `GET /v1/config/backup[?includeSecrets=true]` -> versioned `osmat.backup.v1` JSON bundle
 * - `POST /v1/config/restore` -> validated dry-run preview or atomic merge/replace restore
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildConfigBackupBundle,
  previewOrApplyConfigRestore,
  type ConfigRestoreMode,
} from './config-backup.js';
import { SERVER_VERSION } from './index.js';
import { invalidateMagpieDashboardCache } from './routes-magpie-plugin.js';
import type { OsmatProductRouteOptions } from './routes-product.js';
import {
  HttpPayloadError,
  invalidateMagpieDiscoveryCache,
  readJsonBody,
  sendJson,
} from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

const parseBoolParam = (val: string | null): boolean => val === '1' || val?.toLowerCase() === 'true';

export async function handleConfigBackupRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  store: OsmatHubStore,
  options: OsmatProductRouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;
  const method = (req.method ?? 'GET').toUpperCase();

  if (method === 'GET' && pathname === '/v1/config/backup') {
    const includeSecrets = parseBoolParam(reqUrl.searchParams.get('includeSecrets'));
    const bundle = await buildConfigBackupBundle(
      {
        productStore: options.productStore,
        serverVersion: SERVER_VERSION,
        osmatHomeDir: options.productStore.osmatHome?.rootDir,
      },
      { includeSecrets },
    );
    sendJson(res, 200, bundle, { 'Cache-Control': 'no-store' });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/config/restore') {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof HttpPayloadError) {
        sendJson(res, err.statusCode, {
          ok: false,
          error: err.errorCode,
          message: err.message,
          issues: [{
            code: err.errorCode.toUpperCase(),
            path: '$',
            message: err.message,
            messageZh: err.statusCode === 413 ? '备份文件超过 1 MiB 大小限制。' : `请求体解析失败：${err.message}`,
          }],
        });
        return true;
      }
      throw err;
    }

    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_dry_run',
        message: '"dryRun" must be a boolean.',
        issues: [{
          code: 'INVALID_DRY_RUN',
          path: 'dryRun',
          message: '"dryRun" must be a boolean.',
          messageZh: '"dryRun" 必须是布尔值。',
        }],
      });
      return true;
    }
    const dryRun = typeof body.dryRun === 'boolean'
      ? body.dryRun
      : parseBoolParam(reqUrl.searchParams.get('dryRun'));

    const rawMode = body.mode === undefined ? 'merge' : body.mode;
    if (rawMode !== 'merge' && rawMode !== 'replace') {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_restore_mode',
        message: '"mode" must be "merge" or "replace".',
        issues: [{
          code: 'INVALID_RESTORE_MODE',
          path: 'mode',
          message: '"mode" must be "merge" or "replace".',
          messageZh: '"mode" 必须是 "merge" 或 "replace"。',
        }],
      });
      return true;
    }
    const mode: ConfigRestoreMode = rawMode;

    const rawBundle = Object.prototype.hasOwnProperty.call(body, 'bundle') ? body.bundle : body;
    let outcome: Awaited<ReturnType<typeof previewOrApplyConfigRestore>>;
    try {
      outcome = await previewOrApplyConfigRestore(
        {
          productStore: options.productStore,
          serverVersion: SERVER_VERSION,
          osmatHomeDir: options.productStore.osmatHome?.rootDir,
        },
        rawBundle,
        { dryRun, mode },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(
        res,
        500,
        {
          ok: false,
          error: 'restore_write_failed',
          message: `Config restore failed during disk write and was rolled back: ${msg}`,
          messageZh: `配置恢复写入失败并已回滚到原状态：${msg}`,
        },
        { 'Cache-Control': 'no-store' },
      );
      return true;
    }

    if (!outcome.ok) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_backup_bundle',
        message: outcome.issues[0]?.message ?? 'Backup bundle validation failed.',
        messageZh: outcome.issues[0]?.messageZh ?? '备份文件校验失败。',
        issues: outcome.issues,
      });
      return true;
    }

    if (outcome.applied) {
      if (outcome.agentHubAccountChanged) {
        options.onAgentHubAccountChanged?.();
      }
      invalidateMagpieDiscoveryCache(store, { preserveStale: true });
      invalidateMagpieDashboardCache(options.magpiePluginStore);
    }

    sendJson(
      res,
      200,
      {
        ok: true,
        applied: outcome.applied,
        preview: outcome.preview,
        ...(outcome.uiPreferences ? { uiPreferences: outcome.uiPreferences } : {}),
        ...(outcome.applied ? { settings: options.productStore.getPublicSettings() } : {}),
      },
      { 'Cache-Control': 'no-store' },
    );
    return true;
  }

  return false;
}

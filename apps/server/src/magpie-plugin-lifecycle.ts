/**
 * Optional Magpie Plugin Lifecycle Host (`magpie-plugin-lifecycle.ts`).
 * - Owns the explicit lifecycle state machine: `not_installed` | `installed_disabled` | `installed_enabled`.
 * - Persists lightweight install state in `<dataDir>/magpie-plugin-lifecycle.json` without eagerly reading
 *   `<dataDir>/magpie-plugin.json` while `not_installed`.
 * - Lazily constructs `MagpiePluginStore` only when Magpie enters `installed_disabled` or `installed_enabled`.
 * - Exposes explicit HTTP lifecycle routes under `/v1/plugins/magpie/lifecycle*` and invalidates caches on transitions.
 * Author: Tanner
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PublicMagpiePluginConfig } from '@osmat/protocol';
import { MagpieCloudError } from '@osmat/plugins';
import { createBuiltinMagpiePluginAdapter, type MagpiePluginAdapter } from './magpie-plugin-adapter.js';
import {
  createOfficialMagpiePluginAdapter,
  type MagpiePluginAdapterMode,
} from './official-magpie-plugin-adapter.js';
import { MagpiePluginStore } from './magpie-plugin-store.js';
import type { ProductStore } from './product-store.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';
import { HttpPayloadError, readJsonBody, sendJson } from './routes-v2.js';

export type MagpiePluginLifecycleState =
  | 'not_installed'
  | 'installed_disabled'
  | 'installed_enabled';

interface MagpieLifecycleManifest {
  version: 1;
  state: MagpiePluginLifecycleState;
  updatedAt: string;
  migratedFromLegacy?: boolean;
}

export interface MagpiePluginLifecycleStatus {
  pluginId: 'magpie';
  state: MagpiePluginLifecycleState;
  installed: boolean;
  enabled: boolean;
  storeInitialized: boolean;
  hasLegacyConfig: boolean;
  migratedFromLegacy: boolean;
  updatedAt: string | null;
}

export interface MagpiePluginLifecycleOptions {
  dataDir?: string;
  productStore: ProductStore;
  fallbackMagpieUrl?: string;
  adapter?: MagpiePluginAdapter;
  adapterMode?: MagpiePluginAdapterMode;
  officialAdapterEntryPath?: string;
  onStateChanged?: (prevAdapter: MagpiePluginAdapter | null, nextState: MagpiePluginLifecycleState) => void;
}

const VALID_STATES = new Set<MagpiePluginLifecycleState>([
  'not_installed',
  'installed_disabled',
  'installed_enabled',
]);

export function readPersistedMagpieLifecycleState(dataDir?: string): MagpiePluginLifecycleState {
  const cleanDir = dataDir?.trim() ? resolve(dataDir.trim()) : undefined;
  if (!cleanDir) return 'not_installed';
  const raw = readJsonFileSafe<Partial<MagpieLifecycleManifest>>(join(cleanDir, 'magpie-plugin-lifecycle.json'));
  if (raw && typeof raw.state === 'string' && VALID_STATES.has(raw.state as MagpiePluginLifecycleState)) {
    return raw.state as MagpiePluginLifecycleState;
  }
  return 'not_installed';
}

export class MagpiePluginLifecycleHost {
  private readonly dataDir?: string;
  private readonly manifestFile: string | null;
  private readonly legacyConfigFile: string | null;
  private readonly productStore: ProductStore;
  private readonly fallbackMagpieUrl?: string;
  private readonly adapterMode: MagpiePluginAdapterMode;
  private readonly officialAdapterEntryPath?: string;
  private readonly onStateChanged?: (
    prevAdapter: MagpiePluginAdapter | null,
    nextState: MagpiePluginLifecycleState,
  ) => void;
  private state: MagpiePluginLifecycleState = 'not_installed';
  private migratedFromLegacy = false;
  private updatedAt: string | null = null;
  private store: MagpiePluginStore | null = null;
  private adapter: MagpiePluginAdapter | null = null;
  private readonly injectedAdapter: MagpiePluginAdapter | null;

  constructor(options: MagpiePluginLifecycleOptions) {
    const cleanDir = options.dataDir?.trim() ? resolve(options.dataDir.trim()) : undefined;
    this.dataDir = cleanDir;
    this.manifestFile = cleanDir ? join(cleanDir, 'magpie-plugin-lifecycle.json') : null;
    this.legacyConfigFile = cleanDir ? join(cleanDir, 'magpie-plugin.json') : null;
    this.productStore = options.productStore;
    this.fallbackMagpieUrl = options.fallbackMagpieUrl?.trim() || undefined;
    this.adapterMode =
      options.adapterMode ??
      (process.env.OSMAT_MAGPIE_ADAPTER_MODE?.trim() === 'official-acp' ? 'official-acp' : 'builtin');
    this.officialAdapterEntryPath = options.officialAdapterEntryPath?.trim() || undefined;
    this.onStateChanged = options.onStateChanged;
    this.injectedAdapter = options.adapter ?? null;
    if (this.injectedAdapter) {
      this.adapter = this.injectedAdapter;
      this.state = this.injectedAdapter.getPublicConfig().enabled ? 'installed_enabled' : 'installed_disabled';
    } else {
      this.loadManifest();
    }
  }

  private loadManifest(): void {
    if (!this.manifestFile) return;
    const raw = readJsonFileSafe<Partial<MagpieLifecycleManifest>>(this.manifestFile);
    if (!raw || typeof raw !== 'object') return;
    if (typeof raw.state === 'string' && VALID_STATES.has(raw.state as MagpiePluginLifecycleState)) {
      this.state = raw.state as MagpiePluginLifecycleState;
    }
    this.migratedFromLegacy = raw.migratedFromLegacy === true;
    this.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;
  }

  private persistManifest(): void {
    this.updatedAt = new Date().toISOString();
    if (!this.manifestFile) return;
    mkdirSync(dirname(this.manifestFile), { recursive: true });
    const manifest: MagpieLifecycleManifest = {
      version: 1,
      state: this.state,
      updatedAt: this.updatedAt,
      ...(this.migratedFromLegacy ? { migratedFromLegacy: true } : {}),
    };
    writeAtomicUtf8Sync(this.manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  private ensureStore(freshInstall?: { enabled: boolean }): MagpiePluginStore {
    if (!this.store || freshInstall) {
      const store = new MagpiePluginStore({
        dataDir: this.dataDir,
        productStore: this.productStore,
        fallbackMagpieUrl: this.fallbackMagpieUrl,
        freshInstall: Boolean(freshInstall),
      });
      if (freshInstall) store.updateConfig(freshInstall);
      this.store = store;
      this.adapter =
        this.adapterMode === 'official-acp'
          ? createOfficialMagpiePluginAdapter({
              dataDir: this.dataDir,
              productStore: this.productStore,
              fallbackMagpieUrl: this.fallbackMagpieUrl,
              store: this.store,
              adapterEntryPath: this.officialAdapterEntryPath,
            })
          : createBuiltinMagpiePluginAdapter({
              dataDir: this.dataDir,
              productStore: this.productStore,
              fallbackMagpieUrl: this.fallbackMagpieUrl,
              store: this.store,
            });
    }
    return this.store;
  }

  public getAdapterIfInstalled(): MagpiePluginAdapter | undefined {
    if (!this.isInstalled()) return undefined;
    if (this.injectedAdapter) return this.injectedAdapter;
    this.getStoreIfInstalled();
    return this.adapter ?? undefined;
  }

  public getAdapterMode(): MagpiePluginAdapterMode {
    return this.adapterMode;
  }

  public getState(): MagpiePluginLifecycleState {
    return this.state;
  }

  public isInstalled(): boolean {
    return this.state !== 'not_installed';
  }

  public isEnabled(): boolean {
    return this.state === 'installed_enabled';
  }

  public isStoreInitialized(): boolean {
    return this.store !== null;
  }

  public hasLegacyConfigFile(): boolean {
    return Boolean(this.legacyConfigFile && existsSync(this.legacyConfigFile));
  }

  public getStoreIfInstalled(): MagpiePluginStore | undefined {
    if (!this.isInstalled()) return undefined;
    const store = this.ensureStore();
    if (this.state === 'installed_disabled' && store.getRawConfig().enabled) {
      store.updateConfig({ enabled: false });
    }
    return store;
  }

  public getStatus(): MagpiePluginLifecycleStatus {
    return {
      pluginId: 'magpie',
      state: this.state,
      installed: this.isInstalled(),
      enabled: this.isEnabled(),
      storeInitialized: this.store !== null,
      hasLegacyConfig: this.hasLegacyConfigFile(),
      migratedFromLegacy: this.migratedFromLegacy,
      updatedAt: this.updatedAt,
    };
  }

  public install(options?: { enabled?: boolean }): {
    lifecycle: MagpiePluginLifecycleStatus;
    config: PublicMagpiePluginConfig;
  } {
    const isFreshInstall = !this.isInstalled();
    const targetEnabled = options?.enabled === true;
    const store = this.ensureStore(isFreshInstall ? { enabled: targetEnabled } : undefined);
    if (isFreshInstall) this.migratedFromLegacy = false;
    if (!isFreshInstall && options?.enabled !== undefined && store.getRawConfig().enabled !== targetEnabled) {
      store.updateConfig({ enabled: targetEnabled });
    }
    const effectiveEnabled = store.getRawConfig().enabled;
    this.state = effectiveEnabled ? 'installed_enabled' : 'installed_disabled';
    this.persistManifest();
    this.onStateChanged?.(this.adapter, this.state);
    return { lifecycle: this.getStatus(), config: store.getPublicConfig() };
  }

  public migrateLegacy(options?: { enabled?: boolean }): {
    lifecycle: MagpiePluginLifecycleStatus;
    config: PublicMagpiePluginConfig;
  } {
    if (!this.hasLegacyConfigFile()) {
      throw new MagpieCloudError(
        404,
        'MAGPIE_LEGACY_CONFIG_NOT_FOUND',
        'No legacy magpie-plugin.json found in dataDir to migrate.',
      );
    }
    const store = this.ensureStore();
    if (typeof options?.enabled === 'boolean' && store.getRawConfig().enabled !== options.enabled) {
      store.updateConfig({ enabled: options.enabled });
    }
    this.migratedFromLegacy = true;
    this.state = store.getRawConfig().enabled ? 'installed_enabled' : 'installed_disabled';
    this.persistManifest();
    this.onStateChanged?.(this.adapter, this.state);
    return { lifecycle: this.getStatus(), config: store.getPublicConfig() };
  }

  public enable(): {
    lifecycle: MagpiePluginLifecycleStatus;
    config: PublicMagpiePluginConfig;
  } {
    if (!this.isInstalled()) {
      throw new MagpieCloudError(404, 'MAGPIE_PLUGIN_NOT_INSTALLED', 'Magpie plugin is not installed.');
    }
    const store = this.ensureStore();
    if (!store.getRawConfig().enabled) {
      store.updateConfig({ enabled: true });
    }
    this.state = 'installed_enabled';
    this.persistManifest();
    this.onStateChanged?.(this.adapter, this.state);
    return { lifecycle: this.getStatus(), config: store.getPublicConfig() };
  }

  public disable(): {
    lifecycle: MagpiePluginLifecycleStatus;
    config: PublicMagpiePluginConfig;
  } {
    if (!this.isInstalled()) {
      throw new MagpieCloudError(404, 'MAGPIE_PLUGIN_NOT_INSTALLED', 'Magpie plugin is not installed.');
    }
    const store = this.ensureStore();
    if (store.getRawConfig().enabled) {
      store.updateConfig({ enabled: false });
    }
    this.state = 'installed_disabled';
    this.persistManifest();
    this.adapter?.abortInFlight?.();
    this.onStateChanged?.(this.adapter, this.state);
    return { lifecycle: this.getStatus(), config: store.getPublicConfig() };
  }

  public uninstall(): MagpiePluginLifecycleStatus {
    const prevStore = this.store;
    const prevAdapter = this.adapter;
    if (prevStore && prevStore.getRawConfig().enabled) {
      try {
        prevStore.updateConfig({ enabled: false });
      } catch {
        // Ignore validation errors during teardown
      }
    }
    this.store = null;
    this.adapter = null;
    if (this.legacyConfigFile && existsSync(this.legacyConfigFile)) {
      rmSync(this.legacyConfigFile, { force: true });
    }
    this.state = 'not_installed';
    this.migratedFromLegacy = false;
    this.persistManifest();
    prevAdapter?.abortInFlight?.();
    this.onStateChanged?.(prevAdapter, this.state);
    return this.getStatus();
  }

  public syncStateFromStore(): void {
    if (!this.isInstalled()) return;
    if (this.injectedAdapter) {
      const nextState: MagpiePluginLifecycleState = this.injectedAdapter.getPublicConfig().enabled
        ? 'installed_enabled'
        : 'installed_disabled';
      if (nextState !== this.state) {
        this.state = nextState;
        if (nextState === 'installed_disabled') {
          this.injectedAdapter.abortInFlight?.();
        }
      }
      return;
    }
    if (!this.store) return;
    const nextState: MagpiePluginLifecycleState = this.store.getRawConfig().enabled
      ? 'installed_enabled'
      : 'installed_disabled';
    if (nextState !== this.state) {
      this.state = nextState;
      if (nextState === 'installed_disabled') {
        this.adapter?.abortInFlight?.();
      }
      this.persistManifest();
    }
  }
}

export async function handleMagpieLifecycleRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  lifecycle: MagpiePluginLifecycleHost,
): Promise<boolean> {
  const { pathname } = reqUrl;
  if (pathname !== '/v1/plugins/magpie/lifecycle' && !pathname.startsWith('/v1/plugins/magpie/lifecycle/')) {
    return false;
  }
  const method = (req.method ?? 'GET').toUpperCase();

  try {
    if (method === 'GET' && pathname === '/v1/plugins/magpie/lifecycle') {
      sendJson(res, 200, { ok: true, lifecycle: lifecycle.getStatus() });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/lifecycle/install') {
      const body = await readJsonBody(req);
      const result = lifecycle.install({
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      });
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/lifecycle/migrate') {
      const body = await readJsonBody(req);
      const result = lifecycle.migrateLegacy({
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      });
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/lifecycle/enable') {
      const result = lifecycle.enable();
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/lifecycle/disable') {
      const result = lifecycle.disable();
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    if (method === 'POST' && pathname === '/v1/plugins/magpie/lifecycle/uninstall') {
      const status = lifecycle.uninstall();
      sendJson(res, 200, { ok: true, lifecycle: status });
      return true;
    }
  } catch (err) {
    if (err instanceof HttpPayloadError) {
      sendJson(res, err.statusCode, { ok: false, error: err.errorCode, code: err.errorCode, message: err.message });
      return true;
    }
    if (err instanceof MagpieCloudError) {
      sendJson(res, err.status, {
        ok: false,
        error: err.errorCode,
        code: err.errorCode,
        message: err.message,
      });
      return true;
    }
    throw err;
  }

  return false;
}

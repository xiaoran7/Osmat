/**
 * Osmat v2.5.2 — Dedicated Dovet Relay Plugin Config Store (`dovet-plugin-store.ts`).
 * - Persists config separately in `<dataDir>/dovet-plugin.json` (0600 atomic write).
 * - Supports read-only auto-discovery of local Dovet config via `OSMAT_DOVET_CONFIG_PATH`,
 *   `DOVET_CONFIG_PATH`, or `~/.config/dovet/config.json`.
 * - Automatically wipes stored `authCode` when `serverUrl` origin changes without new credentials.
 * - Never leaks plaintext `authCode` in `getPublicConfig()`.
 * Author: Tanner
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  DovetConfigSource,
  DovetPluginConfig,
  DovetPluginConfigPatch,
  PublicDovetPluginConfig,
} from '@osmat/protocol';
import {
  DOVET_DEFAULT_ROOM,
  DOVET_DEFAULT_SENDER,
  DOVET_DEFAULT_SENDER_NAME,
  DOVET_DEFAULT_SERVER_URL,
  normalizeDovetRoom,
  normalizeDovetSender,
  normalizeDovetServerUrl,
} from '@osmat/plugins';
import { maskSecretKey } from './product-store.js';
import { extractNormalizedOrigin, stripCredentialCrLf } from './product-store-helpers.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';
import { hasSameUrlOrigin } from './routes-v2.js';

const DEFAULT_DOVET_PLUGIN_CONFIG: DovetPluginConfig = {
  enabled: false,
  serverUrl: '',
  authCode: '',
  defaultRoom: DOVET_DEFAULT_ROOM,
  senderId: DOVET_DEFAULT_SENDER,
  senderName: DOVET_DEFAULT_SENDER_NAME,
  autoDiscoverLocalConfig: true,
  enableAgentTools: true,
};

interface DiscoveredLocalConfig {
  path: string;
  serverUrl: string;
  authCode: string;
}

export interface DovetPluginStoreOptions {
  dataDir?: string;
  localConfigPaths?: string[];
  env?: NodeJS.ProcessEnv;
}

function safeNormalizeRoom(raw: unknown, fallback = DOVET_DEFAULT_ROOM): string {
  try {
    return normalizeDovetRoom(typeof raw === 'string' ? raw : undefined, fallback);
  } catch {
    return fallback;
  }
}

export class DovetPluginStore {
  private readonly configFile: string | null;
  private readonly localConfigPaths: string[];
  private readonly env: NodeJS.ProcessEnv;
  private config: DovetPluginConfig;

  constructor(options: DovetPluginStoreOptions = {}) {
    this.configFile = options.dataDir?.trim()
      ? join(resolve(options.dataDir.trim()), 'dovet-plugin.json')
      : null;
    this.env = options.env ?? process.env;
    this.localConfigPaths = options.localConfigPaths ?? [
      ...(this.env.OSMAT_DOVET_CONFIG_PATH?.trim() ? [this.env.OSMAT_DOVET_CONFIG_PATH.trim()] : []),
      ...(this.env.DOVET_CONFIG_PATH?.trim() ? [this.env.DOVET_CONFIG_PATH.trim()] : []),
      join(homedir(), '.config', 'dovet', 'config.json'),
    ];
    this.config = this.load();
  }

  private load(): DovetPluginConfig {
    const envEnabled = this.env.OSMAT_DOVET_ENABLED?.trim().toLowerCase();
    const defaultEnabled = envEnabled === '1' || envEnabled === 'true';
    if (!this.configFile) {
      return { ...DEFAULT_DOVET_PLUGIN_CONFIG, enabled: defaultEnabled };
    }
    const raw = readJsonFileSafe<Partial<DovetPluginConfig>>(this.configFile);
    if (!raw || typeof raw !== 'object') {
      return { ...DEFAULT_DOVET_PLUGIN_CONFIG, enabled: defaultEnabled };
    }
    return {
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaultEnabled,
      serverUrl: typeof raw.serverUrl === 'string' ? normalizeDovetServerUrl(raw.serverUrl) : '',
      authCode: typeof raw.authCode === 'string' ? raw.authCode.replace(/[\r\n]/g, '').trim() : '',
      defaultRoom: safeNormalizeRoom(raw.defaultRoom, DOVET_DEFAULT_ROOM),
      senderId: normalizeDovetSender(typeof raw.senderId === 'string' ? raw.senderId : undefined, DOVET_DEFAULT_SENDER),
      senderName:
        typeof raw.senderName === 'string' && raw.senderName.trim()
          ? raw.senderName.trim().slice(0, 48)
          : DOVET_DEFAULT_SENDER_NAME,
      autoDiscoverLocalConfig: raw.autoDiscoverLocalConfig !== false,
      enableAgentTools: raw.enableAgentTools !== false,
    };
  }

  private persist(): void {
    if (!this.configFile) return;
    writeAtomicUtf8Sync(this.configFile, `${JSON.stringify(this.config, null, 2)}\n`);
  }

  private discoverLocalConfig(): DiscoveredLocalConfig | null {
    if (!this.config.autoDiscoverLocalConfig) return null;
    for (const candidate of this.localConfigPaths) {
      if (!candidate || !existsSync(candidate)) continue;
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') continue;
        const serverUrl = normalizeDovetServerUrl(
          typeof parsed.server_url === 'string'
            ? parsed.server_url
            : typeof parsed.serverUrl === 'string'
              ? parsed.serverUrl
              : '',
        );
        const authCode = String(parsed.auth_code ?? parsed.authCode ?? '').replace(/[\r\n]/g, '').trim();
        if (serverUrl || authCode) {
          return { path: candidate, serverUrl, authCode };
        }
      } catch {
        /* ignore malformed external config */
      }
    }
    return null;
  }

  public getRawConfig(): DovetPluginConfig {
    return { ...this.config };
  }

  public resolveEffectiveConnection(): {
    serverUrl: string;
    authCode: string;
    defaultRoom: string;
    senderId: string;
    senderName: string;
    configSource: DovetConfigSource;
    discoveredLocalPath?: string;
  } {
    const envUrl = normalizeDovetServerUrl(this.env.OSMAT_DOVET_URL || this.env.DOVET_SERVER_URL || '');
    const envAuth = String(this.env.OSMAT_DOVET_AUTH_CODE || this.env.DOVET_AUTH_CODE || '').replace(/[\r\n]/g, '').trim();
    const local = this.discoverLocalConfig();

    let serverUrl = this.config.serverUrl.trim();
    let configSource: DovetConfigSource = 'saved';
    if (!serverUrl) {
      if (envUrl) {
        serverUrl = envUrl;
        configSource = 'env';
      } else if (local?.serverUrl) {
        serverUrl = local.serverUrl;
        configSource = 'local-file';
      } else {
        serverUrl = DOVET_DEFAULT_SERVER_URL;
        configSource = 'default';
      }
    }

    const hasCustomServerOverride = Boolean(this.config.serverUrl.trim());
    const canUseUnpairedAuth =
      !hasCustomServerOverride &&
      (serverUrl === DOVET_DEFAULT_SERVER_URL || hasSameUrlOrigin(serverUrl, DOVET_DEFAULT_SERVER_URL));
    let authCode = this.config.authCode.trim();
    if (!authCode) {
      if (envAuth && (envUrl ? hasSameUrlOrigin(serverUrl, envUrl) : canUseUnpairedAuth)) {
        authCode = envAuth;
        if (configSource === 'default') configSource = 'env';
      } else if (local?.authCode && (local.serverUrl ? hasSameUrlOrigin(serverUrl, local.serverUrl) : canUseUnpairedAuth)) {
        authCode = local.authCode;
        if (configSource === 'default') configSource = 'local-file';
      }
    }

    return {
      serverUrl,
      authCode,
      defaultRoom: this.config.defaultRoom,
      senderId: this.config.senderId,
      senderName: this.config.senderName,
      configSource,
      ...(local?.path ? { discoveredLocalPath: local.path } : {}),
    };
  }

  public getPublicConfig(): PublicDovetPluginConfig {
    const eff = this.resolveEffectiveConnection();
    return {
      enabled: this.config.enabled,
      serverUrl: this.config.serverUrl,
      effectiveServerUrl: eff.serverUrl,
      hasAuthCode: Boolean(eff.authCode),
      authCodePreview: maskSecretKey(eff.authCode),
      defaultRoom: eff.defaultRoom,
      senderId: eff.senderId,
      senderName: eff.senderName,
      autoDiscoverLocalConfig: this.config.autoDiscoverLocalConfig,
      enableAgentTools: this.config.enableAgentTools,
      configSource: eff.configSource,
      ...(eff.discoveredLocalPath ? { discoveredLocalPath: eff.discoveredLocalPath } : {}),
    };
  }

  public updateConfig(patch: DovetPluginConfigPatch): PublicDovetPluginConfig {
    const prevOrigin = extractNormalizedOrigin(this.resolveEffectiveConnection().serverUrl);
    const prevAuthCode = this.config.authCode;

    if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
    if (typeof patch.autoDiscoverLocalConfig === 'boolean') this.config.autoDiscoverLocalConfig = patch.autoDiscoverLocalConfig;
    if (typeof patch.enableAgentTools === 'boolean') this.config.enableAgentTools = patch.enableAgentTools;
    if (typeof patch.serverUrl === 'string') this.config.serverUrl = normalizeDovetServerUrl(stripCredentialCrLf(patch.serverUrl));
    if (typeof patch.defaultRoom === 'string') this.config.defaultRoom = safeNormalizeRoom(patch.defaultRoom, DOVET_DEFAULT_ROOM);
    if (typeof patch.senderId === 'string') this.config.senderId = normalizeDovetSender(patch.senderId, DOVET_DEFAULT_SENDER);
    if (typeof patch.senderName === 'string' && stripCredentialCrLf(patch.senderName)) {
      this.config.senderName = stripCredentialCrLf(patch.senderName).slice(0, 48);
    }

    const nextOrigin = extractNormalizedOrigin(this.resolveEffectiveConnection().serverUrl);
    const originChanged = prevOrigin !== nextOrigin;
    const cleanPatchAuth = typeof patch.authCode === 'string' ? stripCredentialCrLf(patch.authCode) : '';

    if (patch.clearAuthCode === true) {
      this.config.authCode = '';
    } else if (cleanPatchAuth) {
      this.config.authCode = cleanPatchAuth;
    } else if (originChanged) {
      this.config.authCode = '';
    } else {
      this.config.authCode = prevAuthCode;
    }

    this.persist();
    return this.getPublicConfig();
  }
}

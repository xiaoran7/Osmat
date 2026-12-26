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
import { hasSameUrlOrigin, isMaskedApiKeyPlaceholder } from './routes-v2.js';

type StoredDovetPluginConfig = DovetPluginConfig & {
  credentialOrigin: string;
};

const DEFAULT_DOVET_PLUGIN_CONFIG: StoredDovetPluginConfig = {
  enabled: false,
  serverUrl: '',
  authCode: '',
  defaultRoom: DOVET_DEFAULT_ROOM,
  senderId: DOVET_DEFAULT_SENDER,
  senderName: DOVET_DEFAULT_SENDER_NAME,
  autoDiscoverLocalConfig: true,
  enableAgentTools: true,
  credentialOrigin: '',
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

function safeNormalizeDovetServerUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripCredentialCrLf(raw);
  if (!cleaned) return '';
  try {
    return normalizeDovetServerUrl(cleaned);
  } catch {
    return '';
  }
}

export class DovetPluginStore {
  private readonly configFile: string | null;
  private readonly localConfigPaths: string[];
  private readonly env: NodeJS.ProcessEnv;
  private config: StoredDovetPluginConfig;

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

  private load(): StoredDovetPluginConfig {
    const envEnabled = this.env.OSMAT_DOVET_ENABLED?.trim().toLowerCase();
    const defaultEnabled = envEnabled === '1' || envEnabled === 'true';
    if (!this.configFile) {
      return { ...DEFAULT_DOVET_PLUGIN_CONFIG, enabled: defaultEnabled };
    }
    const raw = readJsonFileSafe<Partial<StoredDovetPluginConfig>>(this.configFile);
    if (!raw || typeof raw !== 'object') {
      return { ...DEFAULT_DOVET_PLUGIN_CONFIG, enabled: defaultEnabled };
    }
    const loaded: StoredDovetPluginConfig = {
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaultEnabled,
      serverUrl: safeNormalizeDovetServerUrl(raw.serverUrl),
      authCode: typeof raw.authCode === 'string' ? stripCredentialCrLf(raw.authCode) : '',
      defaultRoom: safeNormalizeRoom(raw.defaultRoom, DOVET_DEFAULT_ROOM),
      senderId: normalizeDovetSender(typeof raw.senderId === 'string' ? raw.senderId : undefined, DOVET_DEFAULT_SENDER),
      senderName:
        typeof raw.senderName === 'string' && raw.senderName.trim()
          ? raw.senderName.trim().slice(0, 48)
          : DOVET_DEFAULT_SENDER_NAME,
      autoDiscoverLocalConfig: raw.autoDiscoverLocalConfig !== false,
      enableAgentTools: raw.enableAgentTools !== false,
      credentialOrigin: '',
    };
    if (typeof raw.credentialOrigin === 'string') {
      loaded.credentialOrigin = extractNormalizedOrigin(raw.credentialOrigin);
    } else if (loaded.authCode && loaded.serverUrl) {
      const migratedOrigin = extractNormalizedOrigin(loaded.serverUrl);
      if (migratedOrigin) {
        loaded.credentialOrigin = migratedOrigin;
        try {
          this.persist(loaded);
        } catch {
          /* ignore migration I/O error; in-memory binding remains enforced */
        }
      }
    }
    return loaded;
  }

  private persist(cfg: StoredDovetPluginConfig = this.config): void {
    if (!this.configFile) return;
    writeAtomicUtf8Sync(this.configFile, `${JSON.stringify(cfg, null, 2)}\n`);
  }

  private discoverLocalConfig(autoDiscover = this.config.autoDiscoverLocalConfig): DiscoveredLocalConfig | null {
    if (!autoDiscover) return null;
    for (const candidate of this.localConfigPaths) {
      if (!candidate || !existsSync(candidate)) continue;
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') continue;
        const serverUrl = safeNormalizeDovetServerUrl(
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

  private resolveTargetServerUrl(
    cfg: Pick<DovetPluginConfig, 'serverUrl' | 'autoDiscoverLocalConfig'>,
  ): {
    serverUrl: string;
    configSource: DovetConfigSource;
    envUrl: string;
    local: DiscoveredLocalConfig | null;
  } {
    const envUrl = safeNormalizeDovetServerUrl(this.env.OSMAT_DOVET_URL || this.env.DOVET_SERVER_URL || '');
    const local = this.discoverLocalConfig(cfg.autoDiscoverLocalConfig);

    let serverUrl = cfg.serverUrl.trim();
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
    return { serverUrl, configSource, envUrl, local };
  }

  public getRawConfig(): DovetPluginConfig {
    return {
      enabled: this.config.enabled,
      serverUrl: this.config.serverUrl,
      authCode: this.config.authCode,
      defaultRoom: this.config.defaultRoom,
      senderId: this.config.senderId,
      senderName: this.config.senderName,
      autoDiscoverLocalConfig: this.config.autoDiscoverLocalConfig,
      enableAgentTools: this.config.enableAgentTools,
    };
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
    const envAuth = stripCredentialCrLf(this.env.OSMAT_DOVET_AUTH_CODE || this.env.DOVET_AUTH_CODE || '');
    const resolved = this.resolveTargetServerUrl(this.config);
    const { serverUrl, envUrl, local } = resolved;
    let { configSource } = resolved;

    const currentOrigin = extractNormalizedOrigin(serverUrl);
    const storedCredsMatchOrigin = Boolean(
      currentOrigin &&
        this.config.credentialOrigin &&
        this.config.credentialOrigin === currentOrigin,
    );

    const hasCustomServerOverride = Boolean(this.config.serverUrl.trim());
    const canUseUnpairedAuth =
      !hasCustomServerOverride &&
      (serverUrl === DOVET_DEFAULT_SERVER_URL || hasSameUrlOrigin(serverUrl, DOVET_DEFAULT_SERVER_URL));
    let authCode = storedCredsMatchOrigin ? this.config.authCode.trim() : '';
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
    const prevOrigin = extractNormalizedOrigin(this.resolveTargetServerUrl(this.config).serverUrl);

    const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : this.config.enabled;
    const nextAutoDiscover =
      typeof patch.autoDiscoverLocalConfig === 'boolean'
        ? patch.autoDiscoverLocalConfig
        : this.config.autoDiscoverLocalConfig;
    const nextEnableAgentTools =
      typeof patch.enableAgentTools === 'boolean' ? patch.enableAgentTools : this.config.enableAgentTools;
    const nextServerUrl =
      typeof patch.serverUrl === 'string'
        ? normalizeDovetServerUrl(stripCredentialCrLf(patch.serverUrl))
        : this.config.serverUrl;
    const nextDefaultRoom =
      typeof patch.defaultRoom === 'string'
        ? safeNormalizeRoom(patch.defaultRoom, DOVET_DEFAULT_ROOM)
        : this.config.defaultRoom;
    const nextSenderId =
      typeof patch.senderId === 'string'
        ? normalizeDovetSender(patch.senderId, DOVET_DEFAULT_SENDER)
        : this.config.senderId;
    const cleanSenderName = typeof patch.senderName === 'string' ? stripCredentialCrLf(patch.senderName) : '';
    const nextSenderName = cleanSenderName ? cleanSenderName.slice(0, 48) : this.config.senderName;

    const nextOrigin = extractNormalizedOrigin(
      this.resolveTargetServerUrl({
        serverUrl: nextServerUrl,
        autoDiscoverLocalConfig: nextAutoDiscover,
      }).serverUrl,
    );
    const originChanged = prevOrigin !== nextOrigin;
    const credOriginMismatch = Boolean(this.config.authCode && this.config.credentialOrigin !== nextOrigin);
    const clearStaleAuth = originChanged || credOriginMismatch;
    const prevEffectiveAuth = this.resolveEffectiveConnection().authCode;
    const rawPatchAuth = typeof patch.authCode === 'string' ? stripCredentialCrLf(patch.authCode) : '';
    const isMaskedPatchAuth =
      Boolean(rawPatchAuth) &&
      (isMaskedApiKeyPlaceholder(rawPatchAuth, maskSecretKey(this.config.authCode)) ||
        isMaskedApiKeyPlaceholder(rawPatchAuth, maskSecretKey(prevEffectiveAuth)));
    const cleanPatchAuth = isMaskedPatchAuth ? '' : rawPatchAuth;

    let nextAuthCode = this.config.authCode;
    if (patch.clearAuthCode === true) {
      nextAuthCode = '';
    } else if (cleanPatchAuth) {
      nextAuthCode = cleanPatchAuth;
    } else if (clearStaleAuth) {
      nextAuthCode = '';
    }

    const nextCredentialOrigin = nextAuthCode ? nextOrigin : '';

    this.config = {
      enabled: nextEnabled,
      serverUrl: nextServerUrl,
      authCode: nextAuthCode,
      defaultRoom: nextDefaultRoom,
      senderId: nextSenderId,
      senderName: nextSenderName,
      autoDiscoverLocalConfig: nextAutoDiscover,
      enableAgentTools: nextEnableAgentTools,
      credentialOrigin: nextCredentialOrigin,
    };

    this.persist();
    return this.getPublicConfig();
  }
}

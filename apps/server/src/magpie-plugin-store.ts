/**
 * Osmat v2.4.8 — Dedicated Magpie Cloud Plugin Config Store (`magpie-plugin-store.ts`).
 * - Persists plugin config separately in `<dataDir>/magpie-plugin.json` (0600 atomic write) so core
 *   `ProductStore` stays compact and cleanly decoupled from optional plugins.
 * - Supports `reusePrimaryEndpoint` (reuses Osmat's configured primary model endpoint + API key).
 * - Automatically wipes stored API key / CF Access secret when `baseUrl` origin changes without new credentials.
 * - Never leaks plaintext secrets in `getPublicConfig()`.
 * Author: Tanner
 */
import { join, resolve } from 'node:path';
import type {
  GatewayHeaderPurpose,
  MagpiePluginConfig,
  WireToolSchema,
  MagpiePluginConfigPatch,
  PublicMagpiePluginConfig,
} from '@osmat/protocol';
import { MagpieCloudError, validateMagpieEndpoint } from '@osmat/plugins';
import { maskSecretKey, type ProductStore } from './product-store.js';
import { extractNormalizedOrigin, stripCredentialCrLf } from './product-store-helpers.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';
import { hasSameUrlOrigin, isMaskedApiKeyPlaceholder } from './routes-v2.js';

export function magpieToolSchema(allowedServers: string[]): WireToolSchema {
  return {
    name: 'magpie_mcp',
    description: `Invoke an enabled read-only Magpie cloud MCP server (${allowedServers.join(', ')}). Pass action="list_tools" to inspect tools on a server, or action="call_tool" with tool and arguments.`,
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', enum: allowedServers, description: 'Enabled Magpie cloud MCP server name.' },
        action: { type: 'string', enum: ['list_tools', 'call_tool'], description: 'list_tools or call_tool (default call_tool).' },
        tool: { type: 'string', description: 'MCP tool name when action=call_tool.' },
        arguments: { type: 'object', description: 'JSON object arguments for the MCP tool.' },
      },
      required: ['server'],
    },
  };
}

type StoredMagpiePluginConfig = MagpiePluginConfig & {
  credentialOrigin: string;
  boundOrigin: string;
};

const DEFAULT_MAGPIE_PLUGIN_CONFIG: StoredMagpiePluginConfig = {
  enabled: false,
  reusePrimaryEndpoint: true,
  baseUrl: '',
  apiKey: '',
  cfClientId: '',
  cfClientSecret: '',
  pinnedAccount: '',
  enabledMcpServers: [],
  credentialOrigin: '',
  boundOrigin: '',
};

function stripEmbeddedUrlCredentials(rawUrl: string): string {
  const clean = stripCredentialCrLf(rawUrl);
  if (!clean) return '';
  try {
    const parsed = new URL(clean);
    if (!parsed.username && !parsed.password) return clean;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return clean.replace(/(^[a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/i, '$1');
  }
}

function sanitizeMcpServers(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  for (const item of input) {
    const clean = typeof item === 'string' ? item.trim() : '';
    if (clean && /^[a-z0-9_-]{1,48}$/i.test(clean) && !out.includes(clean)) {
      out.push(clean);
    }
  }
  return out;
}

export class MagpiePluginStore {
  private readonly configFile: string | null;
  private readonly productStore: ProductStore;
  private readonly fallbackMagpieUrl?: string;
  private config: StoredMagpiePluginConfig;

  constructor(options: { dataDir?: string; productStore: ProductStore; fallbackMagpieUrl?: string; freshInstall?: boolean }) {
    this.configFile = options.dataDir?.trim()
      ? join(resolve(options.dataDir.trim()), 'magpie-plugin.json')
      : null;
    this.productStore = options.productStore;
    this.fallbackMagpieUrl = options.fallbackMagpieUrl?.trim() || undefined;
    this.config = options.freshInstall ? { ...DEFAULT_MAGPIE_PLUGIN_CONFIG, enabledMcpServers: [] } : this.load();
  }

  private resolveTargetBaseUrl(cfg: Pick<MagpiePluginConfig, 'reusePrimaryEndpoint' | 'baseUrl'>): string {
    if (!cfg.reusePrimaryEndpoint) return cfg.baseUrl.trim();
    const primary = this.productStore.getSettings();
    return (primary.upstreamBaseUrl || this.fallbackMagpieUrl || '').trim();
  }

  private load(): StoredMagpiePluginConfig {
    if (!this.configFile) return { ...DEFAULT_MAGPIE_PLUGIN_CONFIG, enabledMcpServers: [] };
    const raw = readJsonFileSafe<Partial<StoredMagpiePluginConfig>>(this.configFile);
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_MAGPIE_PLUGIN_CONFIG, enabledMcpServers: [] };
    const loaded: StoredMagpiePluginConfig = {
      enabled: Boolean(raw.enabled),
      reusePrimaryEndpoint: raw.reusePrimaryEndpoint !== false,
      baseUrl: typeof raw.baseUrl === 'string' ? stripEmbeddedUrlCredentials(raw.baseUrl) : '',
      apiKey: typeof raw.apiKey === 'string' ? stripCredentialCrLf(raw.apiKey) : '',
      cfClientId: typeof raw.cfClientId === 'string' ? stripCredentialCrLf(raw.cfClientId) : '',
      cfClientSecret: typeof raw.cfClientSecret === 'string' ? stripCredentialCrLf(raw.cfClientSecret) : '',
      pinnedAccount: typeof raw.pinnedAccount === 'string' ? stripCredentialCrLf(raw.pinnedAccount) : '',
      enabledMcpServers: sanitizeMcpServers(raw.enabledMcpServers),
      credentialOrigin: '',
      boundOrigin: '',
    };
    const hasStoredCreds = Boolean(
      loaded.apiKey || loaded.cfClientId || loaded.cfClientSecret || loaded.pinnedAccount,
    );
    if (typeof raw.credentialOrigin === 'string') {
      loaded.credentialOrigin = extractNormalizedOrigin(raw.credentialOrigin);
    } else if (hasStoredCreds) {
      loaded.credentialOrigin = extractNormalizedOrigin(this.resolveTargetBaseUrl(loaded));
    }
    if (typeof raw.boundOrigin === 'string') {
      loaded.boundOrigin = extractNormalizedOrigin(raw.boundOrigin);
    } else if (loaded.credentialOrigin) {
      loaded.boundOrigin = loaded.credentialOrigin;
    } else if (loaded.enabled) {
      loaded.boundOrigin = extractNormalizedOrigin(this.resolveTargetBaseUrl(loaded));
    }
    return loaded;
  }

  private persist(): void {
    if (!this.configFile) return;
    writeAtomicUtf8Sync(this.configFile, `${JSON.stringify(this.config, null, 2)}\n`);
  }

  public getRawConfig(): MagpiePluginConfig {
    return {
      enabled: this.config.enabled,
      reusePrimaryEndpoint: this.config.reusePrimaryEndpoint,
      baseUrl: this.config.baseUrl,
      apiKey: this.config.apiKey,
      cfClientId: this.config.cfClientId,
      cfClientSecret: this.config.cfClientSecret,
      pinnedAccount: this.config.pinnedAccount,
      enabledMcpServers: [...this.config.enabledMcpServers],
    };
  }

  public modelHeaders(
    endpointBase: string,
    options?: {
      purpose?: GatewayHeaderPurpose;
      sessionId?: string;
      isGeminiNative?: boolean;
    },
  ): Record<string, string> | undefined {
    if (!this.config.enabled) return;
    const connection = this.resolveEffectiveConnection();
    if (!connection.originBound || !connection.baseUrl || !hasSameUrlOrigin(endpointBase, connection.baseUrl)) return;
    const headers: Record<string, string> = {};
    if (connection.pinnedAccount) headers['X-Magpie-Account'] = connection.pinnedAccount;
    if (endpointBase.toLowerCase().startsWith('https://') && connection.cfClientId && connection.cfClientSecret) {
      headers['CF-Access-Client-Id'] = connection.cfClientId;
      headers['CF-Access-Client-Secret'] = connection.cfClientSecret;
    }
    if (options?.purpose === 'wire') {
      const cleanSession = options.sessionId?.trim();
      if (cleanSession) headers['X-Magpie-Session'] = cleanSession;
    } else if (options?.purpose === 'discovery' && !options.isGeminiNative) {
      headers['X-Magpie-Prices'] = '1';
      headers['X-Magpie-Drawers'] = '1';
    }
    return Object.keys(headers).length ? headers : undefined;
  }

  public resolveEffectiveConnection(override?: { reusePrimaryEndpoint?: boolean }): {
    baseUrl: string;
    apiKey: string;
    cfClientId: string;
    cfClientSecret: string;
    pinnedAccount: string;
    originBound: boolean;
  } {
    const primary = this.productStore.getSettings();
    const primaryBase = (primary.upstreamBaseUrl || this.fallbackMagpieUrl || '').trim();
    const effectiveReusePrimary =
      override?.reusePrimaryEndpoint !== undefined
        ? override.reusePrimaryEndpoint
        : this.config.reusePrimaryEndpoint;
    const baseUrl = this.resolveTargetBaseUrl({
      reusePrimaryEndpoint: effectiveReusePrimary,
      baseUrl: this.config.baseUrl,
    });
    const currentOrigin = extractNormalizedOrigin(baseUrl);
    const originBound = Boolean(
      currentOrigin &&
        (!effectiveReusePrimary || (this.config.boundOrigin && this.config.boundOrigin === currentOrigin)),
    );
    const storedCredsMatchOrigin = Boolean(
      currentOrigin &&
        this.config.credentialOrigin &&
        this.config.credentialOrigin === currentOrigin,
    );

    let apiKey =
      effectiveReusePrimary
        ? ''
        : storedCredsMatchOrigin
          ? this.config.apiKey.trim()
          : '';
    if (!apiKey && effectiveReusePrimary) {
      if (baseUrl && primaryBase && hasSameUrlOrigin(baseUrl, primaryBase)) {
        apiKey = primary.upstreamApiKey.trim();
      }
    }
    if (!apiKey && effectiveReusePrimary && storedCredsMatchOrigin) {
      apiKey = this.config.apiKey.trim();
    }

    return {
      baseUrl,
      apiKey,
      cfClientId: storedCredsMatchOrigin ? this.config.cfClientId.trim() : '',
      cfClientSecret: storedCredsMatchOrigin ? this.config.cfClientSecret.trim() : '',
      pinnedAccount: storedCredsMatchOrigin ? this.config.pinnedAccount.trim() : '',
      originBound,
    };
  }

  public getPublicConfig(): PublicMagpiePluginConfig {
    const eff = this.resolveEffectiveConnection();
    return {
      enabled: this.config.enabled,
      reusePrimaryEndpoint: this.config.reusePrimaryEndpoint,
      baseUrl: stripEmbeddedUrlCredentials(this.config.baseUrl),
      effectiveBaseUrl: stripEmbeddedUrlCredentials(eff.baseUrl),
      hasApiKey: Boolean(eff.apiKey),
      apiKeyMasked: maskSecretKey(eff.apiKey),
      cfClientId: eff.cfClientId,
      hasCfSecret: Boolean(eff.cfClientSecret),
      pinnedAccount: eff.pinnedAccount,
      enabledMcpServers: [...this.config.enabledMcpServers],
    };
  }

  public updateConfig(patch: MagpiePluginConfigPatch): PublicMagpiePluginConfig {
    const prevTargetUrl = this.resolveTargetBaseUrl(this.config);
    const prevOrigin = extractNormalizedOrigin(prevTargetUrl);

    const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : this.config.enabled;
    const nextReusePrimary =
      typeof patch.reusePrimaryEndpoint === 'boolean' ? patch.reusePrimaryEndpoint : this.config.reusePrimaryEndpoint;
    const hasBaseUrlPatch = typeof patch.baseUrl === 'string';
    const hasEndpointPatch = typeof patch.reusePrimaryEndpoint === 'boolean' || hasBaseUrlPatch;
    const rawNextBaseUrl = hasBaseUrlPatch ? stripCredentialCrLf(patch.baseUrl!) : this.config.baseUrl;

    const candidateTargetUrl = this.resolveTargetBaseUrl({
      reusePrimaryEndpoint: nextReusePrimary,
      baseUrl: rawNextBaseUrl,
    });
    const nextOrigin = extractNormalizedOrigin(candidateTargetUrl);
    const rebindOrigin = !nextReusePrimary || (nextEnabled && (hasEndpointPatch || !this.config.boundOrigin));
    const originChanged = prevOrigin !== nextOrigin;
    const credOriginChanged = Boolean(this.config.credentialOrigin && this.config.credentialOrigin !== nextOrigin);
    const clearStaleCreds = rebindOrigin && (originChanged || credOriginChanged);

    const rawApiKey = typeof patch.apiKey === 'string' ? stripCredentialCrLf(patch.apiKey) : '';
    const cleanApiKey =
      rawApiKey && !isMaskedApiKeyPlaceholder(rawApiKey, maskSecretKey(this.config.apiKey)) ? rawApiKey : '';
    let nextApiKey = this.config.apiKey;
    const enablingReusePrimary = nextReusePrimary && !this.config.reusePrimaryEndpoint;
    if (patch.clearApiKey || ((clearStaleCreds || enablingReusePrimary) && !cleanApiKey)) {
      nextApiKey = '';
    } else if (cleanApiKey) {
      nextApiKey = cleanApiKey;
    }

    const cleanCfId = typeof patch.cfClientId === 'string' ? stripCredentialCrLf(patch.cfClientId) : undefined;
    let nextCfClientId = this.config.cfClientId;
    if (cleanCfId !== undefined) {
      nextCfClientId = cleanCfId;
    } else if (clearStaleCreds) {
      nextCfClientId = '';
    }

    const rawCfSecret = typeof patch.cfClientSecret === 'string' ? stripCredentialCrLf(patch.cfClientSecret) : '';
    const cleanCfSecret =
      rawCfSecret && !isMaskedApiKeyPlaceholder(rawCfSecret, maskSecretKey(this.config.cfClientSecret))
        ? rawCfSecret
        : '';
    let nextCfClientSecret = this.config.cfClientSecret;
    if (patch.clearCfSecret || (clearStaleCreds && !cleanCfSecret)) {
      nextCfClientSecret = '';
    } else if (cleanCfSecret) {
      nextCfClientSecret = cleanCfSecret;
    }

    const cleanPinnedAccount =
      typeof patch.pinnedAccount === 'string' ? stripCredentialCrLf(patch.pinnedAccount).slice(0, 120) : undefined;
    const hasCredentialPatch = Boolean(
      cleanApiKey ||
        patch.clearApiKey === true ||
        cleanCfId !== undefined ||
        cleanCfSecret ||
        patch.clearCfSecret === true ||
        cleanPinnedAccount !== undefined,
    );

    const hasEffectiveCfHeaders = Boolean(nextCfClientId.trim() || nextCfClientSecret.trim());
    let nextBaseUrl = rawNextBaseUrl;
    if (hasBaseUrlPatch && rawNextBaseUrl) {
      const validation = validateMagpieEndpoint(rawNextBaseUrl, !nextReusePrimary && hasEffectiveCfHeaders);
      if (!validation.ok) {
        throw new MagpieCloudError(400, validation.code, validation.message);
      }
      nextBaseUrl = validation.normalizedBaseUrl;
    }

    const effectiveTargetUrl = this.resolveTargetBaseUrl({
      reusePrimaryEndpoint: nextReusePrimary,
      baseUrl: nextBaseUrl,
    });
    const effectiveOrigin = extractNormalizedOrigin(effectiveTargetUrl);
    const originMatchesTarget = rebindOrigin || this.config.boundOrigin === effectiveOrigin;
    if (hasCredentialPatch && !originMatchesTarget) {
      throw new MagpieCloudError(
        409,
        'MAGPIE_ORIGIN_CHANGED',
        'Primary endpoint origin changed; confirm the Magpie endpoint before updating credentials.',
      );
    }
    const effectiveTargetChanged = prevTargetUrl !== effectiveTargetUrl;
    const enablingPlugin = patch.enabled === true && !this.config.enabled;
    const validateCfForTarget = originMatchesTarget && hasEffectiveCfHeaders;
    if (effectiveTargetUrl && (validateCfForTarget || effectiveTargetChanged || enablingPlugin)) {
      const effectiveValidation = validateMagpieEndpoint(effectiveTargetUrl, validateCfForTarget);
      if (!effectiveValidation.ok) {
        throw new MagpieCloudError(400, effectiveValidation.code, effectiveValidation.message);
      }
    }

    let nextPinnedAccount = this.config.pinnedAccount;
    if (clearStaleCreds) {
      nextPinnedAccount =
        cleanPinnedAccount !== undefined &&
        (patch.pinnedAccountExplicit === true || cleanPinnedAccount !== this.config.pinnedAccount.trim())
          ? cleanPinnedAccount
          : '';
    } else if (cleanPinnedAccount !== undefined) {
      nextPinnedAccount = cleanPinnedAccount;
    }

    this.config.enabled = nextEnabled;
    this.config.reusePrimaryEndpoint = nextReusePrimary;
    this.config.baseUrl = nextBaseUrl;
    this.config.apiKey = nextApiKey;
    this.config.cfClientId = nextCfClientId;
    this.config.cfClientSecret = nextCfClientSecret;
    this.config.pinnedAccount = nextPinnedAccount;

    const hasStoredCreds = Boolean(
      this.config.apiKey.trim() ||
        this.config.cfClientId.trim() ||
        this.config.cfClientSecret.trim() ||
        this.config.pinnedAccount.trim(),
    );
    if (originMatchesTarget) {
      this.config.credentialOrigin = hasStoredCreds ? effectiveOrigin : '';
    }
    if (rebindOrigin) {
      this.config.boundOrigin = effectiveOrigin;
    }

    if (patch.enabledMcpServers !== undefined) {
      this.config.enabledMcpServers = sanitizeMcpServers(patch.enabledMcpServers);
    }

    this.persist();
    return this.getPublicConfig();
  }
}

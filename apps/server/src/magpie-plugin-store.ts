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
  MagpiePluginConfig,
  MagpiePluginConfigPatch,
  PublicMagpiePluginConfig,
} from '@osmat/protocol';
import { maskSecretKey, type ProductStore } from './product-store.js';
import { extractNormalizedOrigin, stripCredentialCrLf } from './product-store-helpers.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';
import { hasSameUrlOrigin } from './routes-v2.js';

const DEFAULT_MAGPIE_PLUGIN_CONFIG: MagpiePluginConfig = {
  enabled: false,
  reusePrimaryEndpoint: true,
  baseUrl: '',
  apiKey: '',
  cfClientId: '',
  cfClientSecret: '',
  pinnedAccount: '',
  enabledMcpServers: [],
};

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
  private config: MagpiePluginConfig;

  constructor(options: { dataDir?: string; productStore: ProductStore; fallbackMagpieUrl?: string }) {
    this.configFile = options.dataDir?.trim()
      ? join(resolve(options.dataDir.trim()), 'magpie-plugin.json')
      : null;
    this.productStore = options.productStore;
    this.fallbackMagpieUrl = options.fallbackMagpieUrl?.trim() || undefined;
    this.config = this.load();
  }

  private load(): MagpiePluginConfig {
    if (!this.configFile) return { ...DEFAULT_MAGPIE_PLUGIN_CONFIG };
    const raw = readJsonFileSafe<Partial<MagpiePluginConfig>>(this.configFile);
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_MAGPIE_PLUGIN_CONFIG };
    return {
      enabled: Boolean(raw.enabled),
      reusePrimaryEndpoint: raw.reusePrimaryEndpoint !== false,
      baseUrl: typeof raw.baseUrl === 'string' ? stripCredentialCrLf(raw.baseUrl) : '',
      apiKey: typeof raw.apiKey === 'string' ? stripCredentialCrLf(raw.apiKey) : '',
      cfClientId: typeof raw.cfClientId === 'string' ? stripCredentialCrLf(raw.cfClientId) : '',
      cfClientSecret: typeof raw.cfClientSecret === 'string' ? stripCredentialCrLf(raw.cfClientSecret) : '',
      pinnedAccount: typeof raw.pinnedAccount === 'string' ? stripCredentialCrLf(raw.pinnedAccount) : '',
      enabledMcpServers: sanitizeMcpServers(raw.enabledMcpServers),
    };
  }

  private persist(): void {
    if (!this.configFile) return;
    writeAtomicUtf8Sync(this.configFile, `${JSON.stringify(this.config, null, 2)}\n`);
  }

  public getRawConfig(): MagpiePluginConfig {
    return { ...this.config, enabledMcpServers: [...this.config.enabledMcpServers] };
  }

  public resolveEffectiveConnection(override?: { reusePrimaryEndpoint?: boolean }): {
    baseUrl: string;
    apiKey: string;
    cfClientId: string;
    cfClientSecret: string;
    pinnedAccount: string;
  } {
    const primary = this.productStore.getSettings();
    const forcePrimary = override?.reusePrimaryEndpoint === true;
    const usePrimary = forcePrimary || (this.config.reusePrimaryEndpoint && !this.config.baseUrl.trim());
    const baseUrl = (
      usePrimary
        ? (primary.upstreamBaseUrl || this.fallbackMagpieUrl || '')
        : (this.config.baseUrl || primary.upstreamBaseUrl || this.fallbackMagpieUrl || '')
    ).trim();

    let apiKey = forcePrimary ? '' : this.config.apiKey.trim();
    if (!apiKey && (forcePrimary || this.config.reusePrimaryEndpoint)) {
      const primaryBase = (primary.upstreamBaseUrl || this.fallbackMagpieUrl || '').trim();
      if (!baseUrl || !primaryBase || hasSameUrlOrigin(baseUrl, primaryBase)) {
        apiKey = primary.upstreamApiKey.trim();
      }
    }

    return {
      baseUrl,
      apiKey,
      cfClientId: this.config.cfClientId.trim(),
      cfClientSecret: this.config.cfClientSecret.trim(),
      pinnedAccount: this.config.pinnedAccount.trim(),
    };
  }

  public getPublicConfig(): PublicMagpiePluginConfig {
    const eff = this.resolveEffectiveConnection();
    return {
      enabled: this.config.enabled,
      reusePrimaryEndpoint: this.config.reusePrimaryEndpoint,
      baseUrl: this.config.baseUrl,
      effectiveBaseUrl: eff.baseUrl,
      hasApiKey: Boolean(eff.apiKey),
      apiKeyMasked: maskSecretKey(eff.apiKey),
      cfClientId: this.config.cfClientId,
      hasCfSecret: Boolean(this.config.cfClientSecret),
      pinnedAccount: this.config.pinnedAccount,
      enabledMcpServers: [...this.config.enabledMcpServers],
    };
  }

  public updateConfig(patch: MagpiePluginConfigPatch): PublicMagpiePluginConfig {
    const prevOrigin = extractNormalizedOrigin(this.resolveEffectiveConnection().baseUrl);

    if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
    if (typeof patch.reusePrimaryEndpoint === 'boolean') this.config.reusePrimaryEndpoint = patch.reusePrimaryEndpoint;
    if (typeof patch.baseUrl === 'string') this.config.baseUrl = stripCredentialCrLf(patch.baseUrl);

    const nextOrigin = extractNormalizedOrigin(this.resolveEffectiveConnection().baseUrl);
    const originChanged = prevOrigin !== nextOrigin;

    const cleanApiKey = typeof patch.apiKey === 'string' ? stripCredentialCrLf(patch.apiKey) : '';
    if (patch.clearApiKey || (originChanged && !cleanApiKey)) {
      this.config.apiKey = '';
    } else if (cleanApiKey) {
      this.config.apiKey = cleanApiKey;
    }

    if (typeof patch.cfClientId === 'string') this.config.cfClientId = stripCredentialCrLf(patch.cfClientId);
    const cleanCfSecret = typeof patch.cfClientSecret === 'string' ? stripCredentialCrLf(patch.cfClientSecret) : '';
    if (patch.clearCfSecret || (originChanged && !cleanCfSecret)) {
      this.config.cfClientSecret = '';
    } else if (cleanCfSecret) {
      this.config.cfClientSecret = cleanCfSecret;
    }

    if (typeof patch.pinnedAccount === 'string') {
      this.config.pinnedAccount = stripCredentialCrLf(patch.pinnedAccount).slice(0, 120);
    }
    if (patch.enabledMcpServers !== undefined) {
      this.config.enabledMcpServers = sanitizeMcpServers(patch.enabledMcpServers);
    }

    this.persist();
    return this.getPublicConfig();
  }
}

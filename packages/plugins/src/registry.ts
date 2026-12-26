import type {
  DiyConfigDiagnostic,
  ExecutionPlane,
  GuardrailId,
  HarnessMode,
  ModelCapabilityTier,
  OsmatDiyProfile,
  OsmatPluginManifest,
} from '@osmat/protocol';
import { createAgentHubPluginManifest } from './agenthub-plugin.js';
import { createDovetPluginManifest } from './dovet-guards.js';
import {
  createHermesPluginManifest,
  createMcpMemoryArtifactsPluginManifest,
  createMobileEdgePluginManifest,
} from './hermes-plugin.js';
import { createMagpiePluginManifest } from './magpie-plugin.js';

export const DEFAULT_DIY_PROFILE: OsmatDiyProfile = {
  profileName: 'Osmanthus Default',
  selfHostedSiteUrl: 'http://127.0.0.1:4390',
  defaultExecutionPlane: 'hybrid-auto',
  defaultHarnessMode: 'auto',
  liveApiEndpoint: '',
  liveApiKey: '',
  compactionThresholdPct: 78,
  enableModelSelfCompaction: true,
  enableHashlineOnWeakModels: true,
  customSystemPreamble: '你是 Osmat，兼顾本机直连与云端协同的自适应智能体。',
  tierOverrides: {},
  forcedGuards: ['truncated-tool-reject', 'financial-checkout-fence'],
  enabledPlugins: ['magpie', 'agenthub', 'hermes-cloud', 'mobile-edge', 'mcp-memory-artifacts'],
};

const VALID_PLANES = new Set<ExecutionPlane>([
  'phone-direct-api',
  'cloud-hub',
  'workstation-remote',
  'hybrid-auto',
]);

const VALID_MODES = new Set<HarnessMode>(['auto', 'pi-sovereign', 'omo-guarded', 'omo-dag']);
const VALID_TIERS = new Set<ModelCapabilityTier>(['frontier', 'workhorse', 'fast_weak']);

const VALID_GUARDS = new Set<GuardrailId>([
  'truncated-tool-reject',
  'hashline-anchor-edit',
  'read-before-write-lock',
  'repeat-call-circuit-breaker',
  'no-sleep-polling-guard',
  'boulder-todo-continuation',
  'announced-step-continuation',
  'claim-receipt-verifier',
  'multimodal-context-firewall',
  'financial-checkout-fence',
]);

const KNOWN_PROFILE_KEYS = new Set<string>(Object.keys(DEFAULT_DIY_PROFILE));
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const ASCII_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

export function cloneDiyProfile(source: OsmatDiyProfile = DEFAULT_DIY_PROFILE): OsmatDiyProfile {
  const safe = source && typeof source === 'object' && !Array.isArray(source) ? source : DEFAULT_DIY_PROFILE;
  return {
    ...safe,
    tierOverrides:
      safe.tierOverrides && typeof safe.tierOverrides === 'object' && !Array.isArray(safe.tierOverrides)
        ? { ...safe.tierOverrides }
        : { ...DEFAULT_DIY_PROFILE.tierOverrides },
    forcedGuards: Array.isArray(safe.forcedGuards) ? [...safe.forcedGuards] : [...DEFAULT_DIY_PROFILE.forcedGuards],
    enabledPlugins: Array.isArray(safe.enabledPlugins)
      ? [...safe.enabledPlugins]
      : [...DEFAULT_DIY_PROFILE.enabledPlugins],
  };
}

export function getDefaultPluginManifests(enabledIds?: string[]): OsmatPluginManifest[] {
  const activeSet = enabledIds ? new Set(enabledIds) : null;
  const isEnabled = (id: string): boolean => (activeSet ? activeSet.has(id) : true);
  return [
    createMagpiePluginManifest(isEnabled('magpie') || isEnabled('magpie-gateway')),
    createAgentHubPluginManifest(isEnabled('agenthub') || isEnabled('agenthub-remote-v3')),
    createDovetPluginManifest(activeSet ? activeSet.has('dovet') : false),
    createHermesPluginManifest(isEnabled('hermes-cloud') || isEnabled('hermes')),
    createMobileEdgePluginManifest(isEnabled('mobile-edge')),
    createMcpMemoryArtifactsPluginManifest(isEnabled('mcp-memory-artifacts')),
  ];
}

const UNICODE_WS_RE = /\s/;

function isWsCode(cc: number): boolean {
  return cc === 32 || cc === 9 || cc === 10 || cc === 13 || (cc > 127 && UNICODE_WS_RE.test(String.fromCharCode(cc)));
}

function findLineCommentEnd(raw: string, from: number): number {
  const len = raw.length;
  for (let idx = from; idx < len; idx += 1) {
    const cc = raw.charCodeAt(idx);
    if (cc === 10 || cc === 13) return idx; // '\n' or '\r'
  }
  return len;
}

/**
 * Strips a leading UTF-8 BOM (`\uFEFF`), `//` and `/* ... *\/` comments, and trailing commas
 * while preserving string literals (such as `http://127.0.0.1:4390`), in a single zero-copy span pass.
 */
export function stripJsoncToCleanJson(rawJsonc: string): string {
  const start = rawJsonc.charCodeAt(0) === 0xfeff ? 1 : 0;
  const len = rawJsonc.length;
  const chunks: string[] = [];
  let spanStart = start;
  let inString = false;
  let escaped = false;
  let i = start;

  while (i < len) {
    const cc = rawJsonc.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (cc === 92) escaped = true; // '\\'
      else if (cc === 34) inString = false; // '"'
      i += 1;
      continue;
    }
    if (cc === 34) { // '"'
      inString = true;
      i += 1;
      continue;
    }
    if (cc === 47) { // '/'
      const next = i + 1 < len ? rawJsonc.charCodeAt(i + 1) : 0;
      if (next === 47) { // '//'
        if (i > spanStart) chunks.push(rawJsonc.slice(spanStart, i));
        i = findLineCommentEnd(rawJsonc, i + 2);
        spanStart = i;
        continue;
      }
      if (next === 42) { // '/*'
        const close = rawJsonc.indexOf('*/', i + 2);
        if (close === -1) {
          // Leave unterminated block comment intact so JSON.parse surfaces an honest SyntaxError.
          break;
        }
        if (i > spanStart) chunks.push(rawJsonc.slice(spanStart, i));
        chunks.push(' ');
        i = close + 2;
        spanStart = i;
        continue;
      }
    }
    if (cc === 44) { // ','
      let look = i + 1;
      while (look < len) {
        const lcc = rawJsonc.charCodeAt(look);
        if (isWsCode(lcc)) {
          look += 1;
          continue;
        }
        if (lcc === 47 && look + 1 < len) {
          const lnext = rawJsonc.charCodeAt(look + 1);
          if (lnext === 47) {
            look = findLineCommentEnd(rawJsonc, look + 2);
            continue;
          }
          if (lnext === 42) {
            const close = rawJsonc.indexOf('*/', look + 2);
            look = close === -1 ? len : close + 2;
            continue;
          }
        }
        break;
      }
      const nextToken = look < len ? rawJsonc.charCodeAt(look) : 0;
      if (nextToken === 125 || nextToken === 93) { // '}' or ']'
        if (i > spanStart) chunks.push(rawJsonc.slice(spanStart, i));
        spanStart = i + 1;
      }
    }
    i += 1;
  }

  if (chunks.length === 0 && spanStart === start) return start === 0 ? rawJsonc : rawJsonc.slice(start);
  if (spanStart < len) chunks.push(rawJsonc.slice(spanStart));
  return chunks.join('');
}

function isHttpUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || /\s|[<>"'`]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname) return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.port === '3430') return false;
    return true;
  } catch {
    return false;
  }
}

function pruneLeaf(list: DiyConfigDiagnostic[], path: string, message: string): void {
  list.push({ path, message, action: 'pruned_invalid_leaf' });
}

/**
 * Validates a parsed DIY profile object leaf-by-leaf against `OsmatDiyProfile`,
 * pruning only invalid leaves instead of crashing on malformed snapshots or configs.
 */
export function validateAndPruneDiyProfile(
  input: unknown,
  baseProfile: OsmatDiyProfile = DEFAULT_DIY_PROFILE,
): { profile: OsmatDiyProfile; diagnostics: DiyConfigDiagnostic[] } {
  const profile = cloneDiyProfile(baseProfile);
  const diagnostics: DiyConfigDiagnostic[] = [];

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    diagnostics.push({
      path: '$',
      message: 'Root DIY config must be a JSON object; restored safe base profile.',
      action: 'applied_fallback',
    });
    return { profile, diagnostics };
  }

  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!KNOWN_PROFILE_KEYS.has(key)) {
      pruneLeaf(diagnostics, key, `Unknown DIY config property "${key}" was pruned.`);
    }
  }

  if ('profileName' in record) {
    const val = record.profileName;
    if (typeof val === 'string' && !ASCII_CONTROL_CHAR_RE.test(val) && val.trim().length > 0 && val.trim().length <= 80) {
      profile.profileName = val.trim();
    } else {
      pruneLeaf(diagnostics, 'profileName', 'Expected a non-empty string (<= 80 chars) without ASCII control characters.');
    }
  }

  if ('selfHostedSiteUrl' in record) {
    const val = record.selfHostedSiteUrl;
    if (typeof val === 'string' && isHttpUrl(val)) {
      profile.selfHostedSiteUrl = val.trim();
    } else {
      pruneLeaf(
        diagnostics,
        'selfHostedSiteUrl',
        'Expected an http:// or https:// URL without embedded credentials.',
      );
    }
  }

  if ('defaultExecutionPlane' in record) {
    const val = record.defaultExecutionPlane;
    if (typeof val === 'string' && VALID_PLANES.has(val as ExecutionPlane)) {
      profile.defaultExecutionPlane = val as ExecutionPlane;
    } else {
      pruneLeaf(diagnostics, 'defaultExecutionPlane', 'Invalid execution plane; kept fallback.');
    }
  }

  if ('defaultHarnessMode' in record) {
    const val = record.defaultHarnessMode;
    if (typeof val === 'string' && VALID_MODES.has(val as HarnessMode)) {
      profile.defaultHarnessMode = val as HarnessMode;
    } else {
      pruneLeaf(diagnostics, 'defaultHarnessMode', 'Invalid harness mode; kept fallback.');
    }
  }

  if ('liveApiEndpoint' in record) {
    const val = record.liveApiEndpoint;
    if (typeof val === 'string' && (val.trim() === '' || isHttpUrl(val))) {
      profile.liveApiEndpoint = val.trim();
    } else {
      pruneLeaf(
        diagnostics,
        'liveApiEndpoint',
        'Expected empty string or valid http(s) endpoint without embedded credentials.',
      );
    }
  }

  if ('liveApiKey' in record) {
    const val = record.liveApiKey;
    if (typeof val === 'string' && !ASCII_CONTROL_CHAR_RE.test(val)) {
      profile.liveApiKey = val;
    } else {
      pruneLeaf(diagnostics, 'liveApiKey', 'Expected string without ASCII control characters for liveApiKey.');
    }
  }

  if ('compactionThresholdPct' in record) {
    const val = record.compactionThresholdPct;
    if (typeof val === 'number' && Number.isFinite(val) && val >= 30 && val <= 95) {
      profile.compactionThresholdPct = Math.round(val);
    } else {
      pruneLeaf(diagnostics, 'compactionThresholdPct', 'Expected number in [30, 95].');
    }
  }

  if ('enableModelSelfCompaction' in record) {
    if (typeof record.enableModelSelfCompaction === 'boolean') {
      profile.enableModelSelfCompaction = record.enableModelSelfCompaction;
    } else {
      pruneLeaf(diagnostics, 'enableModelSelfCompaction', 'Expected boolean.');
    }
  }

  if ('enableHashlineOnWeakModels' in record) {
    if (typeof record.enableHashlineOnWeakModels === 'boolean') {
      profile.enableHashlineOnWeakModels = record.enableHashlineOnWeakModels;
    } else {
      pruneLeaf(diagnostics, 'enableHashlineOnWeakModels', 'Expected boolean.');
    }
  }

  if ('customSystemPreamble' in record) {
    const val = record.customSystemPreamble;
    if (typeof val === 'string' && val.length <= 4_000) profile.customSystemPreamble = val;
    else pruneLeaf(diagnostics, 'customSystemPreamble', 'Expected string (<= 4000 chars).');
  }

  if ('tierOverrides' in record) {
    const rawOverrides = record.tierOverrides;
    if (rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)) {
      const entries = Object.entries(rawOverrides as Record<string, unknown>);
      if (entries.length === 0) {
        profile.tierOverrides = {};
      } else {
        const nextOverrides: Record<string, ModelCapabilityTier> = {};
        for (const [modelId, tierVal] of entries) {
          const cleanId = modelId.trim();
          const isProtoKey = cleanId === '__proto__' || cleanId === 'constructor' || cleanId === 'prototype';
          if (cleanId && !isProtoKey && typeof tierVal === 'string' && VALID_TIERS.has(tierVal as ModelCapabilityTier)) {
            nextOverrides[cleanId] = tierVal as ModelCapabilityTier;
          } else {
            pruneLeaf(diagnostics, `tierOverrides.${modelId}`, `Invalid tier override "${String(tierVal)}".`);
            if (
              cleanId &&
              !isProtoKey &&
              !Object.prototype.hasOwnProperty.call(nextOverrides, cleanId) &&
              Object.prototype.hasOwnProperty.call(profile.tierOverrides, cleanId)
            ) {
              const existingTier = profile.tierOverrides[cleanId];
              if (existingTier) nextOverrides[cleanId] = existingTier;
            }
          }
        }
        if (Object.keys(nextOverrides).length > 0) {
          profile.tierOverrides = nextOverrides;
        }
      }
    } else {
      pruneLeaf(diagnostics, 'tierOverrides', 'Expected object map of modelId -> tier.');
    }
  }

  if ('forcedGuards' in record) {
    const rawGuards = record.forcedGuards;
    if (Array.isArray(rawGuards)) {
      const validGuards: GuardrailId[] = [];
      rawGuards.forEach((item, idx) => {
        if (typeof item === 'string' && VALID_GUARDS.has(item as GuardrailId)) {
          if (!validGuards.includes(item as GuardrailId)) validGuards.push(item as GuardrailId);
        } else {
          pruneLeaf(diagnostics, `forcedGuards[${idx}]`, `Unknown guardrail "${String(item)}".`);
        }
      });
      if (rawGuards.length === 0 || validGuards.length > 0) {
        profile.forcedGuards = validGuards;
      }
    } else {
      pruneLeaf(diagnostics, 'forcedGuards', 'Expected array of GuardrailId.');
    }
  }

  if ('enabledPlugins' in record) {
    const rawPlugins = record.enabledPlugins;
    if (Array.isArray(rawPlugins)) {
      const validPlugins: string[] = [];
      rawPlugins.forEach((item, idx) => {
        if (typeof item === 'string' && PLUGIN_ID_RE.test(item)) {
          if (!validPlugins.includes(item)) validPlugins.push(item);
        } else {
          pruneLeaf(diagnostics, `enabledPlugins[${idx}]`, `Invalid plugin id "${String(item)}".`);
        }
      });
      if (rawPlugins.length === 0 || validPlugins.length > 0) {
        profile.enabledPlugins = validPlugins;
      }
    } else {
      pruneLeaf(diagnostics, 'enabledPlugins', 'Expected array of plugin IDs.');
    }
  }

  return { profile, diagnostics };
}

/**
 * Parses JSONC DIY config, validates each leaf against `OsmatDiyProfile`,
 * and prunes only invalid leaves instead of crashing the whole configuration.
 */
export function parseAndPruneDiyJsonc(
  rawJsonc: string,
  baseProfile: OsmatDiyProfile = DEFAULT_DIY_PROFILE,
): { profile: OsmatDiyProfile; diagnostics: DiyConfigDiagnostic[] } {
  if (!rawJsonc.trim()) {
    return {
      profile: cloneDiyProfile(baseProfile),
      diagnostics: [
        {
          path: '$',
          message: 'Empty JSONC input; applied base DIY profile fallback.',
          action: 'applied_fallback',
        },
      ],
    };
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(stripJsoncToCleanJson(rawJsonc));
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Invalid JSONC syntax';
    return {
      profile: cloneDiyProfile(baseProfile),
      diagnostics: [
        {
          path: '$',
          message: `Malformed JSONC syntax (${reason}); restored safe base profile.`,
          action: 'applied_fallback',
        },
      ],
    };
  }

  return validateAndPruneDiyProfile(parsedUnknown, baseProfile);
}

import { ContractError } from "./contract-error.js";

export const MAX_REMOTE_MODELS_PER_ENGINE = 512;
export const MAX_REMOTE_MODEL_STRING_LENGTH = 512;
export const MAX_REMOTE_MODELS_BYTES = 512 * 1024;
export const MAX_REMOTE_MODEL_METADATA_DEPTH = 4;
export const MAX_REMOTE_MODEL_METADATA_KEYS = 32;
export const MAX_REMOTE_MODEL_METADATA_ITEMS = 64;
export const MAX_REMOTE_DISCOVERY_CANDIDATES = 1024;
export const MAX_REMOTE_DISCOVERY_BYTES = 1024 * 1024;
export const MAX_REMOTE_PLUGINS = 128;

function invalidBounds(): never {
  throw new ContractError("invalid_field", "invalid remote payload bounds");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertBoundedString(
  value: unknown,
  maxLen: number,
  allowEmpty = true,
): void {
  if (
    typeof value !== "string" ||
    value.length > maxLen ||
    value.includes("\0")
  ) {
    invalidBounds();
  }
  if (!allowEmpty && value.trim().length === 0) {
    invalidBounds();
  }
}

function assertOptionalString(value: unknown, maxLen: number): void {
  if (value === undefined || value === null) return;
  assertBoundedString(value, maxLen, true);
}

function assertSerializedBytes(value: unknown, maxBytes: number): void {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    invalidBounds();
  }
  if (
    typeof encoded !== "string" ||
    Buffer.byteLength(encoded, "utf8") > maxBytes
  ) {
    invalidBounds();
  }
}

const MODEL_ID_NAME_KEYS = new Set([
  "id",
  "model",
  "name",
  "displayName",
  "display_name",
  "provider",
]);

function validateModelMetadataValue(val: unknown, depth: number): void {
  if (val === undefined || val === null) return;
  if (typeof val === "string") {
    assertBoundedString(val, 2048, true);
    return;
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val)) invalidBounds();
    return;
  }
  if (typeof val === "boolean") return;
  if (depth >= MAX_REMOTE_MODEL_METADATA_DEPTH) invalidBounds();
  if (Array.isArray(val)) {
    if (val.length > MAX_REMOTE_MODEL_METADATA_ITEMS) invalidBounds();
    for (const sub of val) {
      validateModelMetadataValue(sub, depth + 1);
    }
    return;
  }
  if (isPlainObject(val)) {
    const entries = Object.entries(val);
    if (entries.length > MAX_REMOTE_MODEL_METADATA_KEYS) invalidBounds();
    for (const [k, v] of entries) {
      assertBoundedString(k, 128, false);
      validateModelMetadataValue(v, depth + 1);
    }
    return;
  }
  invalidBounds();
}

function validateModelItem(item: unknown): void {
  if (typeof item === "string") {
    assertBoundedString(item, MAX_REMOTE_MODEL_STRING_LENGTH, false);
    return;
  }
  if (!isPlainObject(item)) invalidBounds();
  const entries = Object.entries(item);
  if (entries.length > MAX_REMOTE_MODEL_METADATA_KEYS) invalidBounds();
  for (const [key, val] of entries) {
    assertBoundedString(key, 128, false);
    if (val === undefined || val === null) continue;
    if (MODEL_ID_NAME_KEYS.has(key)) {
      const nonEmpty = key === "id" || key === "model";
      assertBoundedString(val, MAX_REMOTE_MODEL_STRING_LENGTH, !nonEmpty);
    } else {
      validateModelMetadataValue(val, 1);
    }
  }
}

function validateModelArray(list: unknown): void {
  if (!Array.isArray(list) || list.length > MAX_REMOTE_MODELS_PER_ENGINE) {
    invalidBounds();
  }
  for (const item of list) {
    validateModelItem(item);
  }
}

export function validateRemoteModelsPayload(models: unknown): void {
  if (models === undefined || models === null) return;
  assertSerializedBytes(models, MAX_REMOTE_MODELS_BYTES);
  if (Array.isArray(models)) {
    validateModelArray(models);
    return;
  }
  if (!isPlainObject(models)) invalidBounds();
  const entries = Object.entries(models);
  if (entries.length > 64) invalidBounds();
  for (const [key, val] of entries) {
    assertBoundedString(key, 128, false);
    if (val === undefined || val === null) continue;
    if (Array.isArray(val)) {
      validateModelArray(val);
    } else if (key === "agents" && isPlainObject(val)) {
      const agentEntries = Object.entries(val);
      if (agentEntries.length > 64) invalidBounds();
      for (const [agentKey, agentList] of agentEntries) {
        assertBoundedString(agentKey, 128, false);
        if (agentList !== undefined && agentList !== null) {
          validateModelArray(agentList);
        }
      }
    } else if (typeof val === "string") {
      assertBoundedString(val, MAX_REMOTE_MODEL_STRING_LENGTH, true);
    } else if (typeof val === "boolean") {
      continue;
    } else if (typeof val === "number") {
      if (!Number.isFinite(val)) invalidBounds();
    } else {
      invalidBounds();
    }
  }
}

export function validateRemoteDiscoveryPayload(discovery: unknown): void {
  if (discovery === undefined || discovery === null) return;
  if (!isPlainObject(discovery)) invalidBounds();
  assertSerializedBytes(discovery, MAX_REMOTE_DISCOVERY_BYTES);
  const topKeys = Object.keys(discovery);
  if (topKeys.length > 32) invalidBounds();
  if (discovery.candidates !== undefined && discovery.candidates !== null) {
    if (
      !Array.isArray(discovery.candidates) ||
      discovery.candidates.length > MAX_REMOTE_DISCOVERY_CANDIDATES
    ) {
      invalidBounds();
    }
    for (const raw of discovery.candidates) {
      if (!isPlainObject(raw)) invalidBounds();
      const entries = Object.entries(raw);
      if (entries.length > 32) invalidBounds();
      for (const [k, v] of entries) {
        assertBoundedString(k, 128, false);
        if (v === undefined || v === null) continue;
        if (k === "provider_session_id" || k === "model") {
          assertBoundedString(v, 256, false);
        } else if (k === "workspace_path") {
          assertBoundedString(v, 512, false);
        } else if (k === "provider" || k === "execution_state") {
          assertBoundedString(v, 128, true);
        } else if (k === "title") {
          assertBoundedString(v, 2048, true);
        } else if (k === "subagents") {
          if (!Array.isArray(v) || v.length > 128) invalidBounds();
          for (const sub of v) {
            if (!isPlainObject(sub) || Object.keys(sub).length > 16)
              invalidBounds();
            for (const [sk, sv] of Object.entries(sub)) {
              assertBoundedString(sk, 128, false);
              if (sv === undefined || sv === null) continue;
              if (typeof sv === "string") {
                const cap = sk === "description" ? 2048 : 256;
                assertBoundedString(sv, cap, true);
              } else if (typeof sv === "number") {
                if (!Number.isFinite(sv)) invalidBounds();
              } else if (typeof sv !== "boolean") {
                invalidBounds();
              }
            }
          }
        } else if (typeof v === "string") {
          assertBoundedString(v, 2048, true);
        } else if (typeof v === "number") {
          if (!Number.isFinite(v)) invalidBounds();
        } else if (typeof v !== "boolean") {
          invalidBounds();
        }
      }
    }
  }
}

const PLUGIN_SHORT_STRING_KEYS: Record<string, number> = {
  name: 256,
  displayName: 256,
  display_name: 256,
  category: 128,
  version: 128,
  installedVersion: 128,
  installed_version: 128,
  runtimeStatus: 128,
  runtime_status: 128,
  sessionPrefix: 128,
  session_prefix: 128,
  updatedAt: 128,
  updated_at: 128,
  runner: 128,
  description: 2048,
  icon: 2048,
  sourceUrl: 2048,
  source_url: 2048,
  binaryPath: 2048,
  binary_path: 2048,
  error: 2048,
};

export function validateRemotePluginsPayload(plugins: unknown): void {
  if (plugins === undefined || plugins === null) return;
  if (!Array.isArray(plugins) || plugins.length > MAX_REMOTE_PLUGINS) {
    invalidBounds();
  }
  for (const item of plugins) {
    if (!isPlainObject(item) || Object.keys(item).length > 32) invalidBounds();
    assertBoundedString(item.id, 128, false);
    for (const [key, maxLen] of Object.entries(PLUGIN_SHORT_STRING_KEYS)) {
      if (key in item) assertOptionalString(item[key], maxLen);
    }
    for (const arrKey of ["aliases", "sessionPrefixes", "session_prefixes"]) {
      const val = item[arrKey];
      if (val !== undefined && val !== null) {
        if (!Array.isArray(val) || val.length > 32) invalidBounds();
        for (const entry of val) assertBoundedString(entry, 128, true);
      }
    }
  }
}

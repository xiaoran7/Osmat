/**
 * Registry-driven Settings plugin subview resolution and search/summary aggregation
 * (`apps/web/src/plugins/settingsPluginNavigation.ts`).
 * Pure helpers with zero per-plugin hardcoding so any host-registered plugin participates
 * in Settings subview teardown, Escape back handling, usage summaries, and search indexing.
 * Author: Tanner
 */
import type {
  HostPluginEntry,
  HostPluginRegistry,
  ResolvedPluginSettingsSubView,
} from './registry';

export const BUILTIN_PLUGIN_SETTINGS_SUBVIEWS: ReadonlySet<string> = new Set([
  'root',
  'host-status',
  'runner',
  'cross-device',
  'local-mcp',
  'schedules',
  'bots',
]);

export const BUILTIN_USAGE_SETTINGS_SUBVIEWS: ReadonlySet<string> = new Set([
  'root',
  'local',
  'workstations',
]);

const BASE_PLUGINS_SETTINGS_KEYWORDS =
  'plugin 插件 mcp local_mcp mcp.json 本地 定时任务 schedule cron 自动化 assistants 常驻助手';

const BASE_USAGE_SETTINGS_KEYWORDS =
  'usage 用量 统计 洞察 insights token cost 费用 quota 配额 账本 mcp skills';

export interface SettingsPluginCategoryMeta {
  usageSummary: string;
  usageKeywords: string;
  pluginsKeywords: string;
}

export function isBuiltinPluginSettingsSubView(subView: string): boolean {
  return BUILTIN_PLUGIN_SETTINGS_SUBVIEWS.has(subView);
}

function nestedSubViewRequiresEnabled(resolved: ResolvedPluginSettingsSubView): boolean {
  return Boolean(resolved.subView && resolved.subView.requiresEnabled !== false);
}

/**
 * Resolves an active plugin Settings subview if it is still registered, installed,
 * and (for nested subviews requiring an enabled plugin) currently enabled.
 * Returns `null` for built-in Settings views or unavailable plugin subviews.
 */
export function resolveActiveSettingsPluginSubView(
  registry: HostPluginRegistry,
  subView: string,
): ResolvedPluginSettingsSubView | null {
  if (!subView || isBuiltinPluginSettingsSubView(subView)) return null;
  const resolved = registry.findSettingsSubView(subView);
  if (!resolved) return null;
  if (nestedSubViewRequiresEnabled(resolved) && !resolved.plugin.manifest.enabled) {
    return null;
  }
  return resolved;
}

/**
 * Computes the fallback Settings subview when the active plugin subview becomes invalid:
 * - Built-in views and valid active plugin views return `null` (no transition needed).
 * - Unregistered or uninstalled plugin/nested subviews fall back to `'root'`.
 * - Installed-but-disabled nested subviews that require an enabled plugin fall back to `parentId`.
 */
export function resolveSettingsPluginSubViewFallback(
  registry: HostPluginRegistry,
  subView: string,
): string | null {
  if (!subView || isBuiltinPluginSettingsSubView(subView)) return null;
  const resolved = registry.findSettingsSubView(subView);
  if (!resolved) return 'root';
  if (nestedSubViewRequiresEnabled(resolved) && !resolved.plugin.manifest.enabled) {
    return resolved.parentId;
  }
  return null;
}

/**
 * Resolves an external `usage` category navigation target subview.
 * Preserves non-builtin plugin subviews while optional plugin runtimes are still hydrating
 * on supported hosts; otherwise falls back to `'root'` unless an enabled usage plugin matches.
 */
export function resolveExternalUsageSubView(
  requestedSub: string | undefined,
  usagePlugins: ReadonlyArray<HostPluginEntry>,
  runtimePending: boolean,
): string {
  if (!requestedSub || requestedSub === 'root') return 'root';
  if (BUILTIN_USAGE_SETTINGS_SUBVIEWS.has(requestedSub)) return requestedSub;
  if (usagePlugins.some((p) => p.id === requestedSub && p.manifest.enabled)) {
    return requestedSub;
  }
  return runtimePending ? requestedSub : 'root';
}

/**
 * Returns `true` when an active non-builtin `usage` subview should reset to `'root'`.
 * Defers reset while optional plugin runtimes are still loading.
 */
export function shouldResetUsagePluginSubView(
  usageView: string,
  usagePlugins: ReadonlyArray<HostPluginEntry>,
  runtimePending: boolean,
): boolean {
  if (!usageView || BUILTIN_USAGE_SETTINGS_SUBVIEWS.has(usageView)) return false;
  if (runtimePending) return false;
  return !usagePlugins.some((p) => p.id === usageView && p.manifest.enabled);
}

function appendUniqueTokens(target: string[], seen: Set<string>, values: ReadonlyArray<string | undefined>): void {
  for (const raw of values) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(trimmed);
  }
}

function collectPluginSlotSearchTokens(
  entry: HostPluginEntry,
  slot: 'settings' | 'usage',
): string[] {
  const descriptor = entry.manifest.uiSlots?.find((item) => item.slot === slot);
  const tokens: string[] = [];
  const seen = new Set<string>();

  appendUniqueTokens(tokens, seen, [
    entry.id,
    entry.manifest.name,
    entry.manifest.description,
    ...(entry.keywords ?? []),
    descriptor?.label,
    descriptor?.labelEn,
    descriptor?.description,
    descriptor?.descriptionEn,
  ]);

  if (slot === 'settings' && entry.settings) {
    appendUniqueTokens(tokens, seen, [
      entry.settings.title,
      entry.settings.titleEn,
      entry.settings.detail,
      entry.settings.detailEn,
      entry.settings.sectionTitle,
      entry.settings.sectionTitleEn,
    ]);
    for (const subView of entry.settings.subViews ?? []) {
      appendUniqueTokens(tokens, seen, [
        subView.id,
        subView.title,
        subView.titleEn,
        subView.sectionTitle,
        subView.sectionTitleEn,
      ]);
    }
  } else if (slot === 'usage' && entry.usage) {
    appendUniqueTokens(tokens, seen, [
      entry.usage.title,
      entry.usage.titleEn,
      entry.usage.detail,
      entry.usage.detailEn,
      entry.usage.sectionTitle,
      entry.usage.sectionTitleEn,
    ]);
  }

  return tokens;
}

function resolveCompactUsagePluginLabel(entry: HostPluginEntry, isEn: boolean): string {
  const usageSlot = entry.manifest.uiSlots?.find((item) => item.slot === 'usage');
  const zhTitle = (entry.usage?.title ?? usageSlot?.label ?? entry.manifest.name).trim();
  const enTitle = (entry.usage?.titleEn ?? usageSlot?.labelEn ?? zhTitle).trim();
  if (zhTitle && enTitle && zhTitle !== enTitle && /[^\x00-\x7f]/.test(zhTitle)) {
    const zhTokens = zhTitle.split(/\s+/);
    const enTokens = enTitle.split(/\s+/);
    const shared: string[] = [];
    for (let i = 0; i < Math.min(zhTokens.length, enTokens.length); i += 1) {
      if (zhTokens[i] !== enTokens[i]) break;
      shared.push(zhTokens[i]!);
    }
    if (shared.length > 0) {
      return shared.join(' ');
    }
  }
  return (isEn ? enTitle : zhTitle) || entry.manifest.name || entry.id;
}

export function buildUsageCategorySummaryFromRegistry(
  registry: HostPluginRegistry,
  isEn: boolean,
): string {
  const usagePlugins = registry.resolveSlots('usage', { includeDisabled: true });
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const plugin of usagePlugins) {
    appendUniqueTokens(labels, seen, [resolveCompactUsagePluginLabel(plugin, isEn)]);
  }
  return [
    isEn ? 'Workstations' : '工作站',
    ...labels,
    isEn ? 'Local' : '本机',
  ].join(' · ');
}

export function buildUsageCategoryKeywordsFromRegistry(registry: HostPluginRegistry): string {
  const parts = [BASE_USAGE_SETTINGS_KEYWORDS];
  for (const plugin of registry.resolveSlots('usage', { includeDisabled: true })) {
    parts.push(...collectPluginSlotSearchTokens(plugin, 'usage'));
  }
  return parts.join(' ');
}

export function buildPluginsCategoryKeywordsFromRegistry(registry: HostPluginRegistry): string {
  const parts = [BASE_PLUGINS_SETTINGS_KEYWORDS];
  for (const plugin of registry.resolveSlots('settings', { includeDisabled: true })) {
    parts.push(...collectPluginSlotSearchTokens(plugin, 'settings'));
  }
  return parts.join(' ');
}

export function buildSettingsPluginCategoryMeta(
  registry: HostPluginRegistry,
  isEn: boolean,
): SettingsPluginCategoryMeta {
  return {
    usageSummary: buildUsageCategorySummaryFromRegistry(registry, isEn),
    usageKeywords: buildUsageCategoryKeywordsFromRegistry(registry),
    pluginsKeywords: buildPluginsCategoryKeywordsFromRegistry(registry),
  };
}

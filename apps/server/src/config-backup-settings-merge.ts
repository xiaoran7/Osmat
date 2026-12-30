/**
 * Validation and merge/replace restore helpers for `autoApprove`, `sessionGroups`,
 * and `promptSnippets` inside `osmat.backup.v1` config backup bundles.
 * Extracted to keep `config-backup-validation.ts` and `config-backup-restore-helpers.ts`
 * focused and comfortably under the 800-line guardrail.
 * Author: Tanner
 */
import {
  isPlainRecord,
  MAX_PROMPT_SNIPPETS,
  normalizeAutoApproveSettings,
  normalizePromptSnippets,
  normalizeSessionGroupName,
  normalizeSessionGroups,
  SESSION_GROUP_NAME_MAX_LENGTH,
  SESSION_GROUPS_MAX_COUNT,
  type AutoApproveCategory,
  type AutoApproveSettings,
  type ConfigBackupValidationIssue,
  type ConfigRestoreMode,
  type PromptSnippet,
  type SessionGroup,
} from '@osmat/protocol';
import type { ProductSettings } from './product-settings-helpers.js';

export function validateBackupSessionGroups(
  rawSessionGroups: unknown,
  issues: ConfigBackupValidationIssue[],
): SessionGroup[] {
  if (rawSessionGroups === undefined) return [];
  if (!Array.isArray(rawSessionGroups)) {
    issues.push({
      code: 'INVALID_SESSION_GROUPS',
      path: 'settings.sessionGroups',
      message: 'settings.sessionGroups must be an array.',
      messageZh: 'settings.sessionGroups 必须是数组。',
    });
    return [];
  }
  if (rawSessionGroups.length > SESSION_GROUPS_MAX_COUNT) {
    issues.push({
      code: 'TOO_MANY_SESSION_GROUPS',
      path: 'settings.sessionGroups',
      message: `At most ${SESSION_GROUPS_MAX_COUNT} session groups are allowed.`,
      messageZh: `最多允许 ${SESSION_GROUPS_MAX_COUNT} 个会话分组。`,
    });
  }
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  rawSessionGroups.forEach((item, idx) => {
    const basePath = `settings.sessionGroups[${idx}]`;
    if (!isPlainRecord(item)) {
      issues.push({
        code: 'INVALID_SESSION_GROUP_ENTRY',
        path: basePath,
        message: `${basePath} must be an object.`,
        messageZh: `${basePath} 必须是对象。`,
      });
      return;
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) {
      issues.push({
        code: 'INVALID_SESSION_GROUP_ID',
        path: `${basePath}.id`,
        message: `${basePath}.id must be a non-empty string.`,
        messageZh: `${basePath}.id 必须是非空字符串。`,
      });
    } else if (seenIds.has(id)) {
      issues.push({
        code: 'DUPLICATE_SESSION_GROUP_ID',
        path: `${basePath}.id`,
        message: `Duplicate session group id "${id}".`,
        messageZh: `存在重复的会话分组 ID "${id}"。`,
      });
    } else {
      seenIds.add(id);
    }

    const name = typeof item.name === 'string' ? normalizeSessionGroupName(item.name) : '';
    if (!name) {
      issues.push({
        code: 'INVALID_SESSION_GROUP_NAME',
        path: `${basePath}.name`,
        message: `${basePath}.name must be a non-empty string.`,
        messageZh: `${basePath}.name 必须是非空字符串。`,
      });
    } else if (name.length > SESSION_GROUP_NAME_MAX_LENGTH) {
      issues.push({
        code: 'SESSION_GROUP_NAME_TOO_LONG',
        path: `${basePath}.name`,
        message: `${basePath}.name exceeds ${SESSION_GROUP_NAME_MAX_LENGTH} characters.`,
        messageZh: `${basePath}.name 不能超过 ${SESSION_GROUP_NAME_MAX_LENGTH} 个字符。`,
      });
    } else {
      const lowerName = name.toLowerCase();
      if (seenNames.has(lowerName)) {
        issues.push({
          code: 'DUPLICATE_SESSION_GROUP_NAME',
          path: `${basePath}.name`,
          message: `Duplicate session group name "${name}".`,
          messageZh: `存在重复的会话分组名称 "${name}"。`,
        });
      } else {
        seenNames.add(lowerName);
      }
    }

    if (item.order !== undefined && (typeof item.order !== 'number' || !Number.isFinite(item.order))) {
      issues.push({
        code: 'INVALID_SESSION_GROUP_ORDER',
        path: `${basePath}.order`,
        message: `${basePath}.order must be a finite number.`,
        messageZh: `${basePath}.order 必须是有限数值。`,
      });
    }
    if (item.createdAt !== undefined && typeof item.createdAt !== 'string') {
      issues.push({
        code: 'INVALID_SESSION_GROUP_TIMESTAMP',
        path: `${basePath}.createdAt`,
        message: `${basePath}.createdAt must be a string.`,
        messageZh: `${basePath}.createdAt 必须是字符串。`,
      });
    }
    if (item.updatedAt !== undefined && typeof item.updatedAt !== 'string') {
      issues.push({
        code: 'INVALID_SESSION_GROUP_TIMESTAMP',
        path: `${basePath}.updatedAt`,
        message: `${basePath}.updatedAt must be a string.`,
        messageZh: `${basePath}.updatedAt 必须是字符串。`,
      });
    }
  });

  return normalizeSessionGroups(rawSessionGroups);
}

export function validateBackupPromptSnippets(
  rawPromptSnippets: unknown,
  issues: ConfigBackupValidationIssue[],
): PromptSnippet[] {
  if (rawPromptSnippets === undefined) return [];
  if (!Array.isArray(rawPromptSnippets)) {
    issues.push({
      code: 'INVALID_PROMPT_SNIPPETS',
      path: 'settings.promptSnippets',
      message: 'settings.promptSnippets must be an array.',
      messageZh: 'settings.promptSnippets 必须是数组。',
    });
    return [];
  }
  if (rawPromptSnippets.length > MAX_PROMPT_SNIPPETS) {
    issues.push({
      code: 'TOO_MANY_PROMPT_SNIPPETS',
      path: 'settings.promptSnippets',
      message: `At most ${MAX_PROMPT_SNIPPETS} prompt snippets are allowed.`,
      messageZh: `最多允许 ${MAX_PROMPT_SNIPPETS} 个提示词片段。`,
    });
  }
  const seenIds = new Set<string>();
  rawPromptSnippets.forEach((item, idx) => {
    const basePath = `settings.promptSnippets[${idx}]`;
    if (!isPlainRecord(item)) {
      issues.push({
        code: 'INVALID_PROMPT_SNIPPET_ENTRY',
        path: basePath,
        message: `${basePath} must be an object.`,
        messageZh: `${basePath} 必须是对象。`,
      });
      return;
    }
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 80) : '';
    if (!id) {
      issues.push({
        code: 'INVALID_PROMPT_SNIPPET_ID',
        path: `${basePath}.id`,
        message: `${basePath}.id must be a non-empty string.`,
        messageZh: `${basePath}.id 必须是非空字符串。`,
      });
    } else if (seenIds.has(id)) {
      issues.push({
        code: 'DUPLICATE_PROMPT_SNIPPET_ID',
        path: `${basePath}.id`,
        message: `Duplicate prompt snippet id "${id}".`,
        messageZh: `存在重复的提示词片段 ID "${id}"。`,
      });
    } else {
      seenIds.add(id);
    }

    const title = typeof item.title === 'string' ? item.title.replace(/[\r\n]+/g, ' ').trim() : '';
    if (!title) {
      issues.push({
        code: 'INVALID_PROMPT_SNIPPET_TITLE',
        path: `${basePath}.title`,
        message: `${basePath}.title must be a non-empty string.`,
        messageZh: `${basePath}.title 必须是非空字符串。`,
      });
    }

    const body = typeof item.body === 'string' ? item.body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim() : '';
    if (!body) {
      issues.push({
        code: 'INVALID_PROMPT_SNIPPET_BODY',
        path: `${basePath}.body`,
        message: `${basePath}.body must be a non-empty string.`,
        messageZh: `${basePath}.body 必须是非空字符串。`,
      });
    }

    if (item.description !== undefined && typeof item.description !== 'string') {
      issues.push({
        code: 'INVALID_PROMPT_SNIPPET_DESCRIPTION',
        path: `${basePath}.description`,
        message: `${basePath}.description must be a string.`,
        messageZh: `${basePath}.description 必须是字符串。`,
      });
    }

    if (item.agentIds !== undefined) {
      if (!Array.isArray(item.agentIds)) {
        issues.push({
          code: 'INVALID_PROMPT_SNIPPET_AGENT_IDS',
          path: `${basePath}.agentIds`,
          message: `${basePath}.agentIds must be an array of strings.`,
          messageZh: `${basePath}.agentIds 必须是字符串数组。`,
        });
      } else {
        item.agentIds.forEach((agentId, agentIdx) => {
          if (typeof agentId !== 'string') {
            issues.push({
              code: 'INVALID_PROMPT_SNIPPET_AGENT_ID',
              path: `${basePath}.agentIds[${agentIdx}]`,
              message: `${basePath}.agentIds[${agentIdx}] must be a string.`,
              messageZh: `${basePath}.agentIds[${agentIdx}] 必须是字符串。`,
            });
          }
        });
      }
    }

    if (item.order !== undefined && (typeof item.order !== 'number' || !Number.isFinite(item.order))) {
      issues.push({
        code: 'INVALID_PROMPT_SNIPPET_ORDER',
        path: `${basePath}.order`,
        message: `${basePath}.order must be a finite number.`,
        messageZh: `${basePath}.order 必须是有限数值。`,
      });
    }
    if (item.updatedAt !== undefined && typeof item.updatedAt !== 'string') {
      issues.push({
        code: 'INVALID_PROMPT_SNIPPET_TIMESTAMP',
        path: `${basePath}.updatedAt`,
        message: `${basePath}.updatedAt must be a string.`,
        messageZh: `${basePath}.updatedAt 必须是字符串。`,
      });
    }
  });

  return normalizePromptSnippets(rawPromptSnippets);
}

function resolveRestoredAutoApprove(params: {
  current: AutoApproveSettings | undefined;
  incoming: AutoApproveSettings;
  providedAutoApproveKeys: ReadonlySet<AutoApproveCategory>;
  mode: ConfigRestoreMode;
}): AutoApproveSettings {
  if (params.mode === 'replace') {
    return normalizeAutoApproveSettings(params.incoming);
  }
  const partial: Partial<AutoApproveSettings> = {};
  for (const key of params.providedAutoApproveKeys) {
    partial[key] = params.incoming[key];
  }
  return normalizeAutoApproveSettings(partial, normalizeAutoApproveSettings(params.current));
}

function mergeBackupSessionGroups(
  current: readonly SessionGroup[] | undefined,
  incomingRaw: readonly SessionGroup[] | undefined,
): { ok: true; groups: SessionGroup[] } | { ok: false; issues: ConfigBackupValidationIssue[] } {
  const existing = normalizeSessionGroups(current);
  const incoming = normalizeSessionGroups(incomingRaw);
  const incomingById = new Map(incoming.map((g) => [g.id, g]));
  const preservedNames = new Set(
    existing
      .filter((g) => !incomingById.has(g.id))
      .map((g) => normalizeSessionGroupName(g.name).toLowerCase()),
  );

  const merged: SessionGroup[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>(preservedNames);

  for (const prev of existing) {
    const inc = incomingById.get(prev.id);
    if (!inc) {
      merged.push(prev);
      seenIds.add(prev.id);
    } else {
      const incLower = normalizeSessionGroupName(inc.name).toLowerCase();
      if (seenNames.has(incLower)) {
        merged.push(prev);
        seenIds.add(prev.id);
        seenNames.add(normalizeSessionGroupName(prev.name).toLowerCase());
      } else {
        merged.push({ ...inc, order: merged.length });
        seenIds.add(inc.id);
        seenNames.add(incLower);
      }
    }
  }

  for (const inc of incoming) {
    if (seenIds.has(inc.id)) continue;
    const incLower = normalizeSessionGroupName(inc.name).toLowerCase();
    if (seenNames.has(incLower)) continue;
    merged.push({ ...inc, order: merged.length });
    seenIds.add(inc.id);
    seenNames.add(incLower);
  }

  if (merged.length > SESSION_GROUPS_MAX_COUNT) {
    return {
      ok: false,
      issues: [{
        code: 'TOO_MANY_SESSION_GROUPS',
        path: 'settings.sessionGroups',
        message: `Merging results in ${merged.length} session groups, exceeding the limit of ${SESSION_GROUPS_MAX_COUNT}.`,
        messageZh: `合并后会话分组数量将达到 ${merged.length} 个，超出上限 ${SESSION_GROUPS_MAX_COUNT} 个。`,
      }],
    };
  }

  return { ok: true, groups: merged.map((g, index) => (g.order === index ? g : { ...g, order: index })) };
}

function mergeBackupPromptSnippets(
  current: readonly PromptSnippet[] | undefined,
  incomingRaw: readonly PromptSnippet[] | undefined,
): { ok: true; snippets: PromptSnippet[] } | { ok: false; issues: ConfigBackupValidationIssue[] } {
  const existing = normalizePromptSnippets(current);
  const incoming = normalizePromptSnippets(incomingRaw);
  const incomingById = new Map(incoming.map((s) => [s.id, s]));
  const merged: PromptSnippet[] = [];
  const seenIds = new Set<string>();

  for (const prev of existing) {
    const inc = incomingById.get(prev.id);
    merged.push({ ...(inc ?? prev), order: merged.length });
    seenIds.add(prev.id);
  }
  for (const inc of incoming) {
    if (seenIds.has(inc.id)) continue;
    merged.push({ ...inc, order: merged.length });
    seenIds.add(inc.id);
  }

  if (merged.length > MAX_PROMPT_SNIPPETS) {
    return {
      ok: false,
      issues: [{
        code: 'TOO_MANY_PROMPT_SNIPPETS',
        path: 'settings.promptSnippets',
        message: `Merging results in ${merged.length} prompt snippets, exceeding the limit of ${MAX_PROMPT_SNIPPETS}.`,
        messageZh: `合并后提示词片段数量将达到 ${merged.length} 个，超出上限 ${MAX_PROMPT_SNIPPETS} 个。`,
      }],
    };
  }

  return { ok: true, snippets: merged.map((s, index) => (s.order === index ? s : { ...s, order: index })) };
}

export function applyAutoApproveAndCollectionPlan(params: {
  current: ProductSettings;
  incomingAutoApprove: AutoApproveSettings;
  incomingSessionGroups: readonly SessionGroup[] | undefined;
  incomingPromptSnippets: readonly PromptSnippet[] | undefined;
  hasKey: (key: 'autoApprove' | 'sessionGroups' | 'promptSnippets') => boolean;
  providedAutoApproveKeys: ReadonlySet<AutoApproveCategory>;
  mode: ConfigRestoreMode;
  settingsPatch: Partial<ProductSettings>;
  settingsChangedFields: string[];
}): { ok: true } | { ok: false; issues: ConfigBackupValidationIssue[] } {
  const {
    current,
    incomingAutoApprove,
    incomingSessionGroups,
    incomingPromptSnippets,
    hasKey,
    providedAutoApproveKeys,
    mode,
    settingsPatch,
    settingsChangedFields,
  } = params;

  if (hasKey('autoApprove')) {
    const nextAutoApprove = resolveRestoredAutoApprove({
      current: current.autoApprove,
      incoming: incomingAutoApprove,
      providedAutoApproveKeys,
      mode,
    });
    settingsPatch.autoApprove = nextAutoApprove;
    if (JSON.stringify(normalizeAutoApproveSettings(current.autoApprove)) !== JSON.stringify(nextAutoApprove)) {
      settingsChangedFields.push('autoApprove');
    }
  }

  if (hasKey('sessionGroups')) {
    const nextGroupsRes = mode === 'merge'
      ? mergeBackupSessionGroups(current.sessionGroups, incomingSessionGroups)
      : { ok: true as const, groups: normalizeSessionGroups(incomingSessionGroups) };
    if (!nextGroupsRes.ok) return nextGroupsRes;
    settingsPatch.sessionGroups = nextGroupsRes.groups;
    if (JSON.stringify(normalizeSessionGroups(current.sessionGroups)) !== JSON.stringify(nextGroupsRes.groups)) {
      settingsChangedFields.push('sessionGroups');
    }
  }

  if (hasKey('promptSnippets')) {
    const nextSnippetsRes = mode === 'merge'
      ? mergeBackupPromptSnippets(current.promptSnippets, incomingPromptSnippets)
      : { ok: true as const, snippets: normalizePromptSnippets(incomingPromptSnippets) };
    if (!nextSnippetsRes.ok) return nextSnippetsRes;
    settingsPatch.promptSnippets = nextSnippetsRes.snippets;
    if (JSON.stringify(normalizePromptSnippets(current.promptSnippets)) !== JSON.stringify(nextSnippetsRes.snippets)) {
      settingsChangedFields.push('promptSnippets');
    }
  }

  return { ok: true };
}

/** Compare JSON wire values, visiting recent entries first and skipping shared subtrees. */
export function sameEventValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = a.length - 1; i >= 0; i--) {
      if (!sameEventValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(key => Object.hasOwn(right, key) && sameEventValue(left[key], right[key]));
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function normalizeArgsString(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        if (!Array.isArray(parsed) && Object.keys(parsed).length === 0) return null;
        return canonicalJson(parsed);
      }
    } catch {
      // Fall through to raw trimmed string when not valid JSON.
    }
  }
  return trimmed;
}

export function getToolNameTokens(value: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  const push = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) names.add(v.trim());
  };
  push(value.label);
  push(value.title);
  push(value.toolName);
  push(value.name);
  push(value.tool);
  const server = typeof value.server === 'string' && value.server.trim() ? value.server.trim() : '';
  const toolPart = [value.tool, value.name, value.toolName].find(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  )?.trim();
  if (server && toolPart) names.add(`${server} · ${toolPart}`);
  return names;
}

export function getToolArgsSignature(value: Record<string, unknown>, isSnapshotEntry: boolean): string | null {
  if (typeof value.command === 'string' && value.command.trim()) {
    return normalizeArgsString(value.command);
  }
  if (typeof value.input === 'string' && value.input.trim()) {
    return normalizeArgsString(value.input);
  }
  if (value.input && typeof value.input === 'object') {
    const inputObj = value.input as Record<string, unknown>;
    if (typeof inputObj.command === 'string' && inputObj.command.trim()) {
      return normalizeArgsString(inputObj.command);
    }
    if (Array.isArray(value.input) ? value.input.length > 0 : Object.keys(inputObj).length > 0) {
      return canonicalJson(value.input);
    }
  }
  if (typeof value.arguments === 'string' && value.arguments.trim()) {
    return normalizeArgsString(value.arguments);
  }
  if (value.arguments && typeof value.arguments === 'object') {
    if (Array.isArray(value.arguments) ? value.arguments.length > 0 : Object.keys(value.arguments as Record<string, unknown>).length > 0) {
      return canonicalJson(value.arguments);
    }
  }
  if (typeof value.path === 'string' && value.path.trim()) {
    return value.path.trim();
  }
  if (isSnapshotEntry && typeof value.text === 'string' && value.text.trim()) {
    const text = value.text.trim();
    const markerIdx = text.indexOf('\n--- ');
    if (markerIdx > 0) return normalizeArgsString(text.slice(0, markerIdx));
    if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
      return normalizeArgsString(text);
    }
  }
  return null;
}

export function extractCompletedMessageText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string' && item.text.length > 0) return item.text;
  if (typeof item.content === 'string') return item.content;
  if (Array.isArray(item.content)) {
    return item.content
      .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function completedMessageEntryMatches(
  entry: Record<string, unknown>,
  role: 'assistant' | 'user',
  text: string,
  idMatches: boolean,
  turn: string | undefined,
): boolean {
  if (entry.kind === 'tool') return false;
  if (idMatches) {
    if (entry.role && entry.role !== role) return false;
    const trimmed = text.trim();
    return !trimmed || extractCompletedMessageText(entry).trim().includes(trimmed);
  }
  return Boolean(turn && entry.turn_id === turn && entry.role === role && text && entry.text === text);
}

export function toolIdentityMatches(item: Record<string, unknown>, entry: Record<string, unknown>): boolean {
  const itemArgs = getToolArgsSignature(item, false);
  const entryArgs = getToolArgsSignature(entry, true);
  if (itemArgs !== entryArgs) return false;
  const itemNames = getToolNameTokens(item);
  const entryNames = getToolNameTokens(entry);
  if (itemNames.size > 0 && entryNames.size > 0) {
    for (const name of itemNames) {
      if (entryNames.has(name)) return true;
    }
    return false;
  }
  return itemArgs !== null;
}

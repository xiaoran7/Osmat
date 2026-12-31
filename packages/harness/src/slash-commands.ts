/**
 * Osmat Isomorphic Markdown Slash Command Parser & `$ARGUMENTS` Expander (`slash-commands.ts`).
 * Pure TypeScript ESM with zero `node:*` or DOM imports.
 * Security: Plain-text `$ARGUMENTS` substitution only; never executes shell commands or expressions.
 * Author: Tanner
 */
import type { SlashCommandDocument } from '@osmat/protocol';

export const BUILTIN_SLASH_COMMAND_IDS: ReadonlySet<string> = new Set([
  'compact',
  'fork',
  'new',
  'review',
  'tree',
]);

export const SLASH_COMMAND_SLUG_RE = /^[a-z0-9][a-z0-9-_]*$/;
export const MAX_SLASH_COMMAND_SLUG_LEN = 64;

export type SlashCommandSlugValidation =
  | { ok: true; id: string }
  | { ok: false; code: 'invalid_slug' | 'reserved_builtin'; error: string };

export function validateSlashCommandSlug(raw: string): SlashCommandSlugValidation {
  const id = raw.trim();
  if (
    !id ||
    id.length > MAX_SLASH_COMMAND_SLUG_LEN ||
    id.includes('..') ||
    id.includes('/') ||
    id.includes('\\') ||
    !SLASH_COMMAND_SLUG_RE.test(id)
  ) {
    return {
      ok: false,
      code: 'invalid_slug',
      error: 'Command name must match [a-z0-9][a-z0-9-_]* (max 64 chars) with no path separators.',
    };
  }
  if (BUILTIN_SLASH_COMMAND_IDS.has(id)) {
    return {
      ok: false,
      code: 'reserved_builtin',
      error: `Command "/${id}" is reserved by a built-in Osmat slash command.`,
    };
  }
  return { ok: true, id };
}

export function isValidSlashCommandSlug(raw: string): boolean {
  return validateSlashCommandSlug(raw).ok;
}

export interface ParsedSlashCommandMarkdown {
  description: string;
  body: string;
}

function unindentFrontmatterLines(frontmatter: string): string[] {
  const indent = /^[ \t]*/.exec(frontmatter)?.[0] ?? '';
  return frontmatter.split('\n').map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line));
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\n/g, ' ')
      .replace(/\\\\/g, '\\');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function deriveFallbackDescription(body: string): string {
  const firstNonHeading = body
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('#'));
  const candidate = firstNonHeading ?? body.replace(/^#+\s*/gm, '').trim().split('\n')[0] ?? '';
  return candidate.replace(/\s+/g, ' ').trim().slice(0, 140);
}

/**
 * Parse a Markdown slash command file with optional YAML frontmatter (`description`).
 * Returns `null` if the template body is empty.
 */
export function parseSlashCommandMarkdown(raw: string): ParsedSlashCommandMarkdown | null {
  const lf = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let description = '';
  let body = lf.trim();

  if (lf.startsWith('---\n')) {
    const closeMatch = /\n---(?:\n|$)/.exec(lf.slice(4));
    if (closeMatch) {
      const fmEnd = 4 + closeMatch.index;
      const fm = lf.slice(4, fmEnd);
      body = lf.slice(fmEnd + closeMatch[0].length).trim();
      const lines = unindentFrontmatterLines(fm);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (/^\s/.test(line) || line.trim().startsWith('#')) continue;
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        if (key !== 'description') continue;
        const rawVal = line.slice(colon + 1).trim();
        if (/^[>|][-+]?$/.test(rawVal)) {
          const blockLines: string[] = [];
          for (let j = i + 1; j < lines.length; j += 1) {
            const next = lines[j]!;
            if (/^\S/.test(next)) break;
            const trimmedNext = next.trim();
            if (trimmedNext) blockLines.push(trimmedNext);
          }
          description = blockLines.join(' ').trim();
        } else {
          description = unquoteYamlScalar(rawVal).trim();
        }
      }
    }
  }

  if (!body) return null;
  return {
    description: description || deriveFallbackDescription(body),
    body,
  };
}

/**
 * Serialize a slash command back to clean UTF-8 Markdown with optional YAML frontmatter.
 */
export function serializeSlashCommandMarkdown(input: { description?: string; body: string }): string {
  const cleanBody = input.body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const cleanDesc = (input.description ?? '').replace(/\r\n|\r|\n/g, ' ').replace(/\s+/g, ' ').trim();
  // A leading divider in a template would otherwise be parsed as the file's frontmatter.
  if (!cleanDesc && !cleanBody.startsWith('---\n')) {
    return `${cleanBody}\n`;
  }
  const escapedDesc = cleanDesc.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `---\ndescription: "${escapedDesc}"\n---\n\n${cleanBody}\n`;
}

/**
 * Expand `$ARGUMENTS` placeholders in a command template body using trimmed user arguments.
 * If `$ARGUMENTS` is absent and arguments are provided, appends them separated by a blank line.
 */
export function expandSlashCommandTemplate(body: string, rawArguments: string): string {
  const trimmedBody = body.trim();
  const args = rawArguments.trim();
  if (trimmedBody.includes('$ARGUMENTS')) {
    return trimmedBody.replace(/\$ARGUMENTS/g, () => args).trim();
  }
  if (!args) return trimmedBody;
  return `${trimmedBody}\n\n${args}`;
}

export interface SlashCommandMatchResult {
  matched: boolean;
  commandId?: string;
  body?: string;
  rawArguments?: string;
}

export interface SlashCommandExpansionResult {
  expanded: boolean;
  commandId?: string;
  text: string;
}

const SLASH_INVOCATION_RE = /^\/([A-Za-z0-9][A-Za-z0-9-_]*)(?:\s+([\s\S]*))?$/;

/**
 * Match a leading `/<command> [arguments]` prompt against available custom commands
 * without expanding `$ARGUMENTS`, so callers can inspect template variables safely.
 */
export function matchSlashCommandPrompt(
  prompt: string,
  commands: ReadonlyArray<Pick<SlashCommandDocument, 'id' | 'body'>>,
  reservedIds?: ReadonlySet<string>,
): SlashCommandMatchResult {
  const trimmed = prompt.trim();
  if (!trimmed.startsWith('/') || commands.length === 0) {
    return { matched: false };
  }
  const match = SLASH_INVOCATION_RE.exec(trimmed);
  if (!match) {
    return { matched: false };
  }
  const slug = match[1]!.toLowerCase();
  if (BUILTIN_SLASH_COMMAND_IDS.has(slug) || reservedIds?.has(slug)) {
    return { matched: false };
  }
  const found = commands.find((cmd) => cmd.id === slug);
  if (!found) {
    return { matched: false };
  }
  return {
    matched: true,
    commandId: found.id,
    body: found.body,
    rawArguments: match[2] ?? '',
  };
}

/**
 * Match a leading `/<command> [arguments]` prompt against available custom commands
 * and return the expanded prompt text. Leaves built-in and unknown commands untouched.
 */
export function expandSlashCommandPrompt(
  prompt: string,
  commands: ReadonlyArray<Pick<SlashCommandDocument, 'id' | 'body'>>,
  reservedIds?: ReadonlySet<string>,
): SlashCommandExpansionResult {
  const matched = matchSlashCommandPrompt(prompt, commands, reservedIds);
  if (!matched.matched || !matched.commandId || matched.body === undefined) {
    return { expanded: false, text: prompt };
  }
  return {
    expanded: true,
    commandId: matched.commandId,
    text: expandSlashCommandTemplate(matched.body, matched.rawArguments ?? ''),
  };
}

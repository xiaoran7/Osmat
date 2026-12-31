/**
 * Osmat Isomorphic Prompt Variable Extractor & Plain-Text Substitutor (`prompt-variables.ts`).
 * Pure TypeScript ESM with zero `node:*` or DOM imports.
 * Security: Plain-text variable substitution only — never evaluates expressions,
 * never executes shell commands, and never recursively expands substituted values.
 * Author: Tanner
 */
import type { PromptVariableDescriptor } from '@osmat/protocol';

const VAR_NAME_RE = /^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_.\-\u4e00-\u9fff]*$/;

interface ParsedVariableToken {
  name: string;
  defaultValue?: string;
  endIndex: number;
}

function parseVariableInner(inner: string): { name: string; defaultValue?: string } | null {
  if (!inner || inner.includes('\n') || inner.includes('{') || inner.includes('}')) return null;

  let namePart = inner;
  let defaultValue: string | undefined;
  const eqIdx = inner.indexOf('=');
  const colonIdx = inner.indexOf(':');
  const sepIdx =
    eqIdx >= 0 && colonIdx >= 0 ? Math.min(eqIdx, colonIdx) : eqIdx >= 0 ? eqIdx : colonIdx;

  if (sepIdx >= 0) {
    namePart = inner.slice(0, sepIdx);
    const rawDefault = inner.slice(sepIdx + 1);
    defaultValue = inner[sepIdx] === ':' && rawDefault.startsWith('-') ? rawDefault.slice(1) : rawDefault;
  }

  const name = namePart.trim();
  if (!VAR_NAME_RE.test(name)) return null;
  return {
    name,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
  };
}

function parseMustacheToken(template: string, start: number): ParsedVariableToken | null {
  // Starts at `{{`
  const closeIdx = template.indexOf('}}', start + 2);
  if (closeIdx === -1) return null;
  const parsed = parseVariableInner(template.slice(start + 2, closeIdx));
  if (!parsed) return null;
  return { ...parsed, endIndex: closeIdx + 2 };
}

function parseDollarBraceToken(template: string, start: number): ParsedVariableToken | null {
  // Starts at `${`
  const closeIdx = template.indexOf('}', start + 2);
  if (closeIdx === -1) return null;
  const parsed = parseVariableInner(template.slice(start + 2, closeIdx));
  if (!parsed) return null;
  return { ...parsed, endIndex: closeIdx + 1 };
}

/**
 * Extract unique `{{var}}` and `${var}` placeholders in first-appearance order.
 * Skips backslash-escaped `\{{...}}` and `\${...}` tokens and leaves `$ARGUMENTS` untouched.
 */
export function extractPromptVariables(template: string): PromptVariableDescriptor[] {
  const result: PromptVariableDescriptor[] = [];
  const indexByName = new Map<string, number>();
  let i = 0;

  while (i < template.length) {
    const ch = template[i];
    if (ch === '\\') {
      if (template.startsWith('\\{{', i) || template.startsWith('\\${', i)) {
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }

    let token: ParsedVariableToken | null = null;
    if (ch === '{' && template[i + 1] === '{') {
      token = parseMustacheToken(template, i);
    } else if (ch === '$' && template[i + 1] === '{') {
      token = parseDollarBraceToken(template, i);
    }

    if (token) {
      const existingIdx = indexByName.get(token.name);
      if (existingIdx === undefined) {
        indexByName.set(token.name, result.length);
        result.push({
          name: token.name,
          ...(token.defaultValue !== undefined ? { defaultValue: token.defaultValue } : {}),
        });
      } else if (result[existingIdx]!.defaultValue === undefined && token.defaultValue !== undefined) {
        result[existingIdx] = { name: token.name, defaultValue: token.defaultValue };
      }
      i = token.endIndex;
      continue;
    }

    i += 1;
  }

  return result;
}

export function hasPromptVariables(template: string): boolean {
  return extractPromptVariables(template).length > 0;
}

/**
 * Substitute `{{var}}` and `${var}` placeholders with plain-text values in a single pass.
 * - Unescapes `\{{` -> `{{` and `\${` -> `${`.
 * - Never re-scans substituted values (no nested macro recursion).
 * - Leaves `$ARGUMENTS` and malformed/unclosed braces untouched.
 */
export function substitutePromptVariables(
  template: string,
  values: Readonly<Record<string, string | undefined>>,
): string {
  return substituteTemplate(template, values);
}

function substituteTemplate(
  template: string,
  values: Readonly<Record<string, string | undefined>>,
  slashArguments?: string,
): string {
  const descriptors = extractPromptVariables(template);
  // Slash templates with argument slots share the first default across all occurrences.
  const shareDefaults = slashArguments !== undefined && template.includes('$ARGUMENTS');
  const fallbackDefaults = new Map<string, string>();
  for (const desc of descriptors) {
    if (desc.defaultValue !== undefined) fallbackDefaults.set(desc.name, desc.defaultValue);
  }

  const out: string[] = [];
  let usedArguments = false;
  let i = 0;

  while (i < template.length) {
    const ch = template[i]!;
    if (ch === '\\') {
      if (template.startsWith('\\{{', i)) {
        out.push('{{');
        i += 3;
        continue;
      }
      if (template.startsWith('\\${', i)) {
        out.push('${');
        i += 3;
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }

    let token: ParsedVariableToken | null = null;
    if (ch === '{' && template[i + 1] === '{') {
      token = parseMustacheToken(template, i);
    } else if (ch === '$' && template[i + 1] === '{') {
      token = parseDollarBraceToken(template, i);
    }

    if (token) {
      const provided = Object.hasOwn(values, token.name) ? values[token.name] : undefined;
      const localDefault = shareDefaults ? undefined : token.defaultValue;
      out.push(provided ?? localDefault ?? fallbackDefaults.get(token.name) ?? '');
      i = token.endIndex;
      continue;
    }

    if (ch === '$' && slashArguments !== undefined && template.startsWith('$ARGUMENTS', i)) {
      out.push(slashArguments);
      usedArguments = true;
      i += '$ARGUMENTS'.length;
      continue;
    }

    out.push(ch);
    i += 1;
  }

  const expanded = out.join('');
  if (usedArguments) return expanded.trim();
  return slashArguments ? `${expanded}\n\n${slashArguments}` : expanded;
}

/**
 * Substitute named `{{var}}` / `${var}` placeholders in a slash command template body
 * while keeping user-supplied `$ARGUMENTS` strictly literal (single pass, no re-parsing).
 */
export function substituteSlashCommandTemplate(
  body: string,
  values: Readonly<Record<string, string | undefined>>,
  rawArguments: string,
): string {
  return substituteTemplate(body.trim(), values, rawArguments.trim());
}

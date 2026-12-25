/**
 * Server-side file-backed Markdown slash command discovery, layering, and global CRUD (`command-sync.ts`).
 * - Discovers global `~/.Osmat/commands/*.md` and project `<workspaceRoot>/.Osmat/commands/*.md`
 * - Layers `global` -> `project` (project commands take precedence for matching slugs)
 * - Strictly validates slugs, blocks path traversal / symlink escape, and prevents shadowing built-ins
 * Author: Tanner
 */
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { SlashCommandDocument, SlashCommandScope } from '@osmat/protocol';
import {
  parseSlashCommandMarkdown,
  serializeSlashCommandMarkdown,
  validateSlashCommandSlug,
} from '@osmat/harness';
import { writeAtomicUtf8Sync } from './product-store-io.js';

function isRelativeSubpath(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
}

async function isWithinDirAsync(rootReal: string, targetPath: string): Promise<boolean> {
  try {
    return isRelativeSubpath(rootReal, await realpath(targetPath));
  } catch {
    return false;
  }
}

function isWithinDirSync(rootReal: string, targetPath: string): boolean {
  try {
    return isRelativeSubpath(rootReal, realpathSync(targetPath));
  } catch {
    return false;
  }
}

export function resolveProjectCommandsDir(workspaceRoot: string): string {
  return join(resolve(workspaceRoot), '.Osmat', 'commands');
}

export async function loadDiskSlashCommandsAsync(
  commandsDir: string | null | undefined,
  scope: SlashCommandScope,
): Promise<SlashCommandDocument[]> {
  if (!commandsDir || !existsSync(commandsDir)) return [];
  let rootReal: string;
  try {
    rootReal = await realpath(commandsDir);
  } catch {
    return [];
  }

  let entries;
  try {
    entries = (await readdir(commandsDir, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }

  const results: SlashCommandDocument[] = [];
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isFile()) continue;
    if (!ent.name.toLowerCase().endsWith('.md') || ent.name.toLowerCase() === 'readme.md') continue;
    const rawSlug = ent.name.slice(0, -3);
    const slugCheck = validateSlashCommandSlug(rawSlug);
    if (!slugCheck.ok) continue;

    const filePath = join(commandsDir, ent.name);
    if (!(await isWithinDirAsync(rootReal, filePath))) continue;
    try {
      const [raw, st] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)]);
      const parsed = parseSlashCommandMarkdown(raw);
      if (!parsed) continue;
      results.push({
        id: slugCheck.id,
        description: parsed.description,
        body: parsed.body,
        scope,
        filePath,
        updatedAt: st.mtime.toISOString(),
      });
    } catch {
      // Ignore unreadable individual files
    }
  }
  return results;
}

export interface LayeredSlashCommandsResult {
  commands: SlashCommandDocument[];
  projectCommandIds: string[];
}

export async function loadLayeredSlashCommandsAsync(
  globalCommandsDir: string | null | undefined,
  workspaceRoot?: string | null,
): Promise<LayeredSlashCommandsResult> {
  const [globalCommands, projectCommands] = await Promise.all([
    loadDiskSlashCommandsAsync(globalCommandsDir, 'global'),
    workspaceRoot ? loadDiskSlashCommandsAsync(resolveProjectCommandsDir(workspaceRoot), 'project') : Promise.resolve([]),
  ]);

  const byId = new Map<string, SlashCommandDocument>();
  for (const cmd of globalCommands) {
    byId.set(cmd.id, cmd);
  }
  for (const cmd of projectCommands) {
    byId.set(cmd.id, cmd);
  }

  const commands = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  return {
    commands,
    projectCommandIds: projectCommands.map((cmd) => cmd.id),
  };
}

export type SlashCommandMutationOutcome =
  | { ok: true; command?: SlashCommandDocument; deleted?: boolean; id?: string }
  | { ok: false; status: number; error: string; message: string };

function resolveSafeGlobalCommandPath(commandsDir: string, id: string): { ok: true; filePath: string; rootReal: string } | { ok: false; status: number; error: string; message: string } {
  const slugCheck = validateSlashCommandSlug(id);
  if (!slugCheck.ok) {
    return {
      ok: false,
      status: 400,
      error: slugCheck.code,
      message: slugCheck.error,
    };
  }
  mkdirSync(commandsDir, { recursive: true });
  const rootReal = realpathSync(commandsDir);
  const filePath = resolve(rootReal, `${slugCheck.id}.md`);
  if (!isRelativeSubpath(rootReal, filePath)) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_slug',
      message: 'Command path escapes ~/.Osmat/commands/.',
    };
  }
  return { ok: true, filePath, rootReal };
}

export function createGlobalSlashCommand(
  commandsDir: string,
  input: { id: string; description?: string; body: string },
): SlashCommandMutationOutcome {
  const pathCheck = resolveSafeGlobalCommandPath(commandsDir, input.id);
  if (!pathCheck.ok) return pathCheck;
  const cleanBody = input.body.trim();
  if (!cleanBody) {
    return { ok: false, status: 400, error: 'invalid_command', message: 'Non-empty command body is required.' };
  }
  if (existsSync(pathCheck.filePath)) {
    return {
      ok: false,
      status: 409,
      error: 'command_already_exists',
      message: `Global command "/${input.id.trim()}" already exists.`,
    };
  }
  const markdown = serializeSlashCommandMarkdown({ description: input.description, body: cleanBody });
  writeAtomicUtf8Sync(pathCheck.filePath, markdown, false);
  const parsed = parseSlashCommandMarkdown(markdown)!;
  const st = statSync(pathCheck.filePath);
  return {
    ok: true,
    command: {
      id: input.id.trim(),
      description: parsed.description,
      body: parsed.body,
      scope: 'global',
      filePath: pathCheck.filePath,
      updatedAt: st.mtime.toISOString(),
    },
  };
}

export async function updateGlobalSlashCommand(
  commandsDir: string,
  id: string,
  patch: { description?: string; body?: string },
): Promise<SlashCommandMutationOutcome> {
  const pathCheck = resolveSafeGlobalCommandPath(commandsDir, id);
  if (!pathCheck.ok) return pathCheck;
  if (!existsSync(pathCheck.filePath) || !isWithinDirSync(pathCheck.rootReal, pathCheck.filePath)) {
    return { ok: false, status: 404, error: 'not_found', message: `Global command "/${id}" not found.` };
  }
  const existingRaw = await readFile(pathCheck.filePath, 'utf8');
  const existing = parseSlashCommandMarkdown(existingRaw);
  const nextBody = (patch.body !== undefined ? patch.body : existing?.body ?? '').trim();
  if (!nextBody) {
    return { ok: false, status: 400, error: 'invalid_command', message: 'Non-empty command body is required.' };
  }
  const nextDescription = patch.description !== undefined ? patch.description : existing?.description ?? '';
  const markdown = serializeSlashCommandMarkdown({ description: nextDescription, body: nextBody });
  writeAtomicUtf8Sync(pathCheck.filePath, markdown, false);
  const parsed = parseSlashCommandMarkdown(markdown)!;
  const st = statSync(pathCheck.filePath);
  return {
    ok: true,
    command: {
      id: id.trim(),
      description: parsed.description,
      body: parsed.body,
      scope: 'global',
      filePath: pathCheck.filePath,
      updatedAt: st.mtime.toISOString(),
    },
  };
}

export function deleteGlobalSlashCommand(
  commandsDir: string,
  id: string,
): SlashCommandMutationOutcome {
  const pathCheck = resolveSafeGlobalCommandPath(commandsDir, id);
  if (!pathCheck.ok) return pathCheck;
  if (!existsSync(pathCheck.filePath) || !isWithinDirSync(pathCheck.rootReal, pathCheck.filePath)) {
    return { ok: false, status: 404, error: 'not_found', message: `Global command "/${id}" not found.` };
  }
  rmSync(pathCheck.filePath);
  return { ok: true, deleted: true, id: id.trim() };
}

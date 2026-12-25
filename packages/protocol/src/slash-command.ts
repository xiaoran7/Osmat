/**
 * Osmat File-Backed Markdown Slash Commands Contract (`slash-command.ts`).
 * Zero-dependency types shared across `@osmat/harness`, `@osmat/server`, and `@osmat/web`.
 * Author: Tanner
 */

export type SlashCommandScope = 'global' | 'project';

export interface SlashCommandDocument {
  /** Validated command slug matching `[a-z0-9][a-z0-9-_]*` (invoked as `/<id>`). */
  id: string;
  /** Human-readable description parsed from optional YAML frontmatter or fallback summary. */
  description: string;
  /** Markdown prompt template body (with optional `$ARGUMENTS` placeholder). */
  body: string;
  /** Discovery scope: `'global'` (`~/.Osmat/commands/`) or `'project'` (`<workspace>/.Osmat/commands/`). */
  scope: SlashCommandScope;
  /** Disk file path for inspection and read-only project guidance. */
  filePath?: string;
  /** ISO-8601 modification timestamp. */
  updatedAt: string;
}

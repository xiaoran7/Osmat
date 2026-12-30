/**
 * Canonicalize a workspace-relative POSIX path for cache, checkpoint, read-lock, and replay keys.
 * Preserves leading or escaping `..` segments so traversal paths never alias workspace files.
 * Author: Tanner
 */
const LEADING_SLASH_WINDOWS_DRIVE_RE = /^[/\\][A-Za-z]:[/\\]/;

/**
 * Strip a single leading `/` or `\` before a Windows drive root (e.g. `/D:/repo` -> `D:/repo`).
 * Preserves UNC prefixes (`//`, `\\`) and non-`win32` POSIX paths.
 */
export function stripLeadingSlashWindowsDrivePath(input: string, platform?: string): string {
  if (platform !== undefined && platform !== 'win32') return input;
  return LEADING_SLASH_WINDOWS_DRIVE_RE.test(input) ? input.slice(1) : input;
}

export function normalizeWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.replace(/\\/g, '/').trim();
  if (!trimmed) return '';
  const segments: string[] = [];
  for (const segment of trimmed.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop();
      } else {
        segments.push('..');
      }
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
}

export interface NativeSlashCommand {
  name: string;
  description: string;
}

export function isCodexGoalCommand(text: string): boolean {
  return /^\/goal(?:\s|$)/u.test(text.trimStart());
}

export function readNativeSlashCommands(raw: unknown): NativeSlashCommand[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 64).flatMap((entry: Partial<NativeSlashCommand> | null) =>
    entry && typeof entry.name === 'string' && /^[\w.:-]{1,64}$/u.test(entry.name) && typeof entry.description === 'string'
      ? [{ name: entry.name, description: entry.description }]
      : [],
  );
}

export interface NativeSlashCommand {
  name: string;
  description: string;
}

export function isCodexGoalCommand(text: string): boolean {
  return /^\/goal(?:\s|$)/u.test(text.trimStart());
}

export function buildRemoteReservedSlashCommandIds(
  codexGoal?: boolean,
  nativeCommands?: ReadonlyArray<NativeSlashCommand>,
): ReadonlySet<string> | undefined {
  if (!codexGoal && (!nativeCommands || nativeCommands.length === 0)) return undefined;
  const reserved = new Set<string>();
  if (codexGoal) reserved.add('goal');
  if (nativeCommands) {
    for (const cmd of nativeCommands) {
      const key = cmd.name.trim().toLowerCase();
      if (key) reserved.add(key);
    }
  }
  return reserved.size > 0 ? reserved : undefined;
}

export function readNativeSlashCommands(raw: unknown): NativeSlashCommand[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 64).flatMap((entry: Partial<NativeSlashCommand> | null) =>
    entry && typeof entry.name === 'string' && /^[\w.:-]{1,64}$/u.test(entry.name) && typeof entry.description === 'string'
      ? [{ name: entry.name, description: entry.description }]
      : [],
  );
}

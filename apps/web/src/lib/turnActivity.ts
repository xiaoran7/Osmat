export function inferToolCategory(name: string) {
  const key = name.toLowerCase();
  if (key.startsWith('mcp__')) return 'integration';
  if (/edit|write_file|write_to_file|patch|replace|create_file|delete_file|rename|hashline|rollback|filechange|文件修改|^write$/.test(key)) return 'edit';
  if (/web|fetch|http|url/.test(key)) return 'web';
  if (/search|grep|find|glob|list|检索/.test(key)) return 'search';
  if (/bash|shell|command|exec|terminal|write_stdin|run|命令/.test(key)) return 'command';
  if (/read|view|open_file|^cat$|读取/.test(key)) return 'read';
  return 'other';
}

export type TurnActivity = ReturnType<typeof inferToolCategory> | 'python' | 'thinking' | 'reply' | 'waiting';

interface ToolSnapshot {
  kind?: string; status?: string; background?: boolean; title?: string; name?: string;
  command?: string; text?: string; summary?: string;
}

export function toolActivity(tool: ToolSnapshot): TurnActivity {
  const name = tool.name || tool.title || '';
  const command = tool.command || tool.summary || tool.text || '';
  if (/^python(?:\b|_)/i.test(name) || /^(?:\s*[$>]\s*)?(?:[\w.:/\\-]+[/\\])?(?:python(?:[23](?:\.\d+)?)?|py)(?:\.exe)?(?:\s|$)/i.test(command)) return 'python';
  return inferToolCategory(name || command);
}

export function runningActivity(items?: readonly ToolSnapshot[]): TurnActivity | undefined {
  if (!items) return;
  for (let index = items.length - 1; index >= 0; index--) {
    const tool = items[index]!;
    if (tool.kind === 'user') break;
    if ((!tool.kind || tool.kind === 'tool') && !tool.background && tool.status === 'running') return toolActivity(tool);
  }
}

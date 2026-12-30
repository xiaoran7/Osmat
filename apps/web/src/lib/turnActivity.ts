import { looksLikeBackgroundTaskOutput, splitThinkingContent } from '@xiaoran7/agenthub-remote-core/fold';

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

const executables = {
  bash: 'bash', sh: 'bash', zsh: 'bash', cmd: 'command', pwsh: 'powershell', powershell: 'powershell',
  python: 'python', py: 'python', node: 'node', nodejs: 'node', bun: 'node', deno: 'node',
  git: 'git', docker: 'docker', podman: 'docker', npm: 'package', pnpm: 'package', yarn: 'package',
  pip: 'package', uv: 'package', cargo: 'package', gradle: 'build', gradlew: 'build', make: 'build',
  pytest: 'test', vitest: 'test', jest: 'test', adb: 'android', sqlite3: 'sql', psql: 'sql', mysql: 'sql',
  rg: 'search', grep: 'search', find: 'search', ls: 'search', 'get-childitem': 'search', 'select-string': 'search',
  curl: 'web', wget: 'web', 'invoke-webrequest': 'web', 'invoke-restmethod': 'web',
  cat: 'read', head: 'read', tail: 'read', sed: 'read', 'get-content': 'read',
  'set-content': 'edit', 'add-content': 'edit', 'out-file': 'edit', apply_patch: 'edit', tsc: 'build',
} as const;

export type TurnActivity = ReturnType<typeof inferToolCategory> | typeof executables[keyof typeof executables]
  | 'thinking' | 'reply' | 'waiting' | `tool:${string}`;

interface ToolSnapshot {
  kind?: string; status?: string; background?: boolean; title?: string; name?: string;
  command?: string; text?: string; summary?: string; output?: string; phase?: string; turnId?: string;
}

function commandActivity(raw: string): TurnActivity | undefined {
  let command = raw.toLowerCase().trim();
  let shell: TurnActivity | undefined;
  while (command) {
    const prefix = command.match(/^(?:[$>&]\s*|(?:env|sudo|\w+=(?:"[^"]*"|'[^']*'|\S+))\s+|(?:cd|set-location)\s+[^;&\n]+(?:&&|;|\n)\s*)/);
    if (prefix) {
      command = command.slice(prefix[0].length);
      continue;
    }
    const head = command.match(/^(?:"([^"]+)"|'([^']+)'|([^\s;|&'"]+))/);
    if (!head) break;
    const program = (head[1] ?? head[2] ?? head[3]!).split(/[\\/]/).at(-1)!
      .replace(/\.(exe|cmd|bat)$/, '').replace(/^python[23](\.\d+)?$/, 'python');
    const args = command.slice(head[0].length).trimStart();
    if (/^(bash|sh|zsh|pwsh|powershell|cmd)$/.test(program)) {
      shell = executables[program as keyof typeof executables];
      const script = args.match(/^(?:(?:-\S+|\/[ds])\s+)*?(?:-[a-z]*c|-command|\/c)\s+(.+)$/s)?.[1];
      if (!script) break;
      command = script.replace(/^(['"])(.*)\1$/s, '$2').trim();
      continue;
    }
    if (/^(npm|pnpm|yarn|bun|cargo|gradlew?|npx|python|uv)$/.test(program)) {
      const task = args.replace(/^(?:(?:run|exec|-m|--workspace(?:=|\s+)\S+|--\S+)\s+)+/, '');
      if (/^(?:test|pytest|vitest|jest|unittest|:?\w*:test)\b/.test(task)) return 'test';
      if (/^(?:build|compile|tsc|:?\w*:assemble)\b/.test(task)) return 'build';
    }
    if (Object.hasOwn(executables, program)) return executables[program as keyof typeof executables];
    break;
  }
  return shell;
}

export function toolActivity(tool: ToolSnapshot): TurnActivity {
  const title = (tool.name || tool.title || '').trim();
  const shell = /^(bash|shell|powershell|pwsh|exec_command|命令执行)\s*[:：]\s*(.+)$/is.exec(title);
  const name = shell?.[1] ?? title;
  const category = inferToolCategory(name);
  if (category !== 'command' && category !== 'other' && category !== 'integration') return category;
  if (category !== 'integration') {
    const raw = (tool.command || shell?.[2] || tool.summary || tool.text || '').slice(0, 512).trim();
    const command = raw.startsWith('{')
      ? raw.match(/"(?:cmd|command|CommandLine)"\s*:\s*"((?:\\.|[^"\\])*)/)?.[1]?.replace(/\\(["\\])/g, '$1')
      : raw;
    const activity = commandActivity(command || '') ?? commandActivity(name.split(/[._]/)[0] ?? '');
    if (activity) return activity;
  }
  if (category === 'other' || category === 'integration') {
    const initials = name.replace(/^mcp__/, '').match(/^[a-z][a-z0-9]?/i)?.[0];
    if (initials) return `tool:${initials.toUpperCase()}`;
  }
  return category;
}

export function isForegroundTool(tool: ToolSnapshot) {
  return (!tool.kind || tool.kind === 'tool') && tool.status === 'running' &&
    (tool.background === false || (!tool.background && !looksLikeBackgroundTaskOutput(tool.output ?? tool.text)));
}

export function hasVisibleReply(text: string) {
  return Boolean(/^\s*<(thinking|thought)>/i.test(text) ? splitThinkingContent(text, true).cleanText : text.trim());
}

export function runningActivity(items?: readonly ToolSnapshot[], turnId?: string | null): TurnActivity | undefined {
  if (!items) return;
  for (let index = items.length - 1; index >= 0; index--) {
    const tool = items[index]!;
    if (tool.kind === 'user') break;
    if ((!turnId || !tool.turnId || tool.turnId === turnId) && isForegroundTool(tool)) return toolActivity(tool);
  }
  const last = items.at(-1);
  if (last?.kind === 'assistant' && last.phase !== 'commentary' && last.text &&
      (!turnId || !last.turnId || last.turnId === turnId) && hasVisibleReply(last.text)) {
    return 'reply';
  }
}

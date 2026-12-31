/**
 * Pure Markdown transcript exporter for persistent Osmat chat sessions (`session-export-markdown.ts`).
 * Extracted from `product-store-helpers.ts` to keep modules cohesive and well under the 800-line gate.
 * Author: Tanner
 */
import { projectActiveBranchEntries, resolveBranchTodos } from '@osmat/protocol';
import type { PersistentChatSession } from '@osmat/protocol';

function formatFence(language: string, body: string): string[] {
  const longest = (body.match(/`{3,}/g) ?? []).reduce((max, run) => Math.max(max, run.length), 2);
  const fence = '`'.repeat(longest + 1);
  return [fence + language, body, fence, ''];
}

export function formatSessionExportMarkdown(session: PersistentChatSession): { markdown: string; filename: string } {
  const activeEntries = projectActiveBranchEntries(session.entries, session.activeLeafId);
  const activeTodos = resolveBranchTodos(
    session.entries,
    session.activeLeafId,
    session.activeLeafId === null ? [] : session.todos,
  );
  const lines: string[] = [
    `# ${session.title}`, '',
    `- **Session ID**: \`${session.sessionId}\``,
    `- **Model**: \`${session.modelId}\``,
    `- **Harness Mode**: \`${session.harnessMode}\``,
    `- **Execution Plane**: \`${session.executionPlane}\``,
    `- **Updated At**: ${session.updatedAt}`,
    ...(session.parentSessionId ? [`- **Branched From**: \`${session.parentSessionId}\` (${session.branchedFromEntryId ?? 'latest'})`] : []),
    '',
  ];
  if (activeTodos.length > 0) {
    lines.push('## Checklist', '');
    for (const item of activeTodos) {
      lines.push(`- [${item.status === 'completed' ? 'x' : item.status === 'in_progress' ? '-' : ' '}] ${item.title}`);
    }
    lines.push('');
  }
  lines.push('## Transcript', '');
  for (const entry of activeEntries) {
    if (entry.kind === 'user') lines.push(`### User (${entry.timestamp})`, '', entry.content ?? '', '');
    else if (entry.kind === 'assistant') {
      lines.push(`### Assistant — ${entry.modelId ?? session.modelId} (${entry.timestamp})`, '');
      if (entry.thinking) lines.push('<details><summary>Thinking</summary>', '', entry.thinking, '', '</details>', '');
      if (entry.content) lines.push(entry.content, '');
    } else if (entry.kind === 'tool_call') {
      lines.push(`#### Tool Call: \`${entry.toolName ?? 'tool'}\` (${entry.timestamp})`, '', ...formatFence('json', JSON.stringify(entry.toolInput ?? {}, null, 2)));
    } else if (entry.kind === 'tool_result') {
      lines.push(`#### Tool Result: \`${entry.toolName ?? 'tool'}\` [${entry.toolStatus ?? 'completed'}]`, '');
      if (entry.diffStat?.patch) lines.push(...formatFence('diff', entry.diffStat.patch));
      else if (entry.content) lines.push(...formatFence('text', entry.content));
    } else if (entry.kind === 'compaction') {
      lines.push(`> **Context Checkpoint (${entry.timestamp})**: ${entry.content ?? ''}`, '');
    }
  }
  const slug = session.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'session';
  return { markdown: `${lines.join('\n').trimEnd()}\n`, filename: `osmat-${slug}-${session.sessionId.slice(-6)}.md` };
}

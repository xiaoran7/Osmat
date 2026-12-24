import type { LiveAgentLoopResult, SessionTreeEntry, WireTurnResult } from '@osmat/protocol';

/**
 * Bounded continuation for turns that stop before their work is done: interrupted streams,
 * announced-but-unexecuted next steps, and delegated runs that end without a report.
 * The failure shapes follow Alma (MIT); this is an independent implementation.
 * Browser & Node isomorphic TypeScript ESM (zero `node:*` or DOM imports).
 * Author: Tanner
 */

export const MAX_STREAM_RESUMES = 2;
export const MAX_ANNOUNCED_STEP_NUDGES = 2;

export const STREAM_RESUME_NUDGE =
  '[GUARD:stream-interruption-resume] The connection dropped while you were replying. No tool call from that reply was executed. Continue from where the text stopped without repeating it. If you were writing a long tool argument, split it into smaller calls.';

export const ANNOUNCED_STEP_NUDGE =
  '[GUARD:announced-step-continuation] Your message announced a next step but made no tool call, so that step did not run. Carry it out now, or state plainly that nothing is left to do.';

export const FINAL_REPORT_NUDGE =
  '[GUARD:final-report-turn] This is your last turn. Do not call any more tools. Write the final report now: what you did, what you found with concrete file paths, and what remains unfinished.';

export function canResumeInterruptedTurn(result: WireTurnResult, resumesUsed: number, turn: number, maxTurns: number): boolean {
  return result.streamInterrupted === true && resumesUsed < MAX_STREAM_RESUMES && turn < maxTurns;
}

export function describeTurnFailure(result: WireTurnResult, resumesUsed: number): string {
  const message = result.errorMessage ?? 'Wire stream turn failed.';
  if (!result.streamInterrupted || resumesUsed === 0) return message;
  return `${message} (stream interrupted ${resumesUsed + 1} times in a row; stopped resuming. Try smaller steps or another model.)`;
}

/** Only a command may follow 用: "用一个运行测试的例子说明" is an explanation. */
const STEP_ZH = '(?:这就|马上|立刻|立即|现在|先|再|来|去|开始|接着|继续)*(?:用(?:\\s*`[^`]+`\\s*|[\\x20-\\x7e]+))?';
/** Only work that needs a tool: summarizing, explaining or giving an example is done by the reply itself. */
const ACTION_ZH = '(?:(?:运行|执行|检查|排查|查看|查找|查|看|读取?|搜索?|找|定位|打开|修复|修改|修正|修|改(?!用)|更新|处理|测试|测|跑|验证|确认|分析|调研|实现|添加|新增|补|编写|写|创建|新建|删除?|清理|重构|重试|安装|构建|编译|部署|提交|推送|拉取|下载|启动|重启)(?!不)|(?:开始|继续)$)';
const ANNOUNCE_ZH = new RegExp(`^(?:好的?|嗯|行|那么?|接下来|然后)?(?:让我|我(?=这就|马上|立刻|立即|现在|先|来|去|开始|接着|继续)|我[会将]|正在|(?=这就|马上|立刻|立即)|(?<=接下来))${STEP_ZH}(?:${ACTION_ZH}|把.{1,30}?${ACTION_ZH}(?=[一好掉完了成]|[两三几\\d]+[遍次]|$))`);
const ANNOUNCE_EN = /^(?:(?:ok|okay|now|next|then|first)\s+)?(?:let me|i'll|i will|i'm going to|i am going to)\s+(?:(?:now|first|quickly|also|then)\s+)?(?:check|look|run|start|begin|investigate|fix|update|read|search|open|inspect|review|test|write|create|add|implement|find|explore|examine|debug|verify|edit|modify|install|build|fetch|analy[sz]e)\b/;
const NOT_ANNOUNCEMENT = /如果|要是|的话|是否|要不要|需要我|等你|等您|先到这|先这样|关注|留意|\bif\b|\bwhether\b|\bonce you\b|\bwhen you\b|\bwould you\b|\blet me know\b/;

export function announcesNextStep(text: string): boolean {
  // A reply that ends with a code block delivered what its introduction promised.
  if (/```\s*$/.test(text)) return false;
  const body = text.replace(/[\s*_`:：]+$/, '');
  if (!body || /[?？]$/.test(body)) return false;
  const lastSentence = body
    .replace(/[。．.!！…~～]+$/, '')
    .split(/[\n。！!？?]|\.\s+/)
    .at(-1)!
    .trim()
    .toLowerCase()
    .replace(/’/g, "'");
  if (NOT_ANNOUNCEMENT.test(lastSentence)) return false;
  return lastSentence
    .split(/[，,；;]/)
    .map((clause) => clause.replace(/^[\s*_`>#-]+/, ''))
    .some((clause) => ANNOUNCE_ZH.test(clause) || ANNOUNCE_EN.test(clause));
}

export function describeMissingReport(entries: SessionTreeEntry[], turnsExecuted: number): string {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind === 'tool_call' && entry.toolName) counts.set(entry.toolName, (counts.get(entry.toolName) ?? 0) + 1);
  }
  const tools = [...counts].map(([name, count]) => (count > 1 ? `${name} x${count}` : name)).join(', ');
  return `INCOMPLETE: the subagent ended without a report after ${turnsExecuted} turn(s). Tool calls: ${tools || 'none'}. Inspect the affected files or delegate a narrower task.`;
}

/** Text sent alongside tool calls is a progress update, not the delegated report. */
export function resolveSubagentReport(
  result: Pick<LiveAgentLoopResult, 'entries' | 'turnsExecuted' | 'pausedForApproval'>,
  lastReply: string,
): string {
  if (result.pausedForApproval) return lastReply;
  const last = result.entries.findLast((entry) => entry.kind === 'assistant');
  if (lastReply && !last?.toolCalls?.length) return lastReply;
  const missing = describeMissingReport(result.entries, result.turnsExecuted);
  return lastReply ? `${missing}\nLast progress update: ${lastReply}` : missing;
}

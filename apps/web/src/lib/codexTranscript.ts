import { isInsideMarkdownFence } from '@xiaoran7/agenthub-remote-core/chat-ux';
import type { MergedRemoteTranscriptItem } from '../state/agentHubFsm';

const citationFooter = /^<oai-mem-citation>\s*<citation_entries>[\s\S]*?<\/citation_entries>\s*<rollout_ids>[\s\S]*?<\/rollout_ids>\s*<\/oai-mem-citation>\s*$/;
const imageWrapper = /^(?:<image name=\[Image #\d+\] path="[^"\r\n]+">\s*<\/image>\s*)+$/;
const remoteImage = /^\[附件 [^\r\n]+?: image\/[\w.+-]+ \(已保存至本地临时路径: [^\r\n]+\)\](?:\r?\n|$)/;
const remoteText = /^\[附件 ([^\r\n]+?) \((?:\[local_path_redacted\]|[^\r\n]*[\\/]attachments[\\/][^\r\n]+)\)\]:\r?\n```\r?\n[\s\S]*?\r?\n```(?:\r?\n\r?\n|$)/;
const remoteFile = /^\[附件 ([^\r\n]+?): (?:已保存至本地临时路径 [^\r\n]+|[\w.+-]+\/[\w.+-]+ \(已保存至本地临时路径: [^\r\n]+\))\](?:\r?\n|$)/;

export function isCodexInterruptContext(text: string): boolean {
  return /^\s*<turn_aborted>\s*The user interrupted the previous turn on purpose\.[^<]*<\/turn_aborted>\s*$/.test(text);
}

function imagePrompt(item: MergedRemoteTranscriptItem, prompt: string, count: number): MergedRemoteTranscriptItem {
  const start = prompt.search(/^<image name=/m);
  const text = start >= 0 && imageWrapper.test(prompt.slice(start)) && !isInsideMarkdownFence(prompt.slice(0, start))
    ? prompt.slice(0, start).trimEnd() : prompt;
  return { ...item, text, missingImageCount: Math.max(0, count - (item.images?.length ?? 0)) };
}

export function codexDisplayItem(item: MergedRemoteTranscriptItem): MergedRemoteTranscriptItem {
  if (item.kind === 'assistant') {
    const start = item.text.lastIndexOf('<oai-mem-citation>');
    if (start < 0 || !citationFooter.test(item.text.slice(start))) return item;
    const body = item.text.slice(0, start);
    return isInsideMarkdownFence(body) ? item : { ...item, text: body.trimEnd() };
  }
  if (item.kind !== 'user') return item;
  let request = item.text.trimStart();
  let count = 0;
  const files: string[] = [];
  while (request.startsWith('[附件 ')) {
    const header = remoteImage.exec(request) ?? remoteText.exec(request) ?? remoteFile.exec(request);
    if (!header) break;
    request = request.slice(header[0].length).trimStart();
    if (header[1]) files.push(`[附件: ${header[1]}]`);
    else count++;
  }
  if (count || files.length) {
    const prompt = [files.join(' '), request].filter(Boolean).join('\n');
    return count ? imagePrompt(item, prompt, count) : { ...item, text: prompt };
  }
  if (!request.startsWith('# Files mentioned by the user:')) return item;
  const parts = item.text.split(/^## My request(?: for Codex)?:[ \t]*\r?$/m);
  if (parts.length !== 2) return item;
  const images = parts[0]!.split(/^## /m).slice(1);
  if (!images.length || !images.every(file => /^Image attachment: true\s*$/m.test(file))) return item;
  return imagePrompt(item, parts[1]!.trim(), images.length);
}

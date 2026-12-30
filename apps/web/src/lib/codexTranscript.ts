import { isInsideMarkdownFence } from '@xiaoran7/agenthub-remote-core/chat-ux';
import type { MergedRemoteTranscriptItem } from '../state/agentHubFsm';

const citationFooter = /^<oai-mem-citation>\s*<citation_entries>[\s\S]*?<\/citation_entries>\s*<rollout_ids>[\s\S]*?<\/rollout_ids>\s*<\/oai-mem-citation>\s*$/;
const imageWrapper = /^(?:<image name=\[Image #\d+\] path="[^"\r\n]+">\s*<\/image>\s*)+$/;
const remoteImage = /^\[附件 ([^\r\n]+?): image\/(?:png|jpe?g|webp|gif) \(已保存至本地临时路径: [^\r\n]+\)\](?:\r?\n|$)/i;
const attachmentLabel = /^\[附件: ([^\r\n\]]+)\](?= \[附件: |\r?\n|$)/;
const imageName = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
const remoteTextHeader = /^\[附件 ([^\r\n]+?) \((?:\[local_path_redacted\]|[^\r\n]*[\\/]attachments[\\/][^\r\n]+)\)\]:\r?\n```\r?\n/;
const remoteFile = /^\[附件 ([^\r\n]+?): (?:已保存至本地临时路径 [^\r\n]+|[\w.+-]+\/[\w.+-]+ \(已保存至本地临时路径: [^\r\n]+\))\](?:\r?\n|$)/;
const fenceOpen = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const fenceClose = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;

function outerCloseEnd(text: string, nl: number, nextPos: number): number | null {
  if (nl === -1) return text.length;
  if (text[nextPos] === '\n') return nextPos + 1;
  if (text[nextPos] === '\r' && text[nextPos + 1] === '\n') return nextPos + 2;
  return null;
}

function matchRemoteText(request: string): { name: string; length: number } | null {
  const header = remoteTextHeader.exec(request);
  if (!header) return null;
  const name = header[1]!;
  let pos = header[0].length;
  let activeFence: { char: '`' | '~'; length: number } | null = null;
  let fallbackEnd: number | null = null;

  while (pos < request.length) {
    const nl = request.indexOf('\n', pos);
    const lineEnd = nl === -1 ? request.length : nl;
    const rawEnd = lineEnd > pos && request[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
    const line = request.slice(pos, rawEnd);
    const nextPos = nl === -1 ? request.length : nl + 1;

    if (!activeFence) {
      if (line === '```') {
        const closeEnd = outerCloseEnd(request, nl, nextPos);
        if (closeEnd !== null) return { name, length: closeEnd };
      }
      const open = fenceOpen.exec(line);
      if (open) {
        const marker = open[1]!;
        if (marker[0] === '~' || !open[2]!.includes('`')) {
          activeFence = { char: marker[0] as '`' | '~', length: marker.length };
        }
      }
    } else {
      if (line === '```') {
        const closeEnd = outerCloseEnd(request, nl, nextPos);
        if (closeEnd !== null) fallbackEnd = closeEnd;
      }
      const close = fenceClose.exec(line);
      const marker = close?.[1];
      if (marker && marker[0] === activeFence.char && marker.length >= activeFence.length) {
        activeFence = null;
      }
    }

    if (nl === -1) break;
    pos = nextPos;
  }

  return fallbackEnd === null ? null : { name, length: fallbackEnd };
}

export function isCodexInterruptContext(text: string): boolean {
  return /^\s*<turn_aborted>\s*The user interrupted the previous turn on purpose\.[^<]*<\/turn_aborted>\s*$/.test(text);
}

function imagePrompt(item: MergedRemoteTranscriptItem, prompt: string, count: number): MergedRemoteTranscriptItem {
  const start = prompt.search(/^<image name=/m);
  const text = start >= 0 && imageWrapper.test(prompt.slice(start)) && !isInsideMarkdownFence(prompt.slice(0, start))
    ? prompt.slice(0, start).trimEnd() : prompt;
  return { ...item, text, missingImageCount: Math.max(0, count - (item.images?.length ?? 0)) };
}

export function cleanAttachmentTitle(text: string): string {
  const request = text.trim().startsWith('# Files mentioned by the user:')
    ? text.split(/^## My request(?: for Codex)?:[ \t]*\r?$/m)[1]?.trim() ?? '' : text.trim();
  if (!request.startsWith('[附件')) return request;
  const display = codexDisplayItem({ kind: 'user', id: '', text: request });
  const clean = display.text.replace(/^(?:\[附件: [^\]]+\]\s*)+/u, '').trim();
  return clean.startsWith('[附件') ? '' : clean;
}

export function firstPromptTitle(prompt = ''): string {
  if (isCodexInterruptContext(prompt)) return '';
  const clean = cleanAttachmentTitle(prompt)
    .replace(/<(environment_context|system_instruction|local-command-caveat|context_summary|INSTRUCTIONS)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/^(?:# AGENTS\.md instructions for .*|# Files mentioned by the user:.*|<image name=.*|<\/?user_request>)$/gmi, '')
    .trim();
  if (!clean || /^(?:\[附件|<image\b|```|# Files mentioned)/.test(clean)) return '';
  const parts = clean.split(/\r?\n|[。！？!?；;]|(?<=\.)\s+/u)
    .map(line => line.trim().replace(/^#+\s*|[*`]+/g, '').trim()).filter(Boolean);
  const first = parts[0];
  if (!first) return '';
  const shortTopic = first.length <= 12 && parts[1] && /(?:问题|反馈|需求|优化|故障|bug|[：:])$/i.test(first);
  const subject = shortTopic ? `${first.replace(/(?:问题|[：:])$/, '')} ${parts[1]}`.trim() : first;
  const title = subject.replace(/^(?:你好[，, ]*)?(?:帮我|请你|请帮我|请|麻烦你|能不能帮我|could you please |please )\s*/i, '')
    .replace(/(?:是)?(?:为什么|怎么回事|什么原因)(?:啊|呢|呀)?(?:[，,].*)?$/, '')
    .replace(/(?:这个|那个)?\bsession\b/gi, '会话')
    .replace(/不出来$/, '失败')
    .replace(/\s+/g, ' ').trim();
  const chars = Array.from(title);
  const max = /[\u3400-\u9fff]/u.test(title) ? 28 : 56;
  if (chars.length <= max) return title;
  const clause = title.split(/[，,]|然后|并且/u)[0]!.trim();
  if (clause.length >= 8 && clause.length <= max) return clause;
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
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
  const images: string[] = [];
  const files: string[] = [];
  while (request.startsWith('[附件')) {
    const image = remoteImage.exec(request);
    const label = attachmentLabel.exec(request);
    const textMatch = image || label ? null : matchRemoteText(request);
    const header = image ?? label ?? (textMatch ? null : remoteFile.exec(request));
    if (!header && !textMatch) break;
    request = request.slice(textMatch ? textMatch.length : header![0].length).trimStart();
    const name = textMatch ? textMatch.name : header![1]!;
    if (image || (label && imageName.test(name))) images.push(name);
    else files.push(`[附件: ${name}]`);
  }
  if (images.length || files.length) {
    const prompt = [files.join(' '), request].filter(Boolean).join('\n');
    return images.length ? { ...imagePrompt(item, prompt, images.length), imageNames: images } : { ...item, text: prompt };
  }
  if (!request.startsWith('# Files mentioned by the user:')) return item;
  const parts = item.text.split(/^## My request(?: for Codex)?:[ \t]*\r?$/m);
  if (parts.length !== 2) return item;
  const entries = parts[0]!.split(/^## /m).slice(1);
  if (!entries.length || !entries.every(file => /^Image attachment: true\s*$/m.test(file))) return item;
  const imageNames = entries
    .map(file => (file.split(/\r?\n/, 1)[0] ?? '').replace(/:\s+.*$|:(?:[A-Za-z]:)?[\\/].*$/, '').trim())
    .filter(Boolean);
  const display = imagePrompt(item, parts[1]!.trim(), entries.length);
  return imageNames.length === entries.length ? { ...display, imageNames } : display;
}

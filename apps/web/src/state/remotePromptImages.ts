import {
  extractCommandAttachmentImages, isRasterImageAttachment,
  type MessageImage, type RemoteAttachment, type RemoteCommandRecord,
} from '@xiaoran7/agenthub-remote-core/fold';
import { codexDisplayItem } from '../lib/codexTranscript';
import { commandPrompt } from '../lib/remoteFollowUps';
import type { MergedRemoteTranscriptItem, OptimisticRemoteAttachment } from './agentHubFsm';

const imagesByMessage = new Map<string, MessageImage[]>();
const MAX_CACHED_CHARS = 24 * 1024 * 1024;
let storedChars = 0;

const size = (images: MessageImage[]) => images.reduce((total, image) => total + image.data.length, 0);

export function clearPromptImages() {
  imagesByMessage.clear();
  storedChars = 0;
}

function forget(key: string) {
  const images = imagesByMessage.get(key);
  if (!images) return;
  storedChars -= size(images);
  imagesByMessage.delete(key);
}

function remember(key: string, images: MessageImage[]) {
  const previous = imagesByMessage.get(key);
  if (previous && previous.length >= images.length) return;
  storedChars += size(images) - (previous ? size(previous) : 0);
  imagesByMessage.set(key, images);
  while (storedChars > MAX_CACHED_CHARS || imagesByMessage.size > 128) {
    forget(imagesByMessage.keys().next().value!);
  }
}

export function sentImages(attachments?: OptimisticRemoteAttachment[]) {
  const images = attachments?.filter(file => file.data && isRasterImageAttachment(file))
    .map(({ name, media_type, data }) => ({ name, media_type, data }));
  return images?.length ? images : undefined;
}

export function rememberSentImages(runner: string, hub: string, id: string, attachments?: OptimisticRemoteAttachment[]) {
  const images = sentImages(attachments);
  if (images) remember(JSON.stringify([runner, hub, id]), images);
}

export function promptWithFiles(text: string, attachments?: readonly RemoteAttachment[]) {
  const files = attachments?.filter(file => !isRasterImageAttachment(file)).map(file => `[附件: ${file.name}]`);
  return [files?.join(' '), text].filter(Boolean).join('\n');
}

export function restorePromptImages(
  items: readonly MergedRemoteTranscriptItem[], runner: string, hub: string, commands: readonly RemoteCommandRecord[],
  matchedImages?: ReadonlyMap<MergedRemoteTranscriptItem, MessageImage[]>,
) {
  const byTurn = new Map<string, RemoteCommandRecord[]>();
  for (const record of commands) {
    const turn = record.receipt?.result?.turn?.id;
    if (!turn || record.receipt?.status !== 'accepted' || record.command.hub_session_id !== hub) continue;
    if (!commandPrompt(record)) continue;
    const prompts = byTurn.get(turn) ?? [];
    prompts.push(record);
    byTurn.set(turn, prompts);
  }
  const seen = new Map<string, number>();
  let result: MergedRemoteTranscriptItem[] | undefined;
  items.forEach((item, index) => {
    if (item.kind !== 'user' || item.optimisticId) return;
    const turn = item.turnId;
    const position = turn ? seen.get(turn) ?? 0 : 0;
    if (turn) seen.set(turn, position + 1);
    const record = turn ? byTurn.get(turn)?.[position] : undefined;
    const prompt = record && commandPrompt(record);
    const display = codexDisplayItem(item);
    const samePrompt = record && prompt?.attachments?.some(isRasterImageAttachment) &&
      (record.command.client_cmd_id === item.id || ((display.missingImageCount || item.images?.length) &&
        display.text.trim() === promptWithFiles(prompt.text, prompt.attachments).trim()));
    const commandKey = JSON.stringify([runner, hub, samePrompt ? record.command.client_cmd_id : item.id]);
    const key = turn ? JSON.stringify([runner, hub, turn, position, display.imageNames ?? item.id]) : commandKey;
    const cached = imagesByMessage.get(key);
    const sent = matchedImages?.get(item) ?? imagesByMessage.get(commandKey) ??
      (samePrompt ? extractCommandAttachmentImages(prompt?.attachments).images : undefined);
    const images = (sent?.length ?? 0) > (cached?.length ?? 0) ? sent : cached;
    const matchesNames = !display.imageNames || images?.every((image, offset) => !image.name || display.imageNames?.[offset] === image.name);
    if (matchesNames && images && images.length > (item.images?.length ?? 0)) {
      result ??= [...items];
      result[index] = { ...item, images };
    }
    const visible = result?.[index]?.images ?? item.images;
    if (visible?.length && turn) {
      if (matchesNames && sent) forget(commandKey);
      remember(key, visible);
    }
  });
  return result ?? items as MergedRemoteTranscriptItem[];
}

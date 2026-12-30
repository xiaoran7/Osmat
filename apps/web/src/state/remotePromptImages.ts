import {
  extractCommandAttachmentImages, isRasterImageAttachment,
  type MessageImage, type RemoteAttachment, type RemoteCommandRecord,
} from '@xiaoran7/agenthub-remote-core/fold';
import { codexDisplayItem } from '../lib/codexTranscript';
import { commandPrompt, isCommittedRemoteReceiptStatus } from '../lib/remoteFollowUps';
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

const normalizeMatchText = (raw: string) => raw.trim().replace(/\s+/g, ' ');

function matchesImageNames(
  expected: readonly string[] | undefined,
  actual: readonly { name?: string }[] | undefined,
): boolean {
  if (!expected) return true;
  return Boolean(
    actual &&
    actual.length === expected.length &&
    actual.every((image, offset) => !image.name || expected[offset] === image.name),
  );
}

interface CandidateCommand {
  prompt: NonNullable<ReturnType<typeof commandPrompt>>;
  clientCmdId: string;
  turnId?: string;
  normText: string;
  rasterNames: Array<string | undefined>;
}

export function restorePromptImages(
  items: readonly MergedRemoteTranscriptItem[], runner: string, hub: string, commands: readonly RemoteCommandRecord[],
  matchedImages?: ReadonlyMap<MergedRemoteTranscriptItem, MessageImage[]>,
) {
  const candidates: CandidateCommand[] = [];
  for (const record of commands) {
    if (!isCommittedRemoteReceiptStatus(record.receipt?.status) || record.command.hub_session_id !== hub) continue;
    const prompt = commandPrompt(record);
    if (!prompt?.attachments?.some(isRasterImageAttachment)) continue;
    const action = record.command.command;
    const expectedTurnId = action.action === 'send_prompt' && 'expected_turn_id' in action &&
      typeof action.expected_turn_id === 'string' ? action.expected_turn_id : undefined;
    candidates.push({
      prompt,
      clientCmdId: record.command.client_cmd_id,
      turnId: record.receipt?.result?.turn?.id ?? expectedTurnId,
      normText: normalizeMatchText(promptWithFiles(prompt.text, prompt.attachments)),
      rasterNames: prompt.attachments.filter(isRasterImageAttachment).map(file => file.name),
    });
  }
  const claimed = new Set<number>();
  const claimCandidate = (item: MergedRemoteTranscriptItem, display: MergedRemoteTranscriptItem): CandidateCommand | undefined => {
    const directIdx = candidates.findIndex((c, idx) => !claimed.has(idx) && c.clientCmdId === item.id);
    if (directIdx >= 0) {
      claimed.add(directIdx);
      return candidates[directIdx];
    }
    if (!display.missingImageCount && !item.images?.length) return undefined;
    const displayNormText = normalizeMatchText(display.text);
    const matchesContent = (c: CandidateCommand) =>
      c.normText === displayNormText &&
      (!display.imageNames || (c.rasterNames.length === display.imageNames.length &&
        display.imageNames.every((name, offset) => !name || !c.rasterNames[offset] || name === c.rasterNames[offset])));
    if (item.turnId) {
      const sameTurnIdx = candidates.findIndex((c, idx) =>
        !claimed.has(idx) && c.turnId === item.turnId && matchesContent(c));
      if (sameTurnIdx >= 0) {
        claimed.add(sameTurnIdx);
        return candidates[sameTurnIdx];
      }
    }
    const fallbackIdx = candidates.findIndex((c, idx) =>
      !claimed.has(idx) && (!item.turnId || !c.turnId) && matchesContent(c));
    if (fallbackIdx >= 0) {
      claimed.add(fallbackIdx);
      return candidates[fallbackIdx];
    }
    return undefined;
  };
  const seen = new Map<string, number>();
  let turnlessPosition = 0;
  let result: MergedRemoteTranscriptItem[] | undefined;
  items.forEach((item, index) => {
    if (item.kind !== 'user' || item.optimisticId) return;
    const turn = item.turnId;
    const position = turn ? seen.get(turn) ?? 0 : turnlessPosition++;
    if (turn) seen.set(turn, position + 1);
    const display = codexDisplayItem(item);
    const matched = claimCandidate(item, display);
    const commandKey = JSON.stringify([runner, hub, matched ? matched.clientCmdId : item.id]);
    const key = turn
      ? JSON.stringify([runner, hub, turn, position, display.imageNames ?? item.id])
      : JSON.stringify([runner, hub, 'turnless', item.id || position, display.imageNames ?? normalizeMatchText(display.text)]);
    const cached = imagesByMessage.get(key);
    const sent = matchedImages?.get(item) ?? imagesByMessage.get(commandKey) ??
      (matched ? extractCommandAttachmentImages(matched.prompt.attachments).images : undefined);
    const images = (sent?.length ?? 0) > (cached?.length ?? 0) ? sent : cached;
    const matchesNames = matchesImageNames(display.imageNames, images);
    if (matchesNames && images && images.length > (item.images?.length ?? 0)) {
      result ??= [...items];
      result[index] = { ...item, images };
    }
    const visible = result?.[index]?.images ?? item.images;
    if (visible?.length) {
      if (matchesNames && sent && commandKey !== key) forget(commandKey);
      remember(key, visible);
    }
  });
  return result ?? items as MergedRemoteTranscriptItem[];
}

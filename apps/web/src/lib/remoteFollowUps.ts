import { extractCommandAttachmentImages, type MessageImage, type RemoteCommandRecord, type RemoteEvent } from '@xiaoran7/agenthub-remote-core/fold';
import type { RemoteTranscriptItem } from './agenthubRemoteFold';
import { isCodexInterruptContext } from './codexTranscript';

export function isCommittedRemoteReceiptStatus(status: string | null | undefined): boolean {
  if (typeof status !== 'string') return false;
  const normalized = status.trim().toLowerCase();
  return normalized === 'accepted' || normalized === 'running' || normalized === 'succeeded';
}

export function commandPrompt(record: RemoteCommandRecord) {
  const action = record?.command?.command;
  return action?.action === 'send_prompt' ? action : action?.action === 'connect' ? action.initial_prompt : undefined;
}

// Codex can persist only the abort marker when stopped before the first user message.
export function interruptedTurnIds(event: RemoteEvent['payload']['event']): string[] {
  const params = event?.raw?.params;
  if (event?.kind === 'turn/completed') {
    const turn = params?.turn as { id?: string; status?: string } | undefined;
    if (turn?.status === 'interrupted' && turn.id) return [turn.id];
  }
  if (event?.kind !== 'history/snapshot' || !Array.isArray(params?.items)) return [];
  return params.items.filter(item => item?.role === 'user' && item.turn_id && !item.images?.length &&
    isCodexInterruptContext(item.text ?? item.content ?? '')).map(item => item.turn_id);
}

export function acceptedTurnPrompt(commands: readonly RemoteCommandRecord[], hub: string, turnId: string): RemoteTranscriptItem | undefined {
  const accepted = commands.find(record => record?.command?.hub_session_id === hub &&
    isCommittedRemoteReceiptStatus(record.receipt?.status) && record.receipt?.result?.turn?.id === turnId);
  if (!accepted) return;
  const prompt = commandPrompt(accepted);
  if (!prompt) return;
  const { images, nonImageLabels } = extractCommandAttachmentImages(prompt.attachments);
  const text = [nonImageLabels.join(' '), prompt.text].filter(Boolean).join('\n');
  if (images || (text && !isCodexInterruptContext(text))) {
    return { id: accepted.command.client_cmd_id, turnId, kind: 'user', text, images };
  }
}

export function sameTranscriptImages(left?: MessageImage[], right?: MessageImage[]): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.length === right.length && left.every((image, index) => {
    const other = right[index]!;
    return image.media_type === other.media_type && image.data === other.data && image.name === other.name;
  });
}

export function replayUserSlots(commands: readonly RemoteCommandRecord[]) {
  const originalsById = new Set(commands.filter((record) => record?.command && isCommittedRemoteReceiptStatus(record.receipt?.status) &&
    (record.command.command?.action === 'connect' || (record.command.command?.action === 'send_prompt' && !('expected_turn_id' in record.command.command))))
    .map(({ command }) => command.client_cmd_id));
  const followUps = new Set(commands.filter((record) =>
    record?.command?.command?.action === 'send_prompt' && 'expected_turn_id' in record.command.command,
  ).map(({ command }) => command.client_cmd_id));
  const originals = new Map<string, { position: number; synthetic: boolean }>();
  const messages = new Map<string, number>();
  return (item: RemoteTranscriptItem, turn: string, position: number, matches: (slot: number) => boolean) => {
    const key = JSON.stringify([turn, item.id]);
    const seen = messages.get(key);
    if (seen !== undefined) return matches(seen) ? seen : position;
    const first = originals.get(turn);
    const alias = `user:${turn}`;
    const synthetic = item.id === alias || item.id.endsWith(`::${alias}`) || originalsById.has(item.id);
    const original = !followUps.has(item.id);
    const slot = original && first && (synthetic || first.synthetic) && matches(first.position) ? first.position : position;
    messages.set(key, slot);
    if (original && !first) originals.set(turn, { position, synthetic });
    if (first && slot === first.position && !synthetic) first.synthetic = false;
    return slot;
  };
}

export function commandsForTranscript(events: RemoteEvent[], commands: readonly RemoteCommandRecord[]) {
  const valid = commands.filter((record): record is RemoteCommandRecord => Boolean(record?.command?.command));
  const steered = new Set<string>();
  for (const { command, receipt } of valid) {
    const action = command.command;
    if (action.action === 'send_prompt' && 'expected_turn_id' in action &&
      typeof action.expected_turn_id === 'string' && isCommittedRemoteReceiptStatus(receipt?.status)) steered.add(action.expected_turn_id);
  }
  if (!steered.size) return valid;
  const nativeUsers = new Map<string, Set<string>>();
  for (const { payload } of events) {
    const params = payload.event?.raw?.params;
    if (!params || typeof params.turnId !== 'string' || !steered.has(params.turnId)) continue;
    const item = params.item as { type?: string; id?: string } | undefined;
    if (item?.type !== 'userMessage' || !item.id) continue;
    const ids = nativeUsers.get(params.turnId) ?? new Set<string>();
    ids.add(item.id);
    nativeUsers.set(params.turnId, ids);
  }
  return valid.filter(({ command, receipt }) => {
    const action = command.command;
    if (action.action !== 'send_prompt' || !isCommittedRemoteReceiptStatus(receipt?.status)) return true;
    if ('expected_turn_id' in action) return false;
    return (nativeUsers.get(receipt?.result?.turn?.id ?? '')?.size ?? 0) < 2;
  });
}

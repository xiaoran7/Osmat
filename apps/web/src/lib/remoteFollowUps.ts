import type { MessageImage, RemoteCommandRecord, RemoteEvent } from '@xiaoran7/agenthub-remote-core/fold';
import type { RemoteTranscriptItem } from './agenthubRemoteFold';

export function commandPrompt(record: RemoteCommandRecord) {
  const action = record.command?.command;
  return action?.action === 'send_prompt' ? action : action?.action === 'connect' ? action.initial_prompt : undefined;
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
  const originalsById = new Set(commands.filter(({ command, receipt }) => receipt?.status === 'accepted' &&
    (command.command?.action === 'connect' || (command.command?.action === 'send_prompt' && !('expected_turn_id' in command.command))))
    .map(({ command }) => command.client_cmd_id));
  const followUps = new Set(commands.filter(({ command }) =>
    command?.command?.action === 'send_prompt' && 'expected_turn_id' in command.command,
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

const steeredCommandsCache = new WeakMap<readonly RemoteCommandRecord[], { key: string; result: RemoteCommandRecord[] }>();

export function commandsForTranscript(events: RemoteEvent[], commands: readonly RemoteCommandRecord[]): RemoteCommandRecord[] {
  const steered = new Set<string>();
  for (const { command, receipt } of commands) {
    const action = command.command;
    if (action.action === 'send_prompt' && 'expected_turn_id' in action &&
      typeof action.expected_turn_id === 'string' && receipt?.status === 'accepted') steered.add(action.expected_turn_id);
  }
  if (!steered.size) return commands as RemoteCommandRecord[];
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
  let cacheKey = String(commands.length);
  for (const turnId of steered) {
    cacheKey += `|${turnId}:${Math.min(2, nativeUsers.get(turnId)?.size ?? 0)}`;
  }
  const cached = steeredCommandsCache.get(commands);
  if (cached && cached.key === cacheKey) return cached.result;
  const filtered = commands.filter(({ command, receipt }) => {
    const action = command.command;
    if (action.action !== 'send_prompt' || receipt?.status !== 'accepted') return true;
    if ('expected_turn_id' in action) return false;
    return (nativeUsers.get(receipt.result?.turn?.id ?? '')?.size ?? 0) < 2;
  });
  steeredCommandsCache.set(commands, { key: cacheKey, result: filtered });
  return filtered;
}

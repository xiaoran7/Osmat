import type { RemoteCommandRecord, RemoteEvent } from '@xiaoran7/agenthub-remote-core/fold';
import type { RemoteTranscriptItem } from './agenthubRemoteFold';

export function replayUserSlots(commands: readonly RemoteCommandRecord[]) {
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
    const synthetic = item.id === alias || item.id.endsWith(`::${alias}`);
    const original = !followUps.has(item.id);
    const slot = original && first && (synthetic || first.synthetic) && matches(first.position) ? first.position : position;
    messages.set(key, slot);
    if (original && !first) originals.set(turn, { position, synthetic });
    if (first && slot === first.position && !synthetic) first.synthetic = false;
    return slot;
  };
}

export function commandsForTranscript(events: RemoteEvent[], commands: readonly RemoteCommandRecord[]) {
  const steered = new Set<string>();
  for (const { command, receipt } of commands) {
    const action = command.command;
    if (action.action === 'send_prompt' && 'expected_turn_id' in action &&
      typeof action.expected_turn_id === 'string' && receipt?.status === 'accepted') steered.add(action.expected_turn_id);
  }
  if (!steered.size) return [...commands];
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
  return commands.filter(({ command, receipt }) => {
    const action = command.command;
    if (action.action !== 'send_prompt' || receipt?.status !== 'accepted') return true;
    if ('expected_turn_id' in action) return false;
    return (nativeUsers.get(receipt.result?.turn?.id ?? '')?.size ?? 0) < 2;
  });
}

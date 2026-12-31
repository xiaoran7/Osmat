import type { RemoteCommandRecord } from '@xiaoran7/agenthub-remote-core/fold';
import type { RemoteEventEnvelope } from '../lib/agenthubRemoteClient';
import { commandPrompt } from '../lib/remoteFollowUps';

export function estimateCommandBytes(commands: readonly RemoteCommandRecord[]): number {
  let bytes = commands.length * 256;
  for (const record of commands) {
    const prompt = commandPrompt(record);
    if (!prompt) continue;
    bytes += (prompt.text?.length ?? 0) * 2;
    if (Array.isArray(prompt.attachments)) {
      for (const attachment of prompt.attachments) bytes += (attachment?.data?.length ?? 0) * 2;
    }
  }
  return bytes;
}

function estimateItemBytes(item: unknown): number {
  if (!item || typeof item !== 'object') return 0;
  const rec = item as Record<string, unknown>;
  let bytes = 256;
  for (const field of ['text', 'output', 'content', 'diff', 'patch', 'command', 'arguments', 'input', 'data']) {
    const v = rec[field];
    if (typeof v === 'string') bytes += v.length * 2;
  }
  if (Array.isArray(rec.content)) {
    for (const part of rec.content as Array<{ text?: unknown }>) {
      if (typeof part?.text === 'string') bytes += part.text.length * 2;
    }
  }
  if (Array.isArray(rec.images)) {
    for (const img of rec.images as Array<{ data?: unknown; url?: unknown }>) {
      if (typeof img?.data === 'string') bytes += img.data.length * 2;
      else if (typeof img?.url === 'string') bytes += img.url.length * 2;
    }
  }
  return bytes;
}

export function estimateEventsBytes(events: readonly RemoteEventEnvelope[], startIndex = 0): number {
  let bytes = 0;
  for (let i = startIndex; i < events.length; i += 1) {
    const ev = events[i]!;
    bytes += 512;
    const body = ev.payload?.event as { items?: unknown[]; raw?: { params?: { items?: unknown[]; item?: unknown; text?: string; delta?: string } } } | undefined;
    if (Array.isArray(body?.items)) for (const item of body.items) bytes += estimateItemBytes(item);
    const raw = body?.raw?.params;
    if (!raw) continue;
    if (typeof raw.delta === 'string') bytes += raw.delta.length * 2;
    if (typeof raw.text === 'string') bytes += raw.text.length * 2;
    if (raw.item) bytes += estimateItemBytes(raw.item);
    if (Array.isArray(raw.items)) for (const item of raw.items) bytes += estimateItemBytes(item);
  }
  return bytes;
}

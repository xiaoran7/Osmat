/**
 * Standalone ACP plugin bridge provisional live-turn buffer snippet (`osmat-acp-bridge-live-buffer.ts`).
 * Extracted from `osmat-acp-plugin-bridge.ts` to keep every file well under the 800-line ceiling.
 * Tracks per-session SSE `turn_start`, `thinking_delta`, and `text_delta` so mid-turn
 * `agenthub/history` and `session/load` expose provisional live items with matching IDs.
 * Author: Tanner
 */

export function buildAcpBridgeLiveBufferSnippet(): string {
  return `function createAcpBridgeLiveBuffer() {
  const turns = new Map();
  const ensure = (sid, owner) => {
    let rec = turns.get(sid);
    if (!rec || rec.owner !== owner) {
      rec = { owner, id: '', thinking: '', text: '' };
      turns.set(sid, rec);
    }
    return rec;
  };
  return {
    startTurn(sid, owner, assistantEntryId) {
      if (!sid) return;
      const id = typeof assistantEntryId === 'string' ? assistantEntryId.trim() : '';
      turns.set(sid, { owner, id, thinking: '', text: '' });
    },
    appendThinking(sid, owner, delta) {
      if (!sid || !delta) return;
      ensure(sid, owner).thinking += delta;
    },
    appendText(sid, owner, delta) {
      if (!sid || !delta) return;
      ensure(sid, owner).text += delta;
    },
    clear(sid, owner) {
      if (!sid) return;
      const rec = turns.get(sid);
      if (rec && (owner === undefined || rec.owner === owner)) {
        turns.delete(sid);
      }
    },
    mergeHistory(sid, persistedItems) {
      const base = Array.isArray(persistedItems) ? persistedItems : [];
      const rec = sid ? turns.get(sid) : undefined;
      if (!rec || (!rec.thinking && !rec.text)) return base;
      const seenIds = new Set();
      for (const item of base) {
        if (typeof item?.id === 'string' && item.id) seenIds.add(item.id);
      }
      const extra = [];
      if (rec.thinking) {
        const thId = rec.id ? rec.id + '_th' : '';
        if (!thId || !seenIds.has(thId)) {
          extra.push({
            ...(thId ? { id: thId } : {}),
            role: 'assistant',
            kind: 'thinking',
            text: rec.thinking,
            content: rec.thinking,
            status: 'running',
          });
        }
      }
      if (rec.text) {
        if (!rec.id || !seenIds.has(rec.id)) {
          extra.push({
            ...(rec.id ? { id: rec.id } : {}),
            role: 'assistant',
            kind: 'message',
            text: rec.text,
            content: rec.text,
            status: 'running',
          });
        }
      }
      return extra.length > 0 ? base.concat(extra) : base;
    },
  };
}`;
}

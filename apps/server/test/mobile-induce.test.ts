import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';

it('rejects the entire mobile trace before saving a skill if any event is malformed', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-mobile-induce-'));
  const hub = createOsmatServer({ workspaceDir, skipAdbProbe: true });
  try {
    const { url } = await hub.start(0, '127.0.0.1');
    const tap = { kind: 'tap', x: 120, y: 240, timestampMs: 10 };
    const induce = (rawEvents: unknown[]) => fetch(`${url}/v1/mobile/induce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: 'music_switch', rawEvents }),
    });
    for (const invalid of [
      null, {}, { ...tap, kind: 'scroll' }, { ...tap, x: '120' }, { ...tap, y: null },
      { ...tap, timestampMs: undefined }, { ...tap, uiLabel: 1 }, { ...tap, isSoftKeyboard: 'false' },
    ]) {
      const res = await induce([tap, invalid]);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_trace' });
    }
    expect(hub.store.listSkills()).toHaveLength(0);
    const valid = await induce([{ ...tap, uiLabel: '首页', isSoftKeyboard: false }, { ...tap, kind: 'swipe' }]);
    expect(valid.status).toBe(200);
    expect(hub.store.listSkills()).toHaveLength(1);
  } finally {
    await hub.shutdown();
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

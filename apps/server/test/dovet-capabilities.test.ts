/** Dovet configuration and Hub capabilities. Author: Tanner */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';

it.each([true, false])('advertises the effective Dovet config when enabled=%s despite a stale DIY list', async (enabled) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'osmat-dovet-caps-'));
  const srv = createOsmatServer({ dataDir, skipAdbProbe: true, dovetLocalConfigPaths: [] });
  try {
    const { url } = await srv.start(0, '127.0.0.1');
    srv.store.setDiyProfile({ ...srv.store.getDiyProfile(), enabledPlugins: enabled ? [] : ['dovet'] });
    const serverUrl = 'https://relay.example.org/custom';
    const response = await fetch(url + '/v1/plugins/dovet/config', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled, serverUrl, authCode: 'test-credential', enableAgentTools: false }),
    });
    expect(response.status).toBe(200);
    const caps = await (await fetch(url + '/v1/capabilities')).json() as { plugins: { id: string }[] };
    expect(caps.plugins.filter((p) => p.id === 'dovet')).toMatchObject([{
      id: 'dovet', enabled, endpoint: serverUrl, status: enabled ? 'ready' : 'disabled',
    }]);
    expect(JSON.stringify(caps)).not.toContain('test-credential');
  } finally {
    await srv.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  }
});

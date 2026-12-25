/**
 * Keep a verified local Runner visible when the optional full catalog read fails.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';

const localId = 'dev-local-fixture';
const cloudId = 'dev-remote-fixture';
const cloud = {
  ok: true, cursor: 50,
  runners: [{ runner_id: cloudId, device_name: 'Fixture PC', online: false }],
  sessions: [{ runner_id: cloudId, online: false, binding: { hub_session_id: 'remote-hub' } }],
};
const localBinding = {
  hub_session_id: 'local-hub', provider_session_id: 'ag_fixture', provider: 'antigravity',
  host_generation: 'gen-1', execution_state: 'idle', control_connected: false,
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function fixture(lightOk = true, lightGeneration = 'gen-1', changed?: { deviceId?: string; hostGeneration?: string; port?: number }, invalidateOnRecheck = false) {
  let statusCalls = 0;
  let snapshotCalls = 0;
  let releaseLight!: (response: Response) => void;
  let sawLight!: () => void;
  let sawFull!: () => void;
  const lightStarted = new Promise<void>(resolve => { sawLight = resolve; });
  const fullStarted = new Promise<void>(resolve => { sawFull = resolve; });
  const pendingLight = new Promise<Response>(resolve => { releaseLight = resolve; });
  const fetchImpl: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/snapshot') {
      snapshotCalls++;
      if (snapshotCalls === 1) { sawLight(); return pendingLight; }
      sawFull();
      return reply({ error: 'unavailable' }, 503);
    }
    return reply({ result: {} });
  };
  const client = new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => {
        const call = statusCalls++;
        if (invalidateOnRecheck && call === 2) client.invalidateAccountCaches();
        return {
          running: true, port: 4200, deviceId: localId, deviceName: 'Fixture PC', hostGeneration: 'gen-1',
          ...(call > 0 ? changed : {}),
        };
      },
      getCandidateLocalWebTokens: () => [],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
    productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    fetchImpl,
  });
  async function run(mode: boolean | 'live' | 'catalog' = false, status = 200, body: Record<string, unknown> = cloud) {
    client.prefetchLightSnapshot();
    await lightStarted;
    const listing = client.enrichRemoteSessionsResponse(status, body, mode);
    await fullStarted;
    releaseLight(lightOk
      ? reply({ cursor: 5, sessions: [{ ...localBinding, host_generation: lightGeneration }] })
      : reply({ error: 'unavailable' }, 503));
    return listing;
  }
  return { run, client, snapshotCalls: () => snapshotCalls };
}

describe('normal local runner listing after a full catalog failure', () => {
  it('uses the in-flight light snapshot and preserves the distinct offline cloud runner', async () => {
    const { run, snapshotCalls } = fixture();
    const result = await run();
    expect(result.status).toBe(200);
    expect(result.body.local_direct).toBe(true);
    expect(result.body.runners).toEqual([
      expect.objectContaining({ runner_id: localId, online: true, local_direct: true, host_generation: 'gen-1' }),
      cloud.runners[0],
    ]);
    expect(result.body.sessions).toEqual([
      expect.objectContaining({ runner_id: localId, hub_session_id: 'local-hub', provider: 'antigravity', online: true }),
      expect.objectContaining({ runner_id: cloudId, online: false }),
    ]);
    expect(snapshotCalls()).toBe(2);
  });

  it('preserves the cloud result when neither local snapshot succeeds', async () => {
    expect(await fixture(false).run()).toEqual({ status: 200, body: cloud });
  });

  it('rejects a lightweight snapshot with inconsistent binding generation', async () => {
    expect(await fixture(true, 'old-gen').run()).toEqual({ status: 200, body: cloud });
  });

  it.each([{ deviceId: 'dev-restarted-fixture' }, { hostGeneration: 'gen-2' }, { port: 4201 }])(
    'rejects the old lightweight snapshot when verified Runner identity, generation or port changes (%j)', async changed => {
      expect(await fixture(true, 'gen-1', changed).run()).toEqual({ status: 200, body: cloud });
    },
  );

  it('rejects a light snapshot invalidated while verifying the current status', async () => {
    expect(await fixture(true, 'gen-1', undefined, true).run()).toEqual({ status: 200, body: cloud });
  });

  it.each([401, 429, 503])('preserves the existing Cloud error response after full failure (%i)', async status => {
    const body = { ok: false, error: 'cloud_unavailable' };
    expect(await fixture().run(false, status, body)).toEqual({ status, body });
  });

  it.each(['live', 'catalog'] as const)('does not weaken explicit %s mode', async mode => {
    expect(await fixture().run(mode)).toEqual({ status: 200, body: cloud });
  });
});

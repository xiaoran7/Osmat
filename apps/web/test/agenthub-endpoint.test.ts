import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changedEndpoint, computeAgentHubEndpoint } from '../src/state/useAgentHubEndpoint';
import { setStoredGatewayBaseUrl } from '../src/state/productApiClient';
import { normalizeProductSettings } from '../src/state/productSseClient';

describe('useAgentHubEndpoint SHA-256 auth fingerprint & backward compatibility', () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    const mockStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, String(value)); },
      removeItem: (key: string) => { storage.delete(key); },
    };
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: mockStorage,
    });
    vi.stubGlobal('window', { localStorage: mockStorage });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('detects same-gateway credential changes via agentHubAuthFingerprint even when agentHubTokenMasked is identical', () => {
    const accountA = computeAgentHubEndpoint({
      gatewayBaseUrl: 'http://127.0.0.1:4390',
      agentHubBaseUrl: 'https://gateway.example.org',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'agen••••9999',
      agentHubAuthFingerprint: '0123456789abcdef',
    });
    const accountB = computeAgentHubEndpoint({
      gatewayBaseUrl: 'http://127.0.0.1:4390',
      agentHubBaseUrl: 'https://gateway.example.org',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'agen••••9999',
      agentHubAuthFingerprint: 'fedcba9876543210',
    });
    const accountBSame = computeAgentHubEndpoint({
      gatewayBaseUrl: 'http://127.0.0.1:4390',
      agentHubBaseUrl: 'https://gateway.example.org/',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'agen••••9999',
      agentHubAuthFingerprint: 'fedcba9876543210',
    });

    expect(changedEndpoint(accountA, accountB)).toBe(true);
    expect(changedEndpoint(accountB, accountBSame)).toBe(false);
  });

  it('falls back to agentHubTokenMasked for older servers that do not emit agentHubAuthFingerprint', () => {
    const oldA = computeAgentHubEndpoint({
      gatewayBaseUrl: 'http://127.0.0.1:4390',
      agentHubBaseUrl: 'https://gateway.example.org',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'ah-a••••1111',
    });
    const oldB = computeAgentHubEndpoint({
      gatewayBaseUrl: 'http://127.0.0.1:4390',
      agentHubBaseUrl: 'https://gateway.example.org',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'ah-b••••2222',
    });
    const oldASame = computeAgentHubEndpoint({
      gatewayBaseUrl: 'http://127.0.0.1:4390',
      agentHubBaseUrl: 'https://gateway.example.org',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'ah-a••••1111',
      agentHubAuthFingerprint: '',
    });

    expect(changedEndpoint(oldA, oldB)).toBe(true);
    expect(changedEndpoint(oldA, oldASame)).toBe(false);
  });

  it('normalizes agentHubAuthFingerprint from new servers and does not retain stale fingerprints on older servers or logout', () => {
    const fromNew = normalizeProductSettings({
      agentHubBaseUrl: 'https://gateway.example.org',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'agen••••9999',
      agentHubAuthFingerprint: '1122334455667788',
    });
    expect(fromNew.agentHubAuthFingerprint).toBe('1122334455667788');
    storage.set('osmat.v2.settings', JSON.stringify(fromNew));

    // Older server response with masked token only must clear stale cached fingerprint
    const fromOlderServer = normalizeProductSettings({
      agentHubBaseUrl: 'https://gateway.example.org',
      hasAgentHubAuth: true,
      agentHubTokenMasked: 'new-••••8888',
    });
    expect(fromOlderServer.agentHubAuthFingerprint).toBe('');
    expect(fromOlderServer.agentHubTokenMasked).toBe('new-••••8888');

    // Logout clears fingerprint
    const loggedOut = normalizeProductSettings({
      agentHubBaseUrl: 'https://gateway.example.org',
      hasAgentHubAuth: false,
      agentHubTokenMasked: '',
      agentHubAuthFingerprint: '',
    });
    expect(loggedOut.agentHubAuthFingerprint).toBe('');
  });

  it('hashes equivalent gatewayBaseUrl and agentHubBaseUrl forms identically (0/6 false resets) while still detecting real changes', () => {
    setStoredGatewayBaseUrl('https://gw.example.org/');

    const equivalentPairs: Array<[Parameters<typeof computeAgentHubEndpoint>[0], Parameters<typeof computeAgentHubEndpoint>[0]]> = [
      [
        { gatewayBaseUrl: 'https://gw.example.org', agentHubBaseUrl: 'https://hub.example.org', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1' },
        { gatewayBaseUrl: 'https://gw.example.org///', agentHubBaseUrl: 'https://hub.example.org///', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1' },
      ],
      [
        { gatewayBaseUrl: 'https://gw.example.org', agentHubBaseUrl: 'https://hub.example.org', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1' },
        { gatewayBaseUrl: 'HTTPS://GW.Example.ORG', agentHubBaseUrl: 'HTTPS://HUB.Example.ORG', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1' },
      ],
      [
        { gatewayBaseUrl: 'https://gw.example.org', agentHubBaseUrl: 'https://hub.example.org', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1' },
        { gatewayBaseUrl: 'https://gw.example.org:443/', agentHubBaseUrl: 'https://hub.example.org:443/', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1' },
      ],
      [
        { gatewayBaseUrl: 'http://127.0.0.1', agentHubBaseUrl: 'http://hub.local', hasAgentHubAuth: false },
        { gatewayBaseUrl: 'HTTP://127.0.0.1:80/', agentHubBaseUrl: 'HTTP://HUB.LOCAL:80/', hasAgentHubAuth: false },
      ],
      [
        { gatewayBaseUrl: 'https://gw.example.org', agentHubBaseUrl: 'https://hub.example.org', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1' },
        { gatewayBaseUrl: '', agentHubBaseUrl: 'https://hub.example.org/', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1' },
      ],
      [
        { gatewayBaseUrl: '   ', agentHubBaseUrl: '', hasAgentHubAuth: false },
        { gatewayBaseUrl: 'HTTPS://gw.example.org:443', agentHubBaseUrl: '   ', hasAgentHubAuth: false },
      ],
    ];

    let falseResets = 0;
    for (const [left, right] of equivalentPairs) {
      if (changedEndpoint(computeAgentHubEndpoint(left), computeAgentHubEndpoint(right))) {
        falseResets += 1;
      }
    }
    expect(falseResets).toBe(0);

    // Non-default port, different host, or tenant change must still reset the connection
    const base = computeAgentHubEndpoint(
      { gatewayBaseUrl: 'https://gw.example.org', agentHubBaseUrl: 'https://hub.example.org', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1' },
      { enabled: true, userId: 'u1', workspaceOwnerId: 'w1' },
    );
    const customPort = computeAgentHubEndpoint(
      { gatewayBaseUrl: 'https://gw.example.org:8443', agentHubBaseUrl: 'https://hub.example.org', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1' },
      { enabled: true, userId: 'u1', workspaceOwnerId: 'w1' },
    );
    const otherTenant = computeAgentHubEndpoint(
      { gatewayBaseUrl: 'https://gw.example.org', agentHubBaseUrl: 'https://hub.example.org', hasAgentHubAuth: true, agentHubAuthFingerprint: 'fp-1' },
      { enabled: true, userId: 'u2', workspaceOwnerId: 'w1' },
    );
    expect(changedEndpoint(base, customPort)).toBe(true);
    expect(changedEndpoint(base, otherTenant)).toBe(true);
  });

  it('detects account hydration transitions (undefined -> accountHash and accountHash -> undefined) without false positives', () => {
    const unhydrated = computeAgentHubEndpoint({ gatewayBaseUrl: 'https://gw.example.org' });
    const hydrated = computeAgentHubEndpoint({
      gatewayBaseUrl: 'https://gw.example.org',
      agentHubBaseUrl: 'https://hub.example.org',
      hasAgentHubAuth: true,
      agentHubAuthFingerprint: 'fp-hydrated-1',
    });

    expect(unhydrated.account).toBeUndefined();
    expect(hydrated.account).toBeTruthy();
    expect(changedEndpoint(unhydrated, hydrated)).toBe(true);
    expect(changedEndpoint(hydrated, unhydrated)).toBe(true);
    expect(changedEndpoint(unhydrated, { ...unhydrated })).toBe(false);
    expect(changedEndpoint(hydrated, { ...hydrated })).toBe(false);
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { changedEndpoint, computeAgentHubEndpoint } from '../src/state/useAgentHubEndpoint';
import { normalizeProductSettings } from '../src/state/productSseClient';

describe('useAgentHubEndpoint SHA-256 auth fingerprint & backward compatibility', () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, String(value)); },
        removeItem: (key: string) => { storage.delete(key); },
      },
    });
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
});

import { describe, expect, it } from 'vitest';
import { parseAndroidDeepLinkSessionKey } from '../src/state/androidPushSync';

describe('androidPushSync deep-link parser', () => {
  it('parses AgentHub runner + hub session deep-link keys', () => {
    expect(parseAndroidDeepLinkSessionKey('ah:pc-win-1::hub-99')).toEqual({
      kind: 'agenthub',
      runnerId: 'pc-win-1',
      hubSessionId: 'hub-99',
    });
  });

  it('parses AgentHub hub-session-only keys without runner id', () => {
    expect(parseAndroidDeepLinkSessionKey('ah::hub-42')).toEqual({
      kind: 'agenthub',
      runnerId: '',
      hubSessionId: 'hub-42',
    });
  });

  it('parses Osmat native local session ids', () => {
    expect(parseAndroidDeepLinkSessionKey('sess_abc_123')).toEqual({
      kind: 'local',
      sessionId: 'sess_abc_123',
    });
  });

  it('rejects blank and malformed AgentHub keys', () => {
    expect(parseAndroidDeepLinkSessionKey('')).toBeNull();
    expect(parseAndroidDeepLinkSessionKey('   ')).toBeNull();
    expect(parseAndroidDeepLinkSessionKey(null)).toBeNull();
    expect(parseAndroidDeepLinkSessionKey('ah:missing-separator')).toBeNull();
    expect(parseAndroidDeepLinkSessionKey('ah:pc-1::   ')).toBeNull();
  });
});

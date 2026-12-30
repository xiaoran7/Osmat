import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS,
  buildWebSearchServerPayload,
  formatWebSearchProviderLabel,
  isSelectedWebSearchProviderUnconfigured,
  normalizePublicWebSearchSettings,
  sanitizeWebSearchForStorage,
} from '../src/state/webSearchSettings';
import {
  composerKey,
  readLocalWebSearchMode,
  rememberLocalWebSearchMode,
} from '../src/state/composerPreferences';

describe('@osmat/web — webSearch settings helpers & composer preference persistence', () => {
  const store = new Map<string, string>();
  const origWindow = globalThis.window;

  beforeEach(() => {
    store.clear();
    const localStorageMock = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, String(value)); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => { store.clear(); },
    };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { localStorage: localStorageMock },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: origWindow,
    });
  });

  it('normalizes public webSearch settings, clamps maxResults, and strips raw API keys', () => {
    const normalized = normalizePublicWebSearchSettings({
      defaultProvider: 'tavily',
      searxngUrl: '  https://search.example.test  ',
      braveApiKey: 'should-be-stripped',
      tavilyApiKey: 'should-also-be-stripped',
      hasBraveApiKey: false,
      braveApiKeyMasked: 'stale-mask',
      hasTavilyApiKey: true,
      tavilyApiKeyMasked: 'tvly••••5432',
      maxResults: 99,
    });

    expect(normalized).toEqual({
      defaultProvider: 'tavily',
      searxngUrl: 'https://search.example.test',
      braveApiKey: '',
      tavilyApiKey: '',
      hasBraveApiKey: false,
      braveApiKeyMasked: '',
      hasTavilyApiKey: true,
      tavilyApiKeyMasked: 'tvly••••5432',
      maxResults: 12,
    });

    const sanitized = sanitizeWebSearchForStorage(normalized);
    expect(sanitized.braveApiKey).toBe('');
    expect(sanitized.tavilyApiKey).toBe('');
  });

  it('builds minimal server patch payloads and handles clear flags without sending empty secrets', () => {
    expect(buildWebSearchServerPayload(undefined)).toBeUndefined();

    const payload = buildWebSearchServerPayload({
      defaultProvider: 'brave',
      searxngUrl: ' https://search.example.test ',
      braveApiKey: '   ',
      tavilyApiKey: 'tvly-new-key',
      clearBraveApiKey: true,
      maxResults: 0,
    });
    expect(payload).toEqual({
      defaultProvider: 'brave',
      searxngUrl: 'https://search.example.test',
      clearBraveApiKey: true,
      tavilyApiKey: 'tvly-new-key',
      maxResults: 1,
    });
  });

  it('detects when the explicitly selected API provider lacks credentials or endpoint', () => {
    expect(isSelectedWebSearchProviderUnconfigured(DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS)).toBe(false);
    expect(isSelectedWebSearchProviderUnconfigured({ ...DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS, defaultProvider: 'duckduckgo' })).toBe(false);
    expect(isSelectedWebSearchProviderUnconfigured({ ...DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS, defaultProvider: 'searxng', searxngUrl: '' })).toBe(true);
    expect(isSelectedWebSearchProviderUnconfigured({ ...DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS, defaultProvider: 'searxng', searxngUrl: 'https://sx.example.test' })).toBe(false);
    expect(isSelectedWebSearchProviderUnconfigured({ ...DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS, defaultProvider: 'brave', hasBraveApiKey: false })).toBe(true);
    expect(isSelectedWebSearchProviderUnconfigured({ ...DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS, defaultProvider: 'brave', hasBraveApiKey: true })).toBe(false);
    expect(isSelectedWebSearchProviderUnconfigured({ ...DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS, defaultProvider: 'tavily', hasTavilyApiKey: false })).toBe(true);
    expect(isSelectedWebSearchProviderUnconfigured({ ...DEFAULT_PUBLIC_WEB_SEARCH_SETTINGS, defaultProvider: 'tavily', hasTavilyApiKey: true })).toBe(false);
  });

  it('formats provider labels in zh and en', () => {
    expect(formatWebSearchProviderLabel('auto', false)).toBe('自动');
    expect(formatWebSearchProviderLabel('auto', true)).toBe('Auto');
    expect(formatWebSearchProviderLabel('searxng', true)).toBe('SearXNG');
    expect(formatWebSearchProviderLabel('brave', true)).toBe('Brave Search');
    expect(formatWebSearchProviderLabel('tavily', true)).toBe('Tavily');
    expect(formatWebSearchProviderLabel('duckduckgo', true)).toBe('DuckDuckGo');
  });

  it('persists and reads local webSearchMode with safe fallback to auto', () => {
    expect(readLocalWebSearchMode()).toBe('auto');

    rememberLocalWebSearchMode('on');
    expect(readLocalWebSearchMode()).toBe('on');

    rememberLocalWebSearchMode('off');
    expect(readLocalWebSearchMode()).toBe('off');

    window.localStorage.setItem(composerKey('webSearchMode'), 'invalid-mode');
    expect(readLocalWebSearchMode()).toBe('auto');
  });
});

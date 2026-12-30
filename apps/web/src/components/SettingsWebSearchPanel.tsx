/**
 * Osmat — Web Search Provider & Credentials Settings Panel (`SettingsWebSearchPanel.tsx`).
 * Configures default search engine (`auto`, `searxng`, `brave`, `tavily`, `duckduckgo`),
 * SearXNG base URL, masked Brave/Tavily API keys (never prefilled), and max results.
 * Author: Tanner
 */
import { useEffect, useState, type RefObject } from 'react';
import type { WebSearchProviderId } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import {
  formatWebSearchProviderLabel,
  isSelectedWebSearchProviderUnconfigured,
  normalizePublicWebSearchSettings,
} from '../state/webSearchSettings';
import type { OsmatProductStore } from '../types/product';
import { DetailTitle } from './DetailTitle';
import { IconCheck, IconTrash } from './Icons';
import {
  SegmentedControl,
  SettingsDivider,
  SettingsFieldRow,
  SettingsSection,
} from './Primitives';

const PROVIDER_OPTIONS: ReadonlyArray<{ value: WebSearchProviderId; labelZh: string; labelEn: string }> = [
  { value: 'auto', labelZh: '自动', labelEn: 'Auto' },
  { value: 'searxng', labelZh: 'SearXNG', labelEn: 'SearXNG' },
  { value: 'brave', labelZh: 'Brave', labelEn: 'Brave' },
  { value: 'tavily', labelZh: 'Tavily', labelEn: 'Tavily' },
  { value: 'duckduckgo', labelZh: 'DuckDuckGo', labelEn: 'DuckDuckGo' },
];

const MAX_RESULTS_OPTIONS = ['4', '6', '8', '12'] as const;

export function SettingsWebSearchPanel({
  store,
  onBack,
  containerRef,
}: {
  store: OsmatProductStore;
  onBack: () => void;
  containerRef?: RefObject<HTMLDivElement | null>;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const saved = normalizePublicWebSearchSettings(store.settings.webSearch);

  const [defaultProvider, setDefaultProvider] = useState<WebSearchProviderId>(saved.defaultProvider);
  const [searxngUrl, setSearxngUrl] = useState<string>(saved.searxngUrl);
  const [braveKeyDraft, setBraveKeyDraft] = useState<string>('');
  const [tavilyKeyDraft, setTavilyKeyDraft] = useState<string>('');
  const [maxResults, setMaxResults] = useState<number>(saved.maxResults);
  const [saving, setSaving] = useState<boolean>(false);
  const [clearingKey, setClearingKey] = useState<'brave' | 'tavily' | null>(null);

  useEffect(() => {
    setDefaultProvider(saved.defaultProvider);
    setSearxngUrl(saved.searxngUrl);
    setMaxResults(saved.maxResults);
  }, [saved.defaultProvider, saved.searxngUrl, saved.maxResults]);

  const draftPreview = {
    ...saved,
    defaultProvider,
    searxngUrl: searxngUrl.trim(),
    hasBraveApiKey: saved.hasBraveApiKey || braveKeyDraft.trim().length > 0,
    hasTavilyApiKey: saved.hasTavilyApiKey || tavilyKeyDraft.trim().length > 0,
  };
  const providerNeedsSetup = isSelectedWebSearchProviderUnconfigured(draftPreview);
  const isDirty =
    defaultProvider !== saved.defaultProvider ||
    searxngUrl.trim() !== saved.searxngUrl ||
    maxResults !== saved.maxResults ||
    braveKeyDraft.trim().length > 0 ||
    tavilyKeyDraft.trim().length > 0;

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const ok = await store.updateSettings({
        webSearch: {
          defaultProvider,
          searxngUrl: searxngUrl.trim(),
          maxResults,
          ...(braveKeyDraft.trim() ? { braveApiKey: braveKeyDraft.trim() } : {}),
          ...(tavilyKeyDraft.trim() ? { tavilyApiKey: tavilyKeyDraft.trim() } : {}),
        },
      });
      if (ok) {
        setBraveKeyDraft('');
        setTavilyKeyDraft('');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async (which: 'brave' | 'tavily') => {
    if (clearingKey || saving) return;
    setClearingKey(which);
    try {
      const ok = await store.updateSettings(
        which === 'brave'
          ? { webSearch: { clearBraveApiKey: true } }
          : { webSearch: { clearTavilyApiKey: true } },
      );
      if (ok) {
        if (which === 'brave') setBraveKeyDraft('');
        else setTavilyKeyDraft('');
      }
    } finally {
      setClearingKey(null);
    }
  };

  return (
    <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
      <DetailTitle title={isEn ? 'Web Search' : '联网搜索'} onBack={onBack} />

      <SettingsSection title={isEn ? 'Search Engine' : '搜索引擎'}>
        <SettingsFieldRow
          title={isEn ? 'Default Provider' : '默认搜索源'}
          detail={
            isEn
              ? 'Auto tries SearXNG, Brave, Tavily, then DuckDuckGo. Choosing an API provider requires its URL or key.'
              : '自动模式依次尝试 SearXNG、Brave、Tavily，最后回退 DuckDuckGo；指定服务商时需先配置对应地址或密钥。'
          }
        >
          <select
            className="field-input"
            aria-label={isEn ? 'Default Provider' : '默认搜索源'}
            value={defaultProvider}
            onChange={(e) => setDefaultProvider(e.target.value as WebSearchProviderId)}
            style={{ minWidth: 148 }}
          >
            {PROVIDER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {isEn ? opt.labelEn : opt.labelZh}
              </option>
            ))}
          </select>
        </SettingsFieldRow>
        {providerNeedsSetup ? (
          <div className="ht-row ht-row-wrap" role="status" style={{ paddingTop: 0 }}>
            <span className="ht-row-detail" style={{ color: 'var(--accent-strong, var(--remote-ink))' }}>
              {isEn
                ? `${formatWebSearchProviderLabel(defaultProvider, true)} is selected without saved credentials. Enter them below or set the server environment variable.`
                : `当前已选择 ${formatWebSearchProviderLabel(defaultProvider, false)}，尚未保存凭据；请在下方填写或通过服务端环境变量提供。`}
            </span>
          </div>
        ) : null}
        <SettingsDivider />
        <SettingsFieldRow
          title={isEn ? 'Max Results' : '最大结果数'}
          detail={isEn ? 'Default number of web results returned per search (1–12).' : '单次搜索默认返回的结果条数（1–12）。'}
        >
          <SegmentedControl<string>
            ariaLabel={isEn ? 'Max Results' : '最大结果数'}
            value={String(MAX_RESULTS_OPTIONS.includes(String(maxResults) as (typeof MAX_RESULTS_OPTIONS)[number]) ? maxResults : 6)}
            onChange={(v) => setMaxResults(Number(v))}
            options={MAX_RESULTS_OPTIONS.map((v) => ({ value: v, label: v }))}
          />
        </SettingsFieldRow>
      </SettingsSection>

      <SettingsSection title={isEn ? 'Provider Endpoints & API Keys' : '服务商地址与 API 密钥'}>
        <div className="settings-inline-pad settings-inline-form">
          <div className="settings-field-row-head">
            <label htmlFor="osmat-websearch-searxng" className="ht-row-title">
              SearXNG URL
            </label>
            <span className="muted-text" style={{ fontSize: '0.78125rem' }}>
              {isEn ? 'Optional self-hosted JSON search endpoint' : '可选，自建 SearXNG 实例地址'}
            </span>
          </div>
          <input
            id="osmat-websearch-searxng"
            type="url"
            className="field-input mono"
            value={searxngUrl}
            onChange={(e) => setSearxngUrl(e.target.value)}
            placeholder="https://search.example.com"
            autoComplete="off"
            spellCheck={false}
          />
        </div>

        <SettingsDivider />

        <div className="settings-inline-pad settings-inline-form">
          <div className="settings-field-row-head">
            <label htmlFor="osmat-websearch-brave" className="ht-row-title">
              Brave Search API Key
            </label>
            <span className="muted-text mono" style={{ fontSize: '0.78125rem' }}>
              {saved.hasBraveApiKey
                ? (isEn ? `Saved (${saved.braveApiKeyMasked})` : `已保存（${saved.braveApiKeyMasked}）`)
                : (isEn ? 'Not configured' : '未配置')}
            </span>
          </div>
          <div className="declarative-secret-row">
            <input
              id="osmat-websearch-brave"
              type="password"
              className="field-input mono"
              value={braveKeyDraft}
              onChange={(e) => setBraveKeyDraft(e.target.value)}
              placeholder={saved.hasBraveApiKey ? (isEn ? 'Enter new key to replace…' : '输入新密钥以替换…') : 'BSA…'}
              autoComplete="new-password"
              spellCheck={false}
            />
            {saved.hasBraveApiKey ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={clearingKey !== null || saving}
                onClick={() => void handleClearKey('brave')}
              >
                <IconTrash size={13} />
                <span>{clearingKey === 'brave' ? (isEn ? 'Clearing…' : '清除中…') : (isEn ? 'Clear' : '清除')}</span>
              </button>
            ) : null}
          </div>
        </div>

        <SettingsDivider />

        <div className="settings-inline-pad settings-inline-form">
          <div className="settings-field-row-head">
            <label htmlFor="osmat-websearch-tavily" className="ht-row-title">
              Tavily API Key
            </label>
            <span className="muted-text mono" style={{ fontSize: '0.78125rem' }}>
              {saved.hasTavilyApiKey
                ? (isEn ? `Saved (${saved.tavilyApiKeyMasked})` : `已保存（${saved.tavilyApiKeyMasked}）`)
                : (isEn ? 'Not configured' : '未配置')}
            </span>
          </div>
          <div className="declarative-secret-row">
            <input
              id="osmat-websearch-tavily"
              type="password"
              className="field-input mono"
              value={tavilyKeyDraft}
              onChange={(e) => setTavilyKeyDraft(e.target.value)}
              placeholder={saved.hasTavilyApiKey ? (isEn ? 'Enter new key to replace…' : '输入新密钥以替换…') : 'tvly-…'}
              autoComplete="new-password"
              spellCheck={false}
            />
            {saved.hasTavilyApiKey ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={clearingKey !== null || saving}
                onClick={() => void handleClearKey('tavily')}
              >
                <IconTrash size={13} />
                <span>{clearingKey === 'tavily' ? (isEn ? 'Clearing…' : '清除中…') : (isEn ? 'Clear' : '清除')}</span>
              </button>
            ) : null}
          </div>
        </div>

        <SettingsDivider />

        <div className="settings-inline-pad" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button
            type="button"
            className="btn btn-compact btn-primary"
            disabled={saving || clearingKey !== null || !isDirty}
            onClick={() => void handleSave()}
          >
            <IconCheck size={14} />
            <span>{saving ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Settings' : '保存设置')}</span>
          </button>
        </div>
      </SettingsSection>
    </div>
  );
}

/**
 * Unit & Contract Tests for Osmat Cloud Platform Gateway Mode (`platform-gateway.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  PlatformAccountError,
  consumeUrlHashToken,
  platformAccountErrorMessage,
  publicAssetUrl,
} from '../src/lib/platformGateway';
import {
  PlatformSystemAuditPanel,
  auditRefreshAriaLabel,
  evaluateBindingExpiry,
} from '../src/components/PlatformDevicesAndAuditPanels';
import { PlatformInlineErrorBanner } from '../src/components/PlatformAccountPanel';
import { pickDefaultRemoteTarget } from '../src/state/useRemoteComposerPreferences';
import { formatLocalizedConnectionLabel } from '../src/utils/copyLabels';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import type { OsmatProductStore } from '../src/types/product';

describe('Osmat platform-gateway helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves publicAssetUrl to relative ./ in default builds', () => {
    expect(publicAssetUrl('icons/osma-icon-192.png')).toBe('./icons/osma-icon-192.png');
    expect(publicAssetUrl('./wallpapers/osma-desktop.webp')).toBe('./wallpapers/osma-desktop.webp');
    expect(publicAssetUrl('/icons/models/codex-color.svg')).toBe('./icons/models/codex-color.svg');
  });

  it('extracts #token from URL hash and scrubs history cleanly', () => {
    const replaceState = vi.fn();
    const fakeWindow = {
      location: { pathname: '/verify-email', search: '', hash: '#token=abcDEF1234567890_xyz' },
      history: { replaceState },
    };
    vi.stubGlobal('window', fakeWindow);
    try {
      const token = consumeUrlHashToken();
      expect(token).toBe('abcDEF1234567890_xyz');
      expect(replaceState).toHaveBeenCalledWith(null, '', '/verify-email');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('maps gateway account errors to clear zh/en messages', () => {
    expect(platformAccountErrorMessage(new PlatformAccountError(401, 'invalid_credentials'), false)).toContain('邮箱或密码不正确');
    expect(platformAccountErrorMessage(new PlatformAccountError(401, 'invalid_credentials'), true)).toContain('Incorrect email or password');
    expect(platformAccountErrorMessage(new PlatformAccountError(429, 'login_rate_limited'), false)).toContain('尝试次数过多');
    expect(platformAccountErrorMessage(new PlatformAccountError(400, 'invalid_password_reset'), true)).toContain('expired');
    const timeoutErr = new DOMException('timed out', 'TimeoutError');
    expect(platformAccountErrorMessage(timeoutErr, false)).toContain('超时');
  });

  it('auto-selects first online workstation with workspace and launchable agent', () => {
    const offlineRunner: RemoteRunnerInfo = {
      id: 'r_off',
      online: false,
      hostGeneration: 'g1',
      deviceName: 'Offline PC',
      workspaces: ['ws-1'],
      workspaceLabels: { 'ws-1': 'D:/Work/RepoA' },
      remoteFsSupported: true,
      codexTurnSteer: false,
      availableAgents: [{ id: 'codex', label: 'Codex', available: true, launchable: true }],
      candidates: [],
      hasFullDiscovery: true,
    };
    const onlineRunner: RemoteRunnerInfo = {
      id: 'r_on',
      online: true,
      hostGeneration: 'g2',
      deviceName: 'Studio PC',
      workspaces: ['ws-2'],
      workspaceLabels: { 'ws-2': 'D:/Work/Osmat' },
      remoteFsSupported: true,
      codexTurnSteer: true,
      availableAgents: [
        { id: 'claude_code', label: 'Claude Code', available: true, launchable: true },
        { id: 'codex', label: 'Codex', available: true, launchable: true },
      ],
      candidates: [],
      hasFullDiscovery: true,
    };

    const picked = pickDefaultRemoteTarget([offlineRunner, onlineRunner], false);
    expect(picked).not.toBeNull();
    expect(picked?.runnerId).toBe('r_on');
    expect(picked?.workspacePath).toBe('ws-2');
    expect(picked?.label).toBe('Osmat');
    expect(['claude_code', 'codex']).toContain(picked?.agentType);
  });

  it('formats platform-gateway connection label in zh and en', () => {
    expect(
      formatLocalizedConnectionLabel(
        { connectionMode: 'platform-gateway', connectionLabel: '云端网关已连接' },
        'zh',
        MESSAGES.zh,
      ),
    ).toBe('云端网关已连接');
    expect(
      formatLocalizedConnectionLabel(
        { connectionMode: 'platform-gateway', connectionLabel: '云端网关已连接' },
        'en',
        MESSAGES.en,
      ),
    ).toBe('Cloud gateway connected');
  });

  it('evaluates binding code expiry accurately and handles unparseable timestamps safely', () => {
    const baseMs = Date.parse('2026-12-22T10:00:00.000Z');
    const expiresAt = '2026-12-22T10:00:01.000Z';

    expect(evaluateBindingExpiry(expiresAt, baseMs)).toEqual({ expired: false, remainingMs: 1000 });
    expect(evaluateBindingExpiry(expiresAt, baseMs + 1000)).toEqual({ expired: true, remainingMs: 0 });
    expect(evaluateBindingExpiry(expiresAt, baseMs + 1500)).toEqual({ expired: true, remainingMs: 0 });
    expect(evaluateBindingExpiry('not-a-valid-date', baseMs)).toEqual({ expired: false, remainingMs: null });
    expect(evaluateBindingExpiry('', baseMs)).toEqual({ expired: false, remainingMs: null });
  });

  it('renders localized inline error banner with role="alert" and retry button', () => {
    const enHtml = renderToStaticMarkup(
      createElement(PlatformInlineErrorBanner, {
        message: 'Gateway is temporarily unreachable. Please try again.',
        isEn: true,
        retrying: false,
        onRetry: () => {},
      }),
    );
    expect(enHtml).toContain('role="alert"');
    expect(enHtml).toContain('osmat-auth-alert is-error');
    expect(enHtml).toContain('Gateway is temporarily unreachable.');
    expect(enHtml).toContain('>Retry</button>');

    const zhRetryingHtml = renderToStaticMarkup(
      createElement(PlatformInlineErrorBanner, {
        message: '后端网关暂时不可达，请稍后重试',
        isEn: false,
        retrying: true,
        onRetry: () => {},
      }),
    );
    expect(zhRetryingHtml).toContain('role="alert"');
    expect(zhRetryingHtml).toContain('disabled=""');
    expect(zhRetryingHtml).toContain('>重试中…</button>');
  });

  it('provides localized aria-label on the audit refresh button in en and zh', () => {
    expect(auditRefreshAriaLabel(true)).toBe('Refresh audit log');
    expect(auditRefreshAriaLabel(false)).toBe('刷新审计记录');

    const stubStore = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(PlatformSystemAuditPanel, {
          store: stubStore,
          resetAppearance: async () => {},
        }),
      ),
    );
    expect(enHtml).toContain('aria-label="Refresh audit log"');

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(PlatformSystemAuditPanel, {
          store: stubStore,
          resetAppearance: async () => {},
        }),
      ),
    );
    expect(zhHtml).toContain('aria-label="刷新审计记录"');
  });
});

/**
 * Behavioral tests for PlatformSystemAuditPanel and pure audit formatting helpers
 * (`platform-audit-panel.test.ts`).
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAuditEvent, PlatformAuditPage, PlatformAuditScope } from '../src/lib/platformGateway';
import type { OsmatProductStore } from '../src/types/product';

const harness = vi.hoisted(() => {
  const stateSlots: unknown[] = [];
  const refSlots: Array<{ current: unknown }> = [];
  const effectDeps: Array<readonly unknown[] | undefined> = [];
  const pendingEffects: Array<() => void> = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  let useHookHarness = false;

  return {
    locale: 'en' as 'en' | 'zh',
    fetchPlatformAudit: vi.fn<(scope: PlatformAuditScope, before?: string) => Promise<PlatformAuditPage>>(),
    reset() {
      stateSlots.length = 0;
      refSlots.length = 0;
      effectDeps.length = 0;
      pendingEffects.length = 0;
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      useHookHarness = false;
    },
    enable() {
      useHookHarness = true;
    },
    isEnabled() {
      return useHookHarness;
    },
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
      effectCursor = 0;
      pendingEffects.length = 0;
    },
    flushEffects() {
      const queued = pendingEffects.splice(0, pendingEffects.length);
      for (const fn of queued) fn();
    },
    useState<T>(initial: T | (() => T)): readonly [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateCursor++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = stateSlots[idx] as T;
        stateSlots[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      };
      return [stateSlots[idx] as T, setState] as const;
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refCursor++;
      if (!(idx in refSlots)) {
        refSlots[idx] = { current: initial };
      }
      return refSlots[idx] as { current: T };
    },
    useEffect(effect: () => void, deps?: readonly unknown[]) {
      const idx = effectCursor++;
      const prev = effectDeps[idx];
      const changed =
        !prev
        || !deps
        || prev.length !== deps.length
        || deps.some((d, i) => !Object.is(d, prev[i]));
      if (changed) {
        effectDeps[idx] = deps;
        pendingEffects.push(effect);
      }
    },
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      return harness.isEnabled() ? harness.useState(initial) : actual.useState(initial);
    },
    useRef<T>(initial: T) {
      return harness.isEnabled() ? harness.useRef(initial) : actual.useRef(initial);
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) {
      return harness.isEnabled() ? fn : actual.useCallback(fn, deps);
    },
    useEffect(effect: () => void, deps?: readonly unknown[]) {
      if (harness.isEnabled()) {
        harness.useEffect(effect, deps);
        return;
      }
      actual.useEffect(effect, deps);
    },
    useId() {
      return harness.isEnabled() ? ':r0:' : actual.useId();
    },
  };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n: () => (harness.isEnabled()
      ? { locale: harness.locale, t: actual.MESSAGES[harness.locale], setLocale: () => {} }
      : actual.useI18n()),
  };
});

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    fetchPlatformAudit: (...args: [PlatformAuditScope, string?]) => harness.fetchPlatformAudit(...args),
  };
});

import {
  AUDIT_REDACTED_VALUE,
  buildPlatformAuditContextItems,
  formatPlatformAuditMetadata,
  isSensitiveAuditMetadataKey,
} from '../src/lib/platformAuditFormat';
import {
  PlatformAuditEventRow,
  PlatformSystemAuditPanel,
} from '../src/components/PlatformDevicesAndAuditPanels';

const CJK_RE = /[\u4e00-\u9fff]/;

function makeEvent(overrides: Partial<PlatformAuditEvent> = {}): PlatformAuditEvent {
  return {
    event_id: 'evt_01J9AUDIT001',
    scope: 'account',
    actor_user_id: 'usr_alice_01',
    action: 'device.binding.create',
    target_type: 'device',
    target_id: 'dev_win_42',
    metadata: {
      runner_version: '2.11.1',
      access_token: 'tok_super_secret_123',
      attempt: 2,
      approved: true,
    },
    created_at: '2026-12-25T10:15:00.000Z',
    ...overrides,
  };
}

function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (typeof el.type === 'function') {
    const rendered = (el.type as (props: Record<string, unknown>) => ReactNode)(el.props);
    collectElements(rendered, predicate, out);
    return out;
  }
  if (el.props && 'children' in el.props) {
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

describe('platformAuditFormat pure helpers', () => {
  it('formats inline context items for account and workspace scopes while preserving raw IDs', () => {
    const ev = makeEvent({
      scope: 'workspace',
      actor_user_id: 'usr_Alice+Ops_01',
      workspace_owner_id: 'usr_Owner_99',
      target_type: 'device',
      target_id: 'dev/win:node#77',
    });

    expect(buildPlatformAuditContextItems(ev, 'account', true)).toEqual([
      { kind: 'actor', label: 'Actor', value: 'usr_Alice+Ops_01' },
      { kind: 'target', label: 'Target', value: 'device: dev/win:node#77' },
    ]);

    expect(buildPlatformAuditContextItems(ev, 'workspace', true)).toEqual([
      { kind: 'actor', label: 'Actor', value: 'usr_Alice+Ops_01' },
      { kind: 'workspace', label: 'Workspace', value: 'usr_Owner_99' },
      { kind: 'target', label: 'Target', value: 'device: dev/win:node#77' },
    ]);

    expect(buildPlatformAuditContextItems(ev, 'workspace', false)).toEqual([
      { kind: 'actor', label: '操作者', value: 'usr_Alice+Ops_01' },
      { kind: 'workspace', label: '工作区', value: 'usr_Owner_99' },
      { kind: 'target', label: '目标', value: 'device: dev/win:node#77' },
    ]);
  });

  it('omits workspace_owner_id when identical to actor_user_id and formats single target fields cleanly', () => {
    const sameOwner = makeEvent({
      scope: 'workspace',
      actor_user_id: 'usr_same',
      workspace_owner_id: 'usr_same',
      target_type: 'policy',
      target_id: undefined,
    });
    expect(buildPlatformAuditContextItems(sameOwner, 'workspace', true)).toEqual([
      { kind: 'actor', label: 'Actor', value: 'usr_same' },
      { kind: 'target', label: 'Target', value: 'policy' },
    ]);

    const onlyTargetId = makeEvent({
      actor_user_id: undefined,
      workspace_owner_id: undefined,
      target_type: undefined,
      target_id: 'dev_only_9',
    });
    expect(buildPlatformAuditContextItems(onlyTargetId, 'account', true)).toEqual([
      { kind: 'target', label: 'Target', value: 'dev_only_9' },
    ]);

    const emptyContext = makeEvent({
      actor_user_id: undefined,
      workspace_owner_id: '   ',
      target_type: '',
      target_id: undefined,
    });
    expect(buildPlatformAuditContextItems(emptyContext, 'workspace', true)).toEqual([]);
  });

  it('sorts metadata keys deterministically and redacts sensitive key patterns case-insensitively', () => {
    const sensitiveKeys = [
      'access_token',
      'clientSecret',
      'PASSWORD_HASH',
      'Authorization',
      'set-cookie',
      'credential_id',
      'private_key',
      'private-key',
      'X-API-KEY',
      'api_key',
    ];
    for (const key of sensitiveKeys) {
      expect(isSensitiveAuditMetadataKey(key), `expected sensitive: ${key}`).toBe(true);
    }

    const safeKeys = ['runner_version', 'os', 'ip', 'reason', 'device_name', 'attempt'];
    for (const key of safeKeys) {
      expect(isSensitiveAuditMetadataKey(key), `expected non-sensitive: ${key}`).toBe(false);
    }

    const entries = formatPlatformAuditMetadata({
      zeta_note: 'raw value with spaces',
      Authorization: 'Bearer xyz',
      api_key: 'sk-live-999',
      attempt: 3,
      enabled: false,
      private_key: '-----BEGIN KEY-----',
    });

    expect(entries).toEqual([
      { key: 'Authorization', value: AUDIT_REDACTED_VALUE, redacted: true },
      { key: 'api_key', value: AUDIT_REDACTED_VALUE, redacted: true },
      { key: 'attempt', value: '3', redacted: false },
      { key: 'enabled', value: 'false', redacted: false },
      { key: 'private_key', value: AUDIT_REDACTED_VALUE, redacted: true },
      { key: 'zeta_note', value: 'raw value with spaces', redacted: false },
    ]);

    expect(formatPlatformAuditMetadata({})).toEqual([]);
    expect(formatPlatformAuditMetadata(undefined)).toEqual([]);
  });
});

describe('PlatformAuditEventRow rendering', () => {
  it('renders populated account/workspace context, disclosure controls, and redacted metadata in EN and ZH', () => {
    const ev = makeEvent({
      scope: 'workspace',
      actor_user_id: 'usr_ops_01',
      workspace_owner_id: 'usr_team_owner',
      target_type: 'device',
      target_id: 'dev_runner_88',
      metadata: {
        zeta: 'keep-me',
        client_secret: 'shh-secret',
        alpha: 42,
      },
    });

    const collapsedEn = renderToStaticMarkup(
      createElement(PlatformAuditEventRow, {
        ev,
        activeScope: 'workspace',
        isEn: true,
        expanded: false,
        detailId: 'audit-0',
        onToggle: () => {},
      }),
    );

    expect(collapsedEn).toContain('device.binding.create');
    expect(collapsedEn).toContain('Actor');
    expect(collapsedEn).toContain('usr_ops_01');
    expect(collapsedEn).toContain('Workspace');
    expect(collapsedEn).toContain('usr_team_owner');
    expect(collapsedEn).toContain('Target');
    expect(collapsedEn).toContain('device: dev_runner_88');
    expect(collapsedEn).toContain('aria-expanded="false"');
    expect(collapsedEn).toContain('Details (3)');
    expect(collapsedEn).not.toContain('shh-secret');
    expect(collapsedEn).not.toContain('evt_01J9AUDIT001');
    expect(CJK_RE.test(collapsedEn)).toBe(false);

    const expandedEn = renderToStaticMarkup(
      createElement(PlatformAuditEventRow, {
        ev,
        activeScope: 'workspace',
        isEn: true,
        expanded: true,
        detailId: 'audit-0',
        onToggle: () => {},
      }),
    );

    expect(expandedEn).toContain('aria-expanded="true"');
    expect(expandedEn).toContain('aria-controls="audit-0"');
    expect(expandedEn).toContain('Hide details');
    expect(expandedEn).toContain('event_id');
    expect(expandedEn).toContain('evt_01J9AUDIT001');
    expect(expandedEn).toContain('[redacted]');
    expect(expandedEn).not.toContain('shh-secret');
    expect(expandedEn.indexOf('>alpha<')).toBeLessThan(expandedEn.indexOf('>client_secret<'));
    expect(expandedEn.indexOf('>client_secret<')).toBeLessThan(expandedEn.indexOf('>zeta<'));
    expect(CJK_RE.test(expandedEn)).toBe(false);

    const expandedZh = renderToStaticMarkup(
      createElement(PlatformAuditEventRow, {
        ev,
        activeScope: 'workspace',
        isEn: false,
        expanded: true,
        detailId: 'audit-0',
        onToggle: () => {},
      }),
    );
    expect(expandedZh).toContain('操作者');
    expect(expandedZh).toContain('工作区');
    expect(expandedZh).toContain('目标');
    expect(expandedZh).toContain('收起详情');
  });

  it('omits secondary row and disclosure button when optional fields and metadata are empty', () => {
    const bare = makeEvent({
      actor_user_id: undefined,
      workspace_owner_id: undefined,
      target_type: undefined,
      target_id: undefined,
      metadata: {},
    });

    const html = renderToStaticMarkup(
      createElement(PlatformAuditEventRow, {
        ev: bare,
        activeScope: 'account',
        isEn: true,
        expanded: false,
        detailId: 'audit-bare',
        onToggle: () => {},
      }),
    );

    expect(html).toContain('device.binding.create');
    expect(html).not.toContain('platform-audit-meta');
    expect(html).not.toContain('platform-audit-toggle');
    expect(html).not.toContain('aria-expanded');
    expect(html).not.toContain('platform-audit-details');
  });
});

describe('PlatformSystemAuditPanel interactive disclosure and scope reset', () => {
  beforeEach(() => {
    harness.reset();
    harness.enable();
    harness.locale = 'en';
    harness.fetchPlatformAudit.mockReset();
  });

  afterEach(() => {
    harness.reset();
    vi.restoreAllMocks();
  });

  it('expands metadata details on click and resets expanded state when switching scopes', async () => {
    const sharedEventId = 'evt_shared_01';
    harness.fetchPlatformAudit.mockImplementation(async (scope) => ({
      scope,
      events: [
        makeEvent({
          event_id: sharedEventId,
          scope,
          actor_user_id: scope === 'account' ? 'usr_self' : 'usr_member',
          workspace_owner_id: scope === 'workspace' ? 'usr_owner' : undefined,
          action: scope === 'account' ? 'account.session.login' : 'workspace.device.revoke',
          metadata: {
            ip: '198.51.100.4',
            refresh_token: 'secret-token-value',
          },
        }),
      ],
    }));

    const stubStore = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    const renderPanel = () => {
      harness.beginRender();
      const tree = PlatformSystemAuditPanel({ store: stubStore, resetAppearance: async () => {} });
      harness.flushEffects();
      return tree;
    };

    renderPanel();
    await Promise.resolve();
    await Promise.resolve();

    let tree = renderPanel();
    let toggleButtons = collectElements(
      tree,
      (el) => el.type === 'button' && el.props.className === 'platform-audit-toggle',
    );
    expect(toggleButtons).toHaveLength(1);
    expect(toggleButtons[0].props['aria-expanded']).toBe(false);
    expect(
      collectElements(tree, (el) => el.type === 'dl' && el.props.className === 'platform-audit-details'),
    ).toHaveLength(0);

    (toggleButtons[0].props.onClick as () => void)();
    tree = renderPanel();
    toggleButtons = collectElements(
      tree,
      (el) => el.type === 'button' && el.props.className === 'platform-audit-toggle',
    );
    expect(toggleButtons[0].props['aria-expanded']).toBe(true);
    expect(
      collectElements(tree, (el) => el.type === 'dl' && el.props.className === 'platform-audit-details'),
    ).toHaveLength(1);

    const workspaceRadio = collectElements(
      tree,
      (el) =>
        el.type === 'button'
        && el.props.role === 'radio'
        && typeof el.props.id === 'string'
        && el.props.id.endsWith('-seg-workspace'),
    );
    expect(workspaceRadio).toHaveLength(1);
    (workspaceRadio[0].props.onClick as () => void)();

    renderPanel();
    await Promise.resolve();
    await Promise.resolve();

    tree = renderPanel();
    expect(harness.fetchPlatformAudit).toHaveBeenCalledWith('account', undefined);
    expect(harness.fetchPlatformAudit).toHaveBeenCalledWith('workspace', undefined);

    toggleButtons = collectElements(
      tree,
      (el) => el.type === 'button' && el.props.className === 'platform-audit-toggle',
    );
    expect(toggleButtons).toHaveLength(1);
    expect(toggleButtons[0].props['aria-expanded']).toBe(false);
    expect(
      collectElements(tree, (el) => el.type === 'dl' && el.props.className === 'platform-audit-details'),
    ).toHaveLength(0);
  });
});

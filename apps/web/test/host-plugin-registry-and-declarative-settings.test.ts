/**
 * Host Plugin UI Registry & Declarative Settings Renderer tests.
 * Covers synthetic declarative plugin fixtures, all 6 constrained field types,
 * validation & XSS safety, lazy sheet isolation, and disabled-plugin stage fallback.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, isValidElement, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

type EffectEntry = { deps?: readonly unknown[]; cleanup?: (() => void) | void };
type PendingEffect = { index: number; create: () => void | (() => void); deps?: readonly unknown[] };
type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<EffectEntry | undefined>;
  pendingEffects: PendingEffect[];
  stateDirty: boolean;
};

const harnessState = vi.hoisted(() => ({ active: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId() {
      return harnessState.active ? ':r0:' : actual.useId();
    },
    useState<T>(initial: T | (() => T)) {
      const h = harnessState.active;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prevVal = h.states[idx] as T;
        const nextVal = typeof next === 'function' ? (next as (prev: T) => T)(prevVal) : next;
        if (!Object.is(prevVal, nextVal)) {
          h.states[idx] = nextVal;
          h.stateDirty = true;
        }
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = harnessState.active;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [], stateDirty: false };
}

function renderFormTree(
  h: HookHarness,
  props: Parameters<typeof DeclarativePluginSettingsForm>[0],
): ReactElement {
  let tree!: ReactElement;
  for (let pass = 0; pass < 4; pass += 1) {
    h.stateDirty = false;
    harnessState.active = h;
    h.cursor = 0;
    try {
      tree = DeclarativePluginSettingsForm(props) as ReactElement;
    } finally {
      harnessState.active = null;
    }
    const items = h.pendingEffects.splice(0, h.pendingEffects.length);
    for (const item of items) {
      const prev = h.effects[item.index];
      const changed = !prev || !prev.deps || !item.deps || prev.deps.length !== item.deps.length
        || prev.deps.some((v, i) => !Object.is(v, item.deps?.[i]));
      if (changed) {
        prev?.cleanup?.();
        h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
      }
    }
    if (!h.stateDirty) break;
  }
  return tree;
}

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
  } else if (isValidElement(node)) {
    out.push(node);
    if (node.type === SettingsFieldRow) {
      collectElements(SettingsFieldRow(node.props as Parameters<typeof SettingsFieldRow>[0]), out);
    } else {
      const props = node.props as { children?: ReactNode };
      if (props?.children !== undefined) collectElements(props.children, out);
    }
  }
  return out;
}

function findElement(
  tree: ReactElement,
  predicate: (el: ReactElement) => boolean,
): ReactElement | undefined {
  return collectElements(tree).find(predicate);
}
import type { PluginSettingsFieldDescriptor } from '@osmat/protocol';
import { SettingsFieldRow } from '../src/components/Primitives';
import {
  createHostPluginRegistry,
  type HostPluginEntry,
} from '../src/plugins/registry';
import {
  DeclarativePluginSettingsForm,
  buildInitialDeclarativeValues,
  isValidPluginHttpUrl,
  validateDeclarativePluginSettings,
} from '../src/plugins/DeclarativePluginSettingsForm';
import { SettingsPluginsPanel } from '../src/components/SettingsPluginsAndSystemPanels';
import { SettingsUsagePanel } from '../src/components/SettingsUsagePanel';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import type { OsmatProductStore } from '../src/types/product';
import {
  pruneDisabledPluginStageTrail,
  resolveEffectivePrimaryStage,
  shouldResetDisabledPluginStage,
} from '../src/utils/pluginStageGuard';
import {
  readPersistedStageState,
  writePersistedStageState,
} from '../src/utils/experienceContinuity';

const ALL_SIX_FIELDS: PluginSettingsFieldDescriptor[] = [
  {
    key: 'enabled',
    type: 'boolean',
    label: '启用同步',
    labelEn: 'Enable Sync',
    description: '开启后定时拉取只读指标',
    descriptionEn: 'Poll read-only metrics periodically',
    defaultValue: true,
  },
  {
    key: 'workspaceTag',
    type: 'text',
    label: '工作区标签',
    labelEn: 'Workspace Tag',
    placeholder: 'default',
    required: true,
    defaultValue: 'alpha',
  },
  {
    key: 'endpointUrl',
    type: 'url',
    label: '服务地址',
    labelEn: 'Endpoint URL',
    required: true,
    allowHttp: false,
    defaultValue: 'https://plugin.example.test/api',
  },
  {
    key: 'apiToken',
    type: 'secret',
    label: '访问令牌',
    labelEn: 'API Token',
    placeholder: 'sk-...',
  },
  {
    key: 'region',
    type: 'select',
    label: '区域',
    labelEn: 'Region',
    defaultValue: 'cn',
    options: [
      { value: 'cn', label: '中国区', labelEn: 'China' },
      { value: 'global', label: '国际区', labelEn: 'Global' },
    ],
  },
  {
    key: 'pollIntervalSec',
    type: 'number',
    label: '轮询间隔（秒）',
    labelEn: 'Poll Interval (s)',
    min: 5,
    max: 300,
    step: 5,
    required: true,
    defaultValue: 30,
  },
];

function createSyntheticPluginEntry(overrides?: {
  id?: string;
  installed?: boolean;
  enabled?: boolean;
  configLoaded?: boolean;
  capabilities?: string[];
  order?: number;
}): HostPluginEntry {
  const id = overrides?.id ?? 'acme-radar';
  const enabled = overrides?.enabled ?? true;
  const order = overrides?.order ?? 15;
  return {
    id,
    configLoaded: overrides?.configLoaded ?? true,
    keywords: ['acme', 'radar', 'telemetry'],
    manifest: {
      id,
      name: 'Acme Radar Plugin',
      version: '1.2.0',
      category: 'observability',
      installed: overrides?.installed ?? true,
      enabled,
      status: enabled ? 'ready' : 'disabled',
      description: 'Synthetic declarative plugin for host registry verification',
      capabilities: overrides?.capabilities ?? ['telemetry', 'stage'],
      settingsFields: ALL_SIX_FIELDS,
      uiSlots: [
        {
          slot: 'settings',
          label: 'Acme Radar 插件',
          labelEn: 'Acme Radar Plugin',
          description: '声明式配置示例插件',
          descriptionEn: 'Declarative settings fixture plugin',
          requiresEnabled: false,
          order,
        },
        {
          slot: 'usage',
          label: 'Acme Radar 用量',
          labelEn: 'Acme Radar Usage',
          description: '查看 Acme Radar 指标',
          descriptionEn: 'Inspect Acme Radar metrics',
          requiresEnabled: false,
          order,
        },
        {
          slot: 'header',
          label: 'Acme Radar',
          labelEn: 'Acme Radar',
          requiresEnabled: true,
          order,
        },
        {
          slot: 'stage',
          label: 'Acme Radar',
          labelEn: 'Acme Radar',
          requiresEnabled: true,
          order,
        },
      ],
    },
    settings: {
      values: {
        enabled: true,
        workspaceTag: 'prod-1',
        endpointUrl: 'https://radar.example.test',
        apiToken: 'secret-token-value',
        region: 'global',
        pollIntervalSec: 45,
      },
      onSaveValues: () => true,
    },
    usage: {
      badge: (isEn) => ({ value: isEn ? 'Active' : '运行中', tone: 'ok' }),
      render: ({ isEn }) =>
        createElement(
          'div',
          { 'data-synthetic-usage': id },
          isEn ? 'Acme Radar Telemetry Body' : 'Acme Radar 遥测内容',
        ),
    },
    header: {
      ariaLabel: '打开 Acme Radar',
      ariaLabelEn: 'Open Acme Radar',
      title: 'Acme Radar 控制台',
      titleEn: 'Acme Radar Console',
      stageTitle: 'Acme Radar',
      stageTitleEn: 'Acme Radar',
    },
    stage: {
      loadingLabel: '正在加载 Acme Radar…',
      loadingLabelEn: 'Loading Acme Radar…',
      render: () => createElement('div', { 'data-synthetic-stage': id }, 'Acme Radar Stage'),
    },
  };
}

describe('HostPluginRegistry', () => {
  it('resolves slots by installed state, enabled state, capability, and order', () => {
    const first = createSyntheticPluginEntry({ id: 'beta', enabled: true, order: 20, capabilities: ['stage'] });
    const second = createSyntheticPluginEntry({
      id: 'alpha',
      enabled: true,
      order: 5,
      capabilities: ['telemetry', 'stage'],
    });
    const disabled = createSyntheticPluginEntry({
      id: 'gamma',
      enabled: false,
      order: 1,
      capabilities: ['telemetry', 'stage'],
    });
    const uninstalled = createSyntheticPluginEntry({
      id: 'ghost',
      installed: false,
      enabled: true,
      order: 0,
      capabilities: ['telemetry', 'stage'],
    });

    const registry = createHostPluginRegistry([first, second, disabled, uninstalled]);

    expect(registry.listInstalled().map((p) => p.id)).toEqual(['beta', 'alpha', 'gamma']);
    expect(registry.listEnabled().map((p) => p.id)).toEqual(['beta', 'alpha']);
    expect(registry.resolveSlots('header').map((p) => p.id)).toEqual(['alpha', 'beta']);
    expect(registry.resolveSlots('stage', { requiredCapability: 'telemetry' }).map((p) => p.id)).toEqual(['alpha']);
    expect(registry.resolveSlots('settings').map((p) => p.id)).toEqual(['gamma', 'alpha', 'beta']);
    expect(registry.resolveSlots('header', { includeDisabled: true }).map((p) => p.id)).toEqual([
      'gamma',
      'alpha',
      'beta',
    ]);
    expect(registry.isPluginEnabled('alpha')).toBe(true);
    expect(registry.isPluginEnabled('gamma')).toBe(false);
    expect(registry.isPluginEnabled('ghost')).toBe(false);
    expect(registry.resolveStageDocumentTitle('alpha', 'en')).toBe('Acme Radar | Osmat');
  });

  it('supports dynamic register/unregister and nested settings subview lookup', () => {
    const registry = createHostPluginRegistry();
    const plugin = createSyntheticPluginEntry({ id: 'custom-sync' });
    plugin.settings = {
      ...plugin.settings,
      subViews: [
        {
          id: 'custom-sync-audit',
          parentId: 'custom-sync',
          title: '审计日志',
          titleEn: 'Audit Log',
          render: () => createElement('div', null, 'Audit'),
        },
      ],
    };

    const dispose = registry.register(plugin);
    expect(registry.findSettingsSubView('custom-sync')?.plugin.id).toBe('custom-sync');
    const nested = registry.findSettingsSubView('custom-sync-audit');
    expect(nested?.parentId).toBe('custom-sync');
    expect(nested?.subView?.id).toBe('custom-sync-audit');

    dispose();
    expect(registry.get('custom-sync')).toBeUndefined();
    expect(registry.findSettingsSubView('custom-sync-audit')).toBeNull();
  });
});

describe('DeclarativePluginSettingsForm & validation', () => {
  it('never echoes a stored secret, and rejects invalid types, lengths and credential URLs', () => {
    const fields: PluginSettingsFieldDescriptor[] = [
      { key: 'token', type: 'secret', label: 'Token', defaultValue: 'fixture-default' },
      { key: 'name', type: 'text', label: 'Name', minLength: 2, maxLength: 5 },
      { key: 'flag', type: 'boolean', label: 'Flag' },
      { key: 'count', type: 'number', label: 'Count' },
    ];
    const initialValues = { token: 'fixture-previous' };
    const html = renderToStaticMarkup(createElement(DeclarativePluginSettingsForm, {
      fields, initialValues, pluginId: 'test', isEn: true,
    }));
    expect(html).not.toContain('fixture-previous');
    expect(html).not.toContain('fixture-default');
    expect(html).toContain('Clear saved secret');
    expect(isValidPluginHttpUrl('https://name@example.com')).toBe(false);
    const errors = validateDeclarativePluginSettings(fields, { flag: 'false', name: 'x', count: true });
    expect(Object.keys(errors).sort()).toEqual(['count', 'flag', 'name']);
  });
  it('renders all 6 constrained field types with native primitives and escapes untrusted text', () => {
    const xssFields: PluginSettingsFieldDescriptor[] = [
      ...ALL_SIX_FIELDS,
      {
        key: 'untrustedNote',
        type: 'text',
        label: '<script>alert(1)</script>Note',
        description: '<img src=x onerror=alert(2)>',
        defaultValue: '<svg onload=alert(3)>',
      },
    ];
    const html = renderToStaticMarkup(
      createElement(DeclarativePluginSettingsForm, {
        pluginId: 'acme-radar',
        fields: xssFields,
        isEn: true,
        onSave: () => true,
      }),
    );

    expect(html).toContain('data-declarative-plugin-form="acme-radar"');
    expect(html).toContain('role="switch"');
    expect(html).toContain('type="text"');
    expect(html).toContain('type="url"');
    expect(html).toContain('type="password"');
    expect(html).toContain('<select');
    expect(html).toContain('type="number"');
    expect(html).toContain('Save Settings');
    // Verify HTML/script injection is escaped, never executed as raw HTML
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img src=x onerror=alert(2)>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;Note');
  });

  it('validates required fields, HTTP(S) URL schemes, select options, and number bounds', () => {
    expect(isValidPluginHttpUrl('https://example.com', false)).toBe(true);
    expect(isValidPluginHttpUrl('http://example.com', false)).toBe(false);
    expect(isValidPluginHttpUrl('http://127.0.0.1:3425', true)).toBe(true);
    expect(isValidPluginHttpUrl('javascript:alert(1)', true)).toBe(false);

    const defaults = buildInitialDeclarativeValues(ALL_SIX_FIELDS);
    expect(validateDeclarativePluginSettings(ALL_SIX_FIELDS, defaults, true)).toEqual({});

    const badErrors = validateDeclarativePluginSettings(
      ALL_SIX_FIELDS,
      {
        enabled: true,
        workspaceTag: '   ',
        endpointUrl: 'http://insecure.example.test',
        apiToken: '',
        region: 'mars',
        pollIntervalSec: 999,
      },
      true,
    );

    expect(badErrors.workspaceTag).toContain('required');
    expect(badErrors.endpointUrl).toContain('HTTPS');
    expect(badErrors.region).toContain('Invalid option');
    expect(badErrors.pollIntervalSec).toContain('at most 300');
  });

  it('keeps apps/web/src/plugins free of raw HTML or dynamic code execution sinks', () => {
    const files = [
      'apps/web/src/plugins/registry.ts',
      'apps/web/src/plugins/DeclarativePluginSettingsForm.tsx',
      'apps/web/src/plugins/builtinAdapters.tsx',
      'apps/web/src/plugins/HostPluginStages.tsx',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(process.cwd(), rel), 'utf8');
      expect(src).not.toMatch(/dangerouslySetInnerHTML|\beval\s*\(|new\s+Function\s*\(|<iframe\b/i);
    }
  });

  it('preserves unsaved drafts, reveal toggles, clear state, and errors across equal-value and dirty re-renders', () => {
    const h = createHookHarness();
    const baseValues = {
      enabled: true,
      workspaceTag: 'prod-1',
      endpointUrl: 'https://radar.example.test',
      apiToken: 'stored-secret',
      region: 'cn',
      pollIntervalSec: 30,
    };
    const cloneFields = () => ALL_SIX_FIELDS.map((f) => ({ ...f, options: f.options?.map((o) => ({ ...o })) }));

    let tree = renderFormTree(h, {
      pluginId: 'acme-radar',
      fields: cloneFields(),
      initialValues: { ...baseValues },
      isEn: true,
      onSave: () => true,
    });

    // Clean form: toggle Show without editing values, then re-render with equal-value fresh refs
    const showBtn = findElement(tree, (el) => el.type === 'button' && (el.props as { children?: unknown }).children === 'Show');
    expect(showBtn).toBeDefined();
    (showBtn!.props as { onClick: () => void }).onClick();
    tree = renderFormTree(h, {
      pluginId: 'acme-radar',
      fields: cloneFields(),
      initialValues: { ...baseValues },
      isEn: true,
      onSave: () => true,
    });
    const secretAfterReveal = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiToken');
    expect((secretAfterReveal?.props as { type?: string }).type).toBe('text');

    // Edit text to invalid empty, toggle Clear saved secret, and submit to trigger validation error
    const tagInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'workspaceTag');
    (tagInput!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({ target: { value: '   ' } });
    const clearBtn = findElement(tree, (el) => el.type === 'button' && (el.props as { children?: unknown }).children === 'Clear saved secret');
    (clearBtn!.props as { onClick: () => void }).onClick();
    tree = renderFormTree(h, {
      pluginId: 'acme-radar',
      fields: cloneFields(),
      initialValues: { ...baseValues },
      isEn: true,
      onSave: () => true,
    });
    (tree.props as { onSubmit: (e: FormEvent) => void }).onSubmit({ preventDefault: () => {} } as FormEvent);

    // Re-render with DIFFERENT initialValues while dirty: draft, reveal, clear, and errors must survive
    tree = renderFormTree(h, {
      pluginId: 'acme-radar',
      fields: cloneFields(),
      initialValues: { ...baseValues, workspaceTag: 'background-refresh' },
      isEn: true,
      onSave: () => true,
    });
    const tagAfterRefresh = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'workspaceTag');
    const secretAfterRefresh = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiToken');
    const alertAfterRefresh = findElement(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect((tagAfterRefresh?.props as { value?: string }).value).toBe('   ');
    expect((secretAfterRefresh?.props as { type?: string }).type).toBe('text');
    expect((secretAfterRefresh?.props as { disabled?: boolean }).disabled).toBe(true);
    expect(alertAfterRefresh).toBeDefined();
  });

  it('resets all state on pluginId switch, adopts new initialValues when clean, and keeps dirty draft when onSave returns false', async () => {
    const h = createHookHarness();
    const initialA = {
      enabled: true,
      workspaceTag: 'alpha-1',
      endpointUrl: 'https://a.example.test',
      apiToken: '',
      region: 'cn',
      pollIntervalSec: 30,
    };

    const form = { pluginId: 'plugin-a', fields: ALL_SIX_FIELDS, isEn: true, onSave: () => true };
    const updated = { ...initialA, workspaceTag: 'alpha-2' };
    const changed = { ...initialA, workspaceTag: 'server-changed' };
    renderFormTree(h, { ...form, initialValues: initialA });
    let tree = renderFormTree(h, { ...form, initialValues: updated });
    expect((findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'workspaceTag')?.props as { value?: string }).value).toBe('alpha-2');

    // 2. Failed save (onSave -> false) keeps dirty draft across subsequent parent re-renders
    const failingSave = vi.fn(async () => false);
    const tagInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'workspaceTag');
    (tagInput!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({ target: { value: 'draft-retry' } });
    tree = renderFormTree(h, { ...form, initialValues: updated, onSave: failingSave });
    (tree.props as { onSubmit: (e: FormEvent) => void }).onSubmit({ preventDefault: () => {} } as FormEvent);
    await Promise.resolve();
    await Promise.resolve();
    expect(failingSave).toHaveBeenCalledTimes(1);

    tree = renderFormTree(h, { ...form, initialValues: changed, onSave: failingSave });
    expect((findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'workspaceTag')?.props as { value?: string }).value).toBe('draft-retry');

    // 3. Successful save (onSave -> true) resets dirty flag so subsequent clean updates are adopted
    const okSave = vi.fn(async () => true);
    const toast = vi.fn();
    tree = renderFormTree(h, { ...form, initialValues: changed, onSave: okSave, onToast: toast });
    (tree.props as { onSubmit: (e: FormEvent) => void }).onSubmit({ preventDefault: () => {} } as FormEvent);
    await Promise.resolve();
    await Promise.resolve();
    expect(okSave).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith('Plugin settings saved.');

    tree = renderFormTree(h, {
      ...form,
      initialValues: { ...initialA, workspaceTag: 'post-save-sync' },
      onSave: okSave,
    });
    expect((findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'workspaceTag')?.props as { value?: string }).value).toBe('post-save-sync');

    // 4. Switching pluginId always resets all state even while dirty
    const tagBeforeSwitch = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'workspaceTag');
    (tagBeforeSwitch!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({ target: { value: 'dirty-before-switch' } });
    const showBeforeSwitch = findElement(tree, (el) => el.type === 'button' && (el.props as { children?: unknown }).children === 'Show');
    (showBeforeSwitch!.props as { onClick: () => void }).onClick();
    tree = renderFormTree(h, {
      pluginId: 'plugin-b',
      fields: ALL_SIX_FIELDS,
      initialValues: { ...initialA, workspaceTag: 'beta-1' },
      isEn: true,
      onSave: () => true,
    });
    expect((findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'workspaceTag')?.props as { value?: string }).value).toBe('beta-1');
    expect((findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiToken')?.props as { type?: string }).type).toBe('password');
  });

  it('does not overwrite the next plugin or toast when the previous save finishes late', async () => {
    const harness = createHookHarness();
    const fields = ALL_SIX_FIELDS.filter((field) => field.key === 'workspaceTag');
    const toast = vi.fn();
    let finish!: (ok: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { finish = resolve; });
    const first = renderFormTree(harness, {
      pluginId: 'plugin-a', fields, isEn: true, initialValues: { workspaceTag: 'alpha-1' },
      onSave: () => pending, onToast: toast,
    });
    (first.props as { onSubmit: (event: FormEvent) => void }).onSubmit({ preventDefault() {} } as FormEvent);
    const second = {
      pluginId: 'plugin-b', fields, isEn: true, initialValues: { workspaceTag: 'beta-1' },
      onSave: () => true,
    };
    const next = renderFormTree(harness, second);
    expect(findElement(next, (element) => element.type === 'input')?.props).toMatchObject({ disabled: false });
    finish(true);
    await pending;
    const current = renderFormTree(harness, second);
    expect(findElement(current, (element) => element.type === 'input')?.props).toMatchObject({ value: 'beta-1' });
    expect(toast).not.toHaveBeenCalled();
  });

  it('applies declarative-secret-row wrapping class and preserves Tab order for secret controls', () => {
    const html = renderToStaticMarkup(
      createElement(DeclarativePluginSettingsForm, {
        pluginId: 'acme-radar',
        fields: ALL_SIX_FIELDS,
        isEn: true,
        onSave: () => true,
      }),
    );
    expect(html).toContain('class="settings-field-row-head declarative-secret-row"');
    const inputIdx = html.indexOf('name="apiToken"');
    const showIdx = html.indexOf('>Show</button>');
    const clearIdx = html.indexOf('>Clear saved secret</button>');
    expect(inputIdx).toBeGreaterThan(-1);
    expect(showIdx).toBeGreaterThan(inputIdx);
    expect(clearIdx).toBeGreaterThan(showIdx);
  });
});

describe('Host shell slot resolution with synthetic declarative plugin', () => {
  it('renders synthetic declarative plugin in SettingsPluginsPanel, SettingsUsagePanel, and OsmatRemoteHeader', () => {
    const synthetic = createSyntheticPluginEntry({ id: 'acme-radar', enabled: true });
    const registry = createHostPluginRegistry([synthetic]);
    const mockStore = {
      connectionMode: 'local-direct',
      hostCapabilities: { platform: 'web' },
      sessions: [],
      sessionMeta: {},
      selectedSessionId: null,
      activeSession: null,
      workspaces: [],
      connectionState: 'connected',
      busy: false,
      running: false,
      streaming: false,
      activeRun: null,
      lastRun: null,
      pendingApprovals: [],
      sidebarOpen: false,
      setSidebarOpen: vi.fn(),
      setSettingsOpen: vi.fn(),
      createSession: vi.fn(),
    } as unknown as OsmatProductStore;

    const listHtml = renderToStaticMarkup(
      createElement(SettingsPluginsPanel, {
        store: mockStore,
        initialSubView: 'root',
        pluginRegistry: registry,
      }),
    );
    expect(listHtml).toContain('Acme Radar');
    expect(listHtml).toContain('声明式配置示例插件');

    const detailHtml = renderToStaticMarkup(
      createElement(SettingsPluginsPanel, {
        store: mockStore,
        initialSubView: 'acme-radar',
        pluginRegistry: registry,
      }),
    );
    expect(detailHtml).toContain('data-declarative-plugin-form="acme-radar"');
    expect(detailHtml).toContain('https://radar.example.test');

    const usageHtml = renderToStaticMarkup(
      createElement(SettingsUsagePanel, {
        store: mockStore,
        subView: 'acme-radar',
        onNavigate: vi.fn(),
        pluginRegistry: registry,
        onOpenPluginConfig: vi.fn(),
      }),
    );
    expect(usageHtml).toContain('data-synthetic-usage="acme-radar"');
    expect(usageHtml).toContain('Acme Radar');

    const headerHtml = renderToStaticMarkup(
      createElement(OsmatRemoteHeader, {
        store: mockStore,
        pluginRegistry: registry,
        primaryStage: 'local',
        onSwitchStage: vi.fn(),
        onOpenRemoteSession: vi.fn(),
        isMobile: false,
        inTauriHost: false,
        themeMode: 'light',
        onToggleQuickTheme: vi.fn(),
      }),
    );
    expect(headerHtml).toContain('Acme Radar');
  });

  it('keeps plugin sheets and plugin CSS out of SettingsPluginsAndSystemPanels static imports', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'apps/web/src/components/SettingsPluginsAndSystemPanels.tsx'),
      'utf8',
    );
    expect(src).not.toContain('MagpiePluginSheet');
    expect(src).not.toContain('DovetPluginSheet');
    expect(src).not.toContain('magpie-plugin.css');
    expect(src).not.toContain('dovet-stage.css');
    expect(src).not.toContain('dovet-overlays.css');
  });
});

describe('Disabled-plugin stage fallback & persisted stage continuity', () => {
  it('falls back to local and prunes stageTrail when a synthetic plugin is disabled', () => {
    const enabledRegistry = createHostPluginRegistry([
      createSyntheticPluginEntry({ id: 'acme-radar', enabled: true, configLoaded: true }),
    ]);
    expect(resolveEffectivePrimaryStage('acme-radar', enabledRegistry)).toBe('acme-radar');

    const disabledRegistry = createHostPluginRegistry([
      createSyntheticPluginEntry({ id: 'acme-radar', enabled: false, configLoaded: true }),
    ]);
    expect(resolveEffectivePrimaryStage('acme-radar', disabledRegistry)).toBe('local');
    expect(shouldResetDisabledPluginStage('acme-radar', ['acme-radar'])).toBe(true);
    expect(shouldResetDisabledPluginStage('local', ['acme-radar'])).toBe(false);

    expect(
      pruneDisabledPluginStageTrail(
        [
          { stage: 'local' },
          { stage: 'acme-radar', plugin: 'acme-radar' },
          { stage: 'local' },
        ],
        new Set(['acme-radar']),
      ),
    ).toEqual([{ stage: 'local' }, { stage: 'local' }]);
  });

  it('preserves valid custom plugin stage IDs in persisted stage state and sanitizes unsafe strings', () => {
    const storeMap = new Map<string, string>();
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        localStorage: {
          getItem: (k: string) => storeMap.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storeMap.set(k, v);
          },
          removeItem: (k: string) => {
            storeMap.delete(k);
          },
        },
      },
    });
    try {
      writePersistedStageState({
        stage: 'acme-radar',
        lastRemoteTarget: null,
        lastLocalSessionId: null,
      });
      expect(readPersistedStageState().stage).toBe('acme-radar');

      writePersistedStageState({
        stage: '<script>bad</script>',
        lastRemoteTarget: null,
        lastLocalSessionId: null,
      });
      expect(readPersistedStageState().stage).toBe('local');
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: prevWindow,
      });
    }
  });
});

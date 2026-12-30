/**
 * Declarative Plugin Settings saved-secret validation & lifecycle tests.
 * Covers required secret validation, post-save unrelated edits, host-provided savedSecrets,
 * replacement length checks, whitespace-only omission, failed-save retention, optional secret
 * clearing, and pluginId switch / stale save isolation.
 * Author: Tanner
 */
import { isValidElement, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { PluginSettingsFieldDescriptor, PluginSettingsValues } from '@osmat/protocol';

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

import {
  DeclarativePluginSettingsForm,
  validateDeclarativePluginSettings,
} from '../src/plugins/DeclarativePluginSettingsForm';
import { SettingsFieldRow } from '../src/components/Primitives';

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

function submitForm(tree: ReactElement): void {
  (tree.props as { onSubmit: (e: FormEvent) => void }).onSubmit({ preventDefault: () => {} } as FormEvent);
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

const SECRET_FIELDS: PluginSettingsFieldDescriptor[] = [
  { key: 'enabled', type: 'boolean', label: '启用', labelEn: 'Enabled', defaultValue: false },
  {
    key: 'apiKey',
    type: 'secret',
    label: 'API 密钥',
    labelEn: 'API Key',
    required: true,
    minLength: 6,
    maxLength: 32,
  },
  {
    key: 'backupSecret',
    type: 'secret',
    label: '备用密钥',
    labelEn: 'Backup Secret',
    required: false,
    minLength: 4,
  },
];

describe('validateDeclarativePluginSettings savedSecrets support', () => {
  it('rejects empty required secrets when not saved and allows them when listed in savedSecrets', () => {
    const unsavedErrors = validateDeclarativePluginSettings(
      SECRET_FIELDS,
      { enabled: true, apiKey: '', backupSecret: '' },
      true,
    );
    expect(unsavedErrors.apiKey).toBe('API Key is required.');

    expect(
      validateDeclarativePluginSettings(
        SECRET_FIELDS,
        { enabled: true, apiKey: '', backupSecret: '' },
        true,
        ['apiKey'],
      ),
    ).toEqual({});

    expect(
      validateDeclarativePluginSettings(
        SECRET_FIELDS,
        { enabled: true, apiKey: '   ', backupSecret: '' },
        true,
        new Set(['apiKey']),
      ),
    ).toEqual({});
  });

  it('keeps minLength and maxLength validation active for non-empty replacement secrets', () => {
    const tooShort = validateDeclarativePluginSettings(
      SECRET_FIELDS,
      { enabled: true, apiKey: '123', backupSecret: '' },
      true,
      ['apiKey'],
    );
    expect(tooShort.apiKey).toBe('Invalid length for API Key.');

    const tooLong = validateDeclarativePluginSettings(
      SECRET_FIELDS,
      { enabled: true, apiKey: 'x'.repeat(33), backupSecret: '' },
      true,
      new Set(['apiKey']),
    );
    expect(tooLong.apiKey).toBe('Invalid length for API Key.');

    const validReplacement = validateDeclarativePluginSettings(
      SECRET_FIELDS,
      { enabled: true, apiKey: 'sk-valid-123', backupSecret: '' },
      true,
      ['apiKey'],
    );
    expect(validReplacement).toEqual({});
  });
});

describe('DeclarativePluginSettingsForm saved secret tracking', () => {
  it('blocks initial empty required secret, then allows unrelated edits after a successful save', async () => {
    const h = createHookHarness();
    const onSave = vi.fn(async (_values: PluginSettingsValues, _cleared: readonly string[]) => true);
    const props = {
      pluginId: 'secret-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      isEn: true,
      onSave,
    };

    // 1. Initial submit with missing required secret is blocked
    let tree = renderFormTree(h, props);
    submitForm(tree);
    tree = renderFormTree(h, props);
    expect(onSave).not.toHaveBeenCalled();
    const initialAlert = findElement(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect((initialAlert?.props as { children?: string }).children).toBe('API Key is required.');

    // 2. Enter required secret and save
    const apiInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (apiInput!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'sk-initial-key' },
    });
    tree = renderFormTree(h, props);
    submitForm(tree);
    await flushMicrotasks();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: false, apiKey: 'sk-initial-key' }, []);

    // 3. Re-render after save: secret input is blanked, toggle unrelated boolean, and save again
    tree = renderFormTree(h, props);
    const blankedInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    expect((blankedInput?.props as { value?: string }).value).toBe('');

    const switchRow = findElement(tree, (el) => typeof (el.props as { checked?: unknown }).checked === 'boolean');
    (switchRow!.props as { onChange: (next: boolean) => void }).onChange(true);
    tree = renderFormTree(h, props);
    submitForm(tree);
    await flushMicrotasks();

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: true }, []);
  });

  it('preserves host-provided savedSecrets, omits whitespace-only secret inputs, and validates replacement lengths', async () => {
    const h = createHookHarness();
    const onSave = vi.fn(async (_values: PluginSettingsValues, _cleared: readonly string[]) => true);
    const props = {
      pluginId: 'host-secret-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      savedSecrets: ['apiKey'],
      isEn: true,
      onSave,
    };

    let tree = renderFormTree(h, props);
    // Whitespace-only input should not overwrite stored secret and should be omitted
    const apiInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (apiInput!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: '    ' },
    });
    const switchRow = findElement(tree, (el) => typeof (el.props as { checked?: unknown }).checked === 'boolean');
    (switchRow!.props as { onChange: (next: boolean) => void }).onChange(true);
    tree = renderFormTree(h, props);
    submitForm(tree);
    await flushMicrotasks();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: true }, []);

    // Non-empty replacement secret still enforces minLength
    tree = renderFormTree(h, { ...props, initialValues: { enabled: true } });
    const replacementInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (replacementInput!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'abc' },
    });
    tree = renderFormTree(h, { ...props, initialValues: { enabled: true } });
    submitForm(tree);
    tree = renderFormTree(h, { ...props, initialValues: { enabled: true } });

    expect(onSave).toHaveBeenCalledTimes(1);
    const lengthAlert = findElement(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect((lengthAlert?.props as { children?: string }).children).toBe('Invalid length for API Key.');
  });

  it('retains prior saved-secret state when onSave returns false and clears optional secrets only on success', async () => {
    const h = createHookHarness();
    let shouldSucceed = false;
    const onSave = vi.fn(async (_values: PluginSettingsValues, _cleared: readonly string[]) => shouldSucceed);
    const props = {
      pluginId: 'retry-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      savedSecrets: ['apiKey', 'backupSecret'],
      isEn: true,
      onSave,
    };

    // 1. Mark optional secret for clearing, fail save -> cleared state & draft stay intact
    let tree = renderFormTree(h, props);
    const clearBtn = findElement(
      tree,
      (el) => el.type === 'button' && (el.props as { children?: unknown }).children === 'Clear saved secret',
    );
    expect(clearBtn).toBeDefined();
    (clearBtn!.props as { onClick: () => void }).onClick();
    tree = renderFormTree(h, props);
    submitForm(tree);
    await flushMicrotasks();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: false }, ['backupSecret']);

    // Input remains disabled (still pending clear) because save returned false
    tree = renderFormTree(h, props);
    const backupInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'backupSecret');
    expect((backupInput?.props as { disabled?: boolean }).disabled).toBe(true);

    // 2. Retry with success -> optional secret is cleared, required apiKey remains saved
    shouldSucceed = true;
    submitForm(tree);
    await flushMicrotasks();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: false }, ['backupSecret']);

    tree = renderFormTree(h, { ...props, savedSecrets: ['apiKey'] });
    const backupAfterSuccess = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'backupSecret');
    expect((backupAfterSuccess?.props as { disabled?: boolean }).disabled).toBe(false);

    // Subsequent unrelated edit still passes because required apiKey stayed saved
    const switchRow = findElement(tree, (el) => typeof (el.props as { checked?: unknown }).checked === 'boolean');
    (switchRow!.props as { onChange: (next: boolean) => void }).onChange(true);
    tree = renderFormTree(h, { ...props, savedSecrets: ['apiKey'] });
    submitForm(tree);
    await flushMicrotasks();
    expect(onSave).toHaveBeenCalledTimes(3);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: true }, []);
  });

  it('does not mark an unsaved required secret as saved when onSave fails', async () => {
    const h = createHookHarness();
    const onSave = vi.fn(async () => false);
    const props = {
      pluginId: 'fail-initial-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      isEn: true,
      onSave,
    };

    let tree = renderFormTree(h, props);
    const apiInput = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (apiInput!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'sk-failed-save' },
    });
    tree = renderFormTree(h, props);
    submitForm(tree);
    await flushMicrotasks();
    expect(onSave).toHaveBeenCalledTimes(1);

    // Clear the input back to empty and submit -> must still fail required validation
    tree = renderFormTree(h, props);
    const apiAfterFail = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (apiAfterFail!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: '' },
    });
    tree = renderFormTree(h, props);
    submitForm(tree);
    tree = renderFormTree(h, props);

    expect(onSave).toHaveBeenCalledTimes(1);
    const alert = findElement(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect((alert?.props as { children?: string }).children).toBe('API Key is required.');
  });

  it('resets saved secrets on pluginId switch and ignores stale resolves from the previous plugin', async () => {
    const h = createHookHarness();
    let resolvePending!: (ok: boolean) => void;
    const pendingSave = new Promise<boolean>((resolve) => {
      resolvePending = resolve;
    });
    const saveB = vi.fn(async () => true);

    // Start saving a required secret on plugin-a
    let tree = renderFormTree(h, {
      pluginId: 'plugin-a',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      isEn: true,
      onSave: () => pendingSave,
    });
    const inputA = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    (inputA!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({
      target: { value: 'sk-plugin-a-secret' },
    });
    tree = renderFormTree(h, {
      pluginId: 'plugin-a',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      isEn: true,
      onSave: () => pendingSave,
    });
    submitForm(tree);

    // Switch to plugin-b (which has no saved secret) before plugin-a's save resolves
    const propsB = {
      pluginId: 'plugin-b',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false },
      isEn: true,
      onSave: saveB,
    };
    tree = renderFormTree(h, propsB);

    // Resolve plugin-a's stale save as true
    resolvePending(true);
    await pendingSave;
    await flushMicrotasks();

    // Submitting plugin-b without entering apiKey must still be rejected
    tree = renderFormTree(h, propsB);
    submitForm(tree);
    tree = renderFormTree(h, propsB);

    expect(saveB).not.toHaveBeenCalled();
    const alertB = findElement(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect((alertB?.props as { children?: string }).children).toBe('API Key is required.');
  });

  it('derives saved secrets from non-empty initialValues and adopts clean savedSecrets baseline updates', async () => {
    const h = createHookHarness();
    const onSave = vi.fn(async (_values: PluginSettingsValues, _cleared: readonly string[]) => true);

    // Non-empty secret in initialValues marks apiKey as saved without echoing it into the input
    let tree = renderFormTree(h, {
      pluginId: 'derived-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false, apiKey: 'sk-preloaded' },
      isEn: true,
      onSave,
    });
    const input = findElement(tree, (el) => el.type === 'input' && (el.props as { name?: string }).name === 'apiKey');
    expect((input?.props as { value?: string }).value).toBe('');

    const switchRow = findElement(tree, (el) => typeof (el.props as { checked?: unknown }).checked === 'boolean');
    (switchRow!.props as { onChange: (next: boolean) => void }).onChange(true);
    tree = renderFormTree(h, {
      pluginId: 'derived-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: false, apiKey: 'sk-preloaded' },
      isEn: true,
      onSave,
    });
    submitForm(tree);
    await flushMicrotasks();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenLastCalledWith({ enabled: true }, []);

    // Clean form adopts updated savedSecrets baseline from host (e.g. secret removed externally)
    tree = renderFormTree(h, {
      pluginId: 'derived-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: true },
      savedSecrets: [],
      isEn: true,
      onSave,
    });
    submitForm(tree);
    tree = renderFormTree(h, {
      pluginId: 'derived-plugin',
      fields: SECRET_FIELDS,
      initialValues: { enabled: true },
      savedSecrets: [],
      isEn: true,
      onSave,
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const alert = findElement(tree, (el) => (el.props as { role?: string }).role === 'alert');
    expect((alert?.props as { children?: string }).children).toBe('API Key is required.');
  });
});

describe('DeclarativePluginSettingsForm screen reader accessibility', () => {
  const A11Y_FIELDS: PluginSettingsFieldDescriptor[] = [
    { key: 'enabled', type: 'boolean', label: '启用', labelEn: 'Enabled', description: '开关说明', descriptionEn: 'Toggle description' },
    {
      key: 'region',
      type: 'select',
      label: '区域',
      labelEn: 'Region',
      description: '选择部署区域',
      descriptionEn: 'Choose deployment region',
      required: true,
      options: [{ value: 'cn', label: '中国', labelEn: 'China' }],
    },
    {
      key: 'apiKey',
      type: 'secret',
      label: 'API 密钥',
      labelEn: 'API Key',
      description: '用于接口鉴权',
      descriptionEn: 'Used for API auth',
      required: true,
    },
    {
      key: 'backupSecret',
      type: 'secret',
      label: '备用密钥',
      labelEn: 'Backup Secret',
      required: false,
    },
    {
      key: 'tag',
      type: 'text',
      label: '标签',
      labelEn: 'Tag',
      description: '环境标识',
      descriptionEn: 'Environment identifier',
      required: true,
    },
    {
      key: 'endpoint',
      type: 'url',
      label: '接口地址',
      labelEn: 'Endpoint',
      description: '仅支持 HTTPS',
      descriptionEn: 'HTTPS only',
      allowHttp: false,
      required: true,
    },
    {
      key: 'interval',
      type: 'number',
      label: '轮询间隔',
      labelEn: 'Poll Interval',
      min: 10,
      max: 60,
      required: true,
    },
  ];

  it('updates localized field-specific action labels without contradictory aria-pressed across multiple secret fields', () => {
    const hEn = createHookHarness();
    const enProps = { pluginId: 'a11y-secret', fields: A11Y_FIELDS, isEn: true, onSave: () => true };
    let tree = renderFormTree(hEn, enProps);

    const getSecretInput = (t: ReactElement, name: string) =>
      findElement(t, (el) => el.type === 'input' && (el.props as { name?: string }).name === name);

    const apiReveal = findElement(tree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === 'Show API Key');
    const backupReveal = findElement(tree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === 'Show Backup Secret');
    const backupClear = findElement(tree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === 'Clear saved secret Backup Secret');
    expect(apiReveal?.props).toMatchObject({ children: 'Show' });
    expect((apiReveal?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();
    expect(backupReveal?.props).toMatchObject({ children: 'Show' });
    expect((backupReveal?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();
    expect(backupClear?.props).toMatchObject({ children: 'Clear saved secret' });
    expect((backupClear?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();
    expect((getSecretInput(tree, 'apiKey')?.props as { type?: string }).type).toBe('password');
    expect((getSecretInput(tree, 'backupSecret')?.props as { disabled?: boolean }).disabled).toBe(false);

    // Toggle reveal on apiKey and clear on backupSecret
    (apiReveal!.props as { onClick: () => void }).onClick();
    (backupClear!.props as { onClick: () => void }).onClick();
    tree = renderFormTree(hEn, enProps);

    const apiHide = findElement(tree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === 'Hide API Key');
    const backupStillShow = findElement(tree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === 'Show Backup Secret');
    const backupUndo = findElement(tree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === 'Undo clear Backup Secret');
    expect(apiHide?.props).toMatchObject({ children: 'Hide' });
    expect((apiHide?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();
    expect(backupStillShow?.props).toMatchObject({ children: 'Show' });
    expect((backupStillShow?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();
    expect(backupUndo?.props).toMatchObject({ children: 'Undo clear' });
    expect((backupUndo?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();
    expect((getSecretInput(tree, 'apiKey')?.props as { type?: string }).type).toBe('text');
    expect((getSecretInput(tree, 'backupSecret')?.props as { disabled?: boolean }).disabled).toBe(true);

    // Toggle apiKey back to hidden
    (apiHide!.props as { onClick: () => void }).onClick();
    tree = renderFormTree(hEn, enProps);
    const apiShowAgain = findElement(tree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === 'Show API Key');
    expect(apiShowAgain?.props).toMatchObject({ children: 'Show' });
    expect((apiShowAgain?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();
    expect((getSecretInput(tree, 'apiKey')?.props as { type?: string }).type).toBe('password');

    // Chinese locale field-specific labels
    const hZh = createHookHarness();
    const zhProps = { pluginId: 'a11y-secret', fields: A11Y_FIELDS, isEn: false, onSave: () => true };
    let zhTree = renderFormTree(hZh, zhProps);
    const zhApiReveal = findElement(zhTree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === '显示 API 密钥');
    const zhBackupReveal = findElement(zhTree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === '显示 备用密钥');
    const zhBackupClear = findElement(zhTree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === '清除已存凭据 备用密钥');
    expect(zhApiReveal?.props).toMatchObject({ children: '显示' });
    expect((zhApiReveal?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();
    expect(zhBackupReveal?.props).toMatchObject({ children: '显示' });
    expect((zhBackupReveal?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();
    expect(zhBackupClear?.props).toMatchObject({ children: '清除已存凭据' });
    expect((zhBackupClear?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();

    (zhApiReveal!.props as { onClick: () => void }).onClick();
    (zhBackupClear!.props as { onClick: () => void }).onClick();
    zhTree = renderFormTree(hZh, zhProps);
    const zhApiHide = findElement(zhTree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === '隐藏 API 密钥');
    const zhBackupUndo = findElement(zhTree, (el) => el.type === 'button' && (el.props as { 'aria-label'?: string })['aria-label'] === '撤销清除 备用密钥');
    expect(zhApiHide?.props).toMatchObject({ children: '隐藏' });
    expect((zhApiHide?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();
    expect(zhBackupUndo?.props).toMatchObject({ children: '撤销清除' });
    expect((zhBackupUndo?.props as { 'aria-pressed'?: unknown })['aria-pressed']).toBeUndefined();
  });

  it('wires aria-describedby for descriptions and errors across non-boolean controls and clears error ID on edit', () => {
    const h = createHookHarness();
    const props = {
      pluginId: 'a11y-describedby',
      fields: A11Y_FIELDS,
      initialValues: {
        enabled: true,
        region: 'invalid-region',
        apiKey: '',
        backupSecret: '',
        tag: '',
        endpoint: 'http://insecure.example.test',
        interval: 5,
      },
      isEn: true,
      onSave: () => true,
    };

    // 1. Before validation: fields with description link to -desc, fields without description omit aria-describedby
    let tree = renderFormTree(h, props);
    const getControl = (name: string) => findElement(
      tree,
      (el) => (el.type === 'input' || el.type === 'select') && (el.props as { name?: string }).name === name,
    );

    expect((getControl('region')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBe('r0-region-desc');
    expect((getControl('apiKey')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBe('r0-apiKey-desc');
    expect((getControl('tag')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBe('r0-tag-desc');
    expect((getControl('endpoint')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBe('r0-endpoint-desc');
    expect((getControl('backupSecret')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBeUndefined();
    expect((getControl('interval')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBeUndefined();

    // Hidden description spans exist with matching IDs
    const tagDescSpan = findElement(tree, (el) => el.type === 'span' && (el.props as { id?: string }).id === 'r0-tag-desc');
    expect(tagDescSpan?.props).toMatchObject({ className: 'visually-hidden', children: 'Environment identifier' });
    expect(findElement(tree, (el) => el.type === 'span' && (el.props as { id?: string }).id === 'r0-interval-desc')).toBeUndefined();

    // 2. Submit invalid values: error ID precedes description ID; fields without description link only error ID
    submitForm(tree);
    tree = renderFormTree(h, props);

    expect((getControl('region')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBe('r0-region-error r0-region-desc');
    expect((getControl('apiKey')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBe('r0-apiKey-error r0-apiKey-desc');
    expect((getControl('tag')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBe('r0-tag-error r0-tag-desc');
    expect((getControl('endpoint')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBe('r0-endpoint-error r0-endpoint-desc');
    expect((getControl('interval')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBe('r0-interval-error');
    expect((getControl('backupSecret')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBeUndefined();

    const intervalErrorSpan = findElement(tree, (el) => el.type === 'span' && (el.props as { id?: string }).id === 'r0-interval-error');
    expect(intervalErrorSpan?.props).toMatchObject({ role: 'alert', children: 'Poll Interval must be at least 10.' });

    // 3. Editing a field clears its error and removes the error ID from aria-describedby
    (getControl('tag')!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({ target: { value: 'prod' } });
    (getControl('interval')!.props as { onChange: (e: { target: { value: string } }) => void }).onChange({ target: { value: '20' } });
    tree = renderFormTree(h, props);

    expect((getControl('tag')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBe('r0-tag-desc');
    expect((getControl('tag')?.props as { 'aria-invalid'?: string })['aria-invalid']).toBeUndefined();
    expect((getControl('interval')?.props as { 'aria-describedby'?: string })['aria-describedby']).toBeUndefined();
    expect((getControl('interval')?.props as { 'aria-invalid'?: string })['aria-invalid']).toBeUndefined();
    expect(findElement(tree, (el) => el.type === 'span' && (el.props as { id?: string }).id === 'r0-interval-error')).toBeUndefined();
  });
});

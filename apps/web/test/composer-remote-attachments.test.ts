/**
 * Osmat — AgentHubComposer Remote Attachment Stable IDs, Empty-MIME Inference
 * & Unmount / StrictMode Scope Lifecycle Regression Tests.
 * Covers:
 * 1. Rapid duplicate removal by stable client ID leaves remaining attachments intact.
 * 2. Synchronous `attachmentsRef.current` update on removal frees the 10 MiB envelope budget immediately.
 * 3. `readFileAsRemoteAttachment` reuses `inferImageMediaType` so empty-MIME raster images pass `isRasterImageAttachment`.
 * 4. Wire `RemoteAttachmentPayload` shape stays untouched and preserves object references for post-submit clearing.
 * 5. Unmounting `AgentHubComposer` during pending async `FileReader` suppresses `setAttachments`,
 *    `triggerTactileFeedback`, and error `onToast`, and late post-unmount `onChange` exits early.
 * 6. React StrictMode mount -> cleanup -> remount restores `sessionScopeKeyRef.current` so intake succeeds.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isRasterImageAttachment } from '@xiaoran7/agenthub-remote-core/fold';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ create: () => void | (() => void); deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

const { getActiveHarness, setActiveHarness, triggerTactileFeedbackSpy } = vi.hoisted(() => {
  let harness: HookHarness | null = null;
  return {
    getActiveHarness: () => harness,
    setActiveHarness: (next: HookHarness | null) => {
      harness = next;
    },
    triggerTactileFeedbackSpy: vi.fn(),
  };
});

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId() {
      const h = getActiveHarness();
      if (!h) return actual.useId();
      return `:r${h.cursor++}:`;
    },
    useState<T>(initial: T | (() => T)) {
      const h = getActiveHarness();
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = getActiveHarness();
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = getActiveHarness();
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = getActiveHarness();
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = getActiveHarness();
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = getActiveHarness();
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) {
      const h = getActiveHarness();
      if (!h) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      h.cursor++;
      return getSnapshot();
    },
  };
});

vi.mock('../src/utils/interactionPhysics', () => ({
  triggerTactileFeedback: (...args: unknown[]) => triggerTactileFeedbackSpy(...args),
}));

import {
  AgentHubComposer,
  enqueueAgentHubAttachments,
  readFileAsRemoteAttachment,
  type AgentHubComposerProps,
  type RemoteAttachmentPayload,
} from '../src/components/AgentHubComposer';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  createSerializedAttachmentQueue,
  getRemoteAttachmentClientId,
  inferImageMediaType,
  syncRemoveRemoteAttachmentById,
} from '../src/lib/composerAttachmentIntake';

class MockFileReader {
  result: string | ArrayBuffer | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(file: Blob): void {
    void file.arrayBuffer().then(
      (buffer) => {
        const base64 = Buffer.from(buffer).toString('base64');
        this.result = `data:${file.type || 'application/octet-stream'};base64,${base64}`;
        this.onload?.();
      },
      () => {
        this.onerror?.();
      },
    );
  }
}

describe('AgentHubComposer remote attachment stable IDs and MIME inference', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('removes only the clicked attachment on rapid duplicate clicks by stable client ID', () => {
    const first: RemoteAttachmentPayload = {
      name: 'a.png', media_type: 'image/png', encoding: 'base64', data: 'AQID',
    };
    const second: RemoteAttachmentPayload = {
      name: 'b.png', media_type: 'image/png', encoding: 'base64', data: 'BAUG',
    };
    const duplicateContent: RemoteAttachmentPayload = {
      name: 'a.png', media_type: 'image/png', encoding: 'base64', data: 'AQID',
    };

    const firstId = getRemoteAttachmentClientId(first);
    const secondId = getRemoteAttachmentClientId(second);
    const duplicateId = getRemoteAttachmentClientId(duplicateContent);
    expect(new Set([firstId, secondId, duplicateId]).size).toBe(3);
    expect(getRemoteAttachmentClientId(first)).toBe(firstId);

    // Wire payload shape must remain untouched (no extra enumerable client id field).
    expect(Object.keys(first).sort()).toEqual(['data', 'encoding', 'media_type', 'name']);

    let state: RemoteAttachmentPayload[] = [first, second, duplicateContent];
    const attachmentsRef = { current: state };
    const queuedUpdaters: Array<(prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[]> = [];
    const setAttachments = (updater: (prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[]) => {
      queuedUpdaters.push(updater);
    };

    // Simulate two rapid clicks on the first item before React flushes state.
    syncRemoveRemoteAttachmentById(attachmentsRef, setAttachments, firstId);
    syncRemoveRemoteAttachmentById(attachmentsRef, setAttachments, firstId);

    // Ref is updated synchronously without deleting the shifted second item.
    expect(attachmentsRef.current).toEqual([second, duplicateContent]);

    // Flushing React's queued state updaters converges to the same list and preserves references.
    for (const updater of queuedUpdaters) {
      state = updater(state);
    }
    expect(state).toEqual([second, duplicateContent]);
    expect(state[0]).toBe(second);
    expect(state[1]).toBe(duplicateContent);

    // Post-submit clearing in AgentHubComposerDock relies on object reference inclusion.
    const sent = [second];
    expect(state.filter((file) => !sent.includes(file))).toEqual([duplicateContent]);
  });

  it('updates attachmentsRef synchronously on removal so an immediate re-attach passes the 10 MiB budget', async () => {
    const bigData = 'A'.repeat(5_500_000);
    const firstLarge: RemoteAttachmentPayload = {
      name: 'first-large.png', media_type: 'image/png', encoding: 'base64', data: bigData,
    };
    const firstId = getRemoteAttachmentClientId(firstLarge);

    let state: RemoteAttachmentPayload[] = [firstLarge];
    const attachmentsRef = { current: state };
    const queuedUpdaters: Array<(prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[]> = [];
    const setAttachments = (updater: (prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[]) => {
      queuedUpdaters.push(updater);
    };

    // Remove the large attachment, then immediately enqueue another ~5.5 MiB file before React re-renders.
    syncRemoveRemoteAttachmentById(attachmentsRef, setAttachments, firstId);
    expect(attachmentsRef.current).toHaveLength(0);

    const toasts: string[] = [];
    const accepted = await enqueueAgentHubAttachments(
      [new File([new Uint8Array([1, 2, 3])], 'replacement.png', { type: 'image/png' })],
      {
        queue: createSerializedAttachmentQueue(),
        getAttachments: () => attachmentsRef.current,
        getPromptDraft: () => 'inspect replacement',
        commitAttachments: (next) => {
          attachmentsRef.current = [...attachmentsRef.current, ...next];
          setAttachments((prev) => [...prev, ...next]);
        },
        session: { hubSessionId: 'hub_budget_sync', hostGeneration: 'gen-1' },
        isEn: true,
        onToast: (msg) => toasts.push(msg),
        readFile: async (file) => ({
          name: file.name, media_type: 'image/png', encoding: 'base64', data: bigData,
        }),
      },
    );

    expect(accepted).toBe(true);
    expect(toasts).toEqual([]);
    expect(attachmentsRef.current.map((a) => a.name)).toEqual(['replacement.png']);

    for (const updater of queuedUpdaters) {
      state = updater(state);
    }
    expect(state.map((a) => a.name)).toEqual(['replacement.png']);
  });

  it.each([
    ['DOCKERFILE', 'application/octet-stream', 'FROM alpine'],
    ['makefile', '', 'all:\n\techo ok'],
  ])('encodes small %s attachments as UTF-8', async (name, type, data) => {
    vi.stubGlobal('FileReader', MockFileReader);
    const payload = await readFileAsRemoteAttachment(new File([data], name, { type }));
    expect(payload).toEqual({ name, media_type: 'application/octet-stream', encoding: 'utf8', data });
  });

  it('infers raster image MIME types for empty-MIME files in readFileAsRemoteAttachment', async () => {
    vi.stubGlobal('FileReader', MockFileReader);

    const cases: Array<{ name: string; type: string; expectedMime: string }> = [
      { name: 'camera-shot.png', type: '', expectedMime: 'image/png' },
      { name: 'CAMERA-SHOT.PNG', type: '', expectedMime: 'image/png' },
      { name: 'photo.jpg', type: '', expectedMime: 'image/jpeg' },
      { name: 'photo.jpeg', type: '', expectedMime: 'image/jpeg' },
      { name: 'legacy-mime.jpg', type: 'image/jpg', expectedMime: 'image/jpeg' },
      { name: 'diagram.webp', type: '', expectedMime: 'image/webp' },
      { name: 'anim.gif', type: '', expectedMime: 'image/gif' },
    ];

    for (const tc of cases) {
      const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], tc.name, { type: tc.type });
      expect(inferImageMediaType(file)).toBe(tc.expectedMime);
      const payload = await readFileAsRemoteAttachment(file);
      expect(payload).not.toBeNull();
      expect(payload!.media_type).toBe(tc.expectedMime);
      expect(payload!.encoding).toBe('base64');
      expect(isRasterImageAttachment(payload!)).toBe(true);
    }

    // Non-image binary file with empty MIME still falls back to application/octet-stream.
    const binFile = new File([new Uint8Array([0x00, 0x01, 0x02])], 'archive.bin', { type: '' });
    expect(inferImageMediaType(binFile)).toBeNull();
    const binPayload = await readFileAsRemoteAttachment(binFile);
    expect(binPayload).toEqual({
      name: 'archive.bin',
      media_type: 'application/octet-stream',
      encoding: 'base64',
      data: 'AAEC',
    });
    expect(isRasterImageAttachment(binPayload!)).toBe(false);
  });
});

class ControllableFileReader {
  static pending: ControllableFileReader[] = [];
  result: string | ArrayBuffer | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(_file: Blob): void {
    ControllableFileReader.pending.push(this);
  }

  resolveWith(dataUrl = 'data:image/png;base64,AQID'): void {
    this.result = dataUrl;
    this.onload?.();
  }

  rejectRead(): void {
    this.onerror?.();
  }
}

function findFileInput(node: ReactNode): ReactElement<{ onChange?: (e: { target: { files: File[]; value: string } }) => void }> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findFileInput(child);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === 'input' && el.props?.type === 'file') {
    return el as ReactElement<{ onChange?: (e: { target: { files: File[]; value: string } }) => void }>;
  }
  return findFileInput(el.props?.children as ReactNode);
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function mountAgentHubComposer(overrides: Partial<AgentHubComposerProps> = {}) {
  const harness: HookHarness = {
    cursor: 0,
    states: [],
    refs: [],
    memos: [],
    effects: [],
    pendingEffects: [],
  };
  const setAttachments = vi.fn();
  const onToast = vi.fn();
  const session: RemoteSessionInfo = {
    hubSessionId: 'hub_session_a',
    runnerId: 'runner_a',
    runnerName: 'workstation-a',
    agent: 'codex',
    title: 'Session A',
    workspacePath: '/workspace/a',
    workspaceName: 'a',
    status: 'running',
    executionState: 'idle',
    online: true,
    desktopActive: false,
    controlConnected: true,
    updatedAt: '2026-12-25T00:00:00Z',
  } as RemoteSessionInfo;

  const props: AgentHubComposerProps = {
    session,
    runnerLabel: 'workstation-a',
    isMobile: false,
    isEn: true,
    isRemoteRunning: false,
    cmdBusy: false,
    browserOnline: true,
    promptDraft: '',
    queuedPrompt: '',
    attachments: [],
    setAttachments,
    onPromptDraftChange: vi.fn(),
    onSubmitPrompt: vi.fn().mockResolvedValue(undefined),
    onInterrupt: vi.fn(),
    onFlushQueuedNow: vi.fn(),
    onEditQueued: vi.fn(),
    onCancelQueued: vi.fn(),
    onToast,
    ...overrides,
  };

  const renderFn = (AgentHubComposer as unknown as { type: (p: AgentHubComposerProps) => ReactElement }).type;
  setActiveHarness(harness);
  const tree = renderFn(props);
  setActiveHarness(null);

  const flushEffects = () => {
    const queue = harness.pendingEffects.splice(0);
    for (const item of queue) {
      const prev = harness.effects[item.index];
      if (!prev || depsChanged(prev.deps, item.deps)) {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup();
        const cleanup = item.create();
        harness.effects[item.index] = { create: item.create, deps: item.deps, cleanup };
      }
    }
  };

  const runStrictModeRemount = () => {
    for (const eff of harness.effects) {
      if (eff && typeof eff.cleanup === 'function') eff.cleanup();
    }
    for (const eff of harness.effects) {
      if (eff) eff.cleanup = eff.create();
    }
  };

  const unmount = () => {
    for (const eff of harness.effects) {
      if (eff && typeof eff.cleanup === 'function') eff.cleanup();
    }
    harness.effects.length = 0;
    harness.pendingEffects.length = 0;
  };

  flushEffects();
  const fileInput = findFileInput(tree);
  if (!fileInput?.props.onChange) {
    throw new Error('Expected AgentHubComposer to render a file input with onChange');
  }

  return {
    fileInput,
    setAttachments,
    onToast,
    runStrictModeRemount,
    unmount,
  };
}

describe('AgentHubComposer unmount & StrictMode attachment scope lifecycle', () => {
  afterEach(() => {
    setActiveHarness(null);
    ControllableFileReader.pending = [];
    triggerTactileFeedbackSpy.mockReset();
    vi.unstubAllGlobals();
  });

  it('suppresses setAttachments, triggerTactileFeedback, error onToast, and late onChange after unmount', async () => {
    vi.stubGlobal('FileReader', ControllableFileReader);

    // 1. Success completion after unmount must not commit attachments or trigger tactile feedback.
    const mountedSuccess = mountAgentHubComposer();
    const imgFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'screenshot.png', { type: 'image/png' });
    mountedSuccess.fileInput.props.onChange!({ target: { files: [imgFile], value: 'screenshot.png' } });
    await flushMicrotasks();
    expect(ControllableFileReader.pending).toHaveLength(1);

    mountedSuccess.unmount();
    ControllableFileReader.pending[0]!.resolveWith('data:image/png;base64,iVBORw==');
    await flushMicrotasks();

    expect(mountedSuccess.setAttachments).not.toHaveBeenCalled();
    expect(triggerTactileFeedbackSpy).not.toHaveBeenCalled();
    expect(mountedSuccess.onToast).not.toHaveBeenCalled();

    // Late DOM onChange firing after unmount must exit early before touching FileReader.
    ControllableFileReader.pending = [];
    mountedSuccess.fileInput.props.onChange!({ target: { files: [imgFile], value: 'screenshot.png' } });
    await flushMicrotasks();
    expect(ControllableFileReader.pending).toHaveLength(0);
    expect(mountedSuccess.setAttachments).not.toHaveBeenCalled();
    expect(triggerTactileFeedbackSpy).not.toHaveBeenCalled();
    expect(mountedSuccess.onToast).not.toHaveBeenCalled();

    // 2. Read failure after unmount must not leak an error toast into the newly active session.
    const mountedError = mountAgentHubComposer();
    const brokenFile = new File([new Uint8Array([1, 2, 3])], 'broken.png', { type: 'image/png' });
    mountedError.fileInput.props.onChange!({ target: { files: [brokenFile], value: 'broken.png' } });
    await flushMicrotasks();
    expect(ControllableFileReader.pending).toHaveLength(1);

    mountedError.unmount();
    ControllableFileReader.pending[0]!.rejectRead();
    await flushMicrotasks();

    expect(mountedError.setAttachments).not.toHaveBeenCalled();
    expect(triggerTactileFeedbackSpy).not.toHaveBeenCalled();
    expect(mountedError.onToast).not.toHaveBeenCalled();
  });

  it('restores sessionScopeKeyRef across React StrictMode mount -> cleanup -> remount so intake succeeds', async () => {
    vi.stubGlobal('FileReader', ControllableFileReader);

    const mounted = mountAgentHubComposer();
    mounted.runStrictModeRemount();

    const imgFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'strictmode.png', { type: 'image/png' });
    mounted.fileInput.props.onChange!({ target: { files: [imgFile], value: 'strictmode.png' } });
    await flushMicrotasks();
    expect(ControllableFileReader.pending).toHaveLength(1);

    ControllableFileReader.pending[0]!.resolveWith('data:image/png;base64,iVBORw==');
    await flushMicrotasks();

    expect(mounted.setAttachments).toHaveBeenCalledTimes(1);
    const updater = mounted.setAttachments.mock.calls[0]![0] as (prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[];
    expect(updater([])).toEqual([
      { name: 'strictmode.png', media_type: 'image/png', encoding: 'base64', data: 'iVBORw==' },
    ]);
    await flushMicrotasks();
    expect(triggerTactileFeedbackSpy).toHaveBeenCalledTimes(1);
    expect(triggerTactileFeedbackSpy).toHaveBeenCalledWith('tick');
    expect(mounted.onToast).not.toHaveBeenCalled();

    mounted.unmount();
  });
});

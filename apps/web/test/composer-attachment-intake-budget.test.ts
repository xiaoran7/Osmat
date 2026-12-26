/**
 * Osmat — Attachment Intake Fail-Fast & Live Commit-Time Budget Regression Tests.
 * Covers:
 * 1. Doomed batch fail-fast in `readImageFilesAsAttachments` (0 extra `arrayBuffer()` calls).
 * 2. Pre-read `canFitBase64Bytes` rejection in `enqueueAgentHubAttachments` (0 extra `reader` calls,
 *    while small <= 64 KiB UTF-8 candidate text files skip Base64 pre-check and validate via `tryAppend`).
 * 3. Mid-read `appendQueuedToDraft` overflow guard + explicit toast (outside pure state updaters,
 *    both synchronous and deferred/StrictMode React updaters, plus `attachFilesToComposerQuotes`).
 * 4. Mid-read `syncRemoveRemoteAttachmentById` freeing budget so valid incoming files commit cleanly.
 * 5. Stale session scope checked before enqueuing in deferred `setAttachments` updaters.
 * 6. Replayed / abandoned deferred updaters emit feedback only for the final actual commit,
 *    including the #929 delayed `setAttachments` StrictMode scenario.
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_IMAGE_FILE_BYTES,
  MAX_IMAGE_TOTAL_BYTES,
  MAX_REMOTE_COMMAND_BYTES,
} from '@osmat/protocol';
import {
  attachFilesToComposerQuotes,
  readImageFilesAsAttachments,
} from '../src/components/ComposerAuxiliaryBars';
import {
  commitAgentHubAttachmentsWithBudget,
  enqueueAgentHubAttachments,
  type RemoteAttachmentPayload,
} from '../src/lib/agentHubAttachmentIntake';
import {
  createSerializedAttachmentQueue,
  estimateRemoteCommandEnvelopeBytes,
  getRemoteAttachmentClientId,
  syncRemoveRemoteAttachmentById,
} from '../src/lib/composerAttachmentIntake';
import type { ComposerImageAttachment } from '../src/types/product';

function createTrackedFile(
  name: string,
  sizeBytes: number,
  type = 'image/png',
  overrideArrayBuffer?: () => Promise<ArrayBuffer>,
): { file: File; getReads: () => number } {
  const bytes = new Uint8Array(sizeBytes);
  if (type === 'image/png' && sizeBytes >= 8) {
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }
  const file = new File([bytes], name, { type });
  let reads = 0;
  const orig = file.arrayBuffer.bind(file);
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => {
      reads += 1;
      return overrideArrayBuffer ? overrideArrayBuffer() : orig();
    },
  });
  return { file, getReads: () => reads };
}

function makeAttachment(name: string, base64Len: number): RemoteAttachmentPayload {
  return {
    name,
    media_type: 'image/png',
    encoding: 'base64',
    data: 'A'.repeat(base64Len),
  };
}

describe('Attachment intake fail-fast and live commit-time budget re-validation', () => {
  it('1. stops doomed batches immediately in readImageFilesAsAttachments with 0 extra arrayBuffer() calls', async () => {
    const oversized = new File([new Uint8Array(MAX_IMAGE_FILE_BYTES + 1)], 'huge.png', { type: 'image/png' });
    const fourMiB = 4 * 1024 * 1024;
    const trailing = [1, 2, 3, 4].map((idx) => createTrackedFile(`valid-${idx}.png`, fourMiB));

    const resTooLarge = await readImageFilesAsAttachments([oversized, ...trailing.map((t) => t.file)], 0, false);
    expect(resTooLarge.images).toHaveLength(0);
    expect(resTooLarge.rejected).toEqual([{ name: 'huge.png', reason: 'too_large' }]);
    expect(trailing.map((t) => t.getReads())).toEqual([0, 0, 0, 0]);

    // unsupported_type at index 0
    const badType = new File([new Uint8Array([1, 2, 3])], 'vector.svg', { type: 'image/svg+xml' });
    const nextAfterBadType = createTrackedFile('ok-1.png', 64);
    const resUnsupported = await readImageFilesAsAttachments([badType, nextAfterBadType.file], 0, false);
    expect(resUnsupported.rejected).toEqual([{ name: 'vector.svg', reason: 'unsupported_type' }]);
    expect(nextAfterBadType.getReads()).toBe(0);

    // empty (0 bytes) at index 0
    const emptyFile = new File([], 'zero.png', { type: 'image/png' });
    const nextAfterEmpty = createTrackedFile('ok-2.png', 64);
    const resEmpty = await readImageFilesAsAttachments([emptyFile, nextAfterEmpty.file], 0, false);
    expect(resEmpty.rejected).toEqual([{ name: 'zero.png', reason: 'empty' }]);
    expect(nextAfterEmpty.getReads()).toBe(0);

    // empty buffer returned by arrayBuffer() at index 0
    const fakeEmptyBuf = createTrackedFile('empty-buf.png', 16, 'image/png', async () => new ArrayBuffer(0));
    const nextAfterEmptyBuf = createTrackedFile('ok-3.png', 64);
    const resEmptyBuf = await readImageFilesAsAttachments([fakeEmptyBuf.file, nextAfterEmptyBuf.file], 0, false);
    expect(resEmptyBuf.rejected).toEqual([{ name: 'empty-buf.png', reason: 'empty' }]);
    expect(fakeEmptyBuf.getReads()).toBe(1);
    expect(nextAfterEmptyBuf.getReads()).toBe(0);

    // read_failed (arrayBuffer throws) at index 0
    const throwing = createTrackedFile('broken.png', 16, 'image/png', async () => {
      throw new Error('disk read error');
    });
    const nextAfterThrow = createTrackedFile('ok-4.png', 64);
    const resFailed = await readImageFilesAsAttachments([throwing.file, nextAfterThrow.file], 0, false);
    expect(resFailed.rejected).toEqual([{ name: 'broken.png', reason: 'read_failed' }]);
    expect(throwing.getReads()).toBe(1);
    expect(nextAfterThrow.getReads()).toBe(0);
  });

  it('2. rejects overflowing files via pre-read canFitBase64Bytes with 0 reader calls, while allowing small <= 64 KiB UTF-8 text candidates', async () => {
    const existing = [makeAttachment('existing.png', 5_500_000)];
    const reader = vi.fn(async (file: File): Promise<RemoteAttachmentPayload> => ({
      name: file.name,
      media_type: file.type || 'application/octet-stream',
      encoding: 'base64',
      data: 'B'.repeat(4 * Math.ceil(file.size / 3)),
    }));
    const toasts: string[] = [];
    const committed: RemoteAttachmentPayload[] = [];

    // 4 MiB image (~5.33 MiB base64) + 5.5 MiB existing > 10 MiB => rejected before reader()
    const overflowImg = new File([new Uint8Array(4 * 1024 * 1024)], 'overflow.png', { type: 'image/png' });
    const ok1 = await enqueueAgentHubAttachments([overflowImg], {
      queue: createSerializedAttachmentQueue(),
      getAttachments: () => existing,
      getPromptDraft: () => 'inspect',
      commitAttachments: (next) => { committed.push(...next); },
      session: { hubSessionId: 'hub_precheck', hostGeneration: 'gen-1' },
      isEn: true,
      onToast: (m) => toasts.push(m),
      readFile: reader,
    });
    expect(ok1).toBe(false);
    expect(reader).toHaveBeenCalledTimes(0);
    expect(committed).toHaveLength(0);
    expect(toasts[0]).toContain('10 MiB');

    // Large text file (> 64 KiB, always base64-encoded) is also rejected pre-read with 0 reader calls
    const largeLog = new File([new Uint8Array(4 * 1024 * 1024)], 'trace.log', { type: 'text/plain' });
    const ok2 = await enqueueAgentHubAttachments([largeLog], {
      queue: createSerializedAttachmentQueue(),
      getAttachments: () => existing,
      getPromptDraft: () => 'inspect',
      commitAttachments: (next) => { committed.push(...next); },
      session: { hubSessionId: 'hub_precheck', hostGeneration: 'gen-1' },
      isEn: false,
      onToast: (m) => toasts.push(m),
      readFile: reader,
    });
    expect(ok2).toBe(false);
    expect(reader).toHaveBeenCalledTimes(0);

    // Small <= 64 KiB UTF-8 candidate text file skips Base64 pre-check:
    // Remaining budget ~52 KiB: 45 KiB UTF-8 fits (~45 KiB), whereas Base64 estimate (~60 KiB) would exceed 52 KiB.
    const almostFullExisting = [makeAttachment('almost-full.png', MAX_REMOTE_COMMAND_BYTES - 52 * 1024)];
    const smallUtf8Text = new File(['x'.repeat(45 * 1024)], 'notes.txt', { type: 'text/plain' });
    const utf8Reader = vi.fn(async (file: File): Promise<RemoteAttachmentPayload> => ({
      name: file.name,
      media_type: 'text/plain',
      encoding: 'utf8',
      data: 'x'.repeat(file.size),
    }));
    const stagedUtf8: RemoteAttachmentPayload[] = [];
    const ok3 = await enqueueAgentHubAttachments([smallUtf8Text], {
      queue: createSerializedAttachmentQueue(),
      getAttachments: () => almostFullExisting,
      getPromptDraft: () => 'read notes',
      commitAttachments: (next) => { stagedUtf8.push(...next); },
      session: { hubSessionId: 'hub_precheck', hostGeneration: 'gen-1' },
      isEn: true,
      onToast: (m) => toasts.push(m),
      readFile: utf8Reader,
    });
    expect(ok3).toBe(true);
    expect(utf8Reader).toHaveBeenCalledTimes(1);
    expect(stagedUtf8.map((a) => a.name)).toEqual(['notes.txt']);
  });

  it('3. prevents staging over 10 MiB when appendQueuedToDraft restores attachments mid-read and emits overflow toast outside updaters', async () => {
    const restored = makeAttachment('queued-restored.png', 5_500_000);
    const incomingData = 'C'.repeat(5_500_000);
    const session = { hubSessionId: 'hub_mid_restore', hostGeneration: 'gen-1' };

    // 3a. Deferred React state queue (appendQueuedToDraft queued setAttachments before React re-rendered)
    let reactState: RemoteAttachmentPayload[] = [];
    const attachmentsRef = { current: reactState };
    const queuedUpdaters: Array<(prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[]> = [];
    let insideUpdater = false;
    const toasts: string[] = [];
    const onToast = vi.fn((msg: string) => {
      expect(insideUpdater).toBe(false);
      toasts.push(msg);
    });
    const onCommitted = vi.fn(() => {
      expect(insideUpdater).toBe(false);
    });
    const setAttachments = (
      action: RemoteAttachmentPayload[] | ((prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[]),
    ) => {
      queuedUpdaters.push(typeof action === 'function' ? action : () => action);
    };

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const incomingFile = new File([new Uint8Array(4 * 1024 * 1024)], 'incoming.png', { type: 'image/png' });

    const intakePromise = enqueueAgentHubAttachments([incomingFile], {
      queue: createSerializedAttachmentQueue(),
      getAttachments: () => attachmentsRef.current,
      getPromptDraft: () => 'check image',
      commitAttachments: (next) =>
        commitAgentHubAttachmentsWithBudget({
          attachmentsRef,
          setAttachments,
          incoming: next,
          getPromptDraft: () => 'check image',
          session,
          isEn: true,
          onToast,
          onCommitted,
        }),
      session,
      isEn: true,
      onToast,
      readFile: async (file) => {
        await readGate;
        return { name: file.name, media_type: 'image/png', encoding: 'base64', data: incomingData };
      },
    });

    // Mid-read: appendQueuedToDraft restores queued attachment via setAttachments before React re-renders
    setAttachments((prev) => [...prev, restored]);
    releaseRead();
    await intakePromise;

    // Flush React's queued updaters (invoking commit updater twice to simulate StrictMode purity)
    const firstUpdater = queuedUpdaters[0]!;
    const commitUpdater = queuedUpdaters[1]!;
    reactState = firstUpdater(reactState);
    insideUpdater = true;
    const strictFirst = commitUpdater(reactState);
    const strictSecond = commitUpdater(reactState);
    insideUpdater = false;
    reactState = strictSecond;

    expect(strictFirst).toBe(reactState);
    expect(reactState).toEqual([restored]);
    expect(
      estimateRemoteCommandEnvelopeBytes({
        mode: 'send_prompt',
        hubSessionId: session.hubSessionId,
        hostGeneration: session.hostGeneration,
        promptText: 'check image',
        attachments: reactState,
      }),
    ).toBeLessThanOrEqual(MAX_REMOTE_COMMAND_BYTES);
    // Toast was NOT invoked synchronously inside the updater
    expect(onToast).toHaveBeenCalledTimes(0);

    // Flush microtask scheduled outside the updater
    await Promise.resolve();
    expect(attachmentsRef.current).toEqual([restored]);
    expect(onCommitted).toHaveBeenCalledTimes(0);
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(toasts[0]).toContain('10 MiB');

    // 3b. attachFilesToComposerQuotes commit-time live budget re-validation (local 20 MiB cap)
    let releaseLocalRead!: () => void;
    const localReadGate = new Promise<void>((resolve) => { releaseLocalRead = resolve; });
    const incomingLocal = createTrackedFile('incoming-local.png', 4 * 1024 * 1024, 'image/png', async () => {
      await localReadGate;
      return new Uint8Array(4 * 1024 * 1024).buffer;
    });
    let liveLocalImages: ComposerImageAttachment[] = [];
    const localToasts: string[] = [];
    const addImageAttachments = vi.fn((imgs: ComposerImageAttachment[]) => {
      liveLocalImages = [...liveLocalImages, ...imgs];
    });
    const localPromise = attachFilesToComposerQuotes(
      [incomingLocal.file],
      {
        addQuote: vi.fn(),
        pushToast: (m) => localToasts.push(m),
        get attachedImages() { return liveLocalImages; },
        addImageAttachments,
      },
      true,
      false,
      {
        queue: createSerializedAttachmentQueue(),
        getLiveState: () => ({ attachedImages: liveLocalImages, quotes: [], composerText: '' }),
      },
    );

    // Mid-read: another source stages 18 MiB of images so live (18) + incoming (4) > 20 MiB
    liveLocalImages = [
      { id: 'pre_1', name: 'pre.png', mediaType: 'image/png', dataBase64: 'AAAA', sizeBytes: MAX_IMAGE_TOTAL_BYTES - 2 * 1024 * 1024 },
    ];
    releaseLocalRead();
    await localPromise;

    expect(addImageAttachments).not.toHaveBeenCalled();
    expect(liveLocalImages.map((img) => img.id)).toEqual(['pre_1']);
    expect(localToasts.some((m) => m.includes('20 MiB'))).toBe(true);
  });

  it('4. allows valid incoming files to commit when syncRemoveRemoteAttachmentById frees budget mid-read', async () => {
    const existingLarge = makeAttachment('old-large.png', 5_500_000);
    const existingId = getRemoteAttachmentClientId(existingLarge);
    const session = { hubSessionId: 'hub_mid_remove', hostGeneration: 'gen-1' };

    let reactState: RemoteAttachmentPayload[] = [existingLarge];
    const attachmentsRef = { current: reactState };
    const setAttachments = (
      action: RemoteAttachmentPayload[] | ((prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[]),
    ) => {
      reactState = typeof action === 'function' ? action(reactState) : action;
    };

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const fileA = new File([new Uint8Array(2_500_000)], 'part-a.png', { type: 'image/png' });
    const fileB = new File([new Uint8Array(2_500_000)], 'part-b.png', { type: 'image/png' });
    const toasts: string[] = [];

    const intakePromise = enqueueAgentHubAttachments([fileA, fileB], {
      queue: createSerializedAttachmentQueue(),
      getAttachments: () => attachmentsRef.current,
      getPromptDraft: () => 'compare two screenshots',
      commitAttachments: (next) =>
        commitAgentHubAttachmentsWithBudget({
          attachmentsRef,
          setAttachments,
          incoming: next,
          getPromptDraft: () => 'compare two screenshots',
          session,
          isEn: true,
          onToast: (m) => toasts.push(m),
        }),
      session,
      isEn: true,
      onToast: (m) => toasts.push(m),
      readFile: async (file) => {
        if (file.name === 'part-a.png') await firstGate;
        return makeAttachment(file.name, 4 * Math.ceil(file.size / 3));
      },
    });

    // Mid-read: user removes existingLarge synchronously, freeing 5.5 MiB before fileB is checked
    syncRemoveRemoteAttachmentById(attachmentsRef, setAttachments, existingId);
    expect(attachmentsRef.current).toHaveLength(0);
    releaseFirst();

    expect(await intakePromise).toBe(true);
    expect(toasts).toEqual([]);
    expect(attachmentsRef.current.map((a) => a.name)).toEqual(['part-a.png', 'part-b.png']);
    expect(reactState.map((a) => a.name)).toEqual(['part-a.png', 'part-b.png']);

    // Also verify mid-read removal in attachFilesToComposerQuotes (remote 10 MiB cap, zero re-reads of file 1)
    let releaseImg1!: () => void;
    const img1Gate = new Promise<void>((resolve) => { releaseImg1 = resolve; });
    const img1 = createTrackedFile('shot-1.png', 2_500_000, 'image/png', async () => {
      await img1Gate;
      return new Uint8Array(2_500_000).buffer;
    });
    const img2 = createTrackedFile('shot-2.png', 2_500_000, 'image/png');
    let liveRemoteImages: ComposerImageAttachment[] = [
      {
        id: 'old_remote',
        name: 'old.png',
        mediaType: 'image/png',
        dataBase64: 'D'.repeat(5_500_000),
        sizeBytes: 4_125_000,
      },
    ];
    const remoteToasts: string[] = [];
    const remotePromise = attachFilesToComposerQuotes(
      [img1.file, img2.file],
      {
        addQuote: vi.fn(),
        pushToast: (m) => remoteToasts.push(m),
        get attachedImages() { return liveRemoteImages; },
        addImageAttachments: (imgs) => { liveRemoteImages = [...liveRemoteImages, ...imgs]; },
      },
      true,
      true,
      {
        queue: createSerializedAttachmentQueue(),
        getLiveState: () => ({
          attachedImages: liveRemoteImages,
          quotes: [],
          composerText: 'inspect',
          remoteEnvelope: { mode: 'connect', hostGeneration: 'gen-1' },
        }),
      },
    );

    // Mid-read: user removes old_remote while img1 is being read
    liveRemoteImages = [];
    releaseImg1();
    await remotePromise;

    expect(img1.getReads()).toBe(1);
    expect(img2.getReads()).toBe(1);
    expect(liveRemoteImages.map((img) => img.name)).toEqual(['shot-1.png', 'shot-2.png']);
    expect(remoteToasts.some((m) => m.includes('10 MiB'))).toBe(false);
  });

  it('5. rejects stale-session attachments before enqueuing when deferred setAttachments updater runs after session switch', async () => {
    const incoming = makeAttachment('session-a.png', 1024);
    const sessionBExisting = makeAttachment('session-b.png', 512);
    const session = { hubSessionId: 'hub_session_a', hostGeneration: 'gen-1' };

    let currentScope = 'runner_a\0hub_session_a\0codex';
    const expectedScope = currentScope;
    const attachmentsRef = { current: [] as RemoteAttachmentPayload[] };
    const queuedUpdaters: Array<(prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[]> = [];
    const setAttachments = vi.fn(
      (action: RemoteAttachmentPayload[] | ((prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[])) => {
        queuedUpdaters.push(typeof action === 'function' ? action : () => action);
      },
    );
    const onToast = vi.fn();
    const onCommitted = vi.fn();

    const committed = commitAgentHubAttachmentsWithBudget({
      attachmentsRef,
      setAttachments,
      incoming: [incoming],
      getPromptDraft: () => 'inspect',
      session,
      isEn: true,
      onToast,
      onCommitted,
      isScopeStale: () => currentScope !== expectedScope,
    });
    expect(committed).toBe(true);
    expect(queuedUpdaters).toHaveLength(1);

    // Switch to session B before React executes the queued updater.
    currentScope = 'runner_a\0hub_session_b\0codex';
    const sessionBState: RemoteAttachmentPayload[] = [sessionBExisting];
    attachmentsRef.current = sessionBState;

    const result = queuedUpdaters[0]!(sessionBState);
    expect(result).toBe(sessionBState);
    expect(result).toEqual([sessionBExisting]);

    await Promise.resolve();
    expect(attachmentsRef.current).toBe(sessionBState);
    expect(onCommitted).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();

    // Direct call after scope is already stale exits immediately without queueing or toasting.
    const lateCommitted = commitAgentHubAttachmentsWithBudget({
      attachmentsRef,
      setAttachments,
      incoming: [incoming],
      getPromptDraft: () => 'inspect',
      session,
      isEn: true,
      onToast,
      onCommitted,
      isScopeStale: () => currentScope !== expectedScope,
    });
    expect(lateCommitted).toBe(false);
    expect(setAttachments).toHaveBeenCalledTimes(1);
    expect(onCommitted).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();
  });

  it('6. emits feedback only for the final actual commit across replayed, abandoned, and #929 delayed StrictMode updaters', async () => {
    const session = { hubSessionId: 'hub_replay', hostGeneration: 'gen-1' };
    const incoming = makeAttachment('incoming.png', 5_500_000);
    const restored = makeAttachment('restored.png', 5_500_000);

    // 6a. Replay: pass 1 fits, pass 2 overflows -> only overflow toast fires, 0 onCommitted.
    {
      const attachmentsRef = { current: [] as RemoteAttachmentPayload[] };
      let updater!: (prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[];
      const onToast = vi.fn();
      const onCommitted = vi.fn();
      commitAgentHubAttachmentsWithBudget({
        attachmentsRef,
        setAttachments: (action) => { updater = typeof action === 'function' ? action : () => action; },
        incoming: [incoming],
        getPromptDraft: () => 'check',
        session,
        isEn: true,
        onToast,
        onCommitted,
      });
      const pass1 = updater([]);
      expect(pass1).toEqual([incoming]);
      const prevOverflow = [restored];
      const pass2 = updater(prevOverflow);
      expect(pass2).toBe(prevOverflow);
      await Promise.resolve();
      expect(attachmentsRef.current).toBe(prevOverflow);
      expect(onCommitted).toHaveBeenCalledTimes(0);
      expect(onToast).toHaveBeenCalledTimes(1);
    }

    // 6b. Replay: pass 1 overflows, pass 2 fits -> only onCommitted fires, 0 onToast.
    {
      const attachmentsRef = { current: [] as RemoteAttachmentPayload[] };
      let updater!: (prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[];
      const onToast = vi.fn();
      const onCommitted = vi.fn();
      commitAgentHubAttachmentsWithBudget({
        attachmentsRef,
        setAttachments: (action) => { updater = typeof action === 'function' ? action : () => action; },
        incoming: [incoming],
        getPromptDraft: () => 'check',
        session,
        isEn: true,
        onToast,
        onCommitted,
      });
      const prevOverflow = [restored];
      expect(updater(prevOverflow)).toBe(prevOverflow);
      const pass2 = updater([]);
      expect(pass2).toEqual([incoming]);
      await Promise.resolve();
      expect(attachmentsRef.current).toEqual([incoming]);
      expect(onCommitted).toHaveBeenCalledTimes(1);
      expect(onToast).toHaveBeenCalledTimes(0);
    }

    // 6c. Abandoned / stale on replay: pass 1 fits, scope turns stale before pass 2 / commit -> 0 feedback.
    {
      let stale = false;
      const attachmentsRef = { current: [] as RemoteAttachmentPayload[] };
      let updater!: (prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[];
      const onToast = vi.fn();
      const onCommitted = vi.fn();
      commitAgentHubAttachmentsWithBudget({
        attachmentsRef,
        setAttachments: (action) => { updater = typeof action === 'function' ? action : () => action; },
        incoming: [incoming],
        getPromptDraft: () => 'check',
        session,
        isEn: true,
        onToast,
        onCommitted,
        isScopeStale: () => stale,
      });
      expect(updater([])).toEqual([incoming]);
      stale = true;
      const otherSessionPrev = [restored];
      expect(updater(otherSessionPrev)).toBe(otherSessionPrev);
      await Promise.resolve();
      expect(onCommitted).toHaveBeenCalledTimes(0);
      expect(onToast).toHaveBeenCalledTimes(0);
    }

    // 6d. #929 delayed setAttachments spy + StrictMode double-invocation: feedback fires once after microtask.
    {
      const attachmentsRef = { current: [] as RemoteAttachmentPayload[] };
      const setAttachments = vi.fn();
      const onToast = vi.fn();
      let insideUpdater = false;
      const onCommitted = vi.fn(() => {
        expect(insideUpdater).toBe(false);
      });
      const smallFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'strictmode.png', { type: 'image/png' });
      const ok = await enqueueAgentHubAttachments([smallFile], {
        queue: createSerializedAttachmentQueue(),
        expectedScopeKey: 'scope_a',
        getCurrentScopeKey: () => 'scope_a',
        getAttachments: () => attachmentsRef.current,
        getPromptDraft: () => '',
        commitAttachments: (next) =>
          commitAgentHubAttachmentsWithBudget({
            attachmentsRef,
            setAttachments,
            incoming: next,
            getPromptDraft: () => '',
            session,
            isEn: true,
            onToast,
            onCommitted,
            isScopeStale: () => false,
          }),
        session,
        isEn: true,
        onToast,
        readFile: async () => ({
          name: 'strictmode.png',
          media_type: 'image/png',
          encoding: 'base64',
          data: 'iVBORw==',
        }),
      });
      expect(ok).toBe(true);
      expect(setAttachments).toHaveBeenCalledTimes(1);
      const updater = setAttachments.mock.calls[0]![0] as (prev: RemoteAttachmentPayload[]) => RemoteAttachmentPayload[];
      insideUpdater = true;
      const first = updater([]);
      const second = updater([]);
      insideUpdater = false;
      expect(first).toEqual([{ name: 'strictmode.png', media_type: 'image/png', encoding: 'base64', data: 'iVBORw==' }]);
      expect(second).toEqual([{ name: 'strictmode.png', media_type: 'image/png', encoding: 'base64', data: 'iVBORw==' }]);
      // Not emitted synchronously inside the pure state updater.
      expect(onCommitted).toHaveBeenCalledTimes(0);
      await Promise.resolve();
      expect(onCommitted).toHaveBeenCalledTimes(1);
      expect(onToast).toHaveBeenCalledTimes(0);
    }
  });
});

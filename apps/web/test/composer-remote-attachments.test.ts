/**
 * Osmat — AgentHubComposer Remote Attachment Stable IDs & Empty-MIME Inference Regression Tests.
 * Covers:
 * 1. Rapid duplicate removal by stable client ID leaves remaining attachments intact.
 * 2. Synchronous `attachmentsRef.current` update on removal frees the 10 MiB envelope budget immediately.
 * 3. `readFileAsRemoteAttachment` reuses `inferImageMediaType` so empty-MIME raster images pass `isRasterImageAttachment`.
 * 4. Wire `RemoteAttachmentPayload` shape stays untouched and preserves object references for post-submit clearing.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isRasterImageAttachment } from '@xiaoran7/agenthub-remote-core/fold';
import {
  enqueueAgentHubAttachments,
  readFileAsRemoteAttachment,
  type RemoteAttachmentPayload,
} from '../src/components/AgentHubComposer';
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

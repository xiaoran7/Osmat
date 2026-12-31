import { describe, expect, it, vi } from 'vitest';
import { MAX_IMAGE_FILE_BYTES, MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
import {
  attachFilesToComposerQuotes,
  readImageFilesAsAttachments,
} from '../src/components/ComposerAuxiliaryBars';
import {
  createRemoteEnvelopeBudgetTracker,
  extractClipboardFiles,
  handleComposerPasteEvent,
} from '../src/lib/composerAttachmentIntake';
import type { ComposerImageAttachment } from '../src/types/product';

function createTrackedPngFile(name: string, sizeBytes: number): { file: File; getArrayBufferCalls: () => number } {
  const bytes = new Uint8Array(sizeBytes);
  if (sizeBytes >= 8) {
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }
  const file = new File([bytes], name, { type: 'image/png' });
  let calls = 0;
  const originalArrayBuffer = file.arrayBuffer.bind(file);
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => {
      calls += 1;
      return originalArrayBuffer();
    },
  });
  return { file, getArrayBufferCalls: () => calls };
}

describe('Composer attachment intake — pre-read budget, mixed warnings, and clipboard fallback', () => {
  it('quotes Dockerfile and Makefile without text MIME while rejecting unrelated binary names', async () => {
    const addQuote = vi.fn();
    const pushToast = vi.fn();
    await attachFilesToComposerQuotes(
      [
        new File(['FROM alpine'], 'Dockerfile'),
        new File(['all:\n\techo ok'], 'Makefile', { type: 'application/octet-stream' }),
        new File(['FROM scratch'], 'build.Dockerfile'),
        new File(['\0'], 'myDockerfile'),
        new File(['\0'], 'Makefile.bin'),
        new File(['\0'], 'archive'),
      ],
      { addQuote, pushToast, attachedImages: [], addImageAttachments: vi.fn() },
      true,
    );

    expect(addQuote.mock.calls).toEqual([
      ['Dockerfile', 'FROM alpine'],
      ['Makefile', 'all:\n\techo ok'],
      ['build.Dockerfile', 'FROM scratch'],
    ]);
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('Unsupported binary file'));
  });

  it('short-circuits remote 4x4 MiB image batch before reading overflowing files', async () => {
    const fourMiB = 4 * 1024 * 1024;
    const tracked = [1, 2, 3, 4].map((idx) => createTrackedPngFile(`photo-${idx}.png`, fourMiB));

    const result = await readImageFilesAsAttachments(
      tracked.map((t) => t.file),
      0,
      true,
      {
        mode: 'connect',
        workspacePath: '/tmp/workspace',
        hostGeneration: 'gen-1',
        promptText: 'Inspect these screenshots',
        quotes: [],
        existingAttachments: [],
      },
    );

    const totalArrayBufferCalls = tracked.reduce((sum, t) => sum + t.getArrayBufferCalls(), 0);
    expect(totalArrayBufferCalls).toBe(1);
    expect(tracked.map((t) => t.getArrayBufferCalls())).toEqual([1, 0, 0, 0]);
    expect(result.images).toHaveLength(1);
    expect(result.images[0]?.name).toBe('photo-1.png');
    expect(result.rejected).toEqual([{ name: 'photo-2.png', reason: 'limit_exceeded' }]);
  });

  it('short-circuits local total-byte budget overflow before reading remaining files', async () => {
    const fourMiB = 4 * 1024 * 1024;
    const tracked = [1, 2, 3, 4, 5, 6, 7].map((idx) => createTrackedPngFile(`local-${idx}.png`, fourMiB));

    const result = await readImageFilesAsAttachments(
      tracked.map((t) => t.file),
      0,
      false,
    );

    expect(tracked.map((t) => t.getArrayBufferCalls())).toEqual([1, 1, 1, 1, 1, 0, 0]);
    expect(result.images).toHaveLength(5);
    expect(result.rejected).toEqual([{ name: 'local-6.png', reason: 'limit_exceeded' }]);
  });

  it('preserves unsupported-image and text-quote notices when an image batch is rejected in [notes.txt, photo.heic, huge.png]', async () => {
    const notes = new File(['hello log line\n'], 'notes.txt', { type: 'text/plain' });
    const heic = new File([new Uint8Array([0, 0, 0, 24])], 'photo.heic', { type: 'image/heic' });
    const huge = new File([new Uint8Array(MAX_IMAGE_FILE_BYTES + 1)], 'huge.png', { type: 'image/png' });

    const quotesZh: Array<{ label: string; text: string }> = [];
    const addedImagesZh: ComposerImageAttachment[] = [];
    const toastsZh: string[] = [];

    await attachFilesToComposerQuotes(
      [notes, heic, huge],
      {
        addQuote: (label, text) => quotesZh.push({ label, text }),
        pushToast: (msg) => toastsZh.push(msg),
        attachedImages: [],
        addImageAttachments: (imgs) => addedImagesZh.push(...imgs),
      },
      false,
      false,
    );

    expect(quotesZh).toEqual([{ label: 'notes.txt', text: 'hello log line\n' }]);
    expect(addedImagesZh).toHaveLength(0);
    expect(toastsZh).toHaveLength(3);
    expect(toastsZh[0]).toContain('5 MiB');
    expect(toastsZh[1]).toContain('暂不支持该图片格式');
    expect(toastsZh[2]).toContain('已附加 1 项文件');

    const quotesEn: Array<{ label: string; text: string }> = [];
    const addedImagesEn: ComposerImageAttachment[] = [];
    const toastsEn: string[] = [];

    await attachFilesToComposerQuotes(
      [notes, heic, huge],
      {
        addQuote: (label, text) => quotesEn.push({ label, text }),
        pushToast: (msg) => toastsEn.push(msg),
        attachedImages: [],
        addImageAttachments: (imgs) => addedImagesEn.push(...imgs),
      },
      true,
      false,
    );

    expect(quotesEn).toHaveLength(1);
    expect(addedImagesEn).toHaveLength(0);
    expect(toastsEn).toHaveLength(3);
    expect(toastsEn[0]).toContain('5 MiB');
    expect(toastsEn[1]).toContain('Unsupported image format');
    expect(toastsEn[2]).toContain('Attached 1 item(s)');
  });

  it('preserves unsupported-binary and text-quote notices when an image batch is rejected in [notes.txt, installer.exe, huge.png]', async () => {
    const notes = new File(['trace line\n'], 'notes.txt', { type: 'text/plain' });
    const bin = new File([new Uint8Array([0x4d, 0x5a, 0x90, 0x00])], 'installer.exe', { type: 'application/octet-stream' });
    const huge = new File([new Uint8Array(MAX_IMAGE_FILE_BYTES + 1)], 'huge.png', { type: 'image/png' });

    const quotes: Array<{ label: string; text: string }> = [];
    const addedImages: ComposerImageAttachment[] = [];
    const toasts: string[] = [];

    await attachFilesToComposerQuotes(
      [notes, bin, huge],
      {
        addQuote: (label, text) => quotes.push({ label, text }),
        pushToast: (msg) => toasts.push(msg),
        attachedImages: [],
        addImageAttachments: (imgs) => addedImages.push(...imgs),
      },
      false,
      false,
    );

    expect(quotes).toEqual([{ label: 'notes.txt', text: 'trace line\n' }]);
    expect(addedImages).toHaveLength(0);
    expect(toasts).toHaveLength(3);
    expect(toasts[0]).toContain('5 MiB');
    expect(toasts[1]).toContain('暂不支持直接附加该二进制文件');
    expect(toasts[2]).toContain('已附加 1 项文件');
  });

  it('falls back to clipboardData.files when clipboardData.items is empty or getAsFile() returns null', () => {
    const clip = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'clip.png', { type: 'image/png' });

    expect(extractClipboardFiles({ items: [], files: [clip] })).toEqual([clip]);
    expect(
      extractClipboardFiles({
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => null }],
        files: [clip],
      }),
    ).toEqual([clip]);
    expect(
      extractClipboardFiles({
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        files: [clip],
      }),
    ).toEqual([clip]);
    expect(
      extractClipboardFiles({
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => clip }],
        files: [clip],
      }),
    ).toEqual([clip]);

    const received: File[] = [];
    const preventDefault = vi.fn();
    const handled = handleComposerPasteEvent(
      {
        preventDefault,
        clipboardData: { items: [], files: [clip], getData: () => '' },
      },
      {
        currentText: '',
        onTextChange: vi.fn(),
        onFiles: (files) => received.push(...files),
      },
    );
    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(received).toEqual([clip]);
  });

  it('pre-checks exact Base64 envelope budget via RemoteEnvelopeBudgetTracker.canFitBase64Bytes without mutating state', () => {
    const tracker = createRemoteEnvelopeBudgetTracker(
      {
        mode: 'send_prompt',
        hubSessionId: 'hub_budget_test',
        hostGeneration: 'gen-1',
        promptText: 'check budget',
      },
      MAX_REMOTE_COMMAND_BYTES,
    );

    const fourMiB = 4 * 1024 * 1024;
    expect(tracker.canFitBase64Bytes('a.png', 'image/png', fourMiB)).toBe(true);
    // Calling canFitBase64Bytes repeatedly must not mutate tracker state
    expect(tracker.canFitBase64Bytes('a.png', 'image/png', fourMiB)).toBe(true);

    const firstBase64 = 'A'.repeat(4 * Math.ceil(fourMiB / 3));
    expect(tracker.tryAppend({ name: 'a.png', media_type: 'image/png', encoding: 'base64', data: firstBase64 })).toBe(true);

    // Second 4 MiB image (~5.33 MiB base64) would exceed 10 MiB total envelope
    expect(tracker.canFitBase64Bytes('b.png', 'image/png', fourMiB)).toBe(false);
    // A small 1 KiB image still fits
    expect(tracker.canFitBase64Bytes('tiny.png', 'image/png', 1024)).toBe(true);
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  attachFilesToComposerQuotes,
  resetComposerDraftScopeForTest,
  syncComposerDraftScope,
} from '../src/components/ComposerAuxiliaryBars';
import { createSerializedAttachmentQueue } from '../src/lib/composerAttachmentIntake';
import type { ComposerImageAttachment } from '../src/lib/useProductStore';

function makePngFile(name: string, payloadByte: number): File {
  // Minimal valid PNG header bytes so inferImageMediaType & FileReader treat it as image/png
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, payloadByte]);
  return new File([bytes], name, { type: 'image/png' });
}

describe('floating composer attachment isolation & adaptive layout guard', () => {
  it('preserves multi-image attachment order and prevents cross-session bleed when switching sessions', async () => {
    const committedA: ComposerImageAttachment[] = [];
    const committedB: ComposerImageAttachment[] = [];
    const queue = createSerializedAttachmentQueue();
    let activeScope = 'session:A';

    const makeStore = (bucket: ComposerImageAttachment[]) => ({
      attachedImages: bucket,
      quotes: [],
      addQuote: vi.fn(),
      pushToast: vi.fn(),
      addImageAttachments: vi.fn((imgs: ComposerImageAttachment[]) => {
        bucket.push(...imgs);
      }),
    });

    const storeA = makeStore(committedA);
    const filesA = [
      makePngFile('portrait-1.png', 1),
      makePngFile('portrait-2.png', 2),
      makePngFile('portrait-3.png', 3),
    ];

    await attachFilesToComposerQuotes(filesA, storeA, false, false, {
      queue,
      expectedScopeKey: 'session:A',
      getCurrentScopeKey: () => activeScope,
    });

    expect(committedA.map((img) => img.name)).toEqual([
      'portrait-1.png',
      'portrait-2.png',
      'portrait-3.png',
    ]);

    // Queue an attachment for session:A, then immediately switch to session:B before it commits.
    const storeB = makeStore(committedB);
    const lateAttachmentPromise = attachFilesToComposerQuotes(
      [makePngFile('late-a.png', 4)],
      storeB,
      false,
      false,
      {
        queue,
        expectedScopeKey: 'session:A',
        getCurrentScopeKey: () => activeScope,
      },
    );
    activeScope = 'session:B';
    await lateAttachmentPromise;

    expect(committedB).toHaveLength(0);
    expect(storeB.addImageAttachments).not.toHaveBeenCalled();
  });

  it('preserves draft text across floating session scope switches without clobbering', () => {
    const storage = new Map<string, string>();
    const prevWindow = globalThis.window;
    const mockStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { localStorage: mockStorage },
    });
    try {
      resetComposerDraftScopeForTest();
      let draft = '第一行草稿\n第二行草稿';
      syncComposerDraftScope('session:A', draft, (next) => { draft = next; });
      expect(draft).toBe('第一行草稿\n第二行草稿');

      // Switch to session:B -> saves A's draft and clears B to empty
      syncComposerDraftScope('session:B', draft, (next) => { draft = next; });
      expect(draft).toBe('');

      // Switch back to session:A -> restores exact draft
      syncComposerDraftScope('session:A', 'B草稿', (next) => { draft = next; });
      expect(draft).toBe('第一行草稿\n第二行草稿');
    } finally {
      resetComposerDraftScopeForTest();
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
    }
  });

  it('guards floating and centered welcome styles against top clipping and composer overflow without !important', () => {
    const stylesDir = resolve(process.cwd(), 'apps/web/src/styles');
    const shellCss = readFileSync(resolve(stylesDir, 'shell-settings-v26.css'), 'utf8');
    const ahCss = readFileSync(resolve(stylesDir, 'agenthub-v263.css'), 'utf8');
    const composerCss = readFileSync(resolve(stylesDir, 'remote-timeline-composer.css'), 'utf8');

    expect(shellCss).toContain('justify-content: safe center;');
    expect(ahCss).toContain('justify-content: safe center;');

    const floatingSection = composerCss.slice(composerCss.indexOf(':root[data-osmat-floating] .remote-main'));
    expect(floatingSection).toContain(':root[data-osmat-floating] .remote-composer-dock');
    expect(floatingSection).toContain(':root[data-osmat-floating] .remote-composer-toolbar { flex-shrink: 0; }');
    expect(floatingSection).not.toContain('!important');
  });
});

/**
 * Osmat — Unit tests for isomorphic native run-body JSON/base64 budget helpers (`run-payload-budget.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  base64EncodedLength,
  createNativeRunBodyBudgetTracker,
  estimateNativeRunBodyBytes,
  exceedsNativeRunBodyBudget,
  MAX_RUN_BODY_BYTES,
  utf8ByteLength,
} from '../src/index.js';

const MIB = 1024 * 1024;

describe('@osmat/protocol run-payload-budget', () => {
  it('computes exact UTF-8 byte lengths for ASCII, CJK, and surrogate-pair emoji', () => {
    expect(utf8ByteLength('')).toBe(0);
    expect(utf8ByteLength('hello')).toBe(5);
    expect(utf8ByteLength('中文')).toBe(6);
    expect(utf8ByteLength('🚀')).toBe(4);
    expect(utf8ByteLength('a中🚀')).toBe(8);
  });

  it('computes exact base64 lengths from raw byte counts', () => {
    expect(base64EncodedLength(0)).toBe(0);
    expect(base64EncodedLength(1)).toBe(4);
    expect(base64EncodedLength(3)).toBe(4);
    expect(base64EncodedLength(5 * MIB)).toBe(4 * Math.ceil((5 * MIB) / 3));
    expect(base64EncodedLength(10 * MIB)).toBe(4 * Math.ceil((10 * MIB) / 3));
  });

  it('flags 3 x 5 MiB PNGs + 1 x 10 MiB PDF as exceeding 32 MiB while allowing 2 x 5 MiB PNGs + 1 x 10 MiB PDF', () => {
    const threeImages = [1, 2, 3].map((idx) => ({
      mediaType: 'image/png',
      name: `shot-${idx}.png`,
      sizeBytes: 5 * MIB,
    }));
    const onePdf = [{ mediaType: 'application/pdf', name: 'report.pdf', sizeBytes: 10 * MIB }];

    expect(exceedsNativeRunBodyBudget({ prompt: 'Analyze', images: threeImages })).toBe(false);
    expect(exceedsNativeRunBodyBudget({ prompt: 'Analyze', documents: onePdf })).toBe(false);
    expect(exceedsNativeRunBodyBudget({ prompt: 'Analyze', images: threeImages.slice(0, 2), documents: onePdf })).toBe(false);
    expect(exceedsNativeRunBodyBudget({ prompt: 'Analyze', images: threeImages, documents: onePdf })).toBe(true);
    expect(estimateNativeRunBodyBytes({ prompt: 'Analyze', images: threeImages, documents: onePdf })).toBeGreaterThan(MAX_RUN_BODY_BYTES);
  });

  it('tracks incremental native intake across images, PDFs, quotes, and prompt text in O(1)', () => {
    const tracker = createNativeRunBodyBudgetTracker({
      prompt: 'Summarize these files',
      quotes: [{ label: 'notes.md', text: 'line1\nline2' }],
    });

    for (let i = 0; i < 3; i += 1) {
      const img = { mediaType: 'image/png', name: `img-${i}.png`, sizeBytes: 5 * MIB };
      expect(tracker.canFitImage(img)).toBe(true);
      expect(tracker.tryAppendImage(img)).toBe(true);
    }

    const bigPdf = { mediaType: 'application/pdf', name: 'report.pdf', sizeBytes: 10 * MIB };
    expect(tracker.canFitDocument(bigPdf)).toBe(false);
    expect(tracker.tryAppendDocument(bigPdf)).toBe(false);

    const smallerPdf = { mediaType: 'application/pdf', name: 'brief.pdf', sizeBytes: 5 * MIB };
    expect(tracker.canFitDocument(smallerPdf)).toBe(true);
    expect(tracker.tryAppendDocument(smallerPdf)).toBe(true);
  });
});

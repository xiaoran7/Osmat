import { mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDesktopHandlers } from '../src/production-executors.js';

const CAPTURES_DIR = join(tmpdir(), 'osmat-captures');
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const createdPaths: string[] = [];

function trackCaptureFile(filePath: string): string {
  createdPaths.push(filePath);
  return filePath;
}

function buildTestBmp(width: number, height: number, bpp: 24 | 32 = 32, topDown = false): Buffer {
  const bytesPerPx = bpp / 8;
  const stride = (width * bytesPerPx + 3) & ~3;
  const pixelBytes = stride * height;
  const buf = Buffer.alloc(54 + pixelBytes);
  buf[0] = 0x42;
  buf[1] = 0x4d;
  buf.writeUInt32LE(54 + pixelBytes, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(topDown ? -height : height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(bpp, 28);
  for (let y = 0; y < height; y += 1) {
    const row = 54 + y * stride;
    for (let x = 0; x < width; x += 1) {
      const px = row + x * bytesPerPx;
      buf[px] = (x * 7 + y) & 0xff;
      buf[px + 1] = (x + y * 5) & 0xff;
      buf[px + 2] = (x ^ y) & 0xff;
      if (bytesPerPx === 4) buf[px + 3] = 255;
    }
  }
  return buf;
}

afterEach(async () => {
  while (createdPaths.length > 0) {
    const target = createdPaths.pop()!;
    try {
      await rm(target, { force: true });
    } catch { /* ignore */ }
  }
});

describe('createDesktopHandlers async capture_window', () => {
  it('writes identical PNG bytes from pngBuffer, preserves metadata, and supports 32-bit downscaled BMPs', async () => {
    const hwnd = 91001;
    const bmp = buildTestBmp(1920, 1080, 32, true);
    const fakeBridge = {
      listWindows: async () => ({
        ok: true,
        windows: [{ hwnd, title: 'Desktop', rect: { left: 10, top: 20, right: 1930, bottom: 1100 } }],
      }),
      captureWindow: async (targetHwnd: number, outputPath: string) => {
        trackCaptureFile(outputPath);
        await writeFile(outputPath, bmp);
        return { ok: true, hwnd: targetHwnd, width: 1920, height: 1080, bytesWritten: bmp.length, outputPath };
      },
    };

    const handlers = createDesktopHandlers(fakeBridge as never);
    const out = (await handlers.desktopInspect!({ action: 'capture_window', hwnd: String(hwnd) })) as Record<string, unknown>;
    const pngPath = join(CAPTURES_DIR, `osmat-win-capture-${hwnd}.png`);
    trackCaptureFile(pngPath);

    expect(out.ok).toBe(true);
    expect(out.capturePath).toBe(pngPath);
    expect(out.sourceWidth).toBe(1920);
    expect(out.sourceHeight).toBe(1080);
    expect(out.scaleFactor).toBe(2);
    expect(out.imageWidth).toBe(960);
    expect(out.imageHeight).toBe(540);
    expect(out.windowRect).toEqual({ left: 10, top: 20, right: 1930, bottom: 1100 });
    expect(out.coordinateHint).toBe('Screen physical coordinates: x = 10 + imgX * 2, y = 20 + imgY * 2');

    const diskPng = await readFile(pngPath);
    const base64Png = Buffer.from(String(out.screenshotPngBase64), 'base64');
    expect(diskPng.equals(base64Png)).toBe(true);
    expect(diskPng.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(diskPng.readUInt32BE(16)).toBe(960);
    expect(diskPng.readUInt32BE(20)).toBe(540);
  });

  it('skips PNG conversion, listWindows, and pruning when captureWindow succeeds without writing BMP', async () => {
    const hwnd = 91002;
    const absBmp = join(CAPTURES_DIR, `osmat-win-capture-${hwnd}.bmp`);
    await rm(absBmp, { force: true });
    let listWindowsCalls = 0;

    const fakeBridge = {
      listWindows: async () => {
        listWindowsCalls += 1;
        return { ok: true, windows: [] };
      },
      captureWindow: async (targetHwnd: number, outputPath: string) => ({
        ok: true,
        hwnd: targetHwnd,
        outputPath,
      }),
    };

    const handlers = createDesktopHandlers(fakeBridge as never);
    const out = (await handlers.desktopInspect!({ action: 'capture_window', hwnd: String(hwnd) })) as Record<string, unknown>;

    expect(out.ok).toBe(true);
    expect(out.capturePath).toBe(absBmp);
    expect(out.screenshotPngBase64).toBeUndefined();
    expect(out.windowRect).toBeUndefined();
    expect(listWindowsCalls).toBe(0);
  });

  it('preserves BMP fallback when BMP bytes are corrupt while still collecting windowRect', async () => {
    const hwnd = 91003;
    const absBmp = join(CAPTURES_DIR, `osmat-win-capture-${hwnd}.bmp`);
    const fakeBridge = {
      listWindows: async () => ({
        ok: true,
        windows: [{ hwnd, title: 'Corrupt', rect: { left: 5, top: 6, right: 105, bottom: 206 } }],
      }),
      captureWindow: async (targetHwnd: number, outputPath: string) => {
        trackCaptureFile(outputPath);
        await writeFile(outputPath, Buffer.from('not-a-valid-bmp'));
        return { ok: true, hwnd: targetHwnd, outputPath };
      },
    };

    const handlers = createDesktopHandlers(fakeBridge as never);
    const out = (await handlers.desktopInspect!({ action: 'capture_window', hwnd: String(hwnd) })) as Record<string, unknown>;

    expect(out.ok).toBe(true);
    expect(out.capturePath).toBe(absBmp);
    expect(out.screenshotPngBase64).toBeUndefined();
    expect(out.windowRect).toEqual({ left: 5, top: 6, right: 105, bottom: 206 });
  });

  it('prunes capture directory to 16 newest capture files while keeping unrelated files intact', async () => {
    await mkdir(CAPTURES_DIR, { recursive: true });
    const unrelatedFile = trackCaptureFile(join(CAPTURES_DIR, 'keep-me-unrelated.txt'));
    await writeFile(unrelatedFile, 'keep');

    const baseTimeSec = Math.floor(Date.now() / 1000) - 500;
    const seededOldest: string[] = [];
    for (let i = 0; i < 18; i += 1) {
      const name = `osmat-win-capture-${92000 + i}.png`;
      const full = trackCaptureFile(join(CAPTURES_DIR, name));
      await writeFile(full, Buffer.from([i]));
      const ts = baseTimeSec + i * 10;
      await utimes(full, ts, ts);
      if (i < 4) seededOldest.push(name);
    }

    const hwnd = 92100;
    const bmp = buildTestBmp(32, 32, 24);
    const fakeBridge = {
      listWindows: async () => ({ ok: true, windows: [] }),
      captureWindow: async (targetHwnd: number, outputPath: string) => {
        trackCaptureFile(outputPath);
        await writeFile(outputPath, bmp);
        return { ok: true, hwnd: targetHwnd, outputPath };
      },
    };

    const handlers = createDesktopHandlers(fakeBridge as never);
    const out = (await handlers.desktopInspect!({ action: 'capture_window', hwnd: String(hwnd) })) as Record<string, unknown>;
    trackCaptureFile(join(CAPTURES_DIR, `osmat-win-capture-${hwnd}.png`));

    expect(out.ok).toBe(true);
    const remaining = await readdir(CAPTURES_DIR);
    const remainingCaptures = remaining.filter((f) => /^osmat-win-capture-\d+\.(?:bmp|png)$/i.test(f));
    expect(remainingCaptures.length).toBeLessThanOrEqual(16);
    expect(remaining).toContain('keep-me-unrelated.txt');
    for (const oldName of seededOldest) {
      expect(remaining).not.toContain(oldName);
    }
  });

  it('yields to the event loop while async file I/O and PNG compression are in flight', async () => {
    const hwnd = 91004;
    const bmp = buildTestBmp(1920, 1080, 32);
    const fakeBridge = {
      listWindows: async () => ({ ok: true, windows: [] }),
      captureWindow: async (targetHwnd: number, outputPath: string) => {
        trackCaptureFile(outputPath);
        await writeFile(outputPath, bmp);
        return { ok: true, hwnd: targetHwnd, outputPath };
      },
    };

    const handlers = createDesktopHandlers(fakeBridge as never);
    let ticksDuringCapture = 0;
    let active = true;
    const tick = () => {
      if (!active) return;
      ticksDuringCapture += 1;
      setImmediate(tick);
    };
    setImmediate(tick);

    const out = (await handlers.desktopInspect!({ action: 'capture_window', hwnd: String(hwnd) })) as Record<string, unknown>;
    active = false;
    trackCaptureFile(join(CAPTURES_DIR, `osmat-win-capture-${hwnd}.png`));

    expect(out.ok).toBe(true);
    expect(ticksDuringCapture).toBeGreaterThan(0);
  });

  it('handles concurrent capture_window calls without failing on concurrent prune removals', async () => {
    const bmp = buildTestBmp(640, 360, 32);
    const hwnds = Array.from({ length: 12 }, (_, idx) => 93000 + idx);
    const fakeBridge = {
      listWindows: async () => ({ ok: true, windows: [] }),
      captureWindow: async (targetHwnd: number, outputPath: string) => {
        trackCaptureFile(outputPath);
        await writeFile(outputPath, bmp);
        return { ok: true, hwnd: targetHwnd, outputPath };
      },
    };
    const handlers = createDesktopHandlers(fakeBridge as never);
    const results = await Promise.all(
      hwnds.map(async (hwnd) => {
        trackCaptureFile(join(CAPTURES_DIR, `osmat-win-capture-${hwnd}.png`));
        return (await handlers.desktopInspect!({ action: 'capture_window', hwnd: String(hwnd) })) as Record<string, unknown>;
      }),
    );

    for (const res of results) {
      expect(res.ok).toBe(true);
      expect(typeof res.screenshotPngBase64).toBe('string');
      expect(res.imageWidth).toBe(640);
      expect(res.imageHeight).toBe(360);
    }
    const remaining = (await readdir(CAPTURES_DIR)).filter((f) => /^osmat-win-capture-\d+\.(?:bmp|png)$/i.test(f));
    expect(remaining.length).toBeLessThanOrEqual(16);
  });
});

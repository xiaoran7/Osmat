/**
 * Shared async filesystem & bounded-concurrency helpers for workspace browser and git diff (`workspace-fs-helpers.ts`).
 * Author: Tanner
 */
import { realpathSync } from 'node:fs';
import { access, open, realpath, stat } from 'node:fs/promises';

export async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectoryAsync(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

export function safeRealpath(target: string): string | null {
  try {
    return realpathSync.native(target);
  } catch {
    return null;
  }
}

export async function readFilePrefix(path: string, limit: number) {
  const info = await stat(path);
  if (!info.isFile()) return null;
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(info.size, limit));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return { slice: buffer.subarray(0, bytesRead), truncated: info.size > limit };
  } finally {
    await file.close();
  }
}

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function findUtf8TruncatedEnd(buf: Uint8Array): number {
  const end = buf.length;
  if (end === 0) return 0;
  let i = end - 1;
  while (i > 0 && end - 1 - i < 3 && (buf[i]! & 0xc0) === 0x80) {
    i -= 1;
  }
  const lead = buf[i]!;
  let expectedLen = 0;
  if (lead < 0x80) expectedLen = 1;
  else if (lead >= 0xc2 && lead <= 0xdf) expectedLen = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expectedLen = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expectedLen = 4;
  else return end;

  const actualLen = end - i;
  if (actualLen >= expectedLen) return end;
  if (actualLen >= 2) {
    const second = buf[i + 1]!;
    if (
      (lead === 0xe0 && second < 0xa0) ||
      (lead === 0xed && second > 0x9f) ||
      (lead === 0xf0 && second < 0x90) ||
      (lead === 0xf4 && second > 0x8f)
    ) {
      return end;
    }
  }
  return i;
}

export function decodeUtf8Prefix(buf: Uint8Array, truncated = false): string | null {
  if (buf.includes(0)) return null;
  const slice = truncated ? buf.subarray(0, findUtf8TruncatedEnd(buf)) : buf;
  try {
    return UTF8_FATAL_DECODER.decode(slice);
  } catch {
    return null;
  }
}

export async function safeRealpathAsync(target: string): Promise<string | null> {
  try {
    return await realpath(target);
  } catch {
    return null;
  }
}

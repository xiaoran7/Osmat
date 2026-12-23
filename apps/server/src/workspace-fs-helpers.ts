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
    return realpathSync(target);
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

export async function safeRealpathAsync(target: string): Promise<string | null> {
  try {
    return await realpath(target);
  } catch {
    return null;
  }
}

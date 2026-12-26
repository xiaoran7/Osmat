import { expect, it } from 'vitest';
import { waitForWrites } from '../src/product-store-io.js';

it('waits for remaining writes before surfacing a failed batch to retry', async () => {
  const other = Promise.withResolvers<void>();
  const failed = new Error('synthetic write failed');
  let settled = false;
  const batch = waitForWrites([Promise.reject(failed), other.promise]).finally(() => { settled = true; });
  const outcome = batch.catch(error => error);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(settled).toBe(false);
  other.resolve();
  expect(await outcome).toBe(failed);
  expect(settled).toBe(true);
  await expect(waitForWrites([Promise.resolve()])).resolves.toBeUndefined();
});

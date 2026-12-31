/**
 * UTF-8 boundary-safe tail decoding and ring buffer for server terminal output.
 * Author: Tanner
 */

/**
 * Decodes a UTF-8 tail buffer, optionally skipping up to 3 leading UTF-8
 * continuation bytes (`10xxxxxx`) left behind when an earlier byte prefix was dropped.
 */
export function decodeUtf8Tail(buf: Buffer, dropLeadingContinuation: boolean): string {
  if (buf.length === 0) return '';
  if (!dropLeadingContinuation) return buf.toString('utf8');
  let skip = 0;
  while (skip < 3 && skip < buf.length && (buf[skip]! & 0xc0) === 0x80) skip += 1;
  return (skip > 0 ? buf.subarray(skip) : buf).toString('utf8');
}

/**
 * Bounded byte ring that retains the latest `maxBytes` of terminal output and
 * aligns UTF-8 decoding at the leading boundary whenever bytes were dropped.
 */
export class Utf8TailRing {
  private buffer = Buffer.alloc(0);
  private cursor = 0;
  private size = 0;
  overflow = false;

  constructor(private readonly maxBytes: number) {}

  get byteLength(): number { return this.size; }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    const nextSize = this.size + chunk.length;
    if (nextSize > this.maxBytes) this.overflow = true;
    if (nextSize > this.buffer.length && this.buffer.length < this.maxBytes) {
      const capacity = Math.min(this.maxBytes, Math.max(nextSize, 1024, this.buffer.length * 2));
      const expanded = Buffer.allocUnsafeSlow(capacity);
      this.buffer.copy(expanded, 0, 0, this.size);
      this.buffer = expanded;
    }
    this.size = Math.min(nextSize, this.maxBytes);
    if (chunk.length >= this.maxBytes) {
      chunk.copy(this.buffer, 0, chunk.length - this.maxBytes);
      this.cursor = 0;
      return;
    }
    const written = chunk.copy(this.buffer, this.cursor);
    if (written < chunk.length) chunk.copy(this.buffer, 0, written);
    this.cursor = (this.cursor + chunk.length) % this.maxBytes;
  }

  toUtf8(): string {
    const tail = this.size < this.maxBytes || this.cursor === 0
      ? this.buffer.subarray(0, this.size)
      : Buffer.concat([this.buffer.subarray(this.cursor), this.buffer.subarray(0, this.cursor)]);
    return decodeUtf8Tail(tail, this.overflow);
  }
}

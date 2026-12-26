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
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;
  overflow = false;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.maxBytes) {
      const droppedBytes = this.totalBytes > 0 || chunk.length > this.maxBytes;
      this.chunks.length = 0;
      this.chunks.push(chunk.length > this.maxBytes ? chunk.subarray(chunk.length - this.maxBytes) : chunk);
      this.totalBytes = this.maxBytes;
      if (droppedBytes) this.overflow = true;
      return;
    }
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift()!;
      this.totalBytes -= dropped.length;
      this.overflow = true;
    }
  }

  toUtf8(): string {
    if (this.chunks.length === 0) return '';
    const joined = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.totalBytes);
    const trimmed = joined.length > this.maxBytes;
    const slice = trimmed ? joined.subarray(joined.length - this.maxBytes) : joined;
    return decodeUtf8Tail(slice, this.overflow || trimmed);
  }
}

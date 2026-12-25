/**
 * Contract tests for the self-hosted gateway Nginx SPA Content-Security-Policy header
 * (`deploy/nginx/osmat-platform-web.conf.template`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const NGINX_TEMPLATE_PATH = resolve(TEST_DIR, '../../../deploy/nginx/osmat-platform-web.conf.template');

function findClosingBrace(text: string, openBraceIndex: number): number {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let inComment = false;

  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (inComment) {
      if (ch === '\n') inComment = false;
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '#') {
      inComment = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractLocationBlock(confText: string, locationHeader: string): string {
  const escaped = locationHeader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`location\\s+${escaped}\\s*\\{`);
  const match = pattern.exec(confText);
  if (!match) {
    throw new Error(`Unable to find Nginx block for "location ${locationHeader}"`);
  }
  const openBraceIndex = match.index + match[0].length - 1;
  const closeBraceIndex = findClosingBrace(confText, openBraceIndex);
  if (closeBraceIndex === -1) {
    throw new Error(`Unclosed Nginx block for "location ${locationHeader}"`);
  }
  return confText.slice(openBraceIndex + 1, closeBraceIndex);
}

function stripNestedLocationBlocks(blockBody: string): string {
  let result = blockBody;
  const nestedPattern = /location\s+[^\n{]+\{/;
  let match = nestedPattern.exec(result);
  while (match) {
    const openBraceIndex = match.index + match[0].length - 1;
    const closeBraceIndex = findClosingBrace(result, openBraceIndex);
    if (closeBraceIndex === -1) break;
    result = `${result.slice(0, match.index)}${result.slice(closeBraceIndex + 1)}`;
    match = nestedPattern.exec(result);
  }
  return result;
}

function parseCspDirectives(blockBody: string): Map<string, string[]> {
  const headerMatch = blockBody.match(
    /add_header\s+Content-Security-Policy\s+"([^"]+)"(?:\s+always)?;/,
  );
  if (!headerMatch?.[1]) {
    throw new Error('Missing Content-Security-Policy add_header directive');
  }

  const directives = new Map<string, string[]>();
  for (const rawDirective of headerMatch[1].split(';')) {
    const trimmed = rawDirective.trim();
    if (!trimmed) continue;
    const [name, ...sources] = trimmed.split(/\s+/);
    if (!name) continue;
    directives.set(name.toLowerCase(), sources);
  }
  return directives;
}

describe('Nginx SPA Content-Security-Policy contract', () => {
  const confText = readFileSync(NGINX_TEMPLATE_PATH, 'utf8');
  const spaDirectives = parseCspDirectives(extractLocationBlock(confText, '/'));

  it('allows self, data, blob, and https in img-src and self, blob, and https in media-src', () => {
    expect(spaDirectives.get('img-src')).toEqual(["'self'", 'data:', 'blob:', 'https:']);
    expect(spaDirectives.get('media-src')).toEqual(["'self'", 'blob:', 'https:']);
    expect(spaDirectives.get('media-src')).not.toContain('http:');
    expect(spaDirectives.get('media-src')).not.toContain('*');
  });

  it('preserves strict script-src, object-src, and frame-ancestors directives on SPA routes', () => {
    expect(spaDirectives.get('script-src')).toEqual(["'self'"]);
    expect(spaDirectives.get('object-src')).toEqual(["'none'"]);
    expect(spaDirectives.get('frame-ancestors')).toEqual(["'none'"]);
  });

  it('keeps API and SSE location blocks locked down to default-src none', () => {
    for (const apiLocation of ['= /v1/stream', '= /v3/remote/stream', '^~ /v1/', '^~ /v3/remote/']) {
      const ownBody = stripNestedLocationBlocks(extractLocationBlock(confText, apiLocation));
      const apiDirectives = parseCspDirectives(ownBody);
      expect(apiDirectives.get('default-src')).toEqual(["'none'"]);
      expect(apiDirectives.get('frame-ancestors')).toEqual(["'none'"]);
    }
  });

  it('nests desktop stream inside ^~ /v3/remote/ with unbuffered 1h streaming and repeated security headers', () => {
    const desktopStreamPattern = '^/v3/remote/runners/[^/]+/desktop/stream$';
    const remoteParentBlock = extractLocationBlock(confText, '^~ /v3/remote/');
    const desktopStreamBlock = extractLocationBlock(remoteParentBlock, `~ ${desktopStreamPattern}`);

    for (const directive of [
      'proxy_pass ${GATEWAY_ORIGIN};',
      'proxy_buffering off;',
      'proxy_cache off;',
      'gzip off;',
      'chunked_transfer_encoding on;',
      'proxy_read_timeout 1h;',
      'proxy_send_timeout 1h;',
      'add_header Cache-Control "no-store" always;',
      'add_header X-Accel-Buffering no always;',
      'add_header X-Content-Type-Options "nosniff" always;',
      'add_header X-Frame-Options "DENY" always;',
      'add_header Referrer-Policy "no-referrer" always;',
      'add_header Content-Security-Policy "default-src \'none\'; frame-ancestors \'none\'" always;',
    ]) {
      expect(desktopStreamBlock).toContain(directive);
    }

    const desktopDirectives = parseCspDirectives(desktopStreamBlock);
    expect(desktopDirectives.get('default-src')).toEqual(["'none'"]);
    expect(desktopDirectives.get('frame-ancestors')).toEqual(["'none'"]);

    const parentOwnBody = stripNestedLocationBlocks(remoteParentBlock);
    expect(parentOwnBody).toContain('proxy_read_timeout 60s;');
    expect(parentOwnBody).toContain('proxy_send_timeout 60s;');
  });

  it('anchors the nested desktop stream regex with trailing $ so control POST routes stay on the parent block', () => {
    const desktopStreamPattern = '^/v3/remote/runners/[^/]+/desktop/stream$';
    const remoteParentBlock = extractLocationBlock(confText, '^~ /v3/remote/');
    expect(() => extractLocationBlock(remoteParentBlock, `~ ${desktopStreamPattern}`)).not.toThrow();

    const regex = new RegExp(desktopStreamPattern);
    expect(regex.test('/v3/remote/runners/runner-01/desktop/stream')).toBe(true);
    expect(regex.test('/v3/remote/runners/runner-01/desktop/stream/stream-123')).toBe(false);
    expect(regex.test('/v3/remote/runners/runner-01/sub/desktop/stream')).toBe(false);
  });
});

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

function extractLocationBlock(confText: string, locationHeader: string): string {
  const escaped = locationHeader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`location\\s+${escaped}\\s*\\{([\\s\\S]*?)\\n\\s*\\}`);
  const match = confText.match(pattern);
  if (!match?.[1]) {
    throw new Error(`Unable to find Nginx block for "location ${locationHeader}"`);
  }
  return match[1];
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
      const apiDirectives = parseCspDirectives(extractLocationBlock(confText, apiLocation));
      expect(apiDirectives.get('default-src')).toEqual(["'none'"]);
      expect(apiDirectives.get('frame-ancestors')).toEqual(["'none'"]);
    }
  });
});

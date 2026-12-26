/**
 * Contract tests for `deploy/platform-web.Dockerfile` and
 * `deploy/nginx/osmat-platform-web.conf.template` runtime envsubst filtering,
 * bind host defaults, healthcheck, and core routing invariants.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const DOCKERFILE_PATH = resolve(TEST_DIR, '../../../deploy/platform-web.Dockerfile');
const NGINX_TEMPLATE_PATH = resolve(TEST_DIR, '../../../deploy/nginx/osmat-platform-web.conf.template');

function parseDockerfileEnv(dockerfileText: string): Map<string, string> {
  const envMap = new Map<string, string>();
  const normalized = dockerfileText.replace(/\\\r?\n/g, ' ');
  for (const rawLine of normalized.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !/^ENV\s+/i.test(line)) continue;
    const body = line.replace(/^ENV\s+/i, '').trim();
    if (body.includes('=')) {
      const pairPattern = /([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g;
      for (const match of body.matchAll(pairPattern)) {
        const key = match[1];
        const rawValue = match[2];
        if (!key || rawValue === undefined) continue;
        envMap.set(key, rawValue.replace(/^["']|["']$/g, ''));
      }
    } else {
      const spaceMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/.exec(body);
      if (spaceMatch?.[1] && spaceMatch[2] !== undefined) {
        envMap.set(spaceMatch[1], spaceMatch[2].trim().replace(/^["']|["']$/g, ''));
      }
    }
  }
  return envMap;
}

function extractTemplatePlaceholders(templateText: string): string[] {
  const names = new Set<string>();
  for (const match of templateText.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names].sort();
}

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

describe('platform-web Dockerfile and Nginx template contract', () => {
  const dockerfileText = readFileSync(DOCKERFILE_PATH, 'utf8');
  const templateText = readFileSync(NGINX_TEMPLATE_PATH, 'utf8');
  const envMap = parseDockerfileEnv(dockerfileText);

  it('sets NGINX_ENVSUBST_FILTER and WEB_HOST=0.0.0.0 without legacy ENVSUBST_FILTER', () => {
    expect(envMap.get('NGINX_ENVSUBST_FILTER')).toBe('^(GATEWAY_|WEB_)');
    expect(envMap.has('ENVSUBST_FILTER')).toBe(false);
    expect(dockerfileText).not.toMatch(/(?:^|\s)ENVSUBST_FILTER=/);
    expect(envMap.get('WEB_HOST')).toBe('0.0.0.0');
    expect(envMap.get('WEB_PORT')).toBe('3100');
  });

  it('exposes port 3100 and keeps the loopback HEALTHCHECK probe', () => {
    expect(dockerfileText).toMatch(/^\s*EXPOSE\s+3100\b/m);
    const normalized = dockerfileText.replace(/\\\r?\n/g, ' ');
    expect(normalized).toMatch(
      /^\s*HEALTHCHECK\b[^\n]*http:\/\/127\.0\.0\.1:\$\{WEB_PORT\}\/manifest\.webmanifest/m,
    );
  });

  it('matches every template ${...} placeholder with NGINX_ENVSUBST_FILTER and rejects unrelated env names', () => {
    const filterSource = envMap.get('NGINX_ENVSUBST_FILTER');
    expect(filterSource).toBeTruthy();
    const filterRegex = new RegExp(filterSource!);

    const placeholders = extractTemplatePlaceholders(templateText);
    expect(placeholders).toEqual([
      'GATEWAY_ACCESS_TOKEN',
      'GATEWAY_ORIGIN',
      'WEB_HOST',
      'WEB_PORT',
      'WEB_ROOT',
    ]);

    for (const placeholder of placeholders) {
      expect(filterRegex.test(placeholder)).toBe(true);
    }

    for (const unrelated of ['PATH', 'HOME', 'NGINX_VERSION', 'SECRET_TOKEN', 'APP_WEB_HOST', 'MY_GATEWAY_ORIGIN']) {
      expect(filterRegex.test(unrelated)).toBe(false);
    }
  });

  it('preserves listen, SSE unbuffered routes, WebSocket /v3/remote/ws, and SPA fallback', () => {
    expect(templateText).toMatch(/^\s*listen\s+\$\{WEB_HOST\}:\$\{WEB_PORT\};/m);

    for (const sseLocation of ['= /v1/stream', '= /v3/remote/stream']) {
      const block = extractLocationBlock(templateText, sseLocation);
      expect(block).toContain('proxy_buffering off;');
      expect(block).toContain('proxy_cache off;');
      expect(block).toContain('gzip off;');
      expect(block).toContain('add_header X-Accel-Buffering no always;');
    }

    const remoteBlock = extractLocationBlock(templateText, '^~ /v3/remote/');
    const desktopStreamBlock = extractLocationBlock(
      remoteBlock,
      '~ ^/v3/remote/runners/[^/]+/desktop/stream$',
    );
    expect(desktopStreamBlock).toContain('proxy_buffering off;');
    expect(desktopStreamBlock).toContain('proxy_cache off;');
    expect(desktopStreamBlock).toContain('gzip off;');
    expect(desktopStreamBlock).toContain('add_header X-Accel-Buffering no always;');

    const wsBlock = extractLocationBlock(templateText, '= /v3/remote/ws');
    expect(wsBlock).toContain('proxy_pass ${GATEWAY_ORIGIN};');
    expect(wsBlock).toContain('proxy_read_timeout 86400s;');
    expect(wsBlock).toContain('proxy_send_timeout 86400s;');
    expect(templateText).toContain('proxy_set_header Upgrade $http_upgrade;');
    expect(templateText).toContain('proxy_set_header Connection $osmat_connection;');

    const spaBlock = extractLocationBlock(templateText, '/');
    expect(spaBlock).toContain('try_files $uri $uri/ /index.html;');
  });
});

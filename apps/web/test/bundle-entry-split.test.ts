/**
 * Osmat — Behavioral regressions for protocol image-token constant ownership
 * and Cloud Gateway lazy App Suspense fallback geometry (`bundle-entry-split.test.ts`).
 * Author: Tanner
 */
import fs from 'node:fs';
import path from 'node:path';
import { ESTIMATED_TOKENS_PER_IMAGE as HARNESS_TOKENS_PER_IMAGE } from '@osmat/harness';
import { ESTIMATED_TOKENS_PER_IMAGE as PROTOCOL_TOKENS_PER_IMAGE } from '@osmat/protocol';
import { Suspense, createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AppEntry as GatewayAppEntry } from '../src/AppEntryGateway';
import { BootSkeleton, PlatformGatewayShell } from '../src/components/PlatformGatewayShell';
import {
  clearPlatformTenantCaches,
  registerPlatformTenantResetHook,
  registerPlatformTenantScopeListener,
  setPlatformTenantScope,
} from '../src/lib/platformCacheReset';

const WEB_SRC_DIR = path.resolve(__dirname, '../src');

function collectGatewayStaticImports(): { srcFiles: string[]; externalSpecs: string[] } {
  const visited = new Set<string>();
  const externalSpecs = new Set<string>();
  const resolveImport = (fromFile: string, spec: string): string | null => {
    if (!spec.startsWith('.')) {
      externalSpecs.add(spec);
      return null;
    }
    if (fromFile.endsWith('main.tsx') && spec === './AppEntry') {
      return path.join(WEB_SRC_DIR, 'AppEntryGateway.tsx');
    }
    const base = path.resolve(path.dirname(fromFile), spec);
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, path.join(base, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return base;
  };
  const walk = (file: string) => {
    if (visited.has(file)) return;
    visited.add(file);
    if (!file.startsWith(WEB_SRC_DIR) || !/\.(ts|tsx)$/.test(file)) return;
    const text = fs.readFileSync(file, 'utf8');
    const re = /^\s*import\s+(?!type\b)(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const target = resolveImport(file, match[1]!);
      if (target) walk(target);
    }
  };
  walk(path.join(WEB_SRC_DIR, 'main.tsx'));
  return {
    srcFiles: [...visited].filter((f) => f.startsWith(WEB_SRC_DIR)).map((f) => path.relative(WEB_SRC_DIR, f).replace(/\\/g, '/')),
    externalSpecs: [...externalSpecs],
  };
}

describe('gateway entry split and protocol image token constant', () => {
  it('defines ESTIMATED_TOKENS_PER_IMAGE = 1024 in @osmat/protocol and re-exports it from @osmat/harness', () => {
    expect(PROTOCOL_TOKENS_PER_IMAGE).toBe(1024);
    expect(HARNESS_TOKENS_PER_IMAGE).toBe(PROTOCOL_TOKENS_PER_IMAGE);
  });

  it('renders BootSkeleton with expected gateway shell geometry in zh and en', () => {
    const zhHtml = renderToStaticMarkup(createElement(BootSkeleton, { locale: 'zh' }));
    expect(zhHtml).toContain('class="osmat-boot-shell"');
    expect(zhHtml).toContain('class="osmat-boot-sidebar"');
    expect(zhHtml).toContain('class="osmat-boot-main"');
    expect(zhHtml).toContain('role="status"');
    expect(zhHtml).toContain('正在连接 Osmat');

    const enHtml = renderToStaticMarkup(createElement(BootSkeleton, { locale: 'en' }));
    expect(enHtml).toContain('class="osmat-boot-shell"');
    expect(enHtml).toContain('Connecting to Osmat');
  });

  it('wraps lazy App in PlatformGatewayShell and React.Suspense with BootSkeleton fallback', () => {
    const root = GatewayAppEntry() as ReactElement<{ children: ReactElement<{ fallback: ReactElement }> }>;
    expect(root.type).toBe(PlatformGatewayShell);
    const suspenseEl = root.props.children;
    expect(suspenseEl.type).toBe(Suspense);
    expect(suspenseEl.props.fallback.type).toBe(BootSkeleton);
  });

  it('keeps gateway entry static graph free of workbench stores, non-gateway CSS, and plugin runtimes', () => {
    const { srcFiles, externalSpecs } = collectGatewayStaticImports();
    const cssFiles = srcFiles.filter((f) => f.endsWith('.css')).sort();
    expect(cssFiles).toEqual(['styles/cds-tokens.css', 'styles/platform-gateway.css']);
    expect(srcFiles.filter((f) => f.startsWith('state/'))).toEqual([]);
    expect(srcFiles).not.toContain('i18n/messages.ts');
    expect(srcFiles).not.toContain('components/Primitives.tsx');
    expect(externalSpecs).not.toContain('@osmat/plugins');
    expect(externalSpecs).not.toContain('@osmat/protocol');
    expect(externalSpecs).not.toContain('@xiaoran7/agenthub-remote-core');
  });

  it('keeps lazy overlays, optional plugin runtimes, and Find-in-Chat out of static entry imports', () => {
    const appSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'App.tsx'), 'utf8');
    expect(appSrc).not.toMatch(/^\s*import\s+(?!type\b).*LocalIntegrationPromptDialog/m);
    expect(appSrc).not.toMatch(/^\s*import\s+(?!type\b).*RemoteDesktopOverlayHost/m);
    expect(appSrc).not.toMatch(/^\s*import\s+(?!type\b).*useDovetPluginStore/m);
    expect(appSrc).not.toMatch(/^\s*import\s+(?!type\b).*useMagpiePluginStore/m);

    const timelineSrc = fs.readFileSync(path.join(WEB_SRC_DIR, 'components/OsmatRemoteTimeline.tsx'), 'utf8');
    expect(timelineSrc).not.toMatch(/^\s*import\s+(?!type\b).*TimelineFindBar/m);
    expect(timelineSrc).not.toMatch(/^\s*import\s+(?!type\b).*timelineFindIndex/m);
  });

  it('invokes registered tenant reset hooks and scope listeners via zero-store platformCacheReset registry', () => {
    const order: string[] = [];
    const seenScopes: string[] = [];
    const unregBefore = registerPlatformTenantResetHook('test-before', () => order.push('before'), 'before-storage');
    const unregAfter = registerPlatformTenantResetHook('test-after', () => order.push('after'), 'after-storage');
    const unregScope = registerPlatformTenantScopeListener('test-scope', (scope) => seenScopes.push(scope));
    try {
      setPlatformTenantScope('tenant-test-scope');
      expect(seenScopes).toEqual(['tenant-test-scope']);
      clearPlatformTenantCaches();
      expect(order).toEqual(['before', 'after']);
    } finally {
      unregBefore();
      unregAfter();
      unregScope();
      setPlatformTenantScope('default');
    }
  });
});

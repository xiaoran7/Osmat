/**
 * Osmat — Behavioral regressions for protocol image-token constant ownership
 * and Cloud Gateway lazy App Suspense fallback geometry (`bundle-entry-split.test.ts`).
 * Author: Tanner
 */
import { ESTIMATED_TOKENS_PER_IMAGE as HARNESS_TOKENS_PER_IMAGE } from '@osmat/harness';
import { ESTIMATED_TOKENS_PER_IMAGE as PROTOCOL_TOKENS_PER_IMAGE } from '@osmat/protocol';
import { Suspense, createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AppEntry as GatewayAppEntry } from '../src/AppEntryGateway';
import { BootSkeleton, PlatformGatewayShell } from '../src/components/PlatformGatewayShell';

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
});

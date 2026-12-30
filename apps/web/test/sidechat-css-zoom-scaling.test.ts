import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function rule(file: string, selector: string) {
  const css = readFileSync(new URL(`../src/styles/${file}.css`, import.meta.url), 'utf8');
  const body = css.split(`${selector} {`)[1]?.split('}')[0];
  expect(body).toBeDefined();
  return body!;
}

describe('Sidechat viewport at non-default CSS zoom', () => {
  it('fits the mobile drawer and its menu without rescaling the measured height', () => {
    const drawer = rule('context-sidebar', '.osmat-context-sidebar.is-chat-drawer');
    const menu = rule('sidechat', '.session-actions-menu');
    expect(drawer).toContain('width: min(calc(92vw / var(--osmat-css-zoom, 1)), 400px)');
    expect(menu).toContain('width: min(248px, calc(100vw / var(--osmat-css-zoom, 1) - 24px))');
    const height = 'var(--vvh, calc(100dvh / var(--osmat-css-zoom, 1)))';
    expect(drawer).toContain(`height: ${height};`);
    expect(menu).toContain(`max-height: calc(${height} - var(--safe-top) - 84px);`);
  });

  it('lets the log shrink in a docked panel rather than displacing the composer', () => {
    expect(rule('context-sidebar', '.osmat-context-sidebar')).toContain('height: 100%');
    for (const selector of ['.sidechat', '.sidechat-log']) {
      const body = rule('sidechat', selector);
      expect(body).toContain('flex: 1');
      expect(body).toContain('min-height: 0');
    }
    expect(rule('sidechat', '.sidechat-log')).toContain('overflow: auto');
  });
});

/**
 * Frontend structure & invariant regression suite for Multi-Agent Collaboration Panel (`v276-collab-panel.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n/messages';

const REPO_ROOT = resolve(__dirname, '../../..');

function readRepo(rel: string): string {
  return readFileSync(resolve(REPO_ROOT, rel), 'utf8');
}

describe('ContextCollabPanel & Right Sidebar Collaboration Integration', () => {
  it('registers bilingual collab tab labels and wires ContextCollabPanel into OsmatContextSidebar + viewPreloader', () => {
    expect(MESSAGES.zh.tabCollab).toBe('并行协作');
    expect(MESSAGES.en.tabCollab).toBe('Parallel Collab');

    const sidebar = readRepo('apps/web/src/components/OsmatContextSidebar.tsx');
    expect(sidebar).toContain("preloadContextPanel('collab')");
    expect(sidebar).toContain("mountedTab === 'collab'");
    expect(sidebar).toContain('ContextCollabPanel');

    const preloader = readRepo('apps/web/src/utils/viewPreloader.ts');
    expect(preloader).toContain("if (tab === 'collab')");
    expect(preloader).toContain("import('../components/ContextCollabPanel')");
  });

  it('follows modern-web-guidance (native <dialog>/<details>), ui-design anti-emoji policy, and zero added CSS !important', () => {
    const panel = readRepo('apps/web/src/components/ContextCollabPanel.tsx');
    expect(panel).toContain('<dialog');
    expect(panel).toContain('showModal()');
    expect(panel).toContain('returnValue = \'\'');
    expect(panel).not.toContain('role="dialog"');
    expect(panel).not.toContain('aria-modal');
    expect(panel).toContain('<details');
    expect(panel).toContain('<summary');
    // No native colorful emoji
    expect(panel).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u);

    const css = readRepo('apps/web/src/styles/context-sidebar.css');
    const collabSection = css.slice(css.indexOf('/* Right Sidebar Multi-Agent Parallel Collaboration Panel'));
    expect(collabSection).toContain('.ctx-collab-dialog:modal');
    expect(collabSection).toContain('.ctx-collab-dialog::backdrop');
    expect(collabSection).toContain('overscroll-behavior: contain');
    expect(collabSection).toContain('interpolate-size: allow-keywords');
    expect(collabSection).not.toContain('!important');
    expect(collabSection).not.toContain('in oklch');
  });
});

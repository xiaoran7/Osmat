/**
 * Unit tests for shared accessible control primitives (`AccessibleControls.tsx`),
 * `SettingsFieldRow` `htmlFor` binding (`Primitives.tsx`), and the static TSX
 * accessibility label checker (`scripts/check-a11y-labels.mjs`).
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FormField, HiddenFileInput, IconButton } from '../src/components/AccessibleControls';
import { IconRefresh } from '../src/components/Icons';
import { SettingsFieldRow } from '../src/components/Primitives';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const CHECKER_SCRIPT = join(REPO_ROOT, 'scripts', 'check-a11y-labels.mjs');

describe('AccessibleControls primitives', () => {
  it('renders IconButton with native type="button", aria-label, and optional title', () => {
    const html = renderToStaticMarkup(
      createElement(
        IconButton,
        { label: 'Refresh list', title: 'Refresh list', className: 'btn' },
        createElement(IconRefresh, { size: 14 }),
      ),
    );
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="Refresh list"');
    expect(html).toContain('title="Refresh list"');
    expect(html).toContain('aria-hidden="true"');
  });

  it('renders HiddenFileInput with type="file" and native hidden attribute', () => {
    const html = renderToStaticMarkup(
      createElement(HiddenFileInput, { accept: 'image/*', multiple: true }),
    );
    expect(html).toContain('type="file"');
    expect(html).toContain('hidden=""');
    expect(html).toContain('accept="image/*"');
    expect(html).toContain('multiple=""');
  });

  it('binds FormField label htmlFor to child input id via useId() and supports hiddenLabel', () => {
    const html = renderToStaticMarkup(
      createElement(
        FormField,
        { label: 'Account email', hiddenLabel: true },
        (id) => createElement('input', { id, type: 'email' }),
      ),
    );
    const forMatch = html.match(/<label for="([^"]+)" class="visually-hidden">Account email<\/label>/);
    expect(forMatch).not.toBeNull();
    const generatedId = forMatch![1];
    expect(html).toContain(`<input id="${generatedId}" type="email"/>`);
  });

  it('renders SettingsFieldRow title as semantic <label htmlFor> when htmlFor is supplied', () => {
    const withFor = renderToStaticMarkup(
      createElement(
        SettingsFieldRow,
        { title: 'System Instruction', htmlFor: 'sys-inst' },
        createElement('textarea', { id: 'sys-inst' }),
      ),
    );
    expect(withFor).toContain('<label class="ht-row-title" for="sys-inst">System Instruction</label>');

    const withoutFor = renderToStaticMarkup(
      createElement(SettingsFieldRow, { title: 'Theme' }, createElement('div', null, 'Light')),
    );
    expect(withoutFor).toContain('<span class="ht-row-title">Theme</span>');
    expect(withoutFor).not.toContain('<label');
  });
});

describe('scripts/check-a11y-labels.mjs', () => {
  it('passes cleanly on apps/web/src', () => {
    const out = execFileSync(process.execPath, [CHECKER_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(out).toContain('0 form-control-missing-label, 0 icon-only-button-missing-name');
  });

  it('exits non-zero when unlabeled inputs, textareas, or icon-only buttons are introduced', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'osmat-a11y-check-'));
    try {
      const badFile = join(tmpDir, 'BadComponent.tsx');
      writeFileSync(
        badFile,
        `
export function BadComponent() {
  return (
    <div>
      <input type="text" placeholder="Email" />
      <textarea rows={2} placeholder="Notes" />
      <button type="button" onClick={() => {}}>
        <IconRefresh size={14} />
      </button>
    </div>
  );
}
`,
        'utf8',
      );

      let failed = false;
      let stderr = '';
      try {
        execFileSync(process.execPath, [CHECKER_SCRIPT, tmpDir], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          stdio: 'pipe',
        });
      } catch (err: unknown) {
        failed = true;
        stderr = String((err as { stderr?: string }).stderr ?? '');
      }
      expect(failed).toBe(true);
      expect(stderr).toContain('[form-control-missing-label]');
      expect(stderr).toContain('[icon-only-button-missing-name]');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

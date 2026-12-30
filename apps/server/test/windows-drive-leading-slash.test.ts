/**
 * Regression tests for leading-slash Windows drive path normalization across
 * workspace-path-guard, workspace-jail, workspace-browser, and control-browser uploads.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlBrowser } from '../src/control-browser.js';
import { RegisteredWorkspaceBrowser } from '../src/workspace-browser.js';
import { createProtectedDataDirContext, resolveJailedWorkspacePath } from '../src/workspace-jail.js';
import { expandHomeDir, hasForbiddenPathSegment, isAbsoluteWorkspacePath } from '../src/workspace-path-guard.js';

const ORIGINAL_PLATFORM = process.platform;

function setProcessPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

afterEach(() => {
  setProcessPlatform(ORIGINAL_PLATFORM);
});

describe('workspace-path-guard leading-slash Windows drive normalization', () => {
  it('accepts /D:/... and \\D:\\... on win32 while blocking NTFS ADS, UNC, and forbidden segments', () => {
    setProcessPlatform('win32');

    expect(expandHomeDir('/D:/repo/a.ts')).toBe('D:/repo/a.ts');
    expect(expandHomeDir('\\D:\\repo\\a.ts')).toBe('D:\\repo\\a.ts');
    expect(expandHomeDir('//server/share/a.ts')).toBe('//server/share/a.ts');
    expect(expandHomeDir('\\\\server\\share\\a.ts')).toBe('\\\\server\\share\\a.ts');

    expect(isAbsoluteWorkspacePath('/D:/repo/a.ts')).toBe(true);
    expect(isAbsoluteWorkspacePath('\\D:\\repo\\a.ts')).toBe(true);
    expect(isAbsoluteWorkspacePath('//server/share/a.ts')).toBe(false);
    expect(isAbsoluteWorkspacePath('\\\\server\\share\\a.ts')).toBe(false);
    expect(isAbsoluteWorkspacePath('//D:/repo/a.ts')).toBe(false);
    expect(isAbsoluteWorkspacePath('\\\\D:\\repo\\a.ts')).toBe(false);

    expect(hasForbiddenPathSegment('/D:/repo/a.ts')).toBe(false);
    expect(hasForbiddenPathSegment('\\D:\\repo\\a.ts')).toBe(false);
    expect(hasForbiddenPathSegment('/D:/repo/a.ts:stream')).toBe(true);
    expect(hasForbiddenPathSegment('\\D:\\repo\\a.ts:stream')).toBe(true);
    expect(hasForbiddenPathSegment('D:\\repo\\a.ts:stream')).toBe(true);
    expect(hasForbiddenPathSegment('/D:/repo/.git/config')).toBe(true);
    expect(hasForbiddenPathSegment('//D:/repo/a.ts')).toBe(true);
  });

  it('preserves POSIX semantics on non-win32 platforms', () => {
    setProcessPlatform('linux');

    expect(expandHomeDir('/D:/repo/a.ts')).toBe('/D:/repo/a.ts');
    expect(expandHomeDir('\\D:\\repo\\a.ts')).toBe('\\D:\\repo\\a.ts');
    expect(isAbsoluteWorkspacePath('/D:/repo/a.ts')).toBe(true);
    expect(isAbsoluteWorkspacePath('\\D:\\repo\\a.ts')).toBe(false);
    expect(hasForbiddenPathSegment('/D:/repo/a.ts')).toBe(true);
  });
});

describe('workspace-jail leading-slash Windows drive normalization', () => {
  it('strips single leading slash before NTFS ADS check on win32 and still rejects UNC and ADS', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-jail-drive-'));
    try {
      const ctx = createProtectedDataDirContext(null);
      setProcessPlatform('win32');

      // On win32, single-leading-slash drive paths must strip the slash and pass NTFS ADS checks.
      if (ORIGINAL_PLATFORM === 'win32') {
        const posixStyle = `/${tmpRoot.replaceAll('\\', '/')}/a.ts`;
        const backslashStyle = `\\${tmpRoot}\\a.ts`;
        expect(resolveJailedWorkspacePath(tmpRoot, posixStyle, ctx).relPath).toBe('a.ts');
        expect(resolveJailedWorkspacePath(tmpRoot, backslashStyle, ctx).relPath).toBe('a.ts');
      } else {
        expect(resolveJailedWorkspacePath(tmpRoot, '/D:/repo/a.ts', ctx).relPath).toBe('D:/repo/a.ts');
        expect(resolveJailedWorkspacePath(tmpRoot, '\\D:\\repo\\a.ts', ctx).relPath).toBe('D:/repo/a.ts');
      }

      // NTFS ADS and UNC paths remain strictly rejected.
      expect(() => resolveJailedWorkspacePath(tmpRoot, '/D:/repo/a.ts:stream', ctx)).toThrow(/NTFS alternate data stream/i);
      expect(() => resolveJailedWorkspacePath(tmpRoot, 'D:\\repo\\a.ts:stream', ctx)).toThrow(/NTFS alternate data stream/i);
      expect(() => resolveJailedWorkspacePath(tmpRoot, '//server/share/a.ts', ctx)).toThrow(/UNC path/i);
      expect(() => resolveJailedWorkspacePath(tmpRoot, '\\\\server\\share\\a.ts', ctx)).toThrow(/UNC path/i);

      // Non-win32 keeps POSIX behavior (does not strip leading slash before drive colon).
      setProcessPlatform('linux');
      expect(() => resolveJailedWorkspacePath(tmpRoot, '/D:/repo/a.ts', ctx)).toThrow(/NTFS alternate data stream/i);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('workspace-browser and control-browser upload leading-slash normalization on win32', () => {
  it('passes absolute-path validation for /D:/... and \\D:\\... in checkDirectory and selectWorkspaceDetailed', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-browser-drive-'));
    try {
      const wb = new RegisteredWorkspaceBrowser({ defaultWorkspaceRoot: tmpRoot });
      setProcessPlatform('win32');

      // Passes invalid_workspace_path check on win32 (on real win32 reaches path_not_found; on Linux path.posix.resolve prepends cwd before D:).
      const checkSlash = await wb.checkDirectory('/D:/osmat-nonexistent-dir-check', false);
      const slashErr = 'error' in checkSlash ? checkSlash.error : null;
      expect(slashErr).toBe(ORIGINAL_PLATFORM === 'win32' ? 'path_not_found' : 'forbidden_workspace_path');

      const checkBackslash = await wb.checkDirectory('\\D:\\osmat-nonexistent-dir-check', false);
      const backslashErr = 'error' in checkBackslash ? checkBackslash.error : null;
      expect(backslashErr).toBe(ORIGINAL_PLATFORM === 'win32' ? 'path_not_found' : 'forbidden_workspace_path');

      // Protected/ADS and UNC paths remain blocked.
      const checkAds = await wb.checkDirectory('/D:/repo/a.ts:stream', false);
      expect('error' in checkAds ? checkAds.error : null).toBe('forbidden_workspace_path');

      const checkUnc = await wb.checkDirectory('//server/share/repo', false);
      expect('error' in checkUnc ? checkUnc.error : null).toBe('invalid_workspace_path');

      const selectAds = await wb.selectWorkspaceDetailed('/D:/repo/.git');
      expect(selectAds.ok).toBe(false);
      expect(selectAds.error).toBe('forbidden_workspace_path');

      const selectUnc = await wb.selectWorkspaceDetailed('\\\\server\\share\\repo');
      expect(selectUnc.ok).toBe(false);
      expect(selectUnc.error).toBe('invalid_workspace_path');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('normalizes leading-slash drive paths in ControlBrowser.upload while keeping UNC and ADS rejected', async () => {
    const browser = new ControlBrowser();
    setProcessPlatform('win32');

    await expect(
      browser.upload({ tabId: 1, ref: 'e1', files: ['/D:/repo/report.pdf'] }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: '找不到文件：D:/repo/report.pdf' });

    await expect(
      browser.upload({ tabId: 1, ref: 'e1', files: ['\\D:\\repo\\report.pdf'] }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: '找不到文件：D:\\repo\\report.pdf' });

    await expect(
      browser.upload({ tabId: 1, ref: 'e1', files: ['/D:/repo/report.pdf:stream'] }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('受保护') });

    await expect(
      browser.upload({ tabId: 1, ref: 'e1', files: ['//server/share/a.ts'] }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: '文件路径须为本机的绝对路径。' });

    await expect(
      browser.upload({ tabId: 1, ref: 'e1', files: ['\\\\server\\share\\a.ts'] }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: '文件路径须为本机的绝对路径。' });
  });
});

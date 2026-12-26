import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AUTO_APPROVE_CATEGORIES,
  COMPOSER_PERMISSIONS,
  composerPermission,
  countEnabledAutoApprove,
  localComposerPermission,
  remotePermissionSettings,
} from '../src/lib/composerPermissions';
import { ComposerPermissionButton } from '../src/components/ComposerToolbar';

/**
 * Unit tests for composer permission modes (strict / auto / bypassPermissions),
 * remote AgentHub mapping, and permission button badge rendering.
 * Author: Tanner
 */

describe('@osmat/web — composer strict mode and auto-approve matrix', () => {
  it('exposes strict, auto, and bypassPermissions with omo-guarded mapping', () => {
    expect(COMPOSER_PERMISSIONS.map((m) => m.id)).toEqual(['strict', 'auto', 'bypassPermissions']);
    expect(localComposerPermission('omo-guarded').id).toBe('strict');
    expect(localComposerPermission('auto').id).toBe('auto');
    expect(localComposerPermission('pi-sovereign').id).toBe('bypassPermissions');
    expect(composerPermission('strict').harnessMode).toBe('omo-guarded');
  });

  it('maps strict, auto, and bypassPermissions cleanly for AgentHub remote sessions', () => {
    expect(remotePermissionSettings('strict')).toEqual({
      permission_mode: 'default',
      sandbox: 'workspace-write',
      approval_policy: 'untrusted',
    });
    expect(remotePermissionSettings('auto')).toEqual({
      permission_mode: 'acceptEdits',
      sandbox: 'workspace-write',
      approval_policy: 'on-request',
    });
    expect(remotePermissionSettings('bypassPermissions')).toEqual({
      permission_mode: 'bypassPermissions',
      sandbox: 'danger-full-access',
      approval_policy: 'never',
    });
  });

  it('defines five bilingual auto-approve categories and counts enabled toggles accurately', () => {
    expect(AUTO_APPROVE_CATEGORIES.map((c) => c.key)).toEqual([
      'readOnlyFiles',
      'workspaceEdits',
      'safeShellCommands',
      'webAccess',
      'mcpTools',
    ]);
    expect(countEnabledAutoApprove(undefined)).toBe(5);
    expect(
      countEnabledAutoApprove({
        readOnlyFiles: true,
        workspaceEdits: true,
        safeShellCommands: true,
        webAccess: false,
        mcpTools: false,
      }),
    ).toBe(3);
  });

  it('renders category count badge on ComposerPermissionButton only in auto mode', () => {
    const autoHtml = renderToStaticMarkup(
      createElement(ComposerPermissionButton, {
        mode: 'auto',
        autoApproveCount: 3,
        autoApproveTotal: 5,
        isEn: true,
        open: false,
        onClick: () => {},
      }),
    );
    expect(autoHtml).toContain('3/5');
    expect(autoHtml).toContain('aria-label="Permissions · Auto Mode · 3/5"');

    const strictHtml = renderToStaticMarkup(
      createElement(ComposerPermissionButton, {
        mode: 'strict',
        autoApproveCount: 5,
        autoApproveTotal: 5,
        isEn: false,
        open: false,
        onClick: () => {},
      }),
    );
    expect(strictHtml).toContain('严格模式');
    expect(strictHtml).not.toContain('5/5');
    expect(strictHtml).toContain('aria-label="权限 · 严格模式"');

    const bypassHtml = renderToStaticMarkup(
      createElement(ComposerPermissionButton, {
        mode: 'bypassPermissions',
        autoApproveCount: 3,
        autoApproveTotal: 5,
        isEn: true,
        open: false,
        onClick: () => {},
      }),
    );
    expect(bypassHtml).not.toContain('3/5');
    expect(bypassHtml).toContain('aria-label="Permissions · Bypass"');
  });
});

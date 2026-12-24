/**
 * Form Validation & Accessibility Unit Tests (`form-error-primitives.test.ts`).
 * Verifies WCAG 2.2 ARIA21 (`aria-invalid`), ARIA1 (`aria-describedby`), ARIA19 (`role="alert"`),
 * non-competing `aria-live`, and `validateDovetRoomSlug` across Osmat auth & Dovet forms.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { AccountGateView, ResetPasswordView, validateGatewayEmail } from '../src/components/PlatformGatewayShell';
import { DovetCreateChannelDialog, validateDovetRoomSlug } from '../src/components/DovetStageModals';

describe('Osmat auth & Dovet form accessibility structure', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('ResetPasswordView removes competing aria-live="polite" on active form card and sets noValidate', () => {
    const validToken = 'a'.repeat(43);
    vi.stubGlobal('window', {
      location: { pathname: '/reset-password', search: '', hash: `#token=${validToken}` },
      history: { replaceState: vi.fn() },
    });
    const html = renderToStaticMarkup(
      createElement(ResetPasswordView, {
        locale: 'en',
        onToggleLocale: () => {},
        themeMode: 'light',
        onToggleTheme: () => {},
      }),
    );
    expect(html).toContain('id="osmat-reset-pw"');
    expect(html).toContain('noValidate=""');
    expect(html).not.toContain('aria-live="polite"');
    expect(html).not.toContain('aria-invalid');
  });

  it('AccountGateView renders clean initial shell without premature aria-invalid or role="alert"', () => {
    const html = renderToStaticMarkup(
      createElement(AccountGateView, {
        locale: 'en',
        onToggleLocale: () => {},
        themeMode: 'light',
        onToggleTheme: () => {},
        onAuthenticated: () => {},
      }),
    );
    expect(html).not.toContain('aria-invalid');
    expect(html).not.toContain('role="alert"');

    // noValidate email empty & format continuity
    expect(validateGatewayEmail('', true, false)).toContain('Enter your email');
    expect(validateGatewayEmail('   ', false, true)).toContain('请输入账号邮箱');
    expect(validateGatewayEmail('not-an-email', true, false)).toContain('valid email');
    expect(validateGatewayEmail('not-an-email', false, true)).toContain('有效的邮箱');
    expect(validateGatewayEmail('user@example.com', true, false)).toBe('');
  });

  it('DovetCreateChannelDialog omits persistent gray helper copy when valid, keeps submit active for explicit validation, and validates room slugs bilingually', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(DovetCreateChannelDialog, {
          open: true,
          onClose: () => {},
          onCreate: async () => true,
        }),
      ),
    );
    expect(html).toContain('noValidate=""');
    expect(html).not.toContain('osmat-field-hint');
    expect(html).not.toContain('aria-invalid');
    expect(html).not.toContain('aria-describedby');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toMatch(/type="submit"[^>]*disabled/);

    expect(validateDovetRoomSlug('', true)).toContain('Enter a room slug');
    expect(validateDovetRoomSlug('   ', false)).toContain('请输入频道标识');
    expect(validateDovetRoomSlug('-bad-slug', true)).toContain('Start with a letter or number');
    expect(validateDovetRoomSlug('bad slug!', false)).toContain('需以字母或数字开头');
    expect(validateDovetRoomSlug('a'.repeat(49), true)).toContain('48');
    expect(validateDovetRoomSlug('meeting-arch_01.v2', true)).toBe('');
  });
});

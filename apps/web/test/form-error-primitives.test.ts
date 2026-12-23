/**
 * Component & Accessibility Unit Tests for Shared Form Error Primitives (`form-error-primitives.test.ts`).
 * Verifies WCAG 2.2 ARIA21 (`aria-invalid`), ARIA1 (`aria-describedby`), and ARIA19 (`role="alert"`)
 * across `Primitives.tsx`, `PlatformGatewayShell.tsx`, `PlatformAccountPanel.tsx`, and `DovetStageModals.tsx`.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import {
  FormFieldError,
  FormFieldHint,
  SettingsFieldRow,
  useFieldErrorIds,
} from '../src/components/Primitives';
import { AccountGateView, ResetPasswordView } from '../src/components/PlatformGatewayShell';
import { DovetCreateChannelDialog, validateDovetRoomSlug } from '../src/components/DovetStageModals';

function FieldHarness({
  idPrefix,
  hint,
  error,
  errorId,
  extraDescribedBy,
}: {
  idPrefix?: string;
  hint?: string;
  error?: string;
  errorId?: string;
  extraDescribedBy?: string;
}) {
  const field = useFieldErrorIds({
    ...(idPrefix ? { idPrefix } : {}),
    ...(errorId ? { errorId } : {}),
    hasHint: Boolean(hint),
    hasError: Boolean(error),
    ...(extraDescribedBy ? { extraDescribedBy } : {}),
  });
  return createElement(
    'div',
    null,
    createElement('input', { id: 'test-input', ...field.inputProps }),
    createElement(FormFieldHint, { id: field.hintId }, hint),
    createElement(FormFieldError, { id: field.errorId, message: error }),
  );
}

describe('Shared form error & hint primitives', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('omits aria-invalid and aria-describedby when field is valid and has no hint', () => {
    const html = renderToStaticMarkup(createElement(FieldHarness, { idPrefix: 'email' }));
    expect(html).not.toContain('aria-invalid');
    expect(html).not.toContain('aria-describedby');
    expect(html).not.toContain('role="alert"');
  });

  it('links hint via aria-describedby without aria-invalid when valid', () => {
    const html = renderToStaticMarkup(
      createElement(FieldHarness, { idPrefix: 'slug', hint: 'Letters and numbers only' }),
    );
    expect(html).not.toContain('aria-invalid');
    expect(html).toContain('aria-describedby="slug-hint"');
    expect(html).toContain('id="slug-hint"');
    expect(html).toContain('class="osmat-field-hint"');
    expect(html).toContain('Letters and numbers only');
    expect(html).not.toContain('role="alert"');
  });

  it('merges active hint and error IDs and sets aria-invalid="true" with role="alert" when invalid', () => {
    const html = renderToStaticMarkup(
      createElement(FieldHarness, {
        idPrefix: 'slug',
        hint: '1–48 chars',
        error: 'Invalid room slug.',
      }),
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="slug-hint slug-error"');
    expect(html).toContain('id="slug-hint"');
    expect(html).toContain('id="slug-error"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('class="osmat-auth-alert is-error"');
    expect(html).toContain('Invalid room slug.');
  });

  it('clears aria-invalid and error alert when transitioning from invalid back to recovered state', () => {
    const invalidHtml = renderToStaticMarkup(
      createElement(FieldHarness, {
        idPrefix: 'pw',
        hint: 'At least 10 characters',
        error: 'Password is too short.',
      }),
    );
    expect(invalidHtml).toContain('aria-invalid="true"');
    expect(invalidHtml).toContain('aria-describedby="pw-hint pw-error"');
    expect(invalidHtml).toContain('role="alert"');

    const recoveredHtml = renderToStaticMarkup(
      createElement(FieldHarness, {
        idPrefix: 'pw',
        hint: 'At least 10 characters',
        error: '',
      }),
    );
    expect(recoveredHtml).not.toContain('aria-invalid');
    expect(recoveredHtml).toContain('aria-describedby="pw-hint"');
    expect(recoveredHtml).not.toContain('role="alert"');
  });

  it('supports shared form-level errorId overrides and extraDescribedBy', () => {
    const html = renderToStaticMarkup(
      createElement(FieldHarness, {
        idPrefix: 'login-email',
        errorId: 'osmat-login-error',
        error: 'Invalid credentials',
        extraDescribedBy: 'custom-note',
      }),
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="osmat-login-error custom-note"');
    expect(html).toContain('id="osmat-login-error"');
  });

  it('extends SettingsFieldRow with optional hint, error, and render-prop input binding', () => {
    const staticHtml = renderToStaticMarkup(
      createElement(
        SettingsFieldRow,
        {
          title: 'Endpoint URL',
          hint: 'Use https://',
          error: 'Invalid URL',
          hintId: 'ep-hint',
          errorId: 'ep-err',
        },
        createElement('input', { type: 'url', 'aria-describedby': 'ep-hint ep-err', 'aria-invalid': true }),
      ),
    );
    expect(staticHtml).toContain('id="ep-hint"');
    expect(staticHtml).toContain('Use https://');
    expect(staticHtml).toContain('id="ep-err"');
    expect(staticHtml).toContain('role="alert"');
    expect(staticHtml).toContain('Invalid URL');

    const renderPropHtml = renderToStaticMarkup(
      createElement(
        SettingsFieldRow,
        {
          title: 'Relay URL',
          hint: 'Example: https://relay.example.com',
          error: 'Relay unreachable',
        },
        (field) => createElement('input', { type: 'url', ...field.inputProps }),
      ),
    );
    const hintMatch = renderPropHtml.match(/id="([^"]+-hint)"/);
    const errMatch = renderPropHtml.match(/id="([^"]+-error)"/);
    expect(hintMatch).not.toBeNull();
    expect(errMatch).not.toBeNull();
    expect(renderPropHtml).toContain('aria-invalid="true"');
    expect(renderPropHtml).toContain(`aria-describedby="${hintMatch![1]} ${errMatch![1]}"`);
    expect(renderPropHtml).toContain('role="alert"');
  });
});

describe('Migrated Osmat forms accessibility structure', () => {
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

  it('AccountGateView renders clean initial shell without premature aria-invalid', () => {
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
  });

  it('DovetCreateChannelDialog exposes Room Slug format hint linked via aria-describedby and validates slug', () => {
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
    const hintMatch = html.match(/id="([^"]+-slug-hint)"/);
    expect(hintMatch).not.toBeNull();
    expect(html).toContain(`aria-describedby="${hintMatch![1]}"`);
    expect(html).toContain('1–48 chars: start with a letter or number');
    expect(html).not.toContain('aria-invalid');
    expect(html).not.toContain('role="alert"');

    expect(validateDovetRoomSlug('', true)).toContain('Enter a room slug');
    expect(validateDovetRoomSlug('   ', false)).toContain('请输入频道标识');
    expect(validateDovetRoomSlug('-bad-slug', true)).toContain('Start with a letter or number');
    expect(validateDovetRoomSlug('bad slug!', false)).toContain('需以字母或数字开头');
    expect(validateDovetRoomSlug('a'.repeat(49), true)).toContain('48');
    expect(validateDovetRoomSlug('meeting-arch_01.v2', true)).toBe('');
  });
});

/**
 * Osmat — Loading shell for lazy-loaded Settings page (`SettingsLoadingShell.tsx`).
 * Mirrors the two-column `.settings-md-body` geometry of `OsmatSettingsPage`.
 * Author: Tanner
 */

import { MESSAGES, useI18n, type OsmatLocale } from '../i18n/messages';

const NAV_SKELETON_COUNT = 7;

export function SettingsLoadingShell({
  open,
  isMobile,
  locale,
}: {
  open: boolean;
  isMobile: boolean;
  locale?: OsmatLocale;
}) {
  const { locale: ctxLocale } = useI18n();
  if (!open) return null;
  const activeLocale = locale ?? ctxLocale;
  return (
    <div
      className="settings-page"
      role="status"
      aria-busy="true"
      aria-label={MESSAGES[activeLocale].lazyLoadingSettings}
    >
      <header className="ht-settings-header">
        <div className="ht-settings-header-inner">
          <div className="osmat-skeleton-card" style={{ width: 120, height: 28, borderRadius: 10 }} />
          <div className="osmat-skeleton-card" style={{ width: 180, height: 34, borderRadius: 999 }} />
        </div>
      </header>
      <div className="settings-md-body">
        {!isMobile ? (
          <aside className="settings-md-nav" aria-hidden="true">
            {Array.from({ length: NAV_SKELETON_COUNT }, (_, idx) => (
              <div
                key={idx}
                className="osmat-skeleton-card"
                style={{ height: 46, borderRadius: 13 }}
              />
            ))}
          </aside>
        ) : null}
        <div className="settings-md-detail">
          <div className="settings-md-detail-inner">
            <div className="osmat-skeleton-card" style={{ height: 78 }} />
            <div className="osmat-skeleton-card" style={{ height: 220 }} />
            <div className="osmat-skeleton-card" style={{ height: 180 }} />
          </div>
        </div>
      </div>
    </div>
  );
}

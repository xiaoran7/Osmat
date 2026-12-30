/**
 * Osmat v2.5.6 — Multi-Level Appearance & Backdrop Studio Panel (`SettingsAppearanceSection.tsx`).
 * Root shows clean core theme/accent/font controls; Background & Translucent Material drills into an inline sub-page (zero popups).
 * Author: Tanner
 */
import { useEffect, useId, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useI18n, type OsmatLocale } from '../i18n/messages';
import {
  ACCENT_PALETTES,
  type AccentPresetId,
  type OsmatUiPreferences,
  type TextScaleStop,
  type UpdateUiPrefsFn,
} from '../state/uiPreferences';
import { useSettingsSubViewFocus } from '../utils/useSettingsSubViewFocus';
import { IconMonitor, IconMoon, IconSpark, IconSun } from './Icons';
import { DetailTitle } from './DetailTitle';
import {
  SegmentedControl,
  SettingsDivider,
  SettingsFieldRow,
  SettingsNavRow,
  SettingsSection,
  SettingsSwitchRow,
  applyOsmatTheme,
  registerOverlayBackHandler,
  resolveOsmatTheme,
  type OsmatThemeMode,
} from './Primitives';
import { SettingsBackgroundSheet } from './SettingsBackgroundSheet';

const ACCENT_ITEMS: ReadonlyArray<{ id: AccentPresetId; zh: string; en: string }> = [
  { id: 'osmanthus', zh: '桂花', en: 'Osmanthus' },
  { id: 'amber', zh: '琥珀', en: 'Amber' },
  { id: 'forest', zh: '森绿', en: 'Forest' },
  { id: 'teal', zh: '青靛', en: 'Teal' },
  { id: 'blue', zh: '蔚蓝', en: 'Blue' },
  { id: 'violet', zh: '堇紫', en: 'Violet' },
  { id: 'rose', zh: '樱粉', en: 'Rose' },
];

export function SettingsAppearanceSection({
  themeMode,
  onThemeModeChange,
  prefs,
  updateUiPrefs,
  customMediaObjectUrl,
  setCustomMediaObjectUrl,
  onToast,
  settingsOpen = true,
  isMobile = false,
}: {
  themeMode: OsmatThemeMode;
  onThemeModeChange: (mode: OsmatThemeMode) => void;
  prefs: OsmatUiPreferences;
  updateUiPrefs: UpdateUiPrefsFn;
  customMediaObjectUrl: string;
  setCustomMediaObjectUrl: (url: string) => void;
  onToast: (msg: string) => void;
  settingsOpen?: boolean;
  isMobile?: boolean;
}) {
  const { locale, t, setLocale } = useI18n();
  const isEn = locale === 'en';
  const accentGroupId = useId().replace(/:/g, '');
  const [subView, setSubView] = useState<'root' | 'background'>('root');
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() => resolveOsmatTheme(themeMode));
  const { containerRef, captureOpener } = useSettingsSubViewFocus({ subView, rootView: 'root', settingsOpen });

  useEffect(() => {
    if (!settingsOpen && subView !== 'root') setSubView('root');
  }, [settingsOpen, subView]);

  useEffect(() => {
    if (!settingsOpen || subView === 'root') return;
    return registerOverlayBackHandler(() => setSubView('root'));
  }, [settingsOpen, subView]);

  useEffect(() => {
    setResolvedTheme(resolveOsmatTheme(themeMode));
    if (themeMode !== 'system' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSchemeChange = () => setResolvedTheme(resolveOsmatTheme('system'));
    mq.addEventListener('change', onSchemeChange);
    return () => mq.removeEventListener('change', onSchemeChange);
  }, [themeMode]);

  if (subView === 'background') {
    return (
      <div id="sec-appearance" ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        <DetailTitle title={t.bgSheetTitle} onBack={() => setSubView('root')} />
        <SettingsSection>
          <div className="settings-inline-pad">
            <SettingsBackgroundSheet
              open
              inline
              resolvedTheme={resolvedTheme}
              onClose={() => setSubView('root')}
              prefs={prefs}
              updateUiPrefs={updateUiPrefs}
              customMediaObjectUrl={customMediaObjectUrl}
              setCustomMediaObjectUrl={setCustomMediaObjectUrl}
              onToast={onToast}
            />
          </div>
        </SettingsSection>
      </div>
    );
  }

  const transparencyPct = Math.round((1 - prefs.background.glassAlpha) * 100);
  const bgValueSummary =
    prefs.surfaceStyle === 'solid'
      ? ({ none: t.bgSummaryNone, default: t.bgSummaryDefault, media: t.bgSummaryMedia, diy: t.bgSummaryDiy, preset: t.bgSummaryPreset })[prefs.background.mode]
      : `${t.surfaceAcrylic} · ${transparencyPct}%`;

  const accentSwatchId = (id: AccentPresetId) => `${accentGroupId}-swatch-${id}`;
  const activeAccentIdx = ACCENT_ITEMS.findIndex((item) => item.id === prefs.accent);
  const rovingAccentIdx = activeAccentIdx >= 0 ? activeAccentIdx : 0;

  const handleAccentKeyDown = (idx: number, e: ReactKeyboardEvent<HTMLButtonElement>) => {
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % ACCENT_ITEMS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + ACCENT_ITEMS.length) % ACCENT_ITEMS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = ACCENT_ITEMS.length - 1;
    if (nextIdx < 0) return;
    const next = ACCENT_ITEMS[nextIdx];
    if (next) {
      e.preventDefault();
      updateUiPrefs((p) => ({ ...p, accent: next.id }));
      document.getElementById(accentSwatchId(next.id))?.focus();
    }
  };

  return (
    <div id="sec-appearance" ref={containerRef} tabIndex={-1} className="settings-pane-stack">
      <SettingsSection title={t.secAppearance}>
        <SettingsFieldRow title={t.rowLanguage} detail={t.rowLanguageDetail}>
          <SegmentedControl<OsmatLocale>
            ariaLabel={t.rowLanguage}
            value={locale}
            onChange={setLocale}
            options={[
              { value: 'zh', label: '简体中文' },
              { value: 'en', label: 'English' },
            ]}
          />
        </SettingsFieldRow>
        <SettingsDivider />

        <SettingsFieldRow title={t.rowTheme}>
          <SegmentedControl<OsmatThemeMode>
            ariaLabel={t.rowTheme}
            value={themeMode}
            onChange={(mode) => {
              applyOsmatTheme(mode);
              onThemeModeChange(mode);
            }}
            options={[
              { value: 'system', label: t.themeSystem, icon: <IconMonitor size={13} /> },
              { value: 'light', label: t.themeLight, icon: <IconSun size={13} /> },
              { value: 'dark', label: t.themeDark, icon: <IconMoon size={13} /> },
            ]}
          />
        </SettingsFieldRow>
        <SettingsDivider />

        <SettingsFieldRow title={t.rowAccent}>
          <div className="ht-swatch-row" role="radiogroup" aria-label={t.rowAccent}>
            {ACCENT_ITEMS.map((item, idx) => {
              const selected = prefs.accent === item.id;
              const label = isEn ? item.en : item.zh;
              const swatch = ACCENT_PALETTES[item.id].swatch;
              return (
                <button
                  key={item.id}
                  id={accentSwatchId(item.id)}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={label}
                  title={label}
                  tabIndex={idx === rovingAccentIdx ? 0 : -1}
                  className={`ht-swatch-btn${selected ? ' active' : ''}`}
                  style={{ '--swatch-color': swatch } as CSSProperties}
                  onClick={() => updateUiPrefs((p) => ({ ...p, accent: item.id }))}
                  onKeyDown={(e) => handleAccentKeyDown(idx, e)}
                >
                  <span className="ht-swatch-core" />
                </button>
              );
            })}
          </div>
        </SettingsFieldRow>
        <SettingsDivider />

        <SettingsFieldRow title={t.rowTextSize}>
          <SegmentedControl<TextScaleStop>
            ariaLabel={t.rowTextSize}
            compact
            value={prefs.textSize}
            onChange={(v) => updateUiPrefs((p) => ({ ...p, textSize: v }))}
            options={[
              { value: 'small', label: t.sizeSmall },
              { value: 'default', label: t.sizeDefault },
              { value: 'large', label: t.sizeLarge },
              { value: 'largest', label: t.sizeLargest },
            ]}
          />
        </SettingsFieldRow>
        <SettingsDivider />

        <SettingsSwitchRow
          icon={<IconMoon size={15} />}
          title={isMobile ? t.rowPureBlack : (isEn ? 'Pure Black Dark Mode (OLED)' : '纯黑深色背景 (OLED)')}
          detail={t.rowPureBlackDetail}
          checked={prefs.pureBlack}
          onChange={(on) => {
            updateUiPrefs((p) => ({ ...p, pureBlack: on }));
            if (!on) return;
            const isDark =
              typeof document !== 'undefined' && document.documentElement.dataset.theme
                ? document.documentElement.dataset.theme === 'dark'
                : resolvedTheme === 'dark';
            const needsDark = !isDark;
            const needsSolid = prefs.background.mode !== 'none';
            if (needsDark && needsSolid) onToast(t.pureBlackNeedsDarkAndSolid);
            else if (needsDark) onToast(t.pureBlackNeedsDark);
            else if (needsSolid) onToast(t.pureBlackNeedsSolid);
          }}
        />
      </SettingsSection>

      <SettingsSection title={isEn ? 'Backdrop & Surface' : '画布与材质'}>
        <SettingsNavRow
          icon={<IconSpark size={15} />}
          title={t.bgSheetTitle}
          detail={t.rowBackgroundDetail}
          value={bgValueSummary}
          onClick={() => { captureOpener(); setSubView('background'); }}
        />
      </SettingsSection>
    </div>
  );
}

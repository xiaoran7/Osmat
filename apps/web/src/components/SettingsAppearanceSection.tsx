/**
 * Osmat v2.5.6 — Multi-Level Appearance & Backdrop Studio Panel (`SettingsAppearanceSection.tsx`).
 * Root shows clean core theme/accent/font controls; Background & Translucent Material drills into an inline sub-page (zero popups).
 * Author: Tanner
 */
import { useEffect, useState, type CSSProperties } from 'react';
import { useI18n, type OsmatLocale } from '../i18n/messages';
import {
  ACCENT_PALETTES,
  type AccentPresetId,
  type OsmatUiPreferences,
  type TextScaleStop,
} from '../state/uiPreferences';
import { IconArrowLeft, IconMonitor, IconMoon, IconSpark, IconSun } from './Icons';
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
  updateUiPrefs: (fn: (prev: OsmatUiPreferences) => OsmatUiPreferences) => void;
  customMediaObjectUrl: string;
  setCustomMediaObjectUrl: (url: string) => void;
  onToast: (msg: string) => void;
  settingsOpen?: boolean;
  isMobile?: boolean;
}) {
  const { locale, t, setLocale } = useI18n();
  const isEn = locale === 'en';
  const [subView, setSubView] = useState<'root' | 'background'>('root');
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() => resolveOsmatTheme(themeMode));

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
      <div id="sec-appearance" className="settings-pane-stack">
        <div className="settings-sub-back-bar">
          <button type="button" className="btn btn-compact btn-subtle" onClick={() => setSubView('root')}>
            <IconArrowLeft size={14} />
            <span>{isEn ? 'Back to Appearance' : '返回外观与背景'}</span>
          </button>
          <strong>{t.bgSheetTitle}</strong>
        </div>

        <SettingsSection title={t.bgSheetTitle}>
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
      ? t.surfaceSolid
      : `${t.surfaceAcrylic} · ${transparencyPct}%`;

  return (
    <div id="sec-appearance" className="settings-pane-stack">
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
            {ACCENT_ITEMS.map((item) => {
              const selected = prefs.accent === item.id;
              const label = isEn ? item.en : item.zh;
              const swatch = ACCENT_PALETTES[item.id].swatch;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={label}
                  title={label}
                  className={`ht-swatch-btn${selected ? ' active' : ''}`}
                  style={{ '--swatch-color': swatch } as CSSProperties}
                  onClick={() => updateUiPrefs((p) => ({ ...p, accent: item.id }))}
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
          detail={isMobile ? t.rowPureBlackDetail : (isEn ? 'Use true #000000 canvas in Dark Mode when Blank Canvas is selected' : '深色模式搭配纯净空白画布时启用纯黑底色')}
          checked={prefs.pureBlack}
          onChange={(on) => {
            updateUiPrefs((p) => ({ ...p, pureBlack: on }));
            if (on && typeof document !== 'undefined' && document.documentElement.dataset.theme !== 'dark') {
              onToast(isEn ? 'Enabled — takes effect in Dark Mode' : '已开启，切换深色模式后生效');
            }
          }}
        />
      </SettingsSection>

      <SettingsSection title={isEn ? 'Backdrop & Surface' : '画布与材质'}>
        <SettingsNavRow
          icon={<IconSpark size={15} />}
          title={t.bgSheetTitle}
          detail={isEn ? 'Custom wallpaper, solid/dynamic canvas, transparency and veil sliders' : '自定义壁纸、纯色或动态画布，自由调节通透度与遮罩'}
          value={bgValueSummary}
          onClick={() => setSubView('background')}
        />
      </SettingsSection>
    </div>
  );
}

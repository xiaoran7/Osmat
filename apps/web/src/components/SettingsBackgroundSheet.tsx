/**
 * Osmat v2.4.4 — Liquid Glass, High-Translucency Acrylic & DIY Dynamic Background Studio (`SettingsBackgroundSheet.tsx`).
 * Full DIY Controls:
 * - Material style (`纯粹实体` | `高透亚克力` | `拟态玻璃 Liquid Glass`)
 * - 1-Tap Glass Presets (`88% Crystal`, `80% Liquid`, `66% Acrylic`, `44% Frosted`)
 * - 4 Full-Range Sliders (`Panel Transparency 4%..96%`, `Blur 0px..48px`, `Specular Rim 0%..100%`, `Veil 0%..75%`)
 * - 6 Curated Presets, 3-Color Live Mesh Mixer, and Local Photo / MP4 Video Upload (IndexedDB)
 * Author: Tanner
 */
import { useEffect, useRef, useState, type CSSProperties, type ChangeEvent, type KeyboardEvent } from 'react';
import { useI18n } from '../i18n/messages';
import { isAndroidLoopbackHostRuntime } from '../state/productAndroidBridge';
import {
  CURRENT_GLASS_SCHEMA_VER,
  DEFAULT_DESKTOP_WALLPAPER_URL,
  DEFAULT_MOBILE_WALLPAPER_URL,
  applySurfaceMaterialChoice,
  clearCustomBackdropBlob,
  computeEffectiveGlassBlurPx,
  getBackdropBlobGeneration,
  isValidExternalMediaUrl,
  nextMediaRevision,
  saveCustomBackdropBlob,
  type BackdropStrengthKind,
  type BackgroundMode,
  type DynamicPresetId,
  type MotionSpeedKind,
  type OsmatUiPreferences,
  type UpdateUiPrefsFn,
} from '../state/uiPreferences';
import { isLightUltraGlassActive, probeCustomMediaLoadable } from '../state/uiPrefsAppearance';
import { IconClose, IconPlus } from './Icons';
import { BottomSheet, SegmentedControl } from './Primitives';

const PRESET_DEFS: ReadonlyArray<{ id: DynamicPresetId; gradient: string }> = [
  { id: 'aurora', gradient: 'linear-gradient(135deg, #10b981, #06b6d4, #84cc16)' },
  { id: 'bokeh', gradient: 'linear-gradient(135deg, #38bdf8, #818cf8, #f472b6)' },
  { id: 'ocean', gradient: 'linear-gradient(135deg, #0284c7, #4f46e5, #14b8a6)' },
  { id: 'sunset', gradient: 'linear-gradient(135deg, #fb7185, #f59e0b, #a855f7)' },
  { id: 'prism', gradient: 'linear-gradient(135deg, #ec4899, #6366f1, #06b6d4)' },
  { id: 'emerald', gradient: 'linear-gradient(135deg, #059669, #34d399, #0ea5e9)' },
];

export function RangeSliderRow({
  label,
  valueText,
  min,
  max,
  step,
  value,
  onChange,
  disabled = false,
}: {
  label: string;
  valueText: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (next: number) => void;
  disabled?: boolean;
}) {
  return (
    <label className="ht-range-row">
      <span className="ht-range-head">
        <span>{label}</span>
        <strong className="tabular">{valueText}</strong>
      </span>
      <input
        type="range"
        className="ht-range-input"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-valuetext={valueText}
        style={
          {
            '--attr-min': min,
            '--attr-max': max,
            '--control-value': value,
            cursor: disabled ? 'not-allowed' : undefined,
          } as CSSProperties
        }
        onChange={(e) => {
          if (!disabled) onChange(Number(e.target.value));
        }}
      />
    </label>
  );
}

export function SettingsBackgroundSheet({
  open,
  inline = false,
  resolvedTheme,
  onClose,
  prefs,
  updateUiPrefs,
  customMediaObjectUrl,
  setCustomMediaObjectUrl,
  onToast,
}: {
  open: boolean;
  inline?: boolean;
  resolvedTheme?: 'light' | 'dark';
  onClose: () => void;
  prefs: OsmatUiPreferences;
  updateUiPrefs: UpdateUiPrefsFn;
  customMediaObjectUrl: string;
  setCustomMediaObjectUrl: (url: string) => void;
  onToast: (msg: string) => void;
}) {
  const { locale, t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const probeSeqRef = useRef<number>(0);
  const blobSaveAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef<boolean>(true);
  const [urlDraft, setUrlDraft] = useState<string>(prefs.background.mediaExternalUrl);
  const [failedMediaSrc, setFailedMediaSrc] = useState<string>('');
  const [verifyingMedia, setVerifyingMedia] = useState<boolean>(false);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );

  const abortPendingBlobSave = () => {
    blobSaveAbortRef.current?.abort();
    blobSaveAbortRef.current = null;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      probeSeqRef.current += 1;
      abortPendingBlobSave();
    };
  }, []);

  useEffect(() => {
    if (!inline && !open) {
      probeSeqRef.current += 1;
      abortPendingBlobSave();
      setVerifyingMedia(false);
    }
  }, [inline, open]);

  useEffect(() => {
    setUrlDraft(prefs.background.mediaExternalUrl);
  }, [prefs.background.mediaExternalUrl]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setPrefersReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setPrefersReducedMotion(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const bg = prefs.background;
  const validExternalUrl = isValidExternalMediaUrl(bg.mediaExternalUrl) ? bg.mediaExternalUrl.trim() : '';
  const activeMediaPreview = customMediaObjectUrl || validExternalUrl;
  const mediaLoadFailed = Boolean(bg.mode === 'media' && activeMediaPreview && failedMediaSrc === activeMediaPreview);

  useEffect(() => {
    setFailedMediaSrc('');
  }, [activeMediaPreview, bg.mediaRevision]);

  useEffect(() => {
    if (prefersReducedMotion) {
      previewVideoRef.current?.pause();
    }
  }, [prefersReducedMotion, activeMediaPreview]);
  const transparencyPct = Math.min(100, Math.max(0, Math.round((1 - bg.glassAlpha) * 100)));
  const activeSurface: 'solid' | 'acrylic' = prefs.surfaceStyle === 'solid' ? 'solid' : 'acrylic';

  const presetLabel = (id: DynamicPresetId): string => {
    if (id === 'aurora') return t.presetAurora;
    if (id === 'bokeh') return t.presetBokeh;
    if (id === 'ocean') return t.presetOcean;
    if (id === 'sunset') return t.presetSunset;
    if (id === 'prism') return t.presetPrism;
    return t.presetEmerald;
  };

  const previewBgStyle = (): CSSProperties => {
    if (bg.mode === 'none') {
      return { background: 'var(--remote-bg)' };
    }
    if (bg.mode === 'diy') {
      return { background: `linear-gradient(135deg, ${bg.diyColorA}, ${bg.diyColorB}, ${bg.diyColorC})` };
    }
    if (bg.mode === 'default') {
      return { background: '#171926' };
    }
    if (bg.mode === 'media') {
      return { background: activeMediaPreview && !mediaLoadFailed ? '#171926' : 'var(--remote-bg)' };
    }
    const found = PRESET_DEFS.find((p) => p.id === bg.preset) ?? PRESET_DEFS[0]!;
    return { background: found.gradient };
  };

  const handleModeChange = (mode: BackgroundMode) => {
    probeSeqRef.current += 1;
    abortPendingBlobSave();
    setVerifyingMedia(false);
    updateUiPrefs((prev) => ({
      ...prev,
      background: {
        ...prev.background,
        mode,
        glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
      },
    }));
  };

  const handleClose = () => {
    probeSeqRef.current += 1;
    abortPendingBlobSave();
    setVerifyingMedia(false);
    onClose();
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || verifyingMedia) return;
    if (file.size > 28 * 1024 * 1024) {
      onToast(locale === 'en' ? 'Media file must be under 28 MB' : '本地壁纸或视频请控制在 28 MB 以内');
      return;
    }
    const isVideo = file.type.startsWith('video/') || /\.(mp4|webm|mov)$/i.test(file.name);
    const objectUrl = URL.createObjectURL(file);
    abortPendingBlobSave();
    const seq = ++probeSeqRef.current;
    setVerifyingMedia(true);
    const loadable = await probeCustomMediaLoadable(objectUrl, isVideo ? 'video' : 'image');
    if (!mountedRef.current || seq !== probeSeqRef.current) {
      URL.revokeObjectURL(objectUrl);
      return;
    }
    if (!loadable) {
      URL.revokeObjectURL(objectUrl);
      setVerifyingMedia(false);
      onToast(
        locale === 'en'
          ? 'Failed to load selected media file. Please choose a valid image or video.'
          : '所选壁纸媒体无法加载，请选择有效的图片或视频文件',
      );
      return;
    }
    let committedGen: number | null = null;
    const saveController = new AbortController();
    blobSaveAbortRef.current = saveController;
    try {
      await saveCustomBackdropBlob(file, {
        signal: saveController.signal,
        onCommit: (gen) => {
          committedGen = gen;
        },
      });
    } catch {
      URL.revokeObjectURL(objectUrl);
      if (blobSaveAbortRef.current === saveController) {
        blobSaveAbortRef.current = null;
      }
      if (mountedRef.current && seq === probeSeqRef.current) {
        setVerifyingMedia(false);
        onToast(
          locale === 'en'
            ? 'Failed to save local media (browser storage quota or private mode)'
            : '保存本地壁纸失败（存储空间不足或当前处于无痕模式）',
        );
      }
      return;
    }
    if (blobSaveAbortRef.current === saveController) {
      blobSaveAbortRef.current = null;
    }
    const isLatestCommitted = committedGen !== null && committedGen === getBackdropBlobGeneration();
    if (!mountedRef.current || seq !== probeSeqRef.current || !isLatestCommitted) {
      URL.revokeObjectURL(objectUrl);
      if (isLatestCommitted) {
        updateUiPrefs((prev) => ({
          ...prev,
          background: {
            ...prev.background,
            mediaKind: isVideo ? 'video' : 'image',
            hasStoredBlob: true,
            mediaExternalUrl: '',
            mediaRevision: nextMediaRevision(prev.background.mediaRevision),
            glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
          },
        }));
      } else if (mountedRef.current && seq === probeSeqRef.current) {
        setVerifyingMedia(false);
      }
      return;
    }
    setVerifyingMedia(false);
    setFailedMediaSrc('');
    updateUiPrefs((prev) => ({
      ...prev,
      background: {
        ...prev.background,
        mode: 'media',
        mediaKind: isVideo ? 'video' : 'image',
        hasStoredBlob: true,
        mediaExternalUrl: '',
        mediaRevision: nextMediaRevision(prev.background.mediaRevision),
        veilPct: Math.min(prev.background.veilPct, 16),
        glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
      },
    }));
    setCustomMediaObjectUrl(objectUrl);
    onToast(locale === 'en' ? 'Custom background applied' : '已应用本地壁纸');
  };

  const handleApplyUrl = async () => {
    const clean = urlDraft.trim();
    if (!clean || verifyingMedia) return;
    if (!isValidExternalMediaUrl(clean)) {
      onToast(
        locale === 'en'
          ? 'Please enter a valid http:// or https:// media URL'
          : '请输入有效的 http:// 或 https:// 图片或视频链接',
      );
      return;
    }
    const isVideo = /\.(mp4|webm|mov)(\?.*)?$/i.test(clean);
    abortPendingBlobSave();
    const seq = ++probeSeqRef.current;
    setVerifyingMedia(true);
    const loadable = await probeCustomMediaLoadable(clean, isVideo ? 'video' : 'image');
    if (!mountedRef.current || seq !== probeSeqRef.current) return;
    setVerifyingMedia(false);
    if (!loadable) {
      onToast(
        locale === 'en'
          ? 'Failed to load media URL. Check the link and try again.'
          : '背景链接无法加载，请检查地址后重试',
      );
      return;
    }
    setFailedMediaSrc('');
    void clearCustomBackdropBlob();
    setCustomMediaObjectUrl('');
    updateUiPrefs((prev) => ({
      ...prev,
      background: {
        ...prev.background,
        mode: 'media',
        mediaKind: isVideo ? 'video' : 'image',
        hasStoredBlob: false,
        mediaExternalUrl: clean,
        mediaRevision: nextMediaRevision(prev.background.mediaRevision),
        veilPct: Math.min(prev.background.veilPct, 16),
        glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
      },
    }));
    onToast(locale === 'en' ? 'Background URL applied' : '已应用在线背景链接');
  };

  const handleUrlKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    if (e.nativeEvent?.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (!verifyingMedia) {
      void handleApplyUrl();
    }
  };

  const handleClearMedia = async () => {
    probeSeqRef.current += 1;
    abortPendingBlobSave();
    setVerifyingMedia(false);
    setFailedMediaSrc('');
    await clearCustomBackdropBlob();
    setCustomMediaObjectUrl('');
    setUrlDraft('');
    updateUiPrefs((prev) => ({
      ...prev,
      background: {
        ...prev.background,
        mode: 'none',
        mediaKind: null,
        hasStoredBlob: false,
        mediaExternalUrl: '',
        glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
      },
    }));
  };

  const isVideoPreview =
    bg.mediaKind === 'video' || /\.(mp4|webm|mov)(\?.*)?$/i.test(activeMediaPreview);
  const isDarkDom = resolvedTheme
    ? resolvedTheme === 'dark'
    : typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark';
  const effectivePreviewAlpha = Math.min(1, Math.max(0, bg.glassAlpha));
  const effectivePreviewBlur = activeSurface === 'solid' ? 0 : computeEffectiveGlassBlurPx(bg);
  const lightUltraGlassPreview = isLightUltraGlassActive(isDarkDom, prefs.surfaceStyle, bg);
  const useLightPreviewInk =
    (isDarkDom && activeSurface === 'acrylic' && effectivePreviewAlpha < 0.42) ||
    lightUltraGlassPreview;
  const lightCardTopAlpha = 0.62 + effectivePreviewAlpha * 0.26;
  const lightCardBottomAlpha = 0.56 + effectivePreviewAlpha * 0.20;
  const liveCardBg =
    activeSurface === 'solid'
      ? 'var(--remote-surface)'
      : isDarkDom || lightUltraGlassPreview
        ? `linear-gradient(155deg, rgba(34, 39, 52, ${(effectivePreviewAlpha * 0.84).toFixed(2)}), rgba(18, 21, 30, ${(effectivePreviewAlpha * 0.68).toFixed(2)}))`
        : `linear-gradient(155deg, rgba(255, 255, 255, ${lightCardTopAlpha.toFixed(2)}), rgba(244, 248, 253, ${lightCardBottomAlpha.toFixed(2)}))`;

  const surfaceBadgeLabel =
    activeSurface === 'acrylic'
      ? `${t.surfaceAcrylic} · ${transparencyPct}%`
      : t.surfaceSolid;

  const fixedTopChrome = (
    <>
      <div className="bg-studio-preview" style={previewBgStyle()}>
        {bg.mode === 'default' ? (
          <picture style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', zIndex: 0, pointerEvents: 'none' }}>
            <source media="(orientation: portrait)" srcSet={DEFAULT_MOBILE_WALLPAPER_URL} />
            <img
              src={isAndroidLoopbackHostRuntime() ? DEFAULT_MOBILE_WALLPAPER_URL : DEFAULT_DESKTOP_WALLPAPER_URL}
              alt=""
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'center 40%' }}
              onError={(e) => {
                if (e.currentTarget.dataset.fallbackApplied || e.currentTarget.getAttribute('src') === DEFAULT_MOBILE_WALLPAPER_URL) return;
                e.currentTarget.dataset.fallbackApplied = '1';
                e.currentTarget.src = DEFAULT_MOBILE_WALLPAPER_URL;
              }}
            />
          </picture>
        ) : bg.mode === 'media' && activeMediaPreview && !mediaLoadFailed ? (
          isVideoPreview ? (
            <video
              ref={previewVideoRef}
              src={activeMediaPreview}
              autoPlay={!prefersReducedMotion}
              loop={!prefersReducedMotion}
              muted
              playsInline
              onError={() => setFailedMediaSrc(activeMediaPreview)}
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
            />
          ) : (
            <img
              src={activeMediaPreview}
              alt=""
              onError={() => setFailedMediaSrc(activeMediaPreview)}
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
            />
          )
        ) : null}
        <div
          className="bg-studio-glass-card"
          style={{
            background: liveCardBg,
            color: useLightPreviewInk ? '#f8fafc' : isDarkDom ? '#f8fafc' : '#121821',
            textShadow: useLightPreviewInk ? '0 1px 6px rgba(10, 14, 24, 0.72)' : 'none',
            backdropFilter: effectivePreviewBlur > 0 ? `blur(${effectivePreviewBlur}px) saturate(165%)` : 'none',
            WebkitBackdropFilter: effectivePreviewBlur > 0 ? `blur(${effectivePreviewBlur}px) saturate(165%)` : 'none',
          }}
        >
          Osmat · {surfaceBadgeLabel}
        </div>
      </div>

      {mediaLoadFailed ? (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '9px 12px',
            borderRadius: 12,
            border: '1px solid var(--warn-ink)',
            background: 'var(--warn-tint)',
            color: 'var(--remote-ink)',
            fontSize: '0.8125rem',
            lineHeight: 1.45,
          }}
        >
          <span style={{ fontWeight: 500 }}>
            {locale === 'en'
              ? 'Custom media failed to load. Check the URL or reset.'
              : '自定义背景媒体加载失败，请检查链接或一键移除。'}
          </span>
          <button
            type="button"
            className="btn btn-subtle btn-compact"
            style={{ flexShrink: 0 }}
            onClick={() => void handleClearMedia()}
          >
            {t.clearMediaBtn}
          </button>
        </div>
      ) : null}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--remote-secondary)' }}>{t.rowSurface}</span>
        <SegmentedControl<'solid' | 'acrylic'>
          ariaLabel={t.rowSurface}
          value={activeSurface}
          onChange={(v) => updateUiPrefs((p) => applySurfaceMaterialChoice(p, v))}
          options={[
            { value: 'solid', label: t.surfaceSolid },
            { value: 'acrylic', label: t.surfaceAcrylic },
          ]}
        />
      </div>
    </>
  );

  const studioBody = (
    <>
      {/* 1. Material Controls — Locked-Height Stage (`ui-design` Rule 10) */}
      <div className="bg-material-stage">
        {activeSurface === 'solid' ? (
          <div className="bg-studio-solid-hint">
            {locale === 'en'
              ? 'Panels stay opaque. You can still choose a wallpaper below.'
              : '面板保持不透明，仍可在下方选择壁纸。'}
          </div>
        ) : (
          <RangeSliderRow
            label={t.acrylicOpacity}
            valueText={`${transparencyPct}%`}
            min={0}
            max={100}
            step={1}
            value={transparencyPct}
            onChange={(pct) =>
              updateUiPrefs(
                (p) => ({
                  ...p,
                  background: { ...p.background, glassAlpha: Number(((100 - pct) / 100).toFixed(2)), glassSchemaVer: CURRENT_GLASS_SCHEMA_VER },
                }),
                { debounce: true },
              )
            }
          />
        )}
      </div>

      <div style={{ opacity: bg.mode === 'none' ? 0.42 : 1, transition: 'opacity 0.16s ease' }}>
        <RangeSliderRow
          label={t.backdropVeil}
          valueText={`${bg.veilPct}%`}
          min={0}
          max={75}
          step={1}
          value={bg.veilPct}
          disabled={bg.mode === 'none'}
          onChange={(veil) =>
            updateUiPrefs(
              (p) => ({
                ...p,
                background: { ...p.background, veilPct: veil },
              }),
              { debounce: true },
            )
          }
        />
      </div>

      {/* 2. Backdrop Scene Source Switcher + Locked Zero-Shift Stage (`ui-design` Rule 10) */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <span style={{ fontSize: '0.8125rem', fontWeight: 500, color: 'var(--remote-secondary)' }}>
          {locale === 'en' ? 'Background Canvas' : '背景来源'}
        </span>
        <SegmentedControl<BackgroundMode>
          ariaLabel={t.rowBackground}
          value={bg.mode}
          wrapOnMobile
          onChange={handleModeChange}
          options={[
            { value: 'none', label: t.bgModeNone },
            { value: 'default', label: t.bgModeDefault },
            { value: 'preset', label: t.bgModePreset },
            { value: 'diy', label: t.bgModeDiy },
            { value: 'media', label: t.bgModeMedia },
          ]}
        />

        <div className="bg-source-stage">
          {bg.mode === 'default' ? (
            <div className="bg-source-centered">
              <div className="bg-studio-solid-hint">
                {locale === 'en'
                  ? 'Built-in Osma “Moonlight Osmanthus” 2K wallpaper automatically pairs widescreen art on desktop with portrait framing on phones.'
                  : '内置 Osma「月夜金桂」2K 壁纸，桌面端自动呈现横版全景、移动端自动切换竖版构图。'}
              </div>
            </div>
          ) : bg.mode === 'none' ? (
            <div className="bg-source-centered">
              <div className="bg-studio-solid-hint">
                {locale === 'en'
                  ? 'The background follows your light or dark theme.'
                  : '背景色跟随深浅主题，不显示壁纸。'}
              </div>
            </div>
          ) : bg.mode === 'preset' ? (
            <div className="bg-source-panel-stack">
              <div className="bg-preset-grid">
                {PRESET_DEFS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={bg.preset === item.id}
                    className={`bg-preset-card${bg.preset === item.id ? ' active' : ''}`}
                    onClick={() => updateUiPrefs((p) => ({ ...p, background: { ...p.background, preset: item.id } }))}
                  >
                    <span className="bg-preset-dot" style={{ background: item.gradient }} aria-hidden="true" />
                    <span>{presetLabel(item.id)}</span>
                  </button>
                ))}
              </div>
              <div className="bg-source-meta-row">
                <SegmentedControl<MotionSpeedKind>
                  ariaLabel={t.motionSpeed}
                  compact
                  value={bg.motionSpeed}
                  onChange={(v) => updateUiPrefs((p) => ({ ...p, background: { ...p.background, motionSpeed: v } }))}
                  options={[
                    { value: 'paused', label: t.speedPaused },
                    { value: 'calm', label: t.speedCalm },
                    { value: 'vivid', label: t.speedVivid },
                  ]}
                />
                <SegmentedControl<BackdropStrengthKind>
                  ariaLabel={t.bgStrength}
                  compact
                  value={bg.strength}
                  onChange={(v) => updateUiPrefs((p) => ({ ...p, background: { ...p.background, strength: v } }))}
                  options={[
                    { value: 'faint', label: t.strengthFaint },
                    { value: 'medium', label: t.strengthMedium },
                    { value: 'strong', label: t.strengthStrong },
                  ]}
                />
              </div>
            </div>
          ) : bg.mode === 'diy' ? (
            <div className="bg-source-panel-stack">
              <div className="diy-color-grid">
                <label className="diy-color-picker">
                  <input
                    type="color"
                    value={bg.diyColorA}
                    onChange={(e) =>
                      updateUiPrefs((p) => ({ ...p, background: { ...p.background, diyColorA: e.target.value } }), { debounce: true })
                    }
                  />
                  <span>{t.diyColorA}</span>
                </label>
                <label className="diy-color-picker">
                  <input
                    type="color"
                    value={bg.diyColorB}
                    onChange={(e) =>
                      updateUiPrefs((p) => ({ ...p, background: { ...p.background, diyColorB: e.target.value } }), { debounce: true })
                    }
                  />
                  <span>{t.diyColorB}</span>
                </label>
                <label className="diy-color-picker">
                  <input
                    type="color"
                    value={bg.diyColorC}
                    onChange={(e) =>
                      updateUiPrefs((p) => ({ ...p, background: { ...p.background, diyColorC: e.target.value } }), { debounce: true })
                    }
                  />
                  <span>{t.diyColorC}</span>
                </label>
              </div>
              <div className="bg-source-meta-row">
                <SegmentedControl<MotionSpeedKind>
                  ariaLabel={t.motionSpeed}
                  compact
                  value={bg.motionSpeed}
                  onChange={(v) => updateUiPrefs((p) => ({ ...p, background: { ...p.background, motionSpeed: v } }))}
                  options={[
                    { value: 'paused', label: t.speedPaused },
                    { value: 'calm', label: t.speedCalm },
                    { value: 'vivid', label: t.speedVivid },
                  ]}
                />
                <SegmentedControl<BackdropStrengthKind>
                  ariaLabel={t.bgStrength}
                  compact
                  value={bg.strength}
                  onChange={(v) => updateUiPrefs((p) => ({ ...p, background: { ...p.background, strength: v } }))}
                  options={[
                    { value: 'faint', label: t.strengthFaint },
                    { value: 'medium', label: t.strengthMedium },
                    { value: 'strong', label: t.strengthStrong },
                  ]}
                />
              </div>
            </div>
          ) : (
            <div className="bg-source-centered">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%' }}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*,video/mp4,video/webm"
                  hidden
                  onChange={(e) => void handleFileChange(e)}
                />
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-compact"
                    style={{ flex: 1 }}
                    disabled={verifyingMedia}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <IconPlus size={14} />
                    <span>{t.uploadMediaBtn}</span>
                  </button>
                  {activeMediaPreview ? (
                    <button type="button" className="btn btn-subtle btn-compact" onClick={() => void handleClearMedia()}>
                      <IconClose size={13} />
                      <span>{t.clearMediaBtn}</span>
                    </button>
                  ) : null}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <div className="field-shell" style={{ flex: 1, minHeight: 40 }}>
                    <input
                      type="url"
                      className="field-input mono"
                      aria-label={locale === 'en' ? 'Background media URL' : '背景媒体链接'}
                      placeholder={t.mediaUrlPlaceholder}
                      value={urlDraft}
                      onChange={(e) => setUrlDraft(e.target.value)}
                      onKeyDown={handleUrlKeyDown}
                    />
                  </div>
                  <button
                    type="button"
                    className="btn btn-compact btn-subtle"
                    disabled={verifyingMedia}
                    aria-busy={verifyingMedia || undefined}
                    onClick={() => void handleApplyUrl()}
                  >
                    {verifyingMedia ? (locale === 'en' ? 'Checking…' : '验证中…') : t.applyUrlBtn}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );

  if (inline) {
    return (
      <div className="settings-inline-form">
        {fixedTopChrome}
        {studioBody}
      </div>
    );
  }

  return (
    <BottomSheet
      open={open}
      onClose={handleClose}
      title={t.bgSheetTitle}
      subtitle={t.bgSheetSub}
      panelClassName="is-fixed-sheet"
      fixedTop={fixedTopChrome}
    >
      {studioBody}
    </BottomSheet>
  );
}

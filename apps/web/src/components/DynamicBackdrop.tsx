/**
 * Osmat — Solid canvas, optional Osma wallpaper and gradients (`DynamicBackdrop.tsx`).
 * - Optional (`preset` / `diy`): smooth, subtle atmospheric gradient wash without floating circular blobs.
 * - Optional (`media`): user-selected local image or MP4/WebM wallpaper with adjustable softening veil.
 * Author: Tanner
 */
import { memo, useEffect, useRef, useState, type CSSProperties } from 'react';
import { isAndroidLoopbackHostRuntime } from '../state/productAndroidBridge';
import {
  DEFAULT_DESKTOP_WALLPAPER_URL,
  DEFAULT_MOBILE_WALLPAPER_URL,
  isValidExternalMediaUrl,
  type DynamicPresetId,
  type OsmatUiPreferences,
} from '../state/uiPreferences';

export const DYNAMIC_PRESET_COLORS: Record<DynamicPresetId, [string, string, string]> = {
  aurora: ['#267861', '#0ea5e9', '#64b596'],
  bokeh: ['#64748b', '#818cf8', '#94a3b8'],
  ocean: ['#0284c7', '#3b82f6', '#14b8a6'],
  sunset: ['#f472b6', '#fb923c', '#a855f7'],
  prism: ['#6366f1', '#06b6d4', '#ec4899'],
  emerald: ['#059669', '#10b981', '#0284c7'],
};

export const DynamicBackdrop = memo(function DynamicBackdrop({
  prefs,
  customMediaObjectUrl,
}: {
  prefs: OsmatUiPreferences;
  customMediaObjectUrl: string;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [pageHidden, setPageHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => {
      const hidden = document.hidden;
      setPageHidden(hidden);
      const vid = videoRef.current;
      if (!vid) return;
      if (hidden) {
        vid.pause();
      } else {
        void vid.play().catch(() => { /* ignore autoplay policy */ });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const { background } = prefs;
  if (background.mode === 'none') {
    return null;
  }

  const effectiveSpeed = pageHidden ? 'paused' : background.motionSpeed;
  const safeExternalUrl = isValidExternalMediaUrl(background.mediaExternalUrl)
    ? background.mediaExternalUrl.trim()
    : '';
  const mediaSrc =
    background.mode === 'media'
      ? customMediaObjectUrl || safeExternalUrl
      : '';

  if (background.mode === 'media' && !mediaSrc) return null;
  const isVideoMedia =
    background.mode === 'media' &&
    Boolean(mediaSrc) &&
    (background.mediaKind === 'video' || /\.(mp4|webm|mov)(\?.*)?$/i.test(mediaSrc));

  const [c1, c2, c3] =
    background.mode === 'diy'
      ? [background.diyColorA, background.diyColorB, background.diyColorC]
      : DYNAMIC_PRESET_COLORS[background.preset] ?? DYNAMIC_PRESET_COLORS.aurora;

  return (
    <div
      className={`osmat-dynamic-backdrop strength-${background.strength} speed-${effectiveSpeed}`}
      data-preset={background.mode === 'preset' ? background.preset : background.mode}
      aria-hidden="true"
    >
      {background.mode === 'default' ? (
        <picture className="osmat-backdrop-picture">
          <source media="(orientation: portrait)" srcSet={DEFAULT_MOBILE_WALLPAPER_URL} />
          <img
            className="osmat-backdrop-media osmat-backdrop-osma"
            src={isAndroidLoopbackHostRuntime() ? DEFAULT_MOBILE_WALLPAPER_URL : DEFAULT_DESKTOP_WALLPAPER_URL}
            alt=""
            decoding="async"
            onError={(e) => {
              if (e.currentTarget.dataset.fallbackApplied || e.currentTarget.getAttribute('src') === DEFAULT_MOBILE_WALLPAPER_URL) return;
              e.currentTarget.dataset.fallbackApplied = '1';
              e.currentTarget.src = DEFAULT_MOBILE_WALLPAPER_URL;
            }}
          />
        </picture>
      ) : background.mode === 'media' && mediaSrc ? (
        isVideoMedia ? (
          <video
            ref={videoRef}
            className="osmat-backdrop-media"
            src={mediaSrc}
            autoPlay
            loop
            muted
            playsInline
          />
        ) : (
          <img className="osmat-backdrop-media" src={mediaSrc} alt="" decoding="async" />
        )
      ) : (
        <div
          className="osmat-backdrop-stage"
          style={
            {
              '--orb-a': c1,
              '--orb-b': c2,
              '--orb-c': c3,
            } as CSSProperties
          }
        >
          <div className="osmat-backdrop-wash" />
        </div>
      )}

      <div className="osmat-backdrop-veil" />
    </div>
  );
});

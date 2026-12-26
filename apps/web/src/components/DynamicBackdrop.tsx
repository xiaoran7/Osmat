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
import { setRuntimeBackdropMediaUnavailable } from '../state/uiPrefsAppearance';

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
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );
  const prefersReducedMotionRef = useRef<boolean>(prefersReducedMotion);
  prefersReducedMotionRef.current = prefersReducedMotion;
  const [failedMediaSrc, setFailedMediaSrc] = useState<string>('');

  const { background } = prefs;
  const safeExternalUrl = isValidExternalMediaUrl(background.mediaExternalUrl)
    ? background.mediaExternalUrl.trim()
    : '';
  const mediaSrc =
    background.mode === 'media'
      ? customMediaObjectUrl || safeExternalUrl
      : '';

  useEffect(() => {
    setFailedMediaSrc('');
  }, [mediaSrc, background.mediaRevision]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setPrefersReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setPrefersReducedMotion(e.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    if (typeof mq.addListener === 'function') {
      mq.addListener(onChange);
      return () => mq.removeListener(onChange);
    }
  }, []);

  useEffect(() => {
    if (prefersReducedMotion) {
      videoRef.current?.pause();
    }
  }, [prefersReducedMotion, mediaSrc]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => {
      const hidden = document.hidden;
      setPageHidden(hidden);
      const vid = videoRef.current;
      if (!vid) return;
      if (hidden || prefersReducedMotionRef.current) {
        vid.pause();
      } else {
        void vid.play().catch(() => { /* ignore autoplay policy */ });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const mediaFailed = Boolean(mediaSrc && failedMediaSrc === mediaSrc);
  const mediaUnavailable = background.mode === 'media' && (!mediaSrc || mediaFailed);

  useEffect(() => {
    setRuntimeBackdropMediaUnavailable(mediaUnavailable, prefs);
  }, [mediaUnavailable, prefs]);

  useEffect(() => () => {
    setRuntimeBackdropMediaUnavailable(false);
  }, []);

  if (background.mode === 'none') {
    return null;
  }

  const effectiveSpeed = pageHidden || prefersReducedMotion ? 'paused' : background.motionSpeed;

  if (mediaUnavailable) return null;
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
            autoPlay={!prefersReducedMotion}
            loop={!prefersReducedMotion}
            muted
            playsInline
            onError={() => setFailedMediaSrc(mediaSrc)}
          />
        ) : (
          <img
            className="osmat-backdrop-media"
            src={mediaSrc}
            alt=""
            decoding="async"
            onError={() => setFailedMediaSrc(mediaSrc)}
          />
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

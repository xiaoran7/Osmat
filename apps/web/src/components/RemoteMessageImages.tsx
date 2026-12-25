/**
 * Inline Chat Message Image Grid & Native `<dialog>` Zoom Lightbox (`RemoteMessageImages.tsx`).
 * Consumes strict raster-MIME & base64-validated `MessageImage[]` produced by
 * `@xiaoran7/agenthub-remote-core/fold`.
 * Author: Tanner
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { MessageImage } from '../lib/agenthubRemoteClient';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import { IconClose } from './Icons';

export interface RemoteMessageImagesProps {
  images?: ReadonlyArray<MessageImage & { id?: string }>;
  align?: 'user' | 'assistant' | 'composer';
  isEn?: boolean;
  onRemove?: (index: number) => void;
}

export const RemoteMessageImages = memo(function RemoteMessageImages({
  images,
  align = 'assistant',
  isEn = false,
  onRemove,
}: RemoteMessageImagesProps) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const count = images?.length ?? 0;
  const previousCount = useRef(count);
  useEffect(() => {
    const strip = stripRef.current;
    const added = count > previousCount.current;
    previousCount.current = count;
    if (align !== 'composer' || !strip) return;
    if (added) strip.scrollLeft = strip.scrollWidth;
    const scroll = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      const before = strip.scrollLeft;
      strip.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1);
      if (strip.scrollLeft !== before) event.preventDefault();
    };
    strip.addEventListener('wheel', scroll, { passive: false });
    return () => strip.removeEventListener('wheel', scroll);
  }, [align, count]);

  useEffect(() => {
    setActiveIndex((prev) => {
      if (prev === null) return null;
      if (count === 0) return null;
      return prev >= count ? count - 1 : prev;
    });
  }, [count]);

  const safeActiveIndex = activeIndex !== null && count > 0 ? Math.min(activeIndex, count - 1) : null;
  const activeImage = safeActiveIndex !== null && images ? images[safeActiveIndex] ?? null : null;
  const closeLightbox = useCallback(() => setActiveIndex(null), []);
  useNativeModalDialog(dialogRef, Boolean(activeImage), closeLightbox);

  if (!images || images.length === 0) return null;
  const previewLabel = isEn ? 'Image preview' : '图片预览';

  return (
    <>
      <div
        ref={stripRef}
        className={`ah-msg-images is-${align}${images.length === 1 ? ' is-single' : ''}`}
        role="group"
        aria-label={align === 'composer' ? (isEn ? 'Attached images' : '已附加图片') : (isEn ? 'Message images' : '消息图片')}
      >
        {images.map((img, idx) => {
          const src = `data:${img.media_type};base64,${img.data}`;
          const label = isEn ? `Image ${idx + 1}` : `图片 ${idx + 1}`;
          const key = img.id ?? `${idx}-${img.name ?? img.media_type}-${img.data.length}`;
          const thumbnail = (
            <button
              key={key}
              type="button"
              className="ah-msg-image-btn"
              aria-label={isEn ? `Preview ${label}` : `放大预览 ${label}`}
              onClick={() => setActiveIndex(idx)}
            >
              <img src={src} alt="" draggable={false} loading={align === 'composer' ? 'eager' : 'lazy'} decoding="async" />
            </button>
          );
          return onRemove ? (
            <div key={key} className="composer-image-thumbnail">
              {thumbnail}
              <button
                type="button"
                className="composer-image-remove"
                aria-label={isEn ? `Remove ${label}` : `移除${label}`}
                onClick={() => onRemove(idx)}
              >
                <span><IconClose size={14} /></span>
              </button>
            </div>
          ) : thumbnail;
        })}
      </div>

      <dialog
        ref={dialogRef}
        className="ah-image-lightbox"
        aria-label={previewLabel}
        {...({ closedby: 'any' } as Record<string, string>)}
        onKeyDown={(e) => {
          if (count <= 1 || safeActiveIndex === null) return;
          if (e.key === 'ArrowLeft') {
            e.preventDefault();
            setActiveIndex((safeActiveIndex - 1 + count) % count);
          } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            setActiveIndex((safeActiveIndex + 1) % count);
          }
        }}
      >
        {activeImage ? (
          <div className="ah-image-lightbox-inner">
            <div className="ah-image-lightbox-bar">
              <span className="ah-image-lightbox-title">{previewLabel}</span>
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                aria-label={isEn ? 'Close image preview' : '关闭图片预览'}
                onClick={() => setActiveIndex(null)}
              >
                <IconClose size={14} />
              </button>
            </div>
            <img
              className="ah-image-lightbox-img"
              src={`data:${activeImage.media_type};base64,${activeImage.data}`}
              alt={previewLabel}
            />
          </div>
        ) : null}
      </dialog>
    </>
  );
});

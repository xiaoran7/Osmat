/**
 * Osmat v2.5.2 — Dovet Stage Native Dialogs (`DovetStageModals.tsx`).
 * Uses native `<dialog closedby="any">` + `showModal()` with mandatory backdrop-rect light-dismiss fallback
 * for browsers without `HTMLDialogElement.prototype.closedBy` (`modern-web-guidance: light-dismiss-a-dialog`).
 * Author: Tanner
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { DovetChannelAccent, DovetChannelKind, DovetChannelUpsertInput, DovetMessageItem } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { buildDovetFileProxyUrl } from '../lib/dovetPluginClient';
import { IconClose, IconDownload, IconPlus, IconSpark, IconTrash } from './Icons';
import { FormFieldError, FormFieldHint, registerOverlayBackHandler, useFieldErrorIds } from './Primitives';

function NativeLightDismissDialog({
  open,
  onClose,
  ariaLabel,
  className = '',
  children,
}: {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return registerOverlayBackHandler(() => {
      const dialog = ref.current;
      if (dialog?.open) dialog.close();
      else onClose();
    });
  }, [onClose, open]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const onNativeClose = () => onClose();
    dialog.addEventListener('close', onNativeClose);

    // Mandatory fallback for browsers without native <dialog closedby="any"> (e.g. Safari)
    const supportsClosedBy = typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
    let pointerDownOutside = false;
    const isOutside = (clientX: number, clientY: number) => {
      const rect = dialog.getBoundingClientRect();
      return (
        clientY < rect.top ||
        clientY > rect.top + rect.height ||
        clientX < rect.left ||
        clientX > rect.left + rect.width
      );
    };
    const onPointerDown = (event: PointerEvent) => {
      if (supportsClosedBy) return;
      pointerDownOutside = event.target === dialog && isOutside(event.clientX, event.clientY);
    };
    const onBackdropClick = (event: MouseEvent) => {
      if (supportsClosedBy) return;
      const shouldClose =
        pointerDownOutside && event.target === dialog && isOutside(event.clientX, event.clientY);
      pointerDownOutside = false;
      if (shouldClose) dialog.close();
    };
    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('click', onBackdropClick);
    return () => {
      dialog.removeEventListener('close', onNativeClose);
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('click', onBackdropClick);
    };
  }, [onClose]);

  return (
    <dialog
      ref={ref}
      aria-label={ariaLabel}
      className={`dovet-native-dialog ${className}`.trim()}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      {open ? children : null}
    </dialog>
  );
}

const ACCENTS: ReadonlyArray<{ id: DovetChannelAccent; label: string; color: string }> = [
  { id: 'osmanthus', label: '金桂', color: '#c68b2c' },
  { id: 'blue', label: '晴空', color: '#3b82f6' },
  { id: 'emerald', label: '青岚', color: '#10b981' },
  { id: 'violet', label: '暮紫', color: '#8b5cf6' },
  { id: 'amber', label: '暖琥', color: '#f59e0b' },
];

export const DOVET_ROOM_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

export function validateDovetRoomSlug(raw: string, isEn: boolean): string {
  const cleanSlug = raw.trim().toLowerCase();
  if (!cleanSlug) {
    return isEn ? 'Enter a room slug.' : '请输入频道标识 (Slug)';
  }
  if (!DOVET_ROOM_SLUG_PATTERN.test(cleanSlug)) {
    return isEn
      ? 'Start with a letter or number, then use up to 48 letters, numbers, ".", "_" or "-".'
      : '需以字母或数字开头，长度 1–48 位，仅支持字母、数字及 . _ -';
  }
  return '';
}

export function DovetCreateChannelDialog({
  open,
  onClose,
  onCreate,
}: {
  open: boolean;
  onClose: () => void;
  onCreate: (room: string, input: DovetChannelUpsertInput) => Promise<boolean>;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const titleId = useId();
  const slugBaseId = `${titleId.replace(/:/g, '')}-slug`;
  const [slug, setSlug] = useState('');
  const [slugError, setSlugError] = useState('');
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<DovetChannelKind>('meeting');
  const [subtitle, setSubtitle] = useState('');
  const [accent, setAccent] = useState<DovetChannelAccent>('emerald');
  const [submitting, setSubmitting] = useState(false);
  const slugRef = useRef<HTMLInputElement | null>(null);
  const slugField = useFieldErrorIds({
    idPrefix: slugBaseId,
    hasHint: true,
    hasError: Boolean(slugError),
  });

  useEffect(() => {
    if (!open) return;
    setSlug('');
    setSlugError('');
    setTitle('');
    setKind('meeting');
    setSubtitle('');
    setAccent('emerald');
  }, [open]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const validationError = validateDovetRoomSlug(slug, isEn);
    if (validationError) {
      setSlugError(validationError);
      slugRef.current?.focus();
      return;
    }
    const cleanSlug = slug.trim().toLowerCase();
    setSlugError('');
    setSubmitting(true);
    try {
      const ok = await onCreate(cleanSlug, {
        title: title.trim() || cleanSlug,
        kind,
        subtitle: subtitle.trim(),
        accent,
      });
      if (ok) onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <NativeLightDismissDialog open={open} onClose={onClose} ariaLabel={isEn ? 'New Dovet Channel' : '新建 Dovet 频道'}>
      <div className="dovet-dialog-shell">
        <header className="dovet-dialog-head">
          <h2 id={titleId}>{isEn ? 'Create Channel / Meeting Room' : '新建频道或协作会议室'}</h2>
          <button type="button" className="remote-icon-btn" aria-label={isEn ? 'Close' : '关闭'} onClick={onClose}>
            <IconClose size={16} />
          </button>
        </header>
        <form className="dovet-dialog-body" noValidate onSubmit={(e) => void handleSubmit(e)}>
          <div className="dovet-field">
            <label htmlFor={slugBaseId} className="dovet-field-label">{isEn ? 'Room Slug' : '频道标识 (Slug)'}</label>
            <input
              ref={slugRef}
              id={slugBaseId}
              type="text"
              required
              pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,47}"
              value={slug}
              onChange={(e) => { setSlug(e.target.value); if (slugError) setSlugError(''); }}
              placeholder="meeting-arch"
              {...slugField.inputProps}
            />
            <FormFieldHint id={slugField.hintId}>
              {isEn
                ? '1–48 chars: start with a letter or number; letters, numbers, ".", "_" or "-" allowed.'
                : '1–48 位，字母或数字开头，支持字母、数字及 . _ -'}
            </FormFieldHint>
            <FormFieldError id={slugField.errorId} message={slugError} />
          </div>
          <label className="dovet-field">
            <span className="dovet-field-label">{isEn ? 'Display Title' : '显示名称'}</span>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={isEn ? 'Architecture Review' : '架构评审会'}
            />
          </label>
          <div className="dovet-field">
            <span className="dovet-field-label">{isEn ? 'Channel Kind' : '频道类型'}</span>
            <div className="dovet-kind-pills">
              {([
                ['meeting', isEn ? 'Meeting' : '多 Agent 会议室'],
                ['agent', isEn ? 'Agent' : '智能体专属'],
                ['custom', isEn ? 'Custom' : '自定义互传'],
              ] as const).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`dovet-kind-pill${kind === k ? ' active' : ''}`}
                  onClick={() => setKind(k)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <label className="dovet-field">
            <span className="dovet-field-label">{isEn ? 'Subtitle (Optional)' : '简要说明（可选）'}</span>
            <input
              type="text"
              value={subtitle}
              onChange={(e) => setSubtitle(e.target.value)}
              placeholder={isEn ? 'Short purpose description' : '如：多端方案评审与成品同步'}
            />
          </label>
          <div className="dovet-field">
            <span className="dovet-field-label">{isEn ? 'Accent Color' : '频道标识色'}</span>
            <div className="dovet-accent-row">
              {ACCENTS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`dovet-accent-dot${accent === item.id ? ' active' : ''}`}
                  style={{ '--dot-color': item.color } as React.CSSProperties}
                  aria-label={item.label}
                  title={item.label}
                  onClick={() => setAccent(item.id)}
                />
              ))}
            </div>
          </div>
          <footer className="dovet-dialog-foot">
            <button type="button" className="btn btn-subtle" onClick={onClose}>{isEn ? 'Cancel' : '取消'}</button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              <IconPlus size={14} />
              <span>{submitting ? (isEn ? 'Creating…' : '创建中…') : (isEn ? 'Create Channel' : '创建频道')}</span>
            </button>
          </footer>
        </form>
      </div>
    </NativeLightDismissDialog>
  );
}

export function DovetConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => Promise<void> | void;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [busy, setBusy] = useState(false);

  return (
    <NativeLightDismissDialog open={open} onClose={onCancel} ariaLabel={title}>
      <div className="dovet-dialog-shell is-compact">
        <header className="dovet-dialog-head">
          <h2>{title}</h2>
          <button type="button" className="remote-icon-btn" aria-label={isEn ? 'Close' : '关闭'} onClick={onCancel}>
            <IconClose size={16} />
          </button>
        </header>
        <div className="dovet-dialog-body">
          <p className="dovet-confirm-desc">{description}</p>
          <footer className="dovet-dialog-foot">
            <button type="button" className="btn btn-subtle" onClick={onCancel}>{isEn ? 'Cancel' : '取消'}</button>
            <button
              type="button"
              className="btn dovet-btn-danger"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try { await onConfirm(); onCancel(); } finally { setBusy(false); }
              }}
            >
              <IconTrash size={14} />
              <span>{confirmLabel}</span>
            </button>
          </footer>
        </div>
      </div>
    </NativeLightDismissDialog>
  );
}

export function DovetLightboxDialog({
  item,
  onClose,
  onPullToChat,
}: {
  item: DovetMessageItem | null;
  onClose: () => void;
  onPullToChat: (item: DovetMessageItem) => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const src = item?.cache && item.name ? buildDovetFileProxyUrl(item.cache, item.name, false) : '';
  const dl = item?.cache && item.name ? buildDovetFileProxyUrl(item.cache, item.name, true) : '';

  return (
    <NativeLightDismissDialog
      open={Boolean(item && src)}
      onClose={onClose}
      ariaLabel={item?.name || 'Image preview'}
      className="is-lightbox"
    >
      {item && src ? (
        <div className="dovet-lightbox-shell">
          <header className="dovet-lightbox-bar">
            <span className="dovet-lightbox-title">{item.name}</span>
            <div className="dovet-lightbox-actions">
              <button
                type="button"
                className="btn btn-compact btn-primary"
                onClick={() => { onClose(); onPullToChat(item); }}
              >
                <IconSpark size={13} />
                <span>{isEn ? 'Pull to Chat' : '拉入对话分析'}</span>
              </button>
              <a className="btn btn-compact btn-subtle" href={dl} download={item.name}>
                <IconDownload size={13} />
                <span>{isEn ? 'Download' : '下载原图'}</span>
              </a>
              <button type="button" className="remote-icon-btn" aria-label={isEn ? 'Close' : '关闭'} onClick={onClose}>
                <IconClose size={16} />
              </button>
            </div>
          </header>
          <div className="dovet-lightbox-canvas">
            <img src={src} alt={item.name || 'Preview'} />
          </div>
        </div>
      ) : null}
    </NativeLightDismissDialog>
  );
}

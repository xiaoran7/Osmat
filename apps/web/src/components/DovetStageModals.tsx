/**
 * Osmat v2.5.2 — Dovet Stage Native Dialogs (`DovetStageModals.tsx`).
 * Uses native `<dialog closedby="any">` + `showModal()` with mandatory backdrop-rect light-dismiss fallback
 * for browsers without `HTMLDialogElement.prototype.closedBy` (`modern-web-guidance: light-dismiss-a-dialog`).
 * Author: Tanner
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import type { DovetChannelAccent, DovetChannelKind, DovetChannelUpsertInput, DovetMessageItem } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { buildDovetFileProxyUrl } from '../lib/dovetPluginClient';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import { IconClose, IconDownload, IconPlus, IconSpark, IconTrash } from './Icons';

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
  useNativeModalDialog(ref, open, onClose);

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

const CHANNEL_KINDS: ReadonlyArray<{ id: DovetChannelKind; zh: string; en: string }> = [
  { id: 'meeting', zh: '多 Agent 会议室', en: 'Meeting' },
  { id: 'agent', zh: '智能体专属', en: 'Agent' },
  { id: 'custom', zh: '自定义互传', en: 'Custom' },
];

const ACCENTS: ReadonlyArray<{ id: DovetChannelAccent; zh: string; en: string; color: string }> = [
  { id: 'osmanthus', zh: '金桂', en: 'Osmanthus', color: '#c68b2c' },
  { id: 'blue', zh: '晴空', en: 'Blue', color: '#3b82f6' },
  { id: 'emerald', zh: '青岚', en: 'Emerald', color: '#10b981' },
  { id: 'violet', zh: '暮紫', en: 'Violet', color: '#8b5cf6' },
  { id: 'amber', zh: '暖琥', en: 'Amber', color: '#f59e0b' },
];

export const DOVET_ROOM_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

export function validateDovetRoomSlug(raw: string, isEn: boolean): string {
  const cleanSlug = raw.trim().toLowerCase();
  if (!cleanSlug) return isEn ? 'Enter a room slug.' : '请输入频道标识 (Slug)';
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
  const baseId = titleId.replace(/:/g, '');
  const slugInputId = `${baseId}-slug`;
  const slugErrorId = `${slugInputId}-error`;
  const kindLabelId = `${baseId}-kind-label`;
  const accentLabelId = `${baseId}-accent-label`;
  const kindOptionId = (id: DovetChannelKind) => `${baseId}-kind-${id}`;
  const accentOptionId = (id: DovetChannelAccent) => `${baseId}-accent-${id}`;
  const [slug, setSlug] = useState('');
  const [slugError, setSlugError] = useState('');
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<DovetChannelKind>('meeting');
  const [subtitle, setSubtitle] = useState('');
  const [accent, setAccent] = useState<DovetChannelAccent>('emerald');
  const [submitting, setSubmitting] = useState(false);
  const slugRef = useRef<HTMLInputElement | null>(null);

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

  const activeKindIdx = CHANNEL_KINDS.findIndex((item) => item.id === kind);
  const rovingKindIdx = activeKindIdx >= 0 ? activeKindIdx : 0;
  const activeAccentIdx = ACCENTS.findIndex((item) => item.id === accent);
  const rovingAccentIdx = activeAccentIdx >= 0 ? activeAccentIdx : 0;

  const handleKindKeyDown = (idx: number, e: ReactKeyboardEvent<HTMLButtonElement>) => {
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % CHANNEL_KINDS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + CHANNEL_KINDS.length) % CHANNEL_KINDS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = CHANNEL_KINDS.length - 1;
    if (nextIdx < 0) return;
    const next = CHANNEL_KINDS[nextIdx];
    if (next) {
      e.preventDefault();
      setKind(next.id);
      document.getElementById(kindOptionId(next.id))?.focus();
    }
  };

  const handleAccentKeyDown = (idx: number, e: ReactKeyboardEvent<HTMLButtonElement>) => {
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % ACCENTS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + ACCENTS.length) % ACCENTS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = ACCENTS.length - 1;
    if (nextIdx < 0) return;
    const next = ACCENTS[nextIdx];
    if (next) {
      e.preventDefault();
      setAccent(next.id);
      document.getElementById(accentOptionId(next.id))?.focus();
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
            <label htmlFor={slugInputId} className="dovet-field-label">{isEn ? 'Room Slug' : '频道标识 (Slug)'}</label>
            <input
              ref={slugRef}
              id={slugInputId}
              type="text"
              required
              pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,47}"
              value={slug}
              onChange={(e) => { setSlug(e.target.value); if (slugError) setSlugError(''); }}
              placeholder="meeting-arch"
              aria-invalid={slugError ? true : undefined}
              aria-describedby={slugError ? slugErrorId : undefined}
            />
            {slugError ? <p id={slugErrorId} className="osmat-auth-alert is-error" role="alert">{slugError}</p> : null}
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
            <span id={kindLabelId} className="dovet-field-label">{isEn ? 'Channel Kind' : '频道类型'}</span>
            <div className="dovet-kind-pills" role="radiogroup" aria-labelledby={kindLabelId}>
              {CHANNEL_KINDS.map((item, idx) => {
                const selected = kind === item.id;
                const label = isEn ? item.en : item.zh;
                return (
                  <button
                    key={item.id}
                    id={kindOptionId(item.id)}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={idx === rovingKindIdx ? 0 : -1}
                    className={`dovet-kind-pill${selected ? ' active' : ''}`}
                    onClick={() => setKind(item.id)}
                    onKeyDown={(e) => handleKindKeyDown(idx, e)}
                  >
                    {label}
                  </button>
                );
              })}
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
            <span id={accentLabelId} className="dovet-field-label">{isEn ? 'Accent Color' : '频道标识色'}</span>
            <div className="dovet-accent-row" role="radiogroup" aria-labelledby={accentLabelId}>
              {ACCENTS.map((item, idx) => {
                const selected = accent === item.id;
                const label = isEn ? item.en : item.zh;
                return (
                  <button
                    key={item.id}
                    id={accentOptionId(item.id)}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={idx === rovingAccentIdx ? 0 : -1}
                    className={`dovet-accent-dot${selected ? ' active' : ''}`}
                    style={{ '--dot-color': item.color } as CSSProperties}
                    aria-label={label}
                    title={label}
                    onClick={() => setAccent(item.id)}
                    onKeyDown={(e) => handleAccentKeyDown(idx, e)}
                  />
                );
              })}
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
              className="btn btn-danger dovet-btn-danger"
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

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import type { SessionExportAction } from '../lib/sessionExport';
import { useMenuPopoverKeyboard } from '../utils/useAccessibleOverlay';
import {
  IconArrowLeft, IconChat, IconChevronRight, IconCodeLab, IconCopy, IconDownload, IconEdit, IconFileText,
  IconGlobe, IconImage, IconMoon, IconMoreHorizontal, IconPrinter, IconSearch, IconSidebarRight, IconSun,
} from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export function SessionActionsMenu({ title, dark, onNew, onFind, onExport, onTheme, onPanel, onSidechat, onParent }: {
  title?: string; dark: boolean; onNew: () => void; onTheme: () => void; onPanel: () => void;
  onFind: () => void; onExport: (format: SessionExportAction) => void; onSidechat: () => void; onParent?: () => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const label = isEn ? 'Chat actions' : '会话操作';
  const [open, setOpen] = useState(false);
  const [formats, setFormats] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => { setOpen(false); setFormats(false); }, []);
  const { menuProps, closeAndRestoreFocus } = useMenuPopoverKeyboard({
    open, menuRef, triggerRef, onClose: close, ariaLabel: formats ? t.exportMenuAria : label,
  });
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => { if (!wrap.current?.contains(event.target as Node)) close(); };
    const unregister = registerOverlayBackHandler(formats ? () => setFormats(false) : closeAndRestoreFocus);
    document.addEventListener('pointerdown', away);
    document.addEventListener('focusin', away);
    menuRef.current?.querySelector('button')?.focus({ preventScroll: true });
    return () => {
      unregister();
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('focusin', away);
    };
  }, [open, formats, close, closeAndRestoreFocus]);
  const item = (Icon: typeof IconChat, text: string, action: () => void, nested = false) => (
    <button type="button" role="menuitem" onClick={() => { if (!nested) closeAndRestoreFocus(); action(); }}>
      <Icon size={18} /><span>{text}</span>{nested && !formats && <IconChevronRight size={15} />}
    </button>
  );
  return <div className="session-actions" ref={wrap}>
    <button type="button" className="remote-icon-btn" ref={triggerRef} aria-label={label} aria-haspopup="menu"
      aria-expanded={open} onClick={() => open ? close() : setOpen(true)}><IconMoreHorizontal size={20} /></button>
    {open && <div className="session-actions-menu" ref={menuRef} {...menuProps}>
      {formats ? <>
        {item(IconArrowLeft, t.exportShort, () => setFormats(false), true)}
        <hr />
        {item(IconFileText, t.exportMd, () => onExport('markdown'))}
        {item(IconCodeLab, t.exportJson, () => onExport('json'))}
        {item(IconCopy, t.copyAsMarkdown, () => onExport('copy-markdown'))}
        {item(IconGlobe, t.exportHtml, () => onExport('html'))}
        {item(IconPrinter, t.exportPrintPdf, () => onExport('print'))}
        {item(IconImage, t.exportPng, () => onExport('png'))}
      </> : <>
        {item(IconEdit, t.newChat, onNew)}
        {title && <>
          <hr /><div className="session-actions-title">{title}</div>
          {onParent && item(IconArrowLeft, isEn ? 'Back to parent' : '返回主会话', onParent)}
          {item(IconChat, isEn ? 'Sidechat' : '侧聊 · Sidechat', onSidechat)}
          {item(IconSearch, isEn ? 'Find in chat' : '在会话中查找', onFind)}
          {item(IconDownload, t.exportShort, () => setFormats(true), true)}
        </>}
        <hr />
        {item(IconSidebarRight, t.openAuxPanel, onPanel)}
        {item(dark ? IconSun : IconMoon, dark ? t.switchToLight : t.switchToDark, onTheme)}
      </>}
    </div>}
  </div>;
}

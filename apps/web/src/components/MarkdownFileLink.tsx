import { useId, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { stripLeadingSlashWindowsDrivePath } from '@osmat/harness';
import { useI18n } from '../i18n/messages';
import { getDesktopOsmatRunnerStatus, invokeTauriCommand, isTauriDesktopHost } from '../utils/tauriHostBridge';
import { IconChevronDown, IconCopy, IconFileText } from './Icons';
import { ModalDialog } from './Primitives';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

const LOCATION_SUFFIX_RE = /(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i;
const INVALID_PATH_CHARS_RE = /[\x00-\x1f\x7f<>:"|?*]/;
const FILE_EXT_RE = /\.[a-z0-9]{1,8}$/i;

function decodeValidPercentRuns(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, run => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

export function isInlineFilePath(text: string): boolean {
  if (!text || text !== text.trim() || /[\x00-\x1f\x7f]/.test(text)) return false;
  if (!text.includes('/') && !text.includes('\\')) return false;
  const stripped = stripLeadingSlashWindowsDrivePath(text.replace(LOCATION_SUFFIX_RE, ''));
  const hasDrive = /^[a-z]:[\\/]/i.test(stripped);
  const rooted = hasDrive || stripped.startsWith('/') || stripped.startsWith('\\');
  const body = hasDrive ? stripped.slice(3) : rooted ? stripped.slice(1) : stripped;
  const parts = body.split(/[\\/]/);
  if (parts.length < (hasDrive ? 1 : 2)) return false;
  if (!rooted && /\s/.test(parts[0]!)) return false;
  if (parts.some(part => !part || part !== part.trim() || INVALID_PATH_CHARS_RE.test(part))) return false;
  const file = parts[parts.length - 1]!;
  if (!FILE_EXT_RE.test(file)) return false;
  const dot = file.lastIndexOf('.');
  return dot > 0 && !/^\.+$/.test(file.slice(0, dot));
}

export function windowsFilePath(href: string): string | null {
  const normalized = stripLeadingSlashWindowsDrivePath(href);
  if (!/^[a-z]:[\\/]/i.test(normalized)) return null;
  const raw = normalized.replace(LOCATION_SUFFIX_RE, '');
  const path = decodeValidPercentRuns(raw).replaceAll('/', '\\');
  const parts = path.slice(3).split('\\');
  if (parts.some(part => !part || /[\x00-\x1f\x7f<>:"|?*]|[. ]$/.test(part))) return null;
  return path;
}

export function posixFilePath(href: string): string | null {
  if (!href || !href.startsWith('/') || /^\/(?:\/|\\|[a-z]:[\\/])/i.test(href)) return null;
  if (/[\x00-\x1f\x7f]/.test(href) || href !== href.trim()) return null;
  const raw = href.replace(LOCATION_SUFFIX_RE, '');
  const path = decodeValidPercentRuns(raw);
  if (/[\x00-\x1f\x7f\\]/.test(path)) return null;
  const parts = path.slice(1).split('/');
  if (parts.length < 2) return null;
  if (parts.some(part => !part || part !== part.trim())) return null;
  const file = parts[parts.length - 1]!;
  if (!FILE_EXT_RE.test(file)) return null;
  const dot = file.lastIndexOf('.');
  return dot > 0 && !/^\.+$/.test(file.slice(0, dot)) ? path : null;
}

export function MarkdownFileLink({ path, runnerId, copy, children }: {
  path: string;
  runnerId?: string;
  copy: (value: string) => Promise<boolean>;
  children: ReactNode;
}) {
  const en = useI18n().locale === 'en';
  const desktop = isTauriDesktopHost();
  const heading = useId();
  const [detail, setDetail] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const more = en ? 'File actions' : '文件操作';

  async function activate(menu: boolean) {
    setCopied(false);
    if (!desktop || (runnerId && (await getDesktopOsmatRunnerStatus())?.deviceId !== runnerId)) {
      setDetail(
        runnerId
          ? (en ? 'File on the session computer' : '文件位于会话电脑上')
          : (en
            ? 'Direct file opening requires the desktop app. Copy the path to open it locally.'
            : '仅桌面端支持直接打开本地文件，可复制路径后在本地打开。'),
      );
      return;
    }
    try {
      const text = await invokeTauriCommand<string | null>('osmat_file_link', { path, menu, en });
      if (text !== null && !await copy(text)) setDetail(en ? 'Copy failed' : '复制失败');
    } catch (error) {
      const messages: Record<string, string> = {
        missing: en ? 'File not found' : '找不到文件，请检查路径',
        open: en ? 'Try Open with…' : '打开失败，请从文件菜单选择打开方式',
        size: en ? 'Copy supports text up to 2 MB' : '仅支持复制 2 MB 以内的文本',
        text: en ? 'Select a non-empty UTF-8 text file' : '仅支持复制非空 UTF-8 文本',
        extension: en ? 'Keep the original file extension' : '另存时请保留原扩展名',
      };
      setDetail(messages[String(error)] ?? (en ? 'File action failed' : '文件操作失败'));
    }
  }

  return (
    <span className="md-file" onContextMenu={event => {
      if (!event.currentTarget.contains(event.target as Node)) return;
      event.preventDefault();
      void activate(true);
    }}>
      <button type="button" className="md-link md-device-link" title={path}
        onClick={() => void activate(false)}>
        <IconFileText size={15} />{children}
      </button>
      {desktop && <button type="button" className="md-file-more" aria-label={more} title={more}
        aria-haspopup="menu" onClick={() => void activate(true)}><IconChevronDown size={14} /></button>}
      {detail !== null && createPortal(
        <ModalDialog open titleId={heading} title={en ? 'File path' : '文件路径'} onClose={() => setDetail(null)}>
          <div className="session-link-detail">
            {detail && <span role="status">{detail}</span>}
            <ScrollableCodeRegion as="div" dir="ltr" aria-label={en ? 'File path' : '文件路径'}>
              {path}
            </ScrollableCodeRegion>
          </div>
          <div className="session-link-actions">
            <button type="button" className="btn btn-primary" onClick={async () => {
              if (await copy(path)) setCopied(true);
              else setDetail(en ? 'Select the path to copy it' : '请选中路径手动复制');
            }}><IconCopy size={15} />{copied ? (en ? 'Copied' : '已复制') : (en ? 'Copy path' : '复制路径')}</button>
          </div>
        </ModalDialog>, document.body)}
    </span>
  );
}

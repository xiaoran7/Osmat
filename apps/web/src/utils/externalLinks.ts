import { invokeTauriCommand, isTauriDesktopHost } from './tauriHostBridge';

export function externalLinkUrl(href: string | null) {
  if (!href || !/^(?:https?:\/\/|mailto:)/i.test(href) || /[\x00-\x1f\x7f]/.test(href)) return null;
  try {
    const parsed = new URL(href);
    if (parsed.protocol === 'mailto:' ? !parsed.pathname : !parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function localPageUrl(href: string) {
  const safe = externalLinkUrl(href);
  if (!safe) return null;
  const url = new URL(safe);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
  if (url.hostname === '[::]') url.hostname = '[::1]';
  if (url.hostname === 'localhost.') url.hostname = 'localhost';
  return /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(url.hostname) ? url.href : null;
}

export function bindExternalLinks(onFailure: () => void) {
  const bridge = (window as Window & {
    OsmatAndroidBridge?: { openExternalLink?: (url: string, choose: boolean) => boolean };
  }).OsmatAndroidBridge;
  if (!bridge?.openExternalLink && !isTauriDesktopHost()) return;
  const open = async (event: MouseEvent) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>('a[href]:not([download])');
    const url = externalLinkUrl(link?.getAttribute('href') ?? null);
    if (!url) return;
    event.preventDefault();
    const choose = event.type === 'contextmenu';
    try {
      const opened = bridge?.openExternalLink
        ? bridge.openExternalLink(url, choose)
        : await invokeTauriCommand<boolean>('osmat_open_external', { url, choose });
      if (!opened && !choose) onFailure();
    } catch {
      onFailure();
    }
  };
  document.addEventListener('click', open);
  document.addEventListener('contextmenu', open);
  return () => {
    document.removeEventListener('click', open);
    document.removeEventListener('contextmenu', open);
  };
}

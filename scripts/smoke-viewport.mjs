/**
 * Osmat Real-Browser Viewport Smoke Suite (`scripts/smoke-viewport.mjs`).
 * Zero external dependencies — launches the real built `@osmat/server` + `@osmat/web/dist`
 * and drives Headless Chrome/Edge over native Node 22+ CDP WebSocket across:
 *   - Desktop Light & Dark (`1440x900`)
 *   - Mobile Light & Dark (`390x844`, touch)
 * Checks real computed geometry & contrast:
 *   1. Zero uncaught page errors
 *   2. Zero horizontal page overflow (`scrollWidth <= innerWidth + 1`)
 *   3. Header buttons stay in-viewport, non-zero, and unoccluded (`elementFromPoint`)
 *   4. Unified conversation list and agent picker are reachable without choosing a workspace
 *   5. Composer & Send button stay in-viewport and unoccluded
 *   6. Mobile workspace picker opens as `.is-mobile-sheet` below header and inside viewport
 *   7. Real seeded conversation renders minimalist assistant message, merged thinking/tools & WCAG-safe text
 *   8. Settings panel opens cleanly with thinking/tool toggles and zero horizontal overflow
 *
 * Strictly enforces Windows Chrome anti-lockout safety (reuses `headless-chrome-profile`
 * or pre-writes `Local State` with `os_password_blank: false` before spawn) and kills the
 * full browser process tree on exit.
 *
 * Usage:
 *   node scripts/smoke-viewport.mjs [--screenshots <dir>]
 *
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  dismissDiscoveryDialog,
  findBrowserBin,
  launchChromeCdp,
  prepareSafeProfileDir,
  stopChildProcess,
} from './smoke-cdp-harness.mjs';
import { runLandscapeDrawerSmoke } from './smoke-landscape-drawer.mjs';

const ROOT = process.cwd();
const args = process.argv.slice(2);
const ssIdx = args.indexOf('--screenshots');
const screenshotsDir = ssIdx >= 0 && args[ssIdx + 1] ? resolve(args[ssIdx + 1]) : null;
if (screenshotsDir) mkdirSync(screenshotsDir, { recursive: true });

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function checkSidechatFocus(cdp, sessionId, mobile) {
  const trigger = mobile ? '.session-actions > button' : '.header-action-pill[aria-controls="osmat-context-sidebar"]';
  const key = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) {
      const text = type === 'keyDown' && key === 'Enter' ? '\r' : '';
      await cdp.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode, text }, sessionId);
    }
  };
  const waitFor = expression => cdp.eval(sessionId, `(async () => {
    const until = performance.now() + 3000;
    while (performance.now() < until) {
      if (${expression}) return true;
      await new Promise(requestAnimationFrame);
    }
    return false;
  })()`);
  for (const action of mobile ? ['escape', 'back'] : ['escape', 'back', 'outside']) {
    await cdp.eval(sessionId, `document.querySelector('${trigger}').focus()`);
    await key('Enter', 13);
    if (mobile) {
      const menuItem = `Array.from(document.querySelectorAll('.session-actions-menu button')).find(button => /侧聊|Sidechat/.test(button.textContent))`;
      if (!await waitFor(menuItem)) return 'missing sidechat menu item';
      await cdp.eval(sessionId, `${menuItem}.focus()`);
      await key('Enter', 13);
    }
    if (!await waitFor(`document.activeElement?.id === 'osmat-context-sidebar'`)) {
      return `${action}: focus did not enter drawer from ${await cdp.eval(sessionId, 'document.activeElement.outerHTML.slice(0, 120)')}`;
    }
    const target = action === 'outside' ? '.remote-composer-card .is-model' : trigger;
    if (action === 'outside') await cdp.eval(sessionId, `document.querySelector('${target}').focus()`);
    if (action === 'back') await cdp.eval(sessionId, `document.querySelector('.ctx-sidebar-header button').focus()`);
    if (action === 'back') await key('Enter', 13);
    else await key('Escape', 27);
    if (!await waitFor(`!document.getElementById('osmat-context-sidebar') && document.activeElement === document.querySelector('${target}')`)) {
      return `${action}: focus lost to ${await cdp.eval(sessionId, 'document.activeElement.outerHTML.slice(0, 85)')}`;
    }
  }
}

async function runScenario(cdp, baseUrl, spec, failures) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const pageErrors = [];
  const prevEventLen = cdp.events.length;

  try {
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    const setViewport = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: spec.mobile ? 2 : 1,
      mobile: spec.mobile,
    }, sessionId);
    await setViewport(spec.width, spec.height);
    if (spec.mobile) {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId);
    }

    // Start with the selected theme and fresh appearance preferences.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        localStorage.setItem('osmat-theme', ${JSON.stringify(spec.theme)});
        localStorage.removeItem('osmat.v24.ui-prefs');
        // Each scenario starts in the welcome composer, before opening the seeded chat.
        localStorage.removeItem('osmat.v25.stage-state');
        localStorage.removeItem('osmat.v25.session-drafts');
        localStorage.removeItem('osmat.v25.scroll-positions');
      `,
    }, sessionId);

    await cdp.send('Page.navigate', { url: baseUrl }, sessionId);

    // Wait for React root & composer to mount cleanly
    let mounted = false;
    for (let i = 0; i < 40; i += 1) {
      mounted = await cdp.eval(sessionId, `Boolean(document.querySelector('.remote-main > header') && document.querySelector('.remote-composer-shell'))`);
      if (mounted) break;
      await delay(150);
    }
    if (!mounted) {
      failures.push(`[${spec.name}] App failed to mount header & composer within 6s.`);
      return;
    }
    // Dismiss optional first-run local-integration discovery modal if auto-opened
    await dismissDiscoveryDialog(cdp, sessionId);
    await delay(180);

    // Check 1: Root layout, header buttons & composer geometry on Welcome screen
    const audit = await cdp.eval(sessionId, `(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const overflowX = document.documentElement.scrollWidth - vw;
      const header = document.querySelector('.remote-main > header');
      const headerRect = header ? header.getBoundingClientRect() : null;
      const headerIssues = [];
      for (const btn of document.querySelectorAll('.remote-main > header button')) {
        const st = getComputedStyle(btn);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        const r = btn.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.width < 24 || r.height < 24) headerIssues.push('tiny:' + btn.className + ':' + Math.round(r.width) + 'x' + Math.round(r.height));
        if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) headerIssues.push('clipped:' + btn.className);
        const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
        const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
        const hit = document.elementFromPoint(cx, cy);
        if (hit && !btn.contains(hit) && !hit.contains(btn)) {
          headerIssues.push('occluded:' + btn.className + ' by ' + hit.className);
        }
      }
      const composer = document.querySelector('.remote-composer-shell');
      const cRect = composer ? composer.getBoundingClientRect() : null;
      const composerClipped = !cRect || cRect.left < -1 || cRect.right > vw + 1 || cRect.bottom > vh + 2;
      const sendBtn = document.querySelector('.remote-send-btn');
      const sRect = sendBtn ? sendBtn.getBoundingClientRect() : null;
      const sendOk = Boolean(sRect && sRect.width >= 28 && sRect.height >= 28 && sRect.right <= vw + 1);
      const theme = document.documentElement.dataset.theme || 'light';
      const glassActive = document.documentElement.dataset.glassActive || 'false';
      const bodyColor = getComputedStyle(document.body).color;
      const solid = document.documentElement.dataset.surface === 'solid' && glassActive === 'false' &&
        document.documentElement.dataset.backdropKind === 'none' && !document.querySelector('.osmat-dynamic-backdrop');
      return { overflowX, headerIssues, composerClipped, sendOk, theme, glassActive, solid, bodyColor, headerBottom: headerRect ? Math.round(headerRect.bottom) : 0 };
    })()`);

    if (!audit.solid) failures.push(`[${spec.name}] Expected a solid theme without wallpaper on first launch`);
    if (audit.overflowX > 1) failures.push(`[${spec.name}] Horizontal overflow: +${audit.overflowX}px`);
    if (audit.headerIssues.length > 0) failures.push(`[${spec.name}] Header button issues: ${audit.headerIssues.join(', ')}`);
    if (audit.composerClipped) failures.push(`[${spec.name}] Composer clipped outside viewport`);
    if (!audit.sendOk) failures.push(`[${spec.name}] Send button invalid size or clipped`);

    // Check 1b: Welcome / New Chat composer horizontal scrollability (prevents shell-settings clip regressions)
    const scrollAudit = await cdp.eval(sessionId, `(() => {
      const leftBar = document.querySelector('.remote-composer-left');
      if (!leftBar) return { found: false };
      const st = getComputedStyle(leftBar);
      const wsBar = document.querySelector('.composer-workspace-bar');
      const wsOverflowX = wsBar ? getComputedStyle(wsBar).overflowX : 'auto';
      let probeEl = null;
      const naturallyOverflows = leftBar.scrollWidth > leftBar.clientWidth + 1;
      if (!naturallyOverflows) {
        probeEl = document.createElement('span');
        probeEl.style.cssText = 'display:inline-block;flex:0 0 260px;height:1px;';
        leftBar.appendChild(probeEl);
      }
      const maxScroll = Math.max(0, leftBar.scrollWidth - leftBar.clientWidth);
      leftBar.scrollLeft = maxScroll;
      const movedScrollLeft = leftBar.scrollLeft;
      const barRect = leftBar.getBoundingClientRect();
      const targetItem = probeEl || leftBar.lastElementChild;
      const itemRect = targetItem ? targetItem.getBoundingClientRect() : null;
      const revealedOk = !itemRect || itemRect.right <= barRect.right + 3;
      leftBar.scrollLeft = 0;
      if (probeEl) probeEl.remove();
      return {
        found: true,
        overflowX: st.overflowX,
        touchAction: st.touchAction,
        overscrollBehaviorX: st.overscrollBehaviorX,
        wsOverflowX,
        naturallyOverflows,
        maxScroll: Math.round(maxScroll),
        movedScrollLeft: Math.round(movedScrollLeft),
        revealedOk,
      };
    })()`);
    if (!scrollAudit.found) {
      failures.push(`[${spec.name}] Welcome composer toolbar (.remote-composer-left) not found`);
    } else {
      if (!['auto', 'scroll'].includes(scrollAudit.overflowX)) {
        failures.push(`[${spec.name}] Welcome .remote-composer-left overflow-x=${scrollAudit.overflowX} (expected auto/scroll)`);
      }
      if (!['auto', 'scroll'].includes(scrollAudit.wsOverflowX)) {
        failures.push(`[${spec.name}] Welcome .composer-workspace-bar overflow-x=${scrollAudit.wsOverflowX} (expected auto/scroll)`);
      }
      if (scrollAudit.maxScroll > 2 && scrollAudit.movedScrollLeft <= 0) {
        failures.push(`[${spec.name}] Welcome .remote-composer-left failed to scroll horizontally (maxScroll=${scrollAudit.maxScroll}, scrollLeft=${scrollAudit.movedScrollLeft})`);
      }
      if (!scrollAudit.revealedOk) {
        failures.push(`[${spec.name}] Welcome .remote-composer-left rightmost tool stayed clipped after scrolling`);
      }
    }
    if (screenshotsDir && spec.mobile && spec.theme === 'light') {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      writeFileSync(join(screenshotsDir, `${spec.name}-welcome.png`), Buffer.from(shot.data, 'base64'));
    }

    const attachmentAudit = await cdp.eval(sessionId, `(async () => {
      const form = document.querySelector('.remote-composer-card');
      const wait = () => new Promise(resolve => setTimeout(resolve, 70));
      const mobile = ${spec.mobile};
      const picked = [];
      const recordPicker = event => {
        if (event.target.matches('input[type=file]')) {
          event.preventDefault();
          picked.push(event.target.accept);
        }
      };
      form.addEventListener('click', recordPicker);
      for (const index of mobile ? [0, 1] : [0]) {
        form.querySelector('.is-add-plus').click();
        await wait();
        document.querySelectorAll('[data-composer-popover="add"] .remote-attach-menu-item')[index]?.click();
        await wait();
      }
      form.removeEventListener('click', recordPicker);
      const pickersOk = JSON.stringify(picked) === JSON.stringify(mobile ? ['image/*', ''] : ['']);
      const permission = form.querySelector('.is-permission');
      permission.click();
      await wait();
      const modes = document.querySelectorAll('[data-composer-popover="permission"] .composer-tier-option');
      const selected = Array.from(modes).filter(mode => mode.getAttribute('aria-pressed') === 'true');
      const autoModeBtn = document.querySelector('[data-composer-popover="permission"] [data-permission="auto"]');
      autoModeBtn?.click();
      await wait();
      const categoryToggles = document.querySelectorAll('[data-composer-popover="permission"] [data-auto-approve-toggle]');
      const bypassModeBtn = document.querySelector('[data-composer-popover="permission"] [data-permission="bypassPermissions"]');
      bypassModeBtn?.click();
      await wait();
      const hasPlanMode = Array.from(modes).some(mode => mode.dataset.permission === 'plan');
      const permissionsOk = modes.length === 4 && hasPlanMode && selected.length === 1 && selected[0].dataset.permission === 'bypassPermissions' && categoryToggles.length === 5;
      const input = form.querySelector(mobile ? 'input[accept="image/*"]' : 'input[type=file]');
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 32;
      canvas.getContext('2d').fillRect(2, 2, 28, 28);
      const image = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      const files = new DataTransfer();
      for (let index = 0; index < 6; index++) {
        files.items.add(new File([image], 'preview-' + index + '.png', { type: 'image/png' }));
      }
      input.files = files.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      for (let attempt = 0; attempt < 10 && !form.querySelector('.composer-image-thumbnail'); attempt++) await wait();
      const thumbnails = Array.from(form.querySelectorAll('.composer-image-thumbnail'));
      const top = thumbnails[0]?.getBoundingClientRect().top;
      const singleRow = thumbnails.length === 6 && thumbnails.every(tile => tile.getBoundingClientRect().top === top);
      const strip = form.querySelector('.ah-msg-images.is-composer');
      const stripBox = strip.getBoundingClientRect();
      strip.scrollLeft = 0;
      await wait();
      const atStart = Math.abs(thumbnails[0].getBoundingClientRect().left - stripBox.left) <= 5;
      strip.scrollLeft = strip.scrollWidth;
      await wait();
      const scrollable = atStart && (!mobile || strip.scrollLeft > 0) && thumbnails.at(-1).getBoundingClientRect().right <= stripBox.right + 1;
      const ring = form.querySelector('.ctx-ring-btn')?.getBoundingClientRect();
      const send = form.querySelector('.remote-send-btn').getBoundingClientRect();
      const add = form.querySelector('.is-add-plus').getBoundingClientRect();
      const card = form.getBoundingClientRect();
      const textarea = form.querySelector('textarea');
      const field = textarea.getBoundingClientRect();
      const center = rect => rect.left + rect.width / 2;
      const aligned = ring && Math.abs(center(ring) - center(send)) <= 1 &&
        Math.abs(ring.top - stripBox.top) <= 1 && stripBox.right <= ring.left &&
        Math.abs(center(add) - card.left - (card.right - center(send))) <= 1 &&
        field.right >= ring.right - 1 && field.top >= stripBox.bottom;
      const showsName = form.innerText.includes('preview-0.png');
      thumbnails.at(-1)?.querySelector('.ah-msg-image-btn')?.click();
      await wait();
      const dialog = form.querySelector('.ah-image-lightbox[open]');
      const previewed = Boolean(dialog?.querySelector('img')?.naturalWidth && !dialog.innerText.includes('preview-0.png'));
      dialog?.querySelector('button')?.click();
      await wait();
      thumbnails.at(-1)?.querySelector('.composer-image-remove')?.click();
      await wait();
      const removed = form.querySelectorAll('.composer-image-thumbnail').length === 5 && !form.querySelector('.ah-image-lightbox[open]');
      return { singleRow, scrollable, aligned, showsName, previewed, removed, pickersOk, permissionsOk };
    })()`);
    if (!attachmentAudit.aligned) failures.push(`[${spec.name}] Composer controls misaligned or overlapping attachments`);
    if (!attachmentAudit.singleRow || !attachmentAudit.scrollable || attachmentAudit.showsName || !attachmentAudit.previewed || !attachmentAudit.removed ||
        !attachmentAudit.pickersOk || !attachmentAudit.permissionsOk) {
      failures.push(`[${spec.name}] Attachment tray failed: ${JSON.stringify(attachmentAudit)}`);
    }

    // Check 2: Open seeded conversation & verify minimalist assistant message + merged activity card
    await cdp.eval(sessionId, `(async () => {
      const mobileBtn = document.querySelector('.mobile-menu-btn');
      if (mobileBtn && getComputedStyle(mobileBtn).display !== 'none') mobileBtn.click();
      await new Promise(requestAnimationFrame);
      const drawer = document.querySelector('#osmat-remote-sidebar');
      await Promise.all(drawer.getAnimations().map(animation => animation.finished));
    })()`);

    if (spec.mobile) {
      const touch = await cdp.eval(sessionId, `(() => {
        const row = document.querySelector('.ah-tree-row-main');
        const rect = row?.getBoundingClientRect();
        if (!rect) return null;
        const point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        return row.contains(document.elementFromPoint(point.x, point.y)) ? point : null;
      })()`);
      if (touch) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touch] }, sessionId);
        await cdp.eval(sessionId, `(async () => {
          const until = performance.now() + 1500;
          while (!document.querySelector('.ah-sb-batch-done') && performance.now() < until) {
            await new Promise(requestAnimationFrame);
          }
        })()`);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId);
        const selected = await cdp.eval(sessionId, `(async () => {
          await new Promise(requestAnimationFrame);
          const checked = document.querySelectorAll('.ah-tree-row-main[aria-pressed="true"]');
          const done = document.querySelector('.ah-sb-batch-done');
          done?.click();
          return !!done && checked.length === 1;
        })()`);
        if (!selected) failures.push(`[${spec.name}] Long press did not select exactly one session`);
      } else failures.push(`[${spec.name}] First session unreachable before long press`);
    }
    const sidebarIssues = await cdp.eval(sessionId, `(async () => {
      const sidebar = document.querySelector('#osmat-remote-sidebar');
      const sr = sidebar.getBoundingClientRect();
      const issues = [];
      if (!sr.width || sidebar.querySelector('.is-sidebar-switcher')) issues.push('multiple or missing lists');
      if (sidebar.querySelector('.ah-sb-batch-toggle, .ah-sb-new-group-btn, .ah-sb-batch-done')) issues.push('unexpected batch or folder button');
      if (!document.querySelector('.is-remote-agent-trigger')) issues.push('agent picker missing');
      for (const b of sidebar.querySelectorAll('.sidebar-new-chat-btn,.ah-sb-search-box,.ah-tree-row-main')) {
        const br = b.getBoundingClientRect();
        if (br.right > sr.right + 1.5 || br.left < sr.left - 1.5) issues.push('overflow:' + b.textContent.trim());
        if (br.height < 28) issues.push('short:' + Math.round(br.height));
      }
      const item = sidebar.querySelector('.ah-tree-row-main');
      const more = sidebar.querySelector('.ah-tree-copy-btn');
      if (item && !${spec.mobile}) {
        item.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
        await new Promise(resolve => setTimeout(resolve, 390));
        const preview = document.querySelector('.session-preview');
        if (!preview?.textContent.includes(item.querySelector('.ah-tree-title').textContent)) issues.push('session preview missing');
        item.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
        await new Promise(resolve => setTimeout(resolve, 210));
        if (preview?.isConnected) issues.push('session preview stuck');
      }
      more?.click();
      await new Promise(requestAnimationFrame);
      const menu = sidebar.querySelector('.session-menu-popover');
      if (menu) {
        await Promise.all(menu.getAnimations().map(animation => animation.finished));
        const rect = menu.getBoundingClientRect();
        const reachable = element => {
          const box = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
        };
        if (rect.top < sr.top || rect.bottom > sr.bottom || !reachable(more) || !reachable(menu.querySelector('[role=menuitem]'))) {
          issues.push('session actions clipped or obstructed');
        }
        menu.scrollTop = menu.scrollHeight;
        if (!reachable(menu.lastElementChild)) issues.push('last action unreachable');
        more.click();
        await new Promise(requestAnimationFrame);
        if (menu.isConnected) issues.push('session actions did not close');
      } else issues.push('session actions missing');
      if (item) item.click();
      else issues.push('seeded chat missing');
      return issues;
    })()`);
    if (sidebarIssues.length) failures.push(`[${spec.name}] Sidebar issues: ${sidebarIssues.join(', ')}`);
    await delay(350);

    // Verify seeded assistant message has NO 3px clay left border in glass mode & text contrast is readable
    const chatAudit = await cdp.eval(sessionId, `(() => {
      const msg = document.querySelector('.remote-message.assistant');
      if (!msg) return { error: 'Seeded conversation failed to open (.remote-message.assistant not found)' };
      const host = msg.closest('.remote-scroll-area');
      const card = document.querySelector('.remote-composer-dock .remote-composer-card');
      const edge = host?.getBoundingClientRect().bottom;
      const box = card?.getBoundingClientRect();
      if (!edge || !box || edge <= box.top || edge >= box.bottom) return { error: 'Timeline must end behind the composer, above its bottom edge' };
      const st = getComputedStyle(msg);
      const borderLeftW = parseFloat(st.borderLeftWidth || '0');
      const overflowX = document.documentElement.scrollWidth - window.innerWidth;
      const parseRgb = (s) => {
        const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/.exec(s || '');
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
      };
      const fg = parseRgb(st.color);
      const isDark = document.documentElement.dataset.theme === 'dark';
      const fgLum = fg ? (0.2126 * fg[0] + 0.7152 * fg[1] + 0.0722 * fg[2]) / 255 : -1;
      const contrastOk = fgLum < 0 ? true : (isDark ? fgLum >= 0.65 : fgLum <= 0.35);
      return { found: true, borderLeftW, overflowX, paddingLeft: parseFloat(st.paddingLeft || '0'), fgLum: Number(fgLum.toFixed(2)), contrastOk };
    })()`);
    if (chatAudit.error) {
      failures.push(`[${spec.name}] ${chatAudit.error}`);
    } else {
      if (chatAudit.borderLeftW >= 2.5) {
        failures.push(`[${spec.name}] Assistant message regressed thick left border (${chatAudit.borderLeftW}px)`);
      }
      if (chatAudit.overflowX > 1) failures.push(`[${spec.name}] Chat timeline horizontal overflow: +${chatAudit.overflowX}px`);
      if (!chatAudit.contrastOk) {
        failures.push(`[${spec.name}] Assistant message ink luminance mismatch for theme=${audit.theme} (fgLum=${chatAudit.fgLum})`);
      }
    }

    const toolDisclosure = await cdp.eval(sessionId, `(async () => {
      const row = document.querySelector('.ah-activity-unified-main');
      if (!row || !row.textContent.includes('读取文件') || row.getAttribute('aria-expanded') !== 'false') return false;
      row.click();
      await new Promise(requestAnimationFrame);
      const details = row.parentElement.querySelector('.ah-activity-unified-body');
      if (row.getAttribute('aria-expanded') !== 'true' || !details) return false;
      details.querySelector('.ah-tool-head')?.click();
      await new Promise(requestAnimationFrame);
      const output = details.querySelector('.ah-output-pre');
      if (!output || output.clientHeight === 0 || output.scrollHeight <= output.clientHeight) return false;
      const lines = output.clientHeight / parseFloat(getComputedStyle(output).lineHeight);
      if (Math.abs(lines - Math.round(lines)) > 0.05) return false;
      const body = document.querySelector('.remote-message.assistant .remote-md-content');
      const size = getComputedStyle(body).fontSize;
      document.documentElement.toggleAttribute('data-osmat-floating', true);
      const floating = getComputedStyle(body).fontSize;
      document.documentElement.removeAttribute('data-osmat-floating');
      row.click();
      await new Promise(requestAnimationFrame);
      return size === floating && row.getAttribute('aria-expanded') === 'false';
    })()`);
    if (!toolDisclosure) failures.push(`[${spec.name}] Tool disclosure, whole-line output or floating body size regressed`);

    if (spec.mobile) {
      await setViewport(304, 536);
      const blockedTools = await cdp.eval(sessionId, `(async () => {
        document.documentElement.setAttribute('data-osmat-floating', '');
        await new Promise(requestAnimationFrame);
        const blocked = [...document.querySelectorAll('.remote-composer-toolbar button')].filter(button => {
          const rect = button.getBoundingClientRect();
          return !button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
        });
        document.documentElement.removeAttribute('data-osmat-floating');
        return blocked.map(button => button.className);
      })()`);
      if (blockedTools.length) failures.push(`[${spec.name}] Floating toolbar blocked: ${blockedTools.join(', ')}`);
      await setViewport(spec.width, spec.height);
      await delay(150);
    }

    if (screenshotsDir) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      writeFileSync(join(screenshotsDir, `${spec.name}.png`), Buffer.from(shot.data, 'base64'));
    }

    const focusIssue = await checkSidechatFocus(cdp, sessionId, spec.mobile);
    if (focusIssue) failures.push(`[${spec.name}] Sidechat ${focusIssue}`);
    const effort = await cdp.eval(sessionId, `(async () => {
      const button = document.querySelector('.remote-composer-card .is-model');
      button.click();
      await new Promise(requestAnimationFrame);
      const menu = document.querySelector('[data-composer-popover="model"]');
      if (!menu) return 'missing';
      await Promise.all(menu.getAnimations().map(animation => animation.finished));
      const trigger = button.getBoundingClientRect();
      const bounds = menu.getBoundingClientRect();
      const card = button.closest('form').getBoundingClientRect();
      const ideal = innerWidth <= 700 ? card.left + (card.width - bounds.width) / 2 : trigger.left;
      const left = Math.max(12, Math.min(ideal, innerWidth - 12 - bounds.width));
      const frame = () => new Promise(requestAnimationFrame);
      const row = index => document.querySelector('.ah-model-list .composer-model-scroll button:nth-child(' + index + ')');
      const slider = () => document.querySelector('.ah-effort-strip input');
      const field = menu.querySelector('.composer-ws-search');
      if (!row(2) || !field || slider() || menu.querySelector('.ah-effort-picker')) return 'model picker mixed with effort';
      if (getComputedStyle(field).outlineStyle !== 'none') return 'outlined model search';
      if (innerWidth <= 700 && document.activeElement.matches('textarea, input[type=search]')) return 'automatic keyboard';
      if (innerWidth > 700 && !field.contains(document.activeElement)) return 'model search not focused';
      row(1).click();
      await frame();
      if (document.querySelector('.ah-picker') || document.activeElement !== button) return 'adjustable selection did not close';
      button.click();
      await frame();
      row(2).focus();
      row(2).click();
      await frame();
      if (document.querySelector('.ah-picker, .is-model-wrap .is-effort')) return 'fixed model left a stale effort';
      if (document.activeElement !== button) return 'fixed model selection lost focus';
      button.click();
      await frame();
      row(1).click();
      await frame();
      if (document.querySelector('.ah-picker')) return 'fixed to adjustable auto-opened effort';
      const effortButton = document.querySelector('.is-model-wrap .is-effort');
      if (!effortButton) return 'missing effort trigger';
      effortButton.click();
      await frame();
      if (!slider() || !slider().closest('[data-composer-popover="effort"]') || document.querySelector('.ah-model-list')) return 'effort did not open alone';
      if (effortButton.getAttribute('aria-expanded') !== 'true' || button.getAttribute('aria-expanded') !== 'false') return 'wrong expanded trigger';
      effortButton.click();
      await frame();
      if (slider()) return 'effort did not close';
      return bounds.right <= innerWidth - 11 && Math.abs(bounds.left - left) < 1.5 &&
        button.innerText.trim() ? null : { left, actual: bounds.left, width: bounds.width };
    })()`);
    if (effort) failures.push('[' + spec.name + '] Effort picker placement: ' + JSON.stringify(effort));

    if (spec.mobile) {
      const misplaced = await cdp.eval(sessionId, `(async () => {
        const root = document.documentElement.style;
        const card = document.querySelector('.remote-composer-card');
        const originalHeight = root.getPropertyValue('--vvh');
        const originalInset = root.getPropertyValue('--osmat-safe-bottom');
        const frame = () => new Promise(requestAnimationFrame);
        const settle = async () => { await frame(); await frame(); await frame(); };
        const issues = [];
        try {
          for (const [button, name] of [['is-model','model'], ['is-permission','permission'], ['is-add-plus','add'], ['ctx-ring-btn','context'], ['composer-prompt-wrap button','prompt-picker']]) {
            root.setProperty('--vvh', Math.round(innerHeight * 0.65) + 'px');
            const trigger = card.querySelector('.' + button);
            trigger.click();
            await settle();
            const menu = document.querySelector('[data-composer-popover="' + name + '"]');
            if (!menu) { issues.push(name + ' missing'); break; }
            await Promise.all(menu.getAnimations().map(animation => animation.finished));
            const gap = () => trigger.getBoundingClientRect().top - menu.getBoundingClientRect().bottom;
            if (document.activeElement.matches('input[type="search"], textarea')) issues.push(name + ' invoked input');
            const initial = gap();
            const top = card.getBoundingClientRect().top;
            window.dispatchEvent(new Event('resize'));
            visualViewport.dispatchEvent(new Event('resize'));
            await settle();
            const restored = gap();
            const moved = card.getBoundingClientRect().top > top;
            root.setProperty('--osmat-safe-bottom', '24px');
            await settle();
            const inset = gap();
            const rect = trigger.getBoundingClientRect();
            const reachable = trigger.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
            if (!moved || !reachable || [initial, restored, inset].some(value => Math.abs(value - 8) > 1.5)) {
              issues.push({ name, moved, reachable, initial, restored, inset });
            }
            trigger.click();
            await frame();
            if (menu.isConnected) issues.push(name + ' did not toggle closed');
            root.setProperty('--osmat-safe-bottom', originalInset);
            await settle();
          }
        } finally {
          root.setProperty('--vvh', originalHeight);
          root.setProperty('--osmat-safe-bottom', originalInset);
        }
        return issues;
      })()`);
      if (misplaced.length) failures.push('[' + spec.name + '] Composer menu drift: ' + JSON.stringify(misplaced));

      const wsAudit = await cdp.eval(sessionId, `(() => {
        const pill = document.querySelector('.composer-workspace-pill');
        if (!pill) return { skipped: true };
        pill.click();
        return { skipped: false };
      })()`);
      if (!wsAudit.skipped) {
        await delay(250);
        const sheetCheck = await cdp.eval(sessionId, `(() => {
          const pop = document.querySelector('.composer-ws-popover');
          const header = document.querySelector('.remote-main > header');
          if (!pop) return { opened: false };
          const pr = pop.getBoundingClientRect();
          const hr = header ? header.getBoundingClientRect() : { bottom: 0 };
          const pill = document.querySelector('.composer-workspace-pill');
          const trigger = pill.getBoundingClientRect();
          return {
            opened: true,
            reachable: pill.contains(document.elementFromPoint(trigger.left + trigger.width / 2, trigger.top + trigger.height / 2)),
            isMobileSheet: pop.classList.contains('is-mobile-sheet'),
            top: Math.round(pr.top),
            bottom: Math.round(pr.bottom),
            headerBottom: Math.round(hr.bottom),
            vh: window.innerHeight,
          };
        })()`);
        if (!sheetCheck.opened) failures.push(`[${spec.name}] Mobile workspace popover did not open`);
        else {
          if (!sheetCheck.reachable) failures.push(`[${spec.name}] Mobile workspace popover covers its trigger`);
          if (!sheetCheck.isMobileSheet) failures.push(`[${spec.name}] Mobile workspace popover missing .is-mobile-sheet`);
          if (sheetCheck.top < sheetCheck.headerBottom - 2) failures.push(`[${spec.name}] Mobile workspace sheet covers header (top=${sheetCheck.top} < headerBottom=${sheetCheck.headerBottom})`);
          if (sheetCheck.bottom > sheetCheck.vh + 2) failures.push(`[${spec.name}] Mobile workspace sheet overflows viewport bottom (${sheetCheck.bottom} > ${sheetCheck.vh})`);
        }
        if (screenshotsDir && spec.theme === 'light') {
          const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
          writeFileSync(join(screenshotsDir, `${spec.name}-ws-sheet.png`), Buffer.from(shot.data, 'base64'));
        }
        const closed = await cdp.eval(sessionId, `(async () => {
          document.querySelector('.composer-workspace-pill').click();
          await new Promise(requestAnimationFrame);
          return !document.querySelector('.composer-ws-popover');
        })()`);
        if (!closed) failures.push(`[${spec.name}] Workspace picker did not toggle closed`);
      }
    }

    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
    const helpOpened = await cdp.eval(sessionId, `(async () => {
      document.querySelector('.sidebar-settings-btn')?.click();
      for (let attempt = 0; attempt < 30; attempt++) {
        const local = document.querySelector('.ht-row-stretch-btn[aria-label="本机 Osmat 会话统计"]');
        if (local) {
          const tips = [...local.closest('.ht-section-card').querySelectorAll('.ht-detail-help-trigger')];
          const [tip] = tips;
          const positions = tips.map(button => button.getBoundingClientRect().left);
          if (tips.length < 2 || Math.max(...positions) - Math.min(...positions) > 1) return false;
          tip.click();
          await new Promise(resolve => setTimeout(resolve, 60));
          return tip.getAttribute('aria-expanded') === 'true'
            && document.getElementById(tip.getAttribute('popovertarget'))?.matches(':popover-open');
        }
        [...document.querySelectorAll('.settings-md-nav-item, .settings-md-detail button.ht-row-interactive')]
          .find(button => button.textContent.includes('用量统计'))?.click();
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      return false;
    })()`);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 }, sessionId);
    await delay(80);
    const helpClosed = await cdp.eval(sessionId, `Boolean(document.querySelector('#osmat-settings-title'))
      && !document.querySelector('.ht-detail-help-popover:popover-open, .ht-detail-help-trigger[aria-expanded="true"]')`);
    if (!helpOpened || !helpClosed) failures.push(`[${spec.name}] Usage help alignment or disclosure failed`);
    const usageNavigation = await cdp.eval(sessionId, `(async () => {
      const local = '.ht-row-stretch-btn[aria-label="本机 Osmat 会话统计"]';
      document.querySelector(local)?.click();
      await new Promise(requestAnimationFrame);
      const title = document.querySelector('#osmat-settings-title')?.textContent;
      document.querySelector('[aria-label="返回用量统计"]')?.click();
      await new Promise(requestAnimationFrame);
      return title === '本机 Osmat 会话统计' && Boolean(document.querySelector(local));
    })()`);
    if (!usageNavigation) failures.push(`[${spec.name}] Usage detail header or return navigation failed`);

    const contextSettings = await cdp.eval(sessionId, `(async () => {
      if (${spec.mobile}) document.querySelector('[aria-label="返回上一级"]')?.click();
      await new Promise(requestAnimationFrame);
      const nav = [...document.querySelectorAll('.settings-md-nav-item, .settings-md-detail button.ht-row-interactive')];
      nav.find(button => button.textContent.includes('对话与交互'))?.click();
      await new Promise(requestAnimationFrame);
      for (const [label, value] of [['自动压缩时机', '模型决定'], ['保留最近对话', '4 轮']]) {
        const group = document.querySelector('[role="radiogroup"][aria-label="' + label + '"]');
        const button = [...(group?.querySelectorAll('button') ?? [])].find(el => el.textContent === value);
        if (!button) return label + ' missing';
        button.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        await new Promise(requestAnimationFrame);
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (!button.contains(hit) || rect.left < 0 || rect.right > innerWidth) return label + ' clipped';
        button.click();
        await new Promise(requestAnimationFrame);
        if (button.getAttribute('aria-checked') !== 'true') return label + ' did not change';
      }
      await new Promise(resolve => setTimeout(resolve, 200));
      const policy = JSON.parse(localStorage.getItem('osmat.v24.ui-prefs') || '{}').chat?.contextPolicy;
      return policy?.thresholdPct === 0 && policy.keepRecentTurns === 4 ? '' : 'settings not saved';
    })()`);
    if (contextSettings) failures.push(`[${spec.name}] Context settings: ${contextSettings}`);

    // Inspect uncaught runtime exceptions from this scenario
    for (const evt of cdp.events.slice(prevEventLen)) {
      if (evt.method === 'Runtime.exceptionThrown') {
        const txt = evt.params?.exceptionDetails?.exception?.description || evt.params?.exceptionDetails?.text || 'Unknown exception';
        pageErrors.push(txt);
      }
    }
    if (pageErrors.length > 0) {
      failures.push(`[${spec.name}] Uncaught page exceptions: ${pageErrors.join(' | ')}`);
    }

    console.log(
      `[OK] ${spec.name} (${spec.width}x${spec.height}, theme=${audit.theme}, glass=${audit.glassActive}, overflowX=${audit.overflowX}px, chat=${chatAudit.found ? `padL=${chatAudit.paddingLeft}px,borderL=${chatAudit.borderLeftW}px` : 'welcome'})`,
    );
  } finally {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

async function main() {
  const staticDir = join(ROOT, 'apps/web/dist');
  const serverEntry = join(ROOT, 'apps/server/dist/index.js');
  if (!existsSync(join(staticDir, 'index.html')) || !existsSync(serverEntry)) {
    console.error('[FAIL] Built apps/web/dist or apps/server/dist missing. Run `npm run build` first.');
    process.exit(1);
  }
  const browserBin = findBrowserBin();
  if (!browserBin) {
    console.error('[FAIL] No local Chrome/Edge binary found for viewport smoke test.');
    process.exit(1);
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'osmat-smoke-srv-'));
  const dataDir = join(tempRoot, 'data');
  const workspaceDir = join(tempRoot, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const { createOsmatServer } = await import(pathToFileURL(serverEntry).href);
  const server = createOsmatServer({
    port: 0,
    staticDir,
    dataDir,
    workspaceDir,
    autoStartRunner: false,
    skipAdbProbe: true,
    fetchImpl: async request => String(request).endsWith('/models')
      ? Response.json({ data: [{ id: 'adjustable', supportedEfforts: ['low', 'high'] }, { id: 'fixed', supportedEfforts: [] }] })
      : new Response(null, { status: 404 }),
  });

  server.productStore.updateSettings({ upstreamBaseUrl: 'https://viewport.invalid/v1', defaultModelId: 'adjustable' });
  const { url } = await server.start(0, '127.0.0.1');
  const seeded = server.productStore.createSession({ title: '真视口冒烟会话' });
  const now = new Date().toISOString();
  server.productStore.appendSessionEntriesFast(seeded.sessionId, [
    { id: 'e_user_1', kind: 'user', timestamp: now, content: '帮我核对下界面排版和工具折叠效果' },
    { id: 'e_tool_1', kind: 'tool_result', timestamp: now, toolName: 'read_file', toolStatus: 'completed', content: '工具结果行\n'.repeat(32) },
    {
      id: 'e_asst_1',
      kind: 'assistant',
      timestamp: now,
      thinking: '先核查毛玻璃背景下的字体对比度和紧凑工具卡片边框。',
      content: '已完成检查：\n\n- 极简对话视图无冗余左竖线\n- 合并后的工具步骤与思考块保持紧凑折叠\n\n| 视口 | 结果 |\n| --- | --- |\n| 1440×900 | 通过 |\n| 390×844 | 通过 |',
    },
  ]);

  const profile = prepareSafeProfileDir(browserBin, 'osmat-smoke-chrome-');
  let child = null;
  let cdp = null;
  const failures = [];

  try {
    const launched = await launchChromeCdp(browserBin, profile.dir);
    child = launched.child;
    cdp = launched.cdp;

    const scenarios = [
      { name: 'desktop-light', width: 1440, height: 900, mobile: false, theme: 'light' },
      { name: 'desktop-dark', width: 1440, height: 900, mobile: false, theme: 'dark' },
      { name: 'mobile-light', width: 390, height: 844, mobile: true, theme: 'light' },
      { name: 'mobile-dark', width: 390, height: 844, mobile: true, theme: 'dark' },
    ];
    for (const spec of scenarios) {
      await runScenario(cdp, url, spec, failures);
    }
    await runLandscapeDrawerSmoke(cdp, url, failures, server.productStore);
  } finally {
    if (cdp) cdp.close();
    await stopChildProcess(child);
    await server.shutdown().catch(() => {});
    if (profile.temporary) rmSync(profile.dir, { recursive: true, force: true });
    rmSync(tempRoot, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`[FAIL] Viewport smoke detected ${failures.length} issue(s):`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log('[OK] Real-browser viewport smoke passed across all 4 desktop/mobile light/dark scenarios.');
}

main().catch((err) => {
  console.error('[FAIL] smoke-viewport crashed:', err);
  process.exit(1);
});

/**
 * Real-Browser Mobile & 125% Zoom Cmd+K Dialog Viewport Regression Smoke (`scripts/smoke-cmdk-viewport.mjs`).
 * Invoked by `scripts/smoke-viewport.mjs` to verify:
 *   1. Mobile and 125% CSS zoom viewports (`390x844@1.25` light/dark, `312x675@1.0`,
 *      `667x375@1.0`, `667x375@1.25`) keep `dialog.v2-dialog.cmdk-dialog` strictly inside
 *      the viewport (`rect.top >= 0`, `rect.bottom <= window.innerHeight`) with zero horizontal
 *      overflow (`scrollWidth <= innerWidth + 1`) and preserved `.cmdk-list` vertical scroll.
 *   2. Desktop `1440x900@1.0` keeps its top-centered `9dvh` layout without bottom overflow.
 *
 * Author: Tanner
 */
import { dismissDiscoveryDialog } from './smoke-cdp-harness.mjs';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const CASES = [
  { name: 'cmdk-390x844-z125-light', width: 390, height: 844, zoom: 1.25, mobile: true, theme: 'light' },
  { name: 'cmdk-390x844-z125-dark', width: 390, height: 844, zoom: 1.25, mobile: true, theme: 'dark' },
  { name: 'cmdk-312x675-z100-light', width: 312, height: 675, zoom: 1, mobile: true, theme: 'light' },
  { name: 'cmdk-667x375-z100-light', width: 667, height: 375, zoom: 1, mobile: true, theme: 'light' },
  { name: 'cmdk-667x375-z125-light', width: 667, height: 375, zoom: 1.25, mobile: true, theme: 'light' },
  { name: 'cmdk-1440x900-z100-desktop', width: 1440, height: 900, zoom: 1, mobile: false, theme: 'light' },
];

export async function runCmdkViewportSmoke(cdp, baseUrl, failures) {
  for (const spec of CASES) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    try {
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: spec.width,
        height: spec.height,
        deviceScaleFactor: spec.mobile ? 2 : 1,
        mobile: spec.mobile,
      }, sessionId);
      if (spec.mobile) {
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId);
      }
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `localStorage.setItem('osmat-theme', ${JSON.stringify(spec.theme)});`,
      }, sessionId);
      await cdp.send('Page.navigate', { url: baseUrl }, sessionId);

      let mounted = false;
      for (let i = 0; i < 40; i += 1) {
        mounted = await cdp.eval(sessionId, `Boolean(document.querySelector('.remote-main > header'))`);
        if (mounted) break;
        await delay(150);
      }
      if (!mounted) {
        failures.push(`[${spec.name}] App failed to mount header within 6s`);
        continue;
      }
      await dismissDiscoveryDialog(cdp, sessionId);

      if (spec.zoom !== 1) {
        await cdp.eval(sessionId, `document.documentElement.style.zoom = ${JSON.stringify(String(spec.zoom))};`);
        for (let i = 0; i < 20; i += 1) {
          const synced = await cdp.eval(
            sessionId,
            `getComputedStyle(document.documentElement).getPropertyValue('--osmat-css-zoom').trim() === ${JSON.stringify(String(spec.zoom))}`,
          );
          if (synced) break;
          await delay(50);
        }
      }

      // Open Cmd+K via Ctrl+K shortcut (modifiers: 2 = Ctrl)
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', modifiers: 2, windowsVirtualKeyCode: 75 }, sessionId);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', modifiers: 2, windowsVirtualKeyCode: 75 }, sessionId);

      let opened = false;
      for (let i = 0; i < 30; i += 1) {
        opened = await cdp.eval(sessionId, `Boolean(document.querySelector('dialog.v2-dialog.cmdk-dialog[open]'))`);
        if (opened) break;
        await delay(100);
      }
      if (!opened) {
        failures.push(`[${spec.name}] Cmd+K dialog did not open on Ctrl+K`);
        continue;
      }

      const audit = await cdp.eval(sessionId, `(async () => {
        const dialog = document.querySelector('dialog.v2-dialog.cmdk-dialog[open]');
        if (!dialog) return { found: false };
        await Promise.all(dialog.getAnimations().map((anim) => anim.finished.catch(() => {})));
        await new Promise(requestAnimationFrame);
        const rect = dialog.getBoundingClientRect();
        const list = dialog.querySelector('.cmdk-list');
        return {
          found: true,
          top: Number(rect.top.toFixed(2)),
          bottom: Number(rect.bottom.toFixed(2)),
          height: Number(rect.height.toFixed(2)),
          innerHeight: window.innerHeight,
          overflowY: Number((rect.bottom - window.innerHeight).toFixed(2)),
          overflowX: Number((document.documentElement.scrollWidth - window.innerWidth).toFixed(2)),
          listOverflowY: list ? getComputedStyle(list).overflowY : 'missing',
        };
      })()`);

      if (!audit.found || audit.height <= 0) {
        failures.push(`[${spec.name}] Cmd+K dialog missing or collapsed: ${JSON.stringify(audit)}`);
        continue;
      }
      if (audit.top < 0) {
        failures.push(`[${spec.name}] Cmd+K dialog clipped above top edge (top=${audit.top}px)`);
      }
      if (audit.bottom > audit.innerHeight) {
        failures.push(`[${spec.name}] Cmd+K dialog overflows viewport bottom by +${audit.overflowY}px (bottom=${audit.bottom}, innerHeight=${audit.innerHeight})`);
      }
      if (audit.overflowX > 1) {
        failures.push(`[${spec.name}] Cmd+K dialog triggered horizontal overflow: +${audit.overflowX}px`);
      }
      if (audit.listOverflowY !== 'auto') {
        failures.push(`[${spec.name}] Expected .cmdk-list overflow-y=auto, got ${audit.listOverflowY}`);
      }
      if (!spec.mobile) {
        const expectedTop = spec.height * 0.09;
        if (Math.abs(audit.top - expectedTop) > 4) {
          failures.push(`[${spec.name}] Desktop Cmd+K top offset drifted from 9dvh (~${expectedTop}px): got ${audit.top}px`);
        }
      }

      console.log(
        `[OK] ${spec.name} (${spec.width}x${spec.height}@${spec.zoom}, top=${audit.top}px, bottom=${audit.bottom}/${audit.innerHeight}px, overflowY=${audit.overflowY}px, overflowX=${audit.overflowX}px)`,
      );
    } finally {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }
  }
}

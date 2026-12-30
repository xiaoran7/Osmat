/**
 * Real-Browser Mobile Landscape Drawer Scroll Regression Smoke (`scripts/smoke-landscape-drawer.mjs`).
 * Invoked by `scripts/smoke-viewport.mjs` to verify:
 *   1. `667x375` landscape drawer keeps `.remote-session-tree` scrollable (`>= 120px`),
 *      avoids competing outer drawer scroll, and leaves `.remote-sidebar-footer` unclipped.
 *   2. `640x170` ultra-short landscape drawer with a filled `.remote-attention-queue` preserves
 *      outer `.remote-sidebar.is-drawer` `overflow-y: auto` fallback so wheel scroll reaches footer.
 *
 * Author: Tanner
 */
import { dismissDiscoveryDialog } from './smoke-cdp-harness.mjs';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runLandscapeDrawerSmoke(cdp, baseUrl, failures, productStore) {
  for (let index = 1; index <= 15; index += 1) {
    productStore.createSession({ title: `横屏滚动会话 #${index}` });
  }
  const cases = [
    { name: 'mobile-landscape-drawer', width: 667, height: 375, withQueue: false },
    { name: 'mobile-landscape-ultra-short', width: 640, height: 170, withQueue: true },
  ];
  for (const spec of cases) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    try {
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: spec.width,
        height: spec.height,
        deviceScaleFactor: 2,
        mobile: true,
      }, sessionId);
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId);
      await cdp.send('Page.navigate', { url: baseUrl }, sessionId);
      for (let i = 0; i < 40; i += 1) {
        if (await cdp.eval(sessionId, `Boolean(document.querySelector('.mobile-menu-btn'))`)) break;
        await delay(150);
      }
      await dismissDiscoveryDialog(cdp, sessionId);
      await delay(150);
      await cdp.eval(sessionId, `document.querySelector('.mobile-menu-btn')?.click()`);
      await delay(300);

      if (spec.withQueue) {
        await cdp.eval(sessionId, `(() => {
          const aside = document.querySelector('.remote-sidebar.is-drawer');
          const panel = aside?.querySelector('.ah-sb-panel');
          if (!aside || !panel) return;
          const sec = document.createElement('section');
          sec.className = 'remote-attention-queue';
          for (let i = 0; i < 3; i += 1) {
            const item = document.createElement('div');
            item.className = 'remote-attention-item';
            item.textContent = 'Pending approval #' + (i + 1) + ' — execute command in workspace';
            sec.appendChild(item);
          }
          aside.insertBefore(sec, panel);
        })()`);
        await delay(100);
      }

      const before = await cdp.eval(sessionId, `(() => {
        const drawer = document.querySelector('.remote-sidebar.is-drawer');
        const tree = document.querySelector('.remote-session-tree');
        const footer = document.querySelector('.remote-sidebar-footer');
        if (!drawer || !tree || !footer) return { found: false };
        const dRect = drawer.getBoundingClientRect();
        const fRect = footer.getBoundingClientRect();
        return {
          found: true,
          vh: window.innerHeight,
          drawerOverflowY: getComputedStyle(drawer).overflowY,
          drawerClientH: Math.round(drawer.clientHeight),
          drawerScrollH: Math.round(drawer.scrollHeight),
          drawerCenterX: Math.round(dRect.left + dRect.width / 2),
          drawerCenterY: Math.round(dRect.top + dRect.height / 2),
          treeOverflowY: getComputedStyle(tree).overflowY,
          treeClientH: Math.round(tree.clientHeight),
          treeScrollH: Math.round(tree.scrollHeight),
          footerBottom: Math.round(fRect.bottom),
        };
      })()`);

      if (!before.found) {
        failures.push(`[${spec.name}] Landscape drawer elements not found`);
        continue;
      }
      if (before.drawerOverflowY !== 'auto') {
        failures.push(`[${spec.name}] Expected outer drawer overflow-y=auto, got ${before.drawerOverflowY}`);
      }
      if (!spec.withQueue) {
        if (before.drawerScrollH > before.drawerClientH + 1) {
          failures.push(`[${spec.name}] Unexpected outer drawer overflow at ${spec.width}x${spec.height} (scrollH=${before.drawerScrollH} > clientH=${before.drawerClientH})`);
        }
        if (before.treeOverflowY !== 'auto' || before.treeClientH < 120 || before.treeScrollH <= before.treeClientH) {
          failures.push(`[${spec.name}] Session tree not scrollable with adequate height (overflowY=${before.treeOverflowY}, clientH=${before.treeClientH}, scrollH=${before.treeScrollH})`);
        }
        const treeMoved = await cdp.eval(sessionId, `(() => {
          const tree = document.querySelector('.remote-session-tree');
          tree.scrollTop = 240;
          return Math.round(tree.scrollTop);
        })()`);
        if (treeMoved <= 0) failures.push(`[${spec.name}] Session tree failed to scroll (scrollTop=${treeMoved})`);
        if (before.footerBottom > before.vh + 1) {
          failures.push(`[${spec.name}] Drawer footer clipped at ${spec.width}x${spec.height} (bottom=${before.footerBottom} > vh=${before.vh})`);
        }
      } else {
        if (before.drawerScrollH <= before.drawerClientH) {
          failures.push(`[${spec.name}] Expected fixed chrome to overflow ${spec.height}px viewport (scrollH=${before.drawerScrollH}, clientH=${before.drawerClientH})`);
        }
        for (let step = 0; step < 2; step += 1) {
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: before.drawerCenterX,
            y: before.drawerCenterY,
            deltaX: 0,
            deltaY: 240,
          }, sessionId);
          await delay(140);
        }
        const after = await cdp.eval(sessionId, `(() => {
          const drawer = document.querySelector('.remote-sidebar.is-drawer');
          const footer = document.querySelector('.remote-sidebar-footer');
          const fRect = footer.getBoundingClientRect();
          return {
            drawerScrollTop: Math.round(drawer.scrollTop),
            footerTop: Math.round(fRect.top),
            footerBottom: Math.round(fRect.bottom),
            vh: window.innerHeight,
          };
        })()`);
        if (after.drawerScrollTop <= 0 || after.footerTop < -1 || after.footerBottom > after.vh + 1) {
          failures.push(`[${spec.name}] Ultra-short drawer footer unreachable after wheel scroll: ${JSON.stringify(after)}`);
        }
      }
      console.log(
        `[OK] ${spec.name} (${spec.width}x${spec.height}, drawerOverflowY=${before.drawerOverflowY}, drawer=${before.drawerClientH}/${before.drawerScrollH}px, tree=${before.treeClientH}/${before.treeScrollH}px)`,
      );
    } finally {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }
  }
}

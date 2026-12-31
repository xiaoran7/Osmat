/**
 * Shared real-browser focus & dialog semantics smoke checks for `#osmat-context-sidebar`
 * (`scripts/smoke-sidebar-focus.mjs`), imported by `scripts/smoke-viewport.mjs`.
 * Author: Tanner
 */

async function dispatchKey(cdp, sessionId, key, windowsVirtualKeyCode) {
  for (const type of ['keyDown', 'keyUp']) {
    const text = type === 'keyDown' && key === 'Enter' ? '\r' : '';
    await cdp.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode, text }, sessionId);
  }
}

function waitForExpr(cdp, sessionId, expression) {
  return cdp.eval(sessionId, `(async () => {
    const until = performance.now() + 3000;
    while (performance.now() < until) {
      if (${expression}) return true;
      await new Promise(requestAnimationFrame);
    }
    return false;
  })()`);
}

async function checkPanelSemantics(cdp, sessionId, mobile) {
  return cdp.eval(sessionId, `(() => {
    const panel = document.getElementById('osmat-context-sidebar');
    if (!panel) return 'missing #osmat-context-sidebar';
    if (panel.getAttribute('aria-labelledby') !== 'context-tool-title') return 'missing aria-labelledby="context-tool-title"';
    if (${Boolean(mobile)}) {
      if (panel.tagName !== 'DIV') return 'expected <div> dialog in overlay mode, got ' + panel.tagName;
      if (panel.getAttribute('role') !== 'dialog') return 'missing role="dialog" in overlay mode';
      if (panel.getAttribute('aria-modal') !== 'true') return 'missing aria-modal="true" in overlay mode';
      return null;
    }
    if (panel.tagName !== 'ASIDE') return 'expected <aside> in docked desktop mode, got ' + panel.tagName;
    if (panel.hasAttribute('role') || panel.hasAttribute('aria-modal')) return 'unexpected dialog ARIA on docked <aside>';
    return null;
  })()`);
}

export async function checkSidechatFocus(cdp, sessionId, mobile) {
  const trigger = mobile ? '.session-actions > button' : '.header-action-pill[aria-controls="osmat-context-sidebar"]';
  for (const action of mobile ? ['escape', 'back'] : ['escape', 'back', 'outside']) {
    await cdp.eval(sessionId, `document.querySelector('${trigger}').focus()`);
    await dispatchKey(cdp, sessionId, 'Enter', 13);
    if (mobile) {
      const menuItem = `Array.from(document.querySelectorAll('.session-actions-menu button')).find(button => /侧聊|Sidechat/.test(button.textContent))`;
      if (!await waitForExpr(cdp, sessionId, menuItem)) return 'missing sidechat menu item';
      await cdp.eval(sessionId, `${menuItem}.focus()`);
      await dispatchKey(cdp, sessionId, 'Enter', 13);
    }
    const focusTarget = mobile
      ? `document.activeElement?.id === 'osmat-context-sidebar'`
      : `document.activeElement?.matches('#osmat-context-sidebar textarea')`;
    if (!await waitForExpr(cdp, sessionId, focusTarget)) {
      return `${action}: focus did not enter drawer from ${await cdp.eval(sessionId, 'document.activeElement.outerHTML.slice(0, 120)')}`;
    }
    const semanticsIssue = await checkPanelSemantics(cdp, sessionId, mobile);
    if (semanticsIssue) return `${action}: ${semanticsIssue}`;
    const target = action === 'outside' ? '.remote-composer-card .is-model' : trigger;
    if (action === 'outside') await cdp.eval(sessionId, `document.querySelector('${target}').focus()`);
    if (action === 'back') await cdp.eval(sessionId, `document.querySelector('.ctx-sidebar-header button').focus()`);
    if (action === 'back') await dispatchKey(cdp, sessionId, 'Enter', 13);
    else await dispatchKey(cdp, sessionId, 'Escape', 27);
    if (!await waitForExpr(cdp, sessionId, `!document.getElementById('osmat-context-sidebar') && document.activeElement === document.querySelector('${target}')`)) {
      return `${action}: focus lost to ${await cdp.eval(sessionId, 'document.activeElement.outerHTML.slice(0, 85)')}`;
    }
  }
  return null;
}

export async function checkContextOverlayFocus(cdp, sessionId, mobile) {
  const trigger = '.session-actions > button';
  const menuItem = `Array.from(document.querySelectorAll('.session-actions-menu button')).find(button => /变更|Review/.test(button.textContent))`;
  const actions = mobile ? ['escape', 'back'] : ['back'];
  for (const action of actions) {
    await cdp.eval(sessionId, `document.querySelector('${trigger}').focus()`);
    await dispatchKey(cdp, sessionId, 'Enter', 13);
    if (!await waitForExpr(cdp, sessionId, menuItem)) return 'missing review menu item';
    await cdp.eval(sessionId, `${menuItem}.focus()`);
    await dispatchKey(cdp, sessionId, 'Enter', 13);
    if (!await waitForExpr(cdp, sessionId, `Boolean(document.getElementById('osmat-context-sidebar'))`)) {
      return `${action}: review sidebar did not open`;
    }
    if (mobile && !await waitForExpr(cdp, sessionId, `document.activeElement?.id === 'osmat-context-sidebar'`)) {
      return `${action}: focus did not enter review overlay from ${await cdp.eval(sessionId, 'document.activeElement.outerHTML.slice(0, 120)')}`;
    }
    const semanticsIssue = await checkPanelSemantics(cdp, sessionId, mobile);
    if (semanticsIssue) return `${action}: ${semanticsIssue}`;
    if (action === 'back') {
      await cdp.eval(sessionId, `document.querySelector('.ctx-sidebar-header button').focus()`);
      await dispatchKey(cdp, sessionId, 'Enter', 13);
    } else {
      await dispatchKey(cdp, sessionId, 'Escape', 27);
    }
    if (!await waitForExpr(cdp, sessionId, `!document.getElementById('osmat-context-sidebar')`)) {
      return `${action}: review sidebar did not close`;
    }
    if (mobile && !await waitForExpr(cdp, sessionId, `document.activeElement === document.querySelector('${trigger}')`)) {
      return `${action}: review overlay did not restore focus to trigger, got ${await cdp.eval(sessionId, 'document.activeElement.outerHTML.slice(0, 85)')}`;
    }
  }
  return null;
}

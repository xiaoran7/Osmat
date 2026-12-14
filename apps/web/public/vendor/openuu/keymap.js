// Web KeyboardEvent.code -> macOS CGKeyCode mapping + cross-OS modifier bitmask
// Modifier bitmask matches proto/openuu.proto: 1=Shift, 2=Ctrl, 4=Opt/Alt, 8=Cmd/Meta

export const CODE_TO_MAC_KEYCODE = {
  KeyA: 0,
  KeyS: 1,
  KeyD: 2,
  KeyF: 3,
  KeyH: 4,
  KeyG: 5,
  KeyZ: 6,
  KeyX: 7,
  KeyC: 8,
  KeyV: 9,
  IntlBackslash: 10,
  KeyB: 11,
  KeyQ: 12,
  KeyW: 13,
  KeyE: 14,
  KeyR: 15,
  KeyY: 16,
  KeyT: 17,
  Digit1: 18,
  Digit2: 19,
  Digit3: 20,
  Digit4: 21,
  Digit6: 22,
  Digit5: 23,
  Equal: 24,
  Digit9: 25,
  Digit7: 26,
  Minus: 27,
  Digit8: 28,
  Digit0: 29,
  BracketRight: 30,
  KeyO: 31,
  KeyU: 32,
  BracketLeft: 33,
  KeyI: 34,
  KeyP: 35,
  Enter: 36,
  KeyL: 37,
  KeyJ: 38,
  Quote: 39,
  KeyK: 40,
  Semicolon: 41,
  Backslash: 42,
  Comma: 43,
  Slash: 44,
  KeyN: 45,
  KeyM: 46,
  Period: 47,
  Tab: 48,
  Space: 49,
  Backquote: 50,
  Backspace: 51,
  Escape: 53,
  MetaRight: 54,
  MetaLeft: 55,
  ShiftLeft: 56,
  CapsLock: 57,
  AltLeft: 58,
  ControlLeft: 59,
  ShiftRight: 60,
  AltRight: 61,
  ControlRight: 62,
  F17: 64,
  NumpadDecimal: 65,
  NumpadMultiply: 67,
  NumpadAdd: 69,
  NumLock: 71,
  NumpadDivide: 75,
  NumpadEnter: 76,
  NumpadSubtract: 78,
  F18: 79,
  F19: 80,
  NumpadEqual: 81,
  Numpad0: 82,
  Numpad1: 83,
  Numpad2: 84,
  Numpad3: 85,
  Numpad4: 86,
  Numpad5: 87,
  Numpad6: 88,
  Numpad7: 89,
  F20: 90,
  Numpad8: 91,
  Numpad9: 92,
  F5: 96,
  F6: 97,
  F7: 98,
  F3: 99,
  F8: 100,
  F9: 101,
  F11: 103,
  F13: 105,
  F16: 106,
  F14: 107,
  F10: 109,
  F12: 111,
  F15: 113,
  Insert: 114,
  Home: 115,
  PageUp: 116,
  Delete: 117,
  F4: 118,
  End: 119,
  F2: 120,
  PageDown: 121,
  F1: 122,
  ArrowLeft: 123,
  ArrowRight: 124,
  ArrowDown: 125,
  ArrowUp: 126,
};

export const LOCAL_IS_MAC = /Mac|iPhone|iPad|iPod/i.test(
  navigator.userAgentData?.platform || navigator.platform || navigator.userAgent
);

const CROSS_OS_COMMON_SHORTCUTS = new Set([
  "KeyA",
  "KeyC",
  "KeyV",
  "KeyX",
  "KeyZ",
  "KeyY",
  "KeyS",
  "KeyF",
  "KeyP",
  "KeyR",
  "KeyW",
  "KeyT",
  "KeyN",
  "KeyL",
]);

/**
 * Computes OpenUU modifier bitmask (1=Shift, 2=Ctrl, 4=Alt/Opt, 8=Cmd/Meta),
 * automatically translating Ctrl <-> Cmd when local OS and remote Host OS differ.
 */
export function buildModifierMask(ev, remoteOs = "macos", smartSwap = true) {
  let shift = ev.shiftKey;
  let ctrl = ev.ctrlKey;
  let alt = ev.altKey;
  let meta = ev.metaKey;

  const remoteIsMac = String(remoteOs || "macos").toLowerCase().includes("mac");
  if (smartSwap && LOCAL_IS_MAC !== remoteIsMac) {
    const code = ev.code || "";
    if (!LOCAL_IS_MAC && remoteIsMac && ctrl && !meta && CROSS_OS_COMMON_SHORTCUTS.has(code)) {
      ctrl = false;
      meta = true;
    } else if (LOCAL_IS_MAC && !remoteIsMac && meta && !ctrl && CROSS_OS_COMMON_SHORTCUTS.has(code)) {
      meta = false;
      ctrl = true;
    }
  }

  let mask = 0;
  if (shift) mask |= 1;
  if (ctrl) mask |= 2;
  if (alt) mask |= 4;
  if (meta) mask |= 8;
  return mask;
}

export function mapKeyCode(ev) {
  if (ev.code && ev.code in CODE_TO_MAC_KEYCODE) {
    return CODE_TO_MAC_KEYCODE[ev.code];
  }
  return null;
}

/**
 * Returns true if the event is a plain printable character that should be left to
 * IME/text commit or key event cleanly without accidental double-input.
 */
export function isModifierOnlyCode(code) {
  return (
    code === "ShiftLeft" ||
    code === "ShiftRight" ||
    code === "ControlLeft" ||
    code === "ControlRight" ||
    code === "AltLeft" ||
    code === "AltRight" ||
    code === "MetaLeft" ||
    code === "MetaRight" ||
    code === "CapsLock"
  );
}

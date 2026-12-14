try {
  var qTheme = new URLSearchParams(window.location.search).get("theme");
  if (qTheme === "dark" || qTheme === "system" || qTheme === "light") {
    localStorage.setItem("osmat-theme", qTheme);
  }
  var rawTheme =
    qTheme === "dark" || qTheme === "system" || qTheme === "light"
      ? qTheme
      : localStorage.getItem("osmat-theme");
  var mode =
    rawTheme === "dark" || rawTheme === "system" || rawTheme === "light"
      ? rawTheme
      : "light";
  var resolved =
    mode === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : mode;
  var root = document.documentElement;
  root.dataset.theme = resolved;
  var meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) {
    meta.setAttribute("content", mode === "system" ? "light dark" : resolved);
  }

  // Pre-paint backdrop, glass & font-scale boot so first frame never flashes
  var bgMode = "default";
  var surfaceStyle = "acrylic";
  var fontScaleMap = { small: "0.8750", default: "1.0000", large: "1.1250", largest: "1.2500" };
  var fontScale = "1.0000";
  try {
    var rawPrefs = localStorage.getItem("osmat.v24.ui-prefs");
    if (rawPrefs) {
      var parsed = JSON.parse(rawPrefs);
      if (parsed && parsed.textSize && fontScaleMap[parsed.textSize]) {
        fontScale = fontScaleMap[parsed.textSize];
      }
      var bg = parsed && parsed.background ? parsed.background : {};
      var ver = typeof bg.glassSchemaVer === "number" ? bg.glassSchemaVer : 0;
      var hasMedia = bg.mode === "media" && (Boolean(bg.hasStoredBlob) || Boolean(bg.mediaExternalUrl));
      var isDiy = bg.mode === "diy";
      if (ver >= 5 || hasMedia || isDiy) {
        if (bg.mode === "default" || bg.mode === "none" || bg.mode === "preset" || bg.mode === "diy" || bg.mode === "media") {
          bgMode = bg.mode;
        }
        if (parsed.surfaceStyle === "solid" || parsed.surfaceStyle === "acrylic" || parsed.surfaceStyle === "liquid") {
          surfaceStyle = parsed.surfaceStyle;
        }
      } else if (parsed.surfaceStyle === "liquid") {
        surfaceStyle = "liquid";
      }
    }
  } catch {}
  root.style.setProperty("--osmat-font-scale", fontScale);
  root.dataset.surface = surfaceStyle;
  root.dataset.glassActive = surfaceStyle !== "solid" ? "true" : "false";
  root.dataset.hasBackdrop = bgMode !== "none" ? "true" : "false";
  root.dataset.backdropKind = bgMode;

  if (window.OsmatAndroidBridge) {
    var darkTop = bgMode === "default";
    if (typeof window.OsmatAndroidBridge.setSystemBarAppearance === "function") {
      window.OsmatAndroidBridge.setSystemBarAppearance(resolved === "dark", darkTop);
    } else if (typeof window.OsmatAndroidBridge.setSystemBarTheme === "function") {
      window.OsmatAndroidBridge.setSystemBarTheme(resolved === "dark");
    }
    if (typeof window.OsmatAndroidBridge.getSafeAreaInsetsJson === "function") {
      var rawInsets = window.OsmatAndroidBridge.getSafeAreaInsetsJson();
      if (rawInsets) {
        var ins = JSON.parse(rawInsets);
        var rootStyle = root.style;
        if (typeof ins.top === "number") rootStyle.setProperty("--osmat-safe-top", ins.top + "px");
        if (typeof ins.bottom === "number") rootStyle.setProperty("--osmat-safe-bottom", ins.bottom + "px");
        if (typeof ins.left === "number") rootStyle.setProperty("--osmat-safe-left", ins.left + "px");
        if (typeof ins.right === "number") rootStyle.setProperty("--osmat-safe-right", ins.right + "px");
      }
    }
  }
} catch {}

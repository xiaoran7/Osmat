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

  // Pre-paint language, backdrop, glass & font-scale boot so first frame never flashes
  var bgMode = "none";
  var surfaceStyle = "solid";
  var fontScaleMap = { small: "0.8750", default: "1.0000", large: "1.1250", largest: "1.2500" };
  var fontScale = "1.0000";
  var bootLocale = "zh";
  try {
    var qLang = new URLSearchParams(window.location.search).get("lang");
    if (qLang === "en" || qLang === "zh") {
      bootLocale = qLang;
    }
    var rawPrefs = localStorage.getItem("osmat.v24.ui-prefs");
    var parsed = rawPrefs ? JSON.parse(rawPrefs) : null;
    if (parsed) {
      if (qLang !== "en" && qLang !== "zh" && (parsed.locale === "en" || parsed.locale === "zh")) {
        bootLocale = parsed.locale;
      }
      if (parsed.textSize && fontScaleMap[parsed.textSize]) {
        fontScale = fontScaleMap[parsed.textSize];
      }
      var bg = parsed.background ? parsed.background : {};
      var ver = typeof bg.glassSchemaVer === "number" ? bg.glassSchemaVer : 0;
      var oldDefault = ver < 7 && bg.mode === "default" && parsed.surfaceStyle === "acrylic"
        && (bg.glassAlpha ?? 0.72) === 0.72 && (bg.acrylicBlurPx ?? 22) === 22
        && (bg.veilPct ?? 14) === 14 && (bg.specularPct ?? 64) === 64;
      if (!oldDefault) {
        if (["default", "preset", "diy", "media"].includes(bg.mode)) bgMode = bg.mode;
        if (parsed.surfaceStyle === "acrylic" || parsed.surfaceStyle === "liquid") surfaceStyle = parsed.surfaceStyle;
      }
      root.dataset.pureBlack = parsed.pureBlack && bgMode === "none" ? "true" : "false";
    }
    if (qLang !== "en" && qLang !== "zh" && !(parsed && (parsed.locale === "en" || parsed.locale === "zh"))) {
      var rawLegacyPrefs = localStorage.getItem("osmat.v26.ui-prefs");
      var parsedLegacy = rawLegacyPrefs ? JSON.parse(rawLegacyPrefs) : null;
      if (parsedLegacy && (parsedLegacy.locale === "en" || parsedLegacy.locale === "zh")) {
        bootLocale = parsedLegacy.locale;
      }
    }
  } catch {}
  root.lang = bootLocale === "en" ? "en" : "zh-CN";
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

(function () {
  var isPlainObj = function (v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
  };
  var readStorage = function (key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  var writeStorage = function (key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {}
  };
  var parseJsonObj = function (raw) {
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      return isPlainObj(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  try {
    var params = null;
    try {
      params = new URLSearchParams(window.location.search);
    } catch {}
    var qTheme = params ? params.get("theme") : null;
    if (qTheme === "dark" || qTheme === "system" || qTheme === "light") {
      writeStorage("osmat-theme", qTheme);
    }
    var rawTheme =
      qTheme === "dark" || qTheme === "system" || qTheme === "light"
        ? qTheme
        : readStorage("osmat-theme");
    var mode =
      rawTheme === "dark" || rawTheme === "system" || rawTheme === "light"
        ? rawTheme
        : "light";
    var resolved =
      mode === "system"
        ? window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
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
    var qLang = params ? params.get("lang") : null;
    if (qLang === "en" || qLang === "zh") bootLocale = qLang;

    var parsed = parseJsonObj(readStorage("osmat.v24.ui-prefs"));
    if (parsed) {
      if (qLang !== "en" && qLang !== "zh" && (parsed.locale === "en" || parsed.locale === "zh")) {
        bootLocale = parsed.locale;
      }
      if (
        typeof parsed.textSize === "string" &&
        Object.prototype.hasOwnProperty.call(fontScaleMap, parsed.textSize)
      ) {
        fontScale = fontScaleMap[parsed.textSize];
      }
      var bg = isPlainObj(parsed.background) ? parsed.background : {};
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
      var parsedLegacy = parseJsonObj(readStorage("osmat.v26.ui-prefs"));
      if (parsedLegacy && (parsedLegacy.locale === "en" || parsedLegacy.locale === "zh")) {
        bootLocale = parsedLegacy.locale;
      }
    }
    root.lang = bootLocale === "en" ? "en" : "zh-CN";
    root.style.setProperty("--osmat-font-scale", fontScale);
    root.dataset.surface = surfaceStyle;
    root.dataset.glassActive = surfaceStyle !== "solid" ? "true" : "false";
    root.dataset.hasBackdrop = bgMode !== "none" ? "true" : "false";
    root.dataset.backdropKind = bgMode;

    var bridge = window.OsmatAndroidBridge;
    if (bridge) {
      try {
        var darkTop = bgMode === "default";
        if (typeof bridge.setSystemBarAppearance === "function") {
          bridge.setSystemBarAppearance(resolved === "dark", darkTop);
        } else if (typeof bridge.setSystemBarTheme === "function") {
          bridge.setSystemBarTheme(resolved === "dark");
        }
      } catch {}
      try {
        if (typeof bridge.getSafeAreaInsetsJson === "function") {
          var ins = parseJsonObj(bridge.getSafeAreaInsetsJson());
          if (ins) {
            var rootStyle = root.style;
            if (typeof ins.top === "number") rootStyle.setProperty("--osmat-safe-top", ins.top + "px");
            if (typeof ins.bottom === "number") rootStyle.setProperty("--osmat-safe-bottom", ins.bottom + "px");
            if (typeof ins.left === "number") rootStyle.setProperty("--osmat-safe-left", ins.left + "px");
            if (typeof ins.right === "number") rootStyle.setProperty("--osmat-safe-right", ins.right + "px");
          }
        }
      } catch {}
    }
  } catch {}
})();

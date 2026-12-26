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
  var isValidExternalMediaUrl = function (raw) {
    if (typeof raw !== "string") return false;
    var trimmed = raw.trim();
    if (!trimmed || !/^https?:\/\//i.test(trimmed)) return false;
    try {
      var parsedUrl = new URL(trimmed);
      return parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:";
    } catch {
      return false;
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

    // Pre-paint language, accent, backdrop, glass & font-scale boot so first frame never flashes
    var hasOwn = Object.prototype.hasOwnProperty;
    var palettes = {
      osmanthus: ["#b8591e", "#9e4812", "#9f4a16", "rgba(184, 89, 30, 0.12)", "#f7ece0", "#e8d1b8", "#e08b52", "#f2ae72", "#ea9d64", "rgba(224, 139, 82, 0.17)", "#2e231a", "#4d3928"],
      forest: ["#267861", "#1f6a57", "#1d5e4c", "rgba(38, 120, 97, 0.12)", "#e5f3ec", "#c5e0d4", "#5cb870", "#8ee5a1", "#73cd94", "rgba(115, 205, 148, 0.16)", "#1a2b22", "#2c4637"],
      teal: ["#0c7792", "#095f75", "#085266", "rgba(12, 119, 146, 0.12)", "#e3f4f8", "#bce1ea", "#22d3ee", "#67e8f9", "#38bdf8", "rgba(34, 211, 238, 0.16)", "#142930", "#234752"],
      blue: ["#2f6bf5", "#1f56d6", "#1d4ed8", "rgba(47, 107, 245, 0.12)", "#e8effe", "#c6d8fc", "#6094ff", "#93b8ff", "#7aa5ff", "rgba(96, 148, 255, 0.16)", "#17233b", "#293e66"],
      violet: ["#7c3aed", "#6d28d9", "#5b21b6", "rgba(124, 58, 237, 0.12)", "#f0eafe", "#d8c8fc", "#a78bfa", "#c4b5fd", "#b69dfc", "rgba(167, 139, 250, 0.16)", "#241c38", "#3c2e5e"],
      amber: ["#b8590d", "#9a4706", "#853c05", "rgba(194, 94, 14, 0.12)", "#fcf0e3", "#f0d4b6", "#f59e0b", "#fcd34d", "#fbbf24", "rgba(245, 158, 11, 0.16)", "#302312", "#523b1c"],
      rose: ["#be2970", "#9d1757", "#831849", "rgba(190, 41, 112, 0.12)", "#fce8f1", "#f2c4da", "#f472b6", "#f9a8d4", "#f68cc3", "rgba(244, 114, 182, 0.16)", "#331a27", "#572b42"]
    };
    var bgMode = "none";
    var surfaceStyle = "solid";
    var accentId = "osmanthus";
    var pureBlack = false;
    var glassAlpha = 0.72;
    var acrylicBlurPx = 22;
    var veilPct = 14;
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
      if (typeof parsed.textSize === "string" && hasOwn.call(fontScaleMap, parsed.textSize)) {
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
      if (bgMode === "media" && !Boolean(bg.hasStoredBlob) && !isValidExternalMediaUrl(bg.mediaExternalUrl)) {
        bgMode = "none";
      }
      var rawAlpha = typeof bg.glassAlpha === "number" ? bg.glassAlpha : 0.72;
      glassAlpha = ver < 2 || (ver < 6 && surfaceStyle !== "solid" && rawAlpha < 0.56)
        ? 0.72
        : Math.min(1, Math.max(0, rawAlpha));
      acrylicBlurPx =
        ver < 6 && surfaceStyle !== "solid" && (typeof bg.acrylicBlurPx !== "number" || bg.acrylicBlurPx < 18)
          ? (surfaceStyle === "liquid" ? 20 : 22)
          : (typeof bg.acrylicBlurPx === "number" ? bg.acrylicBlurPx : 22);
      veilPct = typeof bg.veilPct === "number" ? bg.veilPct : 14;
      pureBlack = Boolean(parsed.pureBlack);
      var palVer = typeof parsed.paletteVer === "number" ? parsed.paletteVer : 0;
      if (palVer < 2 && (!parsed.accent || parsed.accent === "forest")) {
        accentId = "osmanthus";
      } else if (typeof parsed.accent === "string" && hasOwn.call(palettes, parsed.accent)) {
        accentId = parsed.accent;
      }
    }
    if (qLang !== "en" && qLang !== "zh" && !(parsed && (parsed.locale === "en" || parsed.locale === "zh"))) {
      var parsedLegacy = parseJsonObj(readStorage("osmat.v26.ui-prefs"));
      if (parsedLegacy && (parsedLegacy.locale === "en" || parsedLegacy.locale === "zh")) {
        bootLocale = parsedLegacy.locale;
      }
    }

    var isDark = resolved === "dark";
    var clampedAlpha = Math.min(1, Math.max(0, glassAlpha));
    var clampedVeil = Math.min(0.75, Math.max(0, veilPct / 100));
    var effectiveBlur = 0;
    if (surfaceStyle !== "solid") {
      var baseBlur = Math.min(48, Math.max(0, acrylicBlurPx));
      var blurVeil = Math.min(75, Math.max(0, veilPct));
      if (baseBlur > 0 && clampedAlpha > 0.02 && blurVeil > 0) {
        var alphaFactor = Math.min(1, clampedAlpha / 0.55);
        var veilFactor = Math.min(1, 0.35 + (blurVeil / 14) * 0.65);
        effectiveBlur = Math.round(baseBlur * alphaFactor * veilFactor);
      }
    }
    var isUltraGlass =
      !isDark &&
      surfaceStyle !== "solid" &&
      bgMode === "default" &&
      clampedAlpha < 0.36 &&
      clampedVeil < 0.35;
    var pal = palettes[accentId];
    var rootStyle = root.style;

    root.lang = bootLocale === "en" ? "en" : "zh-CN";
    root.dataset.surface = surfaceStyle;
    root.dataset.glassActive = surfaceStyle !== "solid" ? "true" : "false";
    root.dataset.pureBlack = pureBlack && bgMode === "none" ? "true" : "false";
    root.dataset.hasBackdrop = bgMode !== "none" ? "true" : "false";
    root.dataset.backdropKind = bgMode;
    root.dataset.ultraGlass = isUltraGlass ? "true" : "false";
    root.dataset.glassBlurZero = effectiveBlur <= 0 ? "true" : "false";

    rootStyle.setProperty("--osmat-light-clay-ink", pal[1]);
    rootStyle.setProperty("--osmat-light-clay-soft", pal[3]);
    rootStyle.setProperty("--cds-clay", isDark ? pal[6] : pal[0]);
    rootStyle.setProperty("--cds-clay-ink", isDark || isUltraGlass ? pal[7] : pal[1]);
    rootStyle.setProperty("--cds-clay-hover", isDark ? pal[8] : pal[2]);
    rootStyle.setProperty("--cds-clay-soft", isDark || isUltraGlass ? pal[9] : pal[3]);
    rootStyle.setProperty("--cds-on-clay", isDark ? "#0b1410" : "#ffffff");
    rootStyle.setProperty("--remote-accent", isDark ? pal[6] : pal[0]);
    rootStyle.setProperty("--accent-primary", isDark ? pal[6] : pal[0]);
    rootStyle.setProperty("--remote-selected", isDark || isUltraGlass ? pal[9] : pal[3]);
    rootStyle.setProperty("--remote-user-msg-bg", isDark ? pal[10] : pal[4]);
    rootStyle.setProperty("--remote-user-msg-border", isDark ? pal[11] : pal[5]);
    rootStyle.setProperty("--osmat-font-scale", fontScale);
    rootStyle.setProperty("--acrylic-blur", effectiveBlur + "px");
    rootStyle.setProperty("--glass-backdrop-filter", effectiveBlur <= 0 ? "none" : "blur(" + effectiveBlur + "px) saturate(175%)");
    rootStyle.setProperty("--glass-chrome-backdrop-filter", effectiveBlur <= 0 ? "none" : "blur(" + effectiveBlur + "px) saturate(185%)");
    rootStyle.setProperty("--acrylic-alpha", clampedAlpha.toFixed(3));
    rootStyle.setProperty("--backdrop-veil-alpha", clampedVeil.toFixed(3));

    var bridge = window.OsmatAndroidBridge;
    if (bridge) {
      try {
        if (typeof bridge.setOverlayAppearance === "function") {
          bridge.setOverlayAppearance(isDark, isDark ? pal[6] : pal[0], isDark ? pal[7] : pal[1]);
        }
      } catch {}
      try {
        var darkTop = bgMode === "default";
        if (typeof bridge.setSystemBarAppearance === "function") {
          bridge.setSystemBarAppearance(isDark, darkTop);
        } else if (typeof bridge.setSystemBarTheme === "function") {
          bridge.setSystemBarTheme(isDark);
        }
      } catch {}
      try {
        if (typeof bridge.getSafeAreaInsetsJson === "function") {
          var ins = parseJsonObj(bridge.getSafeAreaInsetsJson());
          if (ins) {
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

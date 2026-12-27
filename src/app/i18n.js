/*
 * SPDX-FileCopyrightText: Copyright (c) 2025-2026 OpenBlink All Rights Reserved.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import { Logger } from "./logger.js";
import { NetUtils } from "./net-utils.js";

// Global translation helper function for use across all modules
export function t(key, params) {
  if (typeof I18n !== "undefined" && typeof I18n.t === "function") {
    return I18n.t(key, params);
  }
  return null;
}

export const I18n = (function () {
  const log = Logger.scope("I18n");

  const STORAGE_KEY = "openblink_language";
  const SUPPORTED_LANGUAGES = ["en", "zh-CN", "zh-TW", "ja", "ja-easy"];
  const DEFAULT_LANGUAGE = "en";

  let translations = {};
  let translationsCache = null;
  let currentLanguage = DEFAULT_LANGUAGE;
  let initialized = false;

  async function fetchTranslationsWithRetry() {
    if (translationsCache) {
      return translationsCache;
    }

    const result = await NetUtils.fetchWithRetry("i18n/translations.json", {
      parseAs: "json",
    });

    if (!result) {
      log.error("Failed to load translations after all retries.");
      return {};
    }

    translationsCache = result;
    return result;
  }

  function detectBrowserLanguage() {
    const browserLang = navigator.language || navigator.userLanguage || "";

    if (browserLang.startsWith("ja")) {
      return "ja";
    }
    if (browserLang === "zh-TW" || browserLang === "zh-Hant") {
      return "zh-TW";
    }
    if (browserLang.startsWith("zh")) {
      return "zh-CN";
    }

    return DEFAULT_LANGUAGE;
  }

  function loadSavedLanguage() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved && SUPPORTED_LANGUAGES.includes(saved)) {
        return saved;
      }
    } catch (e) {
      log.warn("Failed to load saved language:", e);
    }
    return null;
  }

  function saveLanguage(lang) {
    try {
      localStorage.setItem(STORAGE_KEY, lang);
    } catch (e) {
      log.warn("Failed to save language:", e);
    }
  }

  function applyTranslations() {
    const elements = document.querySelectorAll("[data-i18n]");
    elements.forEach(function (element) {
      const key = element.getAttribute("data-i18n");
      const translation = getTranslation(key);
      if (translation) {
        element.textContent = translation;
      }
    });

    const placeholderElements = document.querySelectorAll(
      "[data-i18n-placeholder]",
    );
    placeholderElements.forEach(function (element) {
      const key = element.getAttribute("data-i18n-placeholder");
      const translation = getTranslation(key);
      if (translation) {
        element.placeholder = translation;
      }
    });

    const titleElements = document.querySelectorAll("[data-i18n-title]");
    titleElements.forEach(function (element) {
      const key = element.getAttribute("data-i18n-title");
      const translation = getTranslation(key);
      if (translation) {
        element.title = translation;
      }
    });

    document.querySelectorAll("[data-i18n-aria-label]").forEach((element) => {
      const translation = getTranslation(element.getAttribute("data-i18n-aria-label"));
      if (translation) element.setAttribute("aria-label", translation);
    });
    document.documentElement.lang = currentLanguage === "ja-easy" ? "ja" : currentLanguage;
  }

  function getTranslation(key) {
    const langData = translations[currentLanguage];
    if (langData && langData[key]) {
      return langData[key];
    }

    const fallbackData = translations[DEFAULT_LANGUAGE];
    if (fallbackData && fallbackData[key]) {
      return fallbackData[key];
    }

    return null;
  }

  function updateLanguageSelector() {
    const selector = document.getElementById("language-selector");
    if (selector) {
      selector.value = currentLanguage;
    }
  }

  return {
    init: async function () {
      if (initialized) return;

      translations = await fetchTranslationsWithRetry();

      const savedLang = loadSavedLanguage();
      if (savedLang) {
        currentLanguage = savedLang;
      } else {
        currentLanguage = detectBrowserLanguage();
      }

      applyTranslations();
      updateLanguageSelector();
      initialized = true;
    },

    setLanguage: function (lang) {
      if (!SUPPORTED_LANGUAGES.includes(lang)) {
        log.warn("Unsupported language:", lang);
        return false;
      }

      currentLanguage = lang;
      saveLanguage(lang);
      applyTranslations();
      updateLanguageSelector();

      const event = new CustomEvent("languageChanged", {
        detail: { language: lang },
      });
      document.dispatchEvent(event);

      return true;
    },

    getLanguage: function () {
      return currentLanguage;
    },

    getSupportedLanguages: function () {
      return SUPPORTED_LANGUAGES.slice();
    },

    t: function (key, params) {
      let translation = getTranslation(key);
      if (!translation) {
        return null;
      }

      if (params) {
        Object.keys(params).forEach(function (paramKey) {
          translation = translation.replace(
            new RegExp("\\{" + paramKey + "\\}", "g"),
            function () {
              return String(params[paramKey]);
            },
          );
        });
      }

      return translation;
    },

    isEasyJapanese: function () {
      return currentLanguage === "ja-easy";
    },

    getLocalizedFileSuffix: function () {
      const suffixes = {
        en: ".md",
        "zh-CN": ".zh-CN.md",
        "zh-TW": ".zh-TW.md",
        ja: ".ja.md",
        "ja-easy": ".ja-easy.md",
      };
      return suffixes[currentLanguage] || ".md";
    },

    wrapCompilerError: function (errorMessage) {
      if (this.isEasyJapanese()) {
        const prefix = this.t("compiler.error.prefix") || "";
        const suffix = this.t("compiler.error.suffix") || "";
        return prefix + "\n" + errorMessage + "\n" + suffix;
      }
      return errorMessage;
    },

    getLanguageDisplayName: function (langCode) {
      const names = {
        en: "English",
        "zh-CN": "简体中文",
        "zh-TW": "繁體中文",
        ja: "日本語",
        "ja-easy": "やさしい日本語",
      };
      return names[langCode] || langCode;
    },
  };
})();

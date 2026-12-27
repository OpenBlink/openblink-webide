import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { I18n } from "../src/app/i18n.js";

const translations = JSON.parse(readFileSync(new URL("../public_html/i18n/translations.json", import.meta.url), "utf8"));

afterEach(() => vi.unstubAllGlobals());

it("defines the same keys in all five locales and localizes connection and history controls", () => {
  const keys = Object.keys(translations.en).sort();
  expect(Object.keys(translations).sort()).toEqual(I18n.getSupportedLanguages().slice().sort());
  expect(keys).toEqual(expect.arrayContaining([
    "status.unavailable", "history.title", "history.empty", "build.buildAndBlink", "device.noKnownDevices",
    "simulator.ready", "simulator.executionStart", "simulator.executionEnd", "simulator.matrix",
    "simulator.truncated", "simulator.statsWhenIdle", "history.clear", "history.confirmClear",
    "editor.filenameLabel", "editor.codeLabel", "editor.confirmDiscard",
    "reference.loading", "reference.englishFallback",
    "storage.historyUnavailable", "storage.preferencesUnavailable", "storage.editorAvailable",
  ]));
  for (const locale of Object.values(translations)) {
    expect(Object.keys(locale).sort()).toEqual(keys);
    for (const key of keys) {
      if (key.startsWith("history.") || key.startsWith("simulator.") ||
          key.startsWith("storage.") || key.startsWith("reference.") || key === "status.unavailable" ||
          key === "build.buildAndBlink" || key === "device.noKnownDevices") {
        expect(locale[key].trim(), key).not.toBe("");
      }
    }
  }
});

it("localizes BLE operation logs without losing interpolation parameters", () => {
  const keys = Object.keys(translations.en).filter((key) => key.startsWith("ble."));
  expect(keys).toHaveLength(14);
  const placeholders = (text) => (text.match(/\{\w+\}/g) || []).sort();
  for (const [language, locale] of Object.entries(translations)) {
    for (const key of keys) {
      expect(locale[key].trim(), `${language}: ${key}`).not.toBe("");
      expect(placeholders(locale[key])).toEqual(placeholders(translations.en[key]));
      if (language !== "en") expect(locale[key]).not.toBe(translations.en[key]);
    }
  }
});

it("preserves Chinese region tags and handles denied storage on init and locale changes", async () => {
  const accessibleLabels = ["editor.filenameLabel", "editor.codeLabel"].map((key) => ({
    getAttribute: () => key,
    setAttribute: vi.fn(),
  }));
  const document = Object.assign(new EventTarget(), {
    querySelectorAll: (selector) => selector === "[data-i18n-aria-label]" ? accessibleLabels : [],
    getElementById: () => null,
    documentElement: {},
  });
  vi.stubGlobal("document", document);
  vi.stubGlobal("navigator", { language: "zh-TW" });
  vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => translations }));
  const denied = () => { throw new DOMException("Storage denied", "SecurityError"); };
  vi.stubGlobal("localStorage", { getItem: denied, setItem: denied });

  await I18n.init();
  expect(document.documentElement.lang).toBe("zh-TW");
  expect(I18n.t("status.unavailable")).toBe(translations["zh-TW"]["status.unavailable"]);
  const changes = vi.fn();
  document.addEventListener("languageChanged", changes);
  for (const [locale, tag] of [["ja-easy", "ja"], ["zh-CN", "zh-CN"], ["zh-TW", "zh-TW"], ["en", "en"]]) {
    expect(I18n.setLanguage(locale)).toBe(true);
    expect(document.documentElement.lang).toBe(tag);
    for (const element of accessibleLabels) {
      expect(element.setAttribute).toHaveBeenLastCalledWith("aria-label", translations[locale][element.getAttribute()]);
    }
    expect(I18n.t("simulator.executionEnd", { code: 2 })).toContain("2");
  }
  expect(I18n.setLanguage("invalid")).toBe(false);
  expect(changes).toHaveBeenCalledTimes(4);
});

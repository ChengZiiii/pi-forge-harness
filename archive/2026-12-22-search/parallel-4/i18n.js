/**
 * i18n.ts — minimal, dependency-free UI language state for plugin-rendered text.
 *
 * Only human-facing plugin wording is localized. Identifiers, commands, model or
 * provider names, paths, user content, raw JSON/Markdown and external errors are
 * passed through unchanged. The default is English; Chinese is opt-in through
 * the globally persisted `language` setting.
 */
let currentLanguage = "en";
export function isLanguage(value) {
    return value === "en" || value === "zh";
}
export function normalizeLanguage(value) {
    return value === "zh" ? "zh" : "en";
}
export function getLanguage() {
    return currentLanguage;
}
/** Set the active UI language. Invalid values fall back to English. */
export function setLanguage(language) {
    currentLanguage = normalizeLanguage(language);
    return currentLanguage;
}
/** Reset to the default language (used by full settings reloads without a value). */
export function resetLanguage() {
    currentLanguage = "en";
    return currentLanguage;
}
export function isChinese() {
    return currentLanguage === "zh";
}
/** Select one of two strings for the active language. */
export function t(english, chinese) {
    return currentLanguage === "zh" ? chinese : english;
}
/** Interpolate `{name}` placeholders in a translated string. */
export function format(template, values) {
    return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key) => Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match);
}
/** Localized language picker label for the current language. */
export function languageMenuLabel() {
    return t("Language (current: English)", "语言（当前：中文）");
}
export function languageDisplayName(language) {
    return language === "zh" ? "中文" : "English";
}

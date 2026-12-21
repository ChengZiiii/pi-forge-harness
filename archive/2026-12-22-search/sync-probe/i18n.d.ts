/**
 * i18n.ts — minimal, dependency-free UI language state for plugin-rendered text.
 *
 * Only human-facing plugin wording is localized. Identifiers, commands, model or
 * provider names, paths, user content, raw JSON/Markdown and external errors are
 * passed through unchanged. The default is English; Chinese is opt-in through
 * the globally persisted `language` setting.
 */
export type Language = "en" | "zh";
export declare function isLanguage(value: unknown): value is Language;
export declare function normalizeLanguage(value: unknown): Language;
export declare function getLanguage(): Language;
/** Set the active UI language. Invalid values fall back to English. */
export declare function setLanguage(language: unknown): Language;
/** Reset to the default language (used by full settings reloads without a value). */
export declare function resetLanguage(): Language;
export declare function isChinese(): boolean;
/** Select one of two strings for the active language. */
export declare function t(english: string, chinese: string): string;
/** Interpolate `{name}` placeholders in a translated string. */
export declare function format(template: string, values: Record<string, string | number>): string;
/** Localized language picker label for the current language. */
export declare function languageMenuLabel(): string;
export declare function languageDisplayName(language: Language): string;

import { english } from "./en.ts";
import { readPreference, storePreference } from "./workspace.ts";

export type Language = "de" | "en";
export type Message = keyof typeof english;
const locales = { de: "de-DE", en: "en-US" };

export function resolveLanguage(saved: string | null, system: string): Language {
  if (saved === "de" || saved === "en") return saved;
  return /^de(?:-|$)/i.test(system) ? "de" : "en";
}

function initialLanguage(): Language {
  if (typeof document === "undefined" || !document.documentElement) return "de";
  const saved = readPreference<string | null>("language", null, (value): value is string => typeof value === "string");
  return resolveLanguage(saved, navigator.language);
}

export let language = initialLanguage();
export let locale = locales[language];
if (typeof document !== "undefined" && document.documentElement) document.documentElement.lang = language;

export function chooseLanguage(next: Language) {
  language = next;
  locale = locales[next];
  if (typeof document !== "undefined" && document.documentElement) document.documentElement.lang = next;
  storePreference("language", next);
  return next;
}

// Substitute only the template's slots. Names, file paths and user text stay literal.
export function tr(key: Message, ...values: unknown[]): string {
  const text = language === "en" ? english[key] : key;
  return values.length ? text.replace(/\{(\d+)\}/g, (_, index) => String(values[index])) : text;
}

export function numberFormat(options?: Intl.NumberFormatOptions) {
  const formats = { de: new Intl.NumberFormat(locales.de, options), en: new Intl.NumberFormat(locales.en, options) };
  return { format: (value: number) => formats[language].format(value) };
}

export function paneLabel(side: "left" | "right", hidden: boolean) {
  return side === "left"
    ? hidden ? tr("Seitenleiste einblenden") : tr("Seitenleiste ausblenden")
    : hidden ? tr("Details einblenden") : tr("Details ausblenden");
}

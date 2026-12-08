// Lazy-loading runtime dictionary manager keeping non-default locale chunks out of initial bundle.

import zhCN from "./locales/zh-CN.ts";

const LOCALE_LABELS = {
  "zh-CN": "简体中文",
  en: "English",
  fr: "Français",
} as const;

export type Locale = keyof typeof LOCALE_LABELS;
export type TranslationKey = keyof typeof zhCN;

const DEFAULT_LOCALE: Locale = "zh-CN";

const loadedDictionaries: Partial<Record<Locale, Record<string, string>>> = {
  "zh-CN": zhCN,
};

const LOCALE_LOADERS: Partial<
  Record<Locale, () => Promise<{ default: Record<string, string> }>>
> = {
  en: () => import("./locales/en.ts"),
  fr: () => import("./locales/fr.ts"),
};

const listeners = new Set<() => void>();
const inFlightLoads: Partial<Record<Locale, Promise<void>>> = {};
let localeVersion = 0;

export const LOCALES: Record<
  Locale,
  { readonly label: string; readonly messages: Record<string, string> }
> = {
  "zh-CN": {
    label: LOCALE_LABELS["zh-CN"],
    get messages() {
      return loadedDictionaries["zh-CN"] ?? zhCN;
    },
  },
  en: {
    label: LOCALE_LABELS.en,
    get messages() {
      return loadedDictionaries.en ?? zhCN;
    },
  },
  fr: {
    label: LOCALE_LABELS.fr,
    get messages() {
      return loadedDictionaries.fr ?? zhCN;
    },
  },
};

export function normalizeLocale(value: unknown): Locale {
  return typeof value === "string" && value in LOCALE_LABELS
    ? (value as Locale)
    : DEFAULT_LOCALE;
}

export function isLocaleLoaded(locale: Locale): boolean {
  return Boolean(loadedDictionaries[locale]);
}

export function getLocaleVersion(): number {
  return localeVersion;
}

export function subscribeLocaleChanges(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function ensureLocaleLoaded(locale: Locale): Promise<void> {
  if (loadedDictionaries[locale]) return;
  const loader = LOCALE_LOADERS[locale];
  if (!loader) return;
  const existing = inFlightLoads[locale];
  if (existing) return existing;

  const task = loader()
    .then((mod) => {
      loadedDictionaries[locale] = mod.default;
      localeVersion += 1;
      for (const notify of listeners) notify();
    })
    .finally(() => {
      delete inFlightLoads[locale];
    });
  inFlightLoads[locale] = task;
  return task;
}

export function translate(
  locale: Locale,
  key: TranslationKey,
  params: Record<string, string | number> = {}
): string {
  if (!loadedDictionaries[locale] && LOCALE_LOADERS[locale]) {
    void ensureLocaleLoaded(locale).catch(() => undefined);
  }
  const current = loadedDictionaries[locale];
  let text = current?.[key] ?? zhCN[key] ?? String(key);
  for (const [name, value] of Object.entries(params)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return text;
}

export function getLocaleOptions() {
  return (Object.keys(LOCALE_LABELS) as Locale[]).map((code) => ({
    code,
    label: LOCALE_LABELS[code],
  }));
}

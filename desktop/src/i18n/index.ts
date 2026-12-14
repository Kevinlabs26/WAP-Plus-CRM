import { useCallback } from "react";
import { useAppStore } from "@/store/appStore";
export {
  LOCALES,
  ensureLocaleLoaded,
  getLocaleOptions,
  normalizeLocale,
  translate,
  type Locale,
  type TranslationKey,
} from "./runtime";
import {
  LOCALES,
  ensureLocaleLoaded,
  isLocaleLoaded,
  normalizeLocale,
  translate,
  type TranslationKey,
} from "./runtime";

export function useI18n() {
  const locale = normalizeLocale(useAppStore((state) => state.settings.uiLanguage));
  const i18nRevision = useAppStore(
    (state) => (state as { i18nRevision?: number }).i18nRevision ?? 0
  );
  if (!isLocaleLoaded(locale)) {
    void ensureLocaleLoaded(locale).catch(() => undefined);
  }
  const t = useCallback(
    (key: TranslationKey, params?: Record<string, string | number>) =>
      translate(locale, key, params),
    [locale, i18nRevision]
  );
  return { locale, t, locales: LOCALES };
}

/** Translate from non-React actions (send queues, bridge watchers, etc.). */
export function translateCurrent(
  key: TranslationKey,
  params?: Record<string, string | number>
) {
  const locale = normalizeLocale(useAppStore.getState().settings.uiLanguage);
  return translate(locale, key, params);
}

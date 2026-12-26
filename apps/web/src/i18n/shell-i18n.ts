import { DEFAULT_LOCALE, type LocaleCode } from "@prood/domain/locale";
import { shellEnMessages, type ShellMessageKey } from "./shell-en.js";
import type {
  I18nInstance,
  I18nOptions,
  MessageKey,
  PartialMessageCatalog,
} from "./messages.js";

/**
 * Lightweight translator for the eager shell critical path.
 *
 * Unlike `createI18n()`, this module does not import the full `en.ts` catalog:
 * only the build-time-composed shell catalog is eagerly available. Screen
 * catalogs are merged on demand via `registerCatalog()`, and non-English
 * catalogs are fetched dynamically by `loadLocale()`.
 */
export interface ShellI18nInstance extends I18nInstance {
  registerCatalog(locale: LocaleCode, catalog: PartialMessageCatalog): void;
  markLocaleComplete(locale: LocaleCode): void;
  loadLocale(locale: LocaleCode): Promise<void>;
  preloadCompleteCatalog?(locale: LocaleCode): Promise<boolean>;
  ready(): Promise<void>;
}

/** English fallback base for shell-only translation lookups. */
export type ShellCatalog = typeof shellEnMessages;
export { shellEnMessages };
export type { ShellMessageKey };

function normalizeLocaleTag(locale: string): LocaleCode {
  const trimmed = locale.trim().replace(/_/g, "-");
  if (!trimmed) {
    return DEFAULT_LOCALE;
  }
  try {
    const canonical = Intl.getCanonicalLocales(trimmed)[0];
    return (canonical || DEFAULT_LOCALE) as LocaleCode;
  } catch {
    return DEFAULT_LOCALE;
  }
}

function baseLanguage(locale: string): string {
  const dashIdx = locale.indexOf("-");
  return dashIdx > 0 ? locale.slice(0, dashIdx) : locale;
}

function interpolate(
  template: string,
  params?: Record<string, string | number>,
): string {
  if (!params) {
    return template;
  }
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const replacement = params[name];
    return replacement !== undefined ? String(replacement) : match;
  });
}

const localeLoaders: Record<string, () => Promise<PartialMessageCatalog>> = {
  ja: () => import("./ja.js").then((mod) => mod.jaMessages),
};

/**
 * Resolves the initial shell locale from the document language, defaulting to
 * English. The shell calls `loadLocale()` for non-English tags.
 */
export function resolveDocumentLocale(): LocaleCode {
  if (typeof document !== "undefined") {
    const lang = document.documentElement?.lang;
    if (lang) {
      return normalizeLocaleTag(lang);
    }
  }
  return DEFAULT_LOCALE;
}

/**
 * Creates the small shell translator. English shell messages are always
 * present synchronously; the Japanese catalog is loaded via dynamic import
 * when requested, and `ready()` exposes that pending work.
 */
export function createShellI18n(options: I18nOptions = {}): ShellI18nInstance {
  let currentLocale: LocaleCode = normalizeLocaleTag(
    options.locale ?? DEFAULT_LOCALE,
  );
  const catalogs: Record<string, PartialMessageCatalog> = {
    en: shellEnMessages,
  };
  if (options.catalogs) {
    for (const [rawKey, catalog] of Object.entries(options.catalogs)) {
      const canonicalKey = normalizeLocaleTag(rawKey);
      catalogs[canonicalKey] = {
        ...(catalogs[canonicalKey] ?? {}),
        ...catalog,
      };
    }
  }

  let pendingLoad: Promise<void> | null = null;
  const loadedLocales = new Set<string>();
  // Locales whose build-time-composed catalog is known to be complete. For
  // these, the shell resolves directly from the localized catalog and never
  // performs an English runtime fallback (unknown locales and explicitly
  // supplied partial catalogs keep the compatibility fallback).
  const loadedCompleteLocales = new Set<string>();

  function findCatalog(
    locale: string,
  ): { locale: string; catalog: PartialMessageCatalog } | null {
    const exact = catalogs[locale];
    if (exact) {
      return { locale, catalog: exact };
    }
    const base = baseLanguage(locale);
    if (base !== locale && catalogs[base]) {
      return { locale: base, catalog: catalogs[base]! };
    }
    return null;
  }

  function resolveTemplate(key: MessageKey): string {
    const matched = findCatalog(currentLocale);
    const localized = matched?.catalog[key];
    if (localized !== undefined) {
      return localized;
    }
    if (matched && loadedCompleteLocales.has(matched.locale)) {
      // A complete built-in catalog has no gaps by construction; missing keys
      // are unknown keys rather than an invitation to fall back to English.
      return key;
    }
    const englishFallback =
      catalogs.en?.[key] ?? shellEnMessages[key as ShellMessageKey];
    return englishFallback !== undefined ? englishFallback : key;
  }

  function loadLocale(locale: LocaleCode): Promise<void> {
    currentLocale = normalizeLocaleTag(locale);
    return preload(baseLanguage(currentLocale));
  }

  function preload(base: string): Promise<void> {
    if (base === "en" || loadedLocales.has(base) || !localeLoaders[base]) {
      return Promise.resolve();
    }
    if (!pendingLoad) {
      pendingLoad = localeLoaders[base]!()
        .then((catalog) => {
          catalogs[base] = {
            ...catalog,
            ...(catalogs[base] ?? {}),
          };
          loadedLocales.add(base);
          loadedCompleteLocales.add(base);
        })
        .catch(() => {
          // Network/chunk failures fall back to English shell messages.
        })
        .finally(() => {
          pendingLoad = null;
        });
    }
    return pendingLoad;
  }

  const instance: ShellI18nInstance = {
    getLocale(): LocaleCode {
      return currentLocale;
    },

    setLocale(locale: LocaleCode): void {
      currentLocale = normalizeLocaleTag(locale);
    },

    t(key: MessageKey, params?: Record<string, string | number>): string {
      return interpolate(resolveTemplate(key), params);
    },

    formatDate(
      value: Date | number | string,
      formatOptions?: Intl.DateTimeFormatOptions,
    ): string {
      const date = value instanceof Date ? value : new Date(value);
      return new Intl.DateTimeFormat(currentLocale, formatOptions).format(date);
    },

    formatNumber(
      value: number,
      formatOptions?: Intl.NumberFormatOptions,
    ): string {
      return new Intl.NumberFormat(currentLocale, formatOptions).format(value);
    },

    formatTaskCount(count: number): string {
      const matched = findCatalog(currentLocale);
      if (matched) {
        const activeRule = new Intl.PluralRules(currentLocale).select(count);
        const activeKey: MessageKey =
          activeRule === "one" ? "task.count.one" : "task.count.other";
        const localizedTemplate = matched.catalog[activeKey];
        if (localizedTemplate !== undefined) {
          return interpolate(localizedTemplate, {
            count: new Intl.NumberFormat(currentLocale).format(count),
          });
        }
        if (loadedCompleteLocales.has(matched.locale)) {
          return new Intl.NumberFormat(currentLocale).format(count);
        }
      }

      const fallbackRule = new Intl.PluralRules(DEFAULT_LOCALE).select(count);
      return interpolate(
        fallbackRule === "one" ? "{count} task" : "{count} tasks",
        {
          count: new Intl.NumberFormat(DEFAULT_LOCALE).format(count),
        },
      );
    },

    registerCatalog(locale: LocaleCode, catalog: PartialMessageCatalog): void {
      const canonicalKey = normalizeLocaleTag(locale);
      catalogs[canonicalKey] = {
        ...(catalogs[canonicalKey] ?? {}),
        ...catalog,
      };
    },

    markLocaleComplete(locale: LocaleCode): void {
      loadedCompleteLocales.add(baseLanguage(normalizeLocaleTag(locale)));
    },

    loadLocale,

    // Session discovery can be superseded. Loading must never select a locale.
    async preloadCompleteCatalog(locale) {
      const base = baseLanguage(normalizeLocaleTag(locale));
      await preload(base);
      return loadedCompleteLocales.has(base);
    },

    ready(): Promise<void> {
      const base = baseLanguage(currentLocale);
      if (base === "en" || loadedLocales.has(base)) {
        return Promise.resolve();
      }
      return loadLocale(currentLocale);
    },
  };

  // Kick off the non-English catalog immediately when requested at construction.
  const initialBase = baseLanguage(currentLocale);
  if (initialBase !== "en" && !loadedLocales.has(initialBase)) {
    void loadLocale(currentLocale);
  }

  return instance;
}

import en from './locale/en.json' with { type: 'json' };
import de from './locale/de.json' with { type: 'json' };
import es from './locale/es.json' with { type: 'json' };
import fr from './locale/fr.json' with { type: 'json' };
import it from './locale/it.json' with { type: 'json' };
import nl from './locale/nl.json' with { type: 'json' };
import pt from './locale/pt.json' with { type: 'json' };

export interface TranslationCatalog {
  readonly [key: string]: string | TranslationCatalog;
}

type PartialCatalog<T> = {
  [K in keyof T]?: T[K] extends string ? string : PartialCatalog<T[K]>;
};

const builtInLocales = { en, de, es, fr, it, nl, pt } satisfies Record<
  string,
  PartialCatalog<typeof en>
>;

const catalogs = new Map<string, Map<string, string>>();
let currentLocale = 'en';

function canonicalizeLocale(locale: string): string {
  return Intl.getCanonicalLocales(locale)[0];
}

/**
 * Registers or extends a locale's translations. Nested entries are merged and
 * existing translation keys are replaced.
 */
export function registerLocale(
  locale: string,
  translations: TranslationCatalog
): void {
  const canonicalLocale = canonicalizeLocale(locale);
  const catalog = new Map(catalogs.get(canonicalLocale));

  addTranslations(catalog, translations);

  catalogs.set(canonicalLocale, catalog);
}

function addTranslations(
  catalog: Map<string, string>,
  translations: TranslationCatalog,
  prefix = ''
): void {
  for (const [key, value] of Object.entries(translations)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      catalog.set(path, value);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      addTranslations(catalog, value, path);
    } else {
      throw new TypeError(`Invalid translation at "${path}"`);
    }
  }
}

for (const [locale, translations] of Object.entries(builtInLocales)) {
  registerLocale(locale, translations);
}

/**
 * Sets the active locale. An unregistered locale falls back to English.
 */
export function setLocale(locale: string): void {
  currentLocale = canonicalizeLocale(locale);
}

export function getLocale(): string {
  return currentLocale;
}

const measurementNumberFormat = new Intl.NumberFormat('en-US', {
  useGrouping: true,
  maximumFractionDigits: 3,
});

/**
 * Formats measurement values with the legacy space grouping and decimal comma.
 */
export function localizeNumber(value: number): string {
  return measurementNumberFormat
    .format(value)
    .replace(/,/g, ' ')
    .replace('.', ',');
}

/**
 * Looks up a translation, falling back through parent locales, English and
 * finally the supplied English default.
 */
export function translate(key: string, defaultValue: string): string {
  let locale = currentLocale;

  while (locale) {
    const translation = catalogs.get(locale)?.get(key);
    if (translation !== undefined) {
      return translation;
    }

    const separator = locale.lastIndexOf('-');
    locale = separator === -1 ? '' : locale.slice(0, separator);
  }

  return catalogs.get('en')?.get(key) ?? defaultValue;
}

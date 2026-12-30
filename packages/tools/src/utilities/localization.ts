import en from './locale/en.json' with { type: 'json' };
import de from './locale/de.json' with { type: 'json' };
import es from './locale/es.json' with { type: 'json' };
import fr from './locale/fr.json' with { type: 'json' };
import it from './locale/it.json' with { type: 'json' };
import nl from './locale/nl.json' with { type: 'json' };
import pt from './locale/pt.json' with { type: 'json' };

export type TranslationCatalog = Readonly<Record<string, string>>;

const builtInLocales = { en, de, es, fr, it, nl, pt } satisfies Record<
  string,
  Record<keyof typeof en, string>
>;

const catalogs = new Map<string, Map<string, string>>(
  Object.entries(builtInLocales).map(([locale, translations]) => [
    locale,
    new Map(Object.entries(translations)),
  ])
);
let currentLocale = 'en';

function canonicalizeLocale(locale: string): string {
  return Intl.getCanonicalLocales(locale)[0];
}

/**
 * Registers or extends a locale's translations. Existing keys are replaced.
 */
export function registerLocale(
  locale: string,
  translations: TranslationCatalog
): void {
  const canonicalLocale = canonicalizeLocale(locale);
  const catalog = catalogs.get(canonicalLocale) ?? new Map<string, string>();

  for (const [key, value] of Object.entries(translations)) {
    catalog.set(key, value);
  }

  catalogs.set(canonicalLocale, catalog);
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

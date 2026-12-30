import {
  getLocale,
  registerLocale,
  setLocale,
  translate,
} from './localization';

afterEach(() => {
  setLocale('en');
});

describe('localization', () => {
  it.each([
    ['en', 'isotropic', 'mm (prj/est)'],
    ['de', 'isotrop', 'mm (prj/schätz)'],
    ['es', 'isotrópico', 'mm (pry/est)'],
    ['fr', 'isotrope', 'mm (prj/estimé)'],
    ['it', 'isotropo', 'mm (proiett./stima)'],
    ['nl', 'isotroop', 'mm (proj/schatting)'],
    ['pt', 'isotrópico', 'mm (prj/est)'],
  ])(
    'provides legacy translations for %s without registration',
    (locale, isotropic, estimatedUnit) => {
      setLocale(locale);

      expect(translate('isotropic', 'fallback')).toBe(isotropic);
      expect(translate('mm_est', 'fallback')).toBe(estimatedUnit);
    }
  );

  it('uses the supplied English default when no translation is registered', () => {
    expect(getLocale()).toBe('en');
    expect(translate('unregistered', 'Default text')).toBe('Default text');
  });

  it('registers, extends and overrides translations without retaining the input', () => {
    const translations = { customArea: 'Fläche' };
    registerLocale('de', translations);
    translations.customArea = 'Changed outside the registry';
    registerLocale('de', { mean: 'Mittelwert' });
    setLocale('de');

    expect(translate('customArea', 'Area')).toBe('Fläche');
    expect(translate('mean', 'Mean')).toBe('Mittelwert');

    registerLocale('de', { isotropic: 'Angepasst' });
    expect(translate('isotropic', 'Isotropic')).toBe('Angepasst');
  });

  it('falls back from a regional locale to its parent, English and the default', () => {
    registerLocale('es', { area: 'Área' });
    registerLocale('es-MX', { mean: 'Promedio' });
    registerLocale('en', { maximum: 'Maximum' });
    setLocale('es-mx');

    expect(getLocale()).toBe('es-MX');
    expect(translate('mean', 'Mean')).toBe('Promedio');
    expect(translate('area', 'Area')).toBe('Área');
    expect(translate('maximum', 'Max')).toBe('Maximum');
    expect(translate('missing', 'Fallback')).toBe('Fallback');
  });

  it('falls back to English for unregistered locales', () => {
    registerLocale('en', { minimum: 'Minimum' });
    setLocale('sv');

    expect(translate('minimum', 'Min')).toBe('Minimum');
    expect(translate('unknown', 'Unknown')).toBe('Unknown');
  });

  it('rejects invalid language tags without changing the active locale', () => {
    setLocale('de');
    expect(() => setLocale('not a locale')).toThrow(RangeError);
    expect(() => registerLocale('not a locale', {})).toThrow(RangeError);
    expect(getLocale()).toBe('de');
  });
});

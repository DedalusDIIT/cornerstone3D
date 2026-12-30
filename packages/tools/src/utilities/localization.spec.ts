import {
  getLocale,
  localizeNumber,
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

      expect(translate('measurement.isotropic', 'fallback')).toBe(isotropic);
      expect(translate('unit.mm_est', 'fallback')).toBe(estimatedUnit);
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

    registerLocale('de', { measurement: { isotropic: 'Angepasst' } });
    expect(translate('measurement.isotropic', 'Isotropic')).toBe('Angepasst');
  });

  it('falls back from a regional locale to its parent, English and the default', () => {
    registerLocale('es', { measurement: { area: 'Área' } });
    registerLocale('es-MX', { mean: 'Promedio' });
    registerLocale('en', { maximum: 'Maximum' });
    setLocale('es-mx');

    expect(getLocale()).toBe('es-MX');
    expect(translate('mean', 'Mean')).toBe('Promedio');
    expect(translate('measurement.area', 'Area')).toBe('Área');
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

  it.each(['en', 'de', 'es', 'fr', 'it', 'nl', 'pt'])(
    'formats measurements using the legacy convention for %s',
    (locale) => {
      setLocale(locale);
      expect(localizeNumber(1000000.09)).toBe('1 000 000,09');
      expect(localizeNumber(1000.9)).toBe('1 000,9');
      expect(localizeNumber(1000000)).toBe('1 000 000');
      expect(localizeNumber(0.012345678)).toBe('0,012');
      expect(localizeNumber(0.0001)).toBe('0');
      expect(localizeNumber(1.9999)).toBe('2');
      expect(localizeNumber(-1000.09)).toBe('-1 000,09');
    }
  );
});

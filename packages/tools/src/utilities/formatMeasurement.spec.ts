import { Enums } from '@cornerstonejs/core';
import { formatMeasurementValue } from './formatMeasurement';
import { setLocale } from './localization';
import { localizeUnit } from './localizeUnit';

afterEach(() => {
  setLocale('en');
});

it('formats calibrated length, area and volume units for display', () => {
  setLocale('it');
  expect(
    formatMeasurementValue(12.3456, `mm ${Enums.CalibrationTypes.PROJECTION}`)
  ).toBe('12,346 mm (proiett.)');
  expect(localizeUnit(`mm² ${Enums.CalibrationTypes.ERMF}`)).toBe(
    'mm² (proiett./stima)'
  );
  expect(localizeUnit(`mm³ ${Enums.CalibrationTypes.USER}`)).toBe('mm³ (man)');
  expect(localizeUnit('px²')).toBe('pix²');
  expect(localizeUnit('cm/sec')).toBe('cm/sec');
  expect(localizeUnit('mm Unknown')).toBe('mm Unknown');
});

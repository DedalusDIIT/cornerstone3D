import { Enums } from '@cornerstonejs/core';
import { translate } from './localization';

const calibrationKeys: Record<string, string> = {
  [Enums.CalibrationTypes.PROJECTION]: 'unit.mm_prj',
  [Enums.CalibrationTypes.ERMF]: 'unit.mm_est',
  [Enums.CalibrationTypes.USER]: 'unit.mm_man',
};

const calibrationLabels: Record<string, string> = {
  [Enums.CalibrationTypes.ERROR]: 'calibration.error',
  [Enums.CalibrationTypes.CALIBRATED]: 'calibration.calibrated',
  [Enums.CalibrationTypes.UNKNOWN]: 'calibration.unknown',
  'US Region': 'calibration.ultrasoundRegion',
};

/**
 * Formats a unit for display in the active locale without converting the
 * measurement or changing the stored unit. Recognizes mm, cm and px, with
 * optional ² or ³ powers and a space-separated calibration qualifier.
 *
 * Projection, ERMF and user calibration have special mm labels. Error,
 * calibrated, unknown and US Region qualifiers are translated separately;
 * other qualifiers are kept.
 * Unsupported unit strings (such as cm/sec) and empty inputs are unchanged.
 * Missing translations fall back to English and then the original text.
 * For example, in German, "mm² ERMF" becomes "mm² (prj/schätz)".
 *
 * @param unit - The stored unit and optional calibration qualifier.
 * @returns The localized display unit, or the original input if unsupported.
 */
export function localizeUnit(unit?: string): string {
  if (!unit) {
    return unit;
  }

  const match = /^(mm|cm|px)([²³]?)(?: (.+))?$/.exec(unit);
  if (!match) {
    return unit;
  }

  const [, baseUnit, power, calibration] = match;
  const key = baseUnit === 'mm' && calibrationKeys[calibration];

  if (key) {
    const localized = translate(key, unit);
    return localized.replace(/^mm/, `mm${power}`);
  }

  const unitKey =
    baseUnit === 'px' ? 'unit.pix' : baseUnit === 'cm' ? 'unit.cm' : 'unit.mm';
  const localizedBase = translate(unitKey, baseUnit);
  const localizedCalibration =
    calibration && calibrationLabels[calibration]
      ? translate(calibrationLabels[calibration], calibration)
      : calibration;
  return `${localizedBase}${power}${localizedCalibration ? ` ${localizedCalibration}` : ''}`;
}

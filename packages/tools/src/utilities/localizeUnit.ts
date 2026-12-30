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
 * Localizes known measurement units without changing stored unit values.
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

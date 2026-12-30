import { localizeNumber, translate } from './localization';
import { localizeUnit } from './localizeUnit';

export function formatMeasurementValue(value: number, unit?: string): string {
  return [localizeNumber(value), localizeUnit(unit)].filter(Boolean).join(' ');
}

export function formatMeasurementLabel(
  key: string,
  label: string,
  value: number,
  unit?: string
): string {
  return `${translate(key, label)}: ${formatMeasurementValue(value, unit)}`;
}

export function formatObliqueLabel(key: string, label: string): string {
  return `${translate(key, label)}: ${translate(
    'message.obliqueNotSupported',
    'Oblique not supported'
  )}`;
}

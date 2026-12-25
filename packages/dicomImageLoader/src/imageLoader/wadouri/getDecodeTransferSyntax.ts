import type { DataSet } from 'dicom-parser';

// getPixelData already swapped a big endian frame, so the decoder must see little endian.
export default function getDecodeTransferSyntax(dataSet: DataSet): string {
  const transferSyntax = dataSet.string('x00020010');
  return transferSyntax === '1.2.840.10008.1.2.2'
    ? '1.2.840.10008.1.2.1'
    : transferSyntax;
}

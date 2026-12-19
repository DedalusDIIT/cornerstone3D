import type { DataSet } from 'dicom-parser';
import { metaData } from '@cornerstonejs/core';
import { metadataForDataset } from './metaData/metaDataProvider';
import {
  extractOrientationFromDataset,
  extractPositionFromDataset,
  extractSpacingFromDataset,
  extractSliceThicknessFromDataset,
} from './metaData/extractPositioningFromDataset';

const entries = new Map<string, Record<string, unknown>>();

// Exact IDs only: never normalize these into the normal-rendering instance key.
function provider(type: string, imageId: unknown) {
  if (typeof imageId !== 'string') {
    return;
  }
  const modules = entries.get(imageId);
  // An empty module prevents lower-priority providers from guessing missing
  // values (or resolving a measurement ID to shared NATURALIZED metadata).
  return modules ? (modules[type] ?? {}) : undefined;
}

/** Install byte-derived metadata until this specific load is decached. */
export default function installMeasurementMetadata(
  imageId: string,
  dataSet: DataSet,
  frameNumber: number
): () => void {
  const shared = dataSet.elements.x52009229?.items?.[0]?.dataSet;
  const perFrameSequence = dataSet.elements.x52009230;
  const perFrame = perFrameSequence?.items?.[frameNumber - 1]?.dataSet;
  if (perFrameSequence && !perFrame) {
    throw new Error('Part 10 per-frame metadata is incomplete');
  }

  // Functional group macros carry frame-specific geometry and scaling.
  // Promote only these known macros, in root < shared < per-frame precedence.
  const macroFields = {
    x00289110: ['x00280030', 'x00180050', 'x00180088'], // Pixel Measures
    x00209116: ['x00200037'], // Plane Orientation
    x00209113: ['x00200032'], // Plane Position
    x00289145: ['x00281052', 'x00281053', 'x00281054'], // Pixel Value Transformation
    x00289132: ['x00281050', 'x00281051', 'x00281056', 'x00283010'], // Frame VOI LUT
  };
  const elements = {};
  for (const layer of [dataSet, shared, perFrame]) {
    if (!layer) {
      continue;
    }
    Object.assign(elements, layer.elements);
    for (const [tag, fields] of Object.entries(macroFields)) {
      if (layer.elements[tag]) {
        const macro = layer.elements[tag].items?.[0]?.dataSet;
        if (!macro) {
          throw new Error('Part 10 functional group metadata is incomplete');
        }
        // A selected macro replaces the whole macro, not just its nonempty
        // attributes. Never fill a missing per-frame value from another frame.
        fields.forEach((field) => delete elements[field]);
        Object.assign(elements, macro.elements);
      }
    }
  }
  const frame: DataSet = Object.assign(Object.create(dataSet), { elements });
  const modules: Record<string, unknown> = {};
  for (const type of [
    'imagePixelModule',
    'modalityLutModule',
    'generalSeriesModule',
    'generalImageModule',
    'sopCommonModule',
    'voiLutModule',
    'petSeriesModule',
    'calibrationModule',
    'transferSyntax',
  ]) {
    modules[type] = metadataForDataset(type, imageId, frame);
  }
  const transform = modules.modalityLutModule as {
    rescaleSlope?: number;
    rescaleIntercept?: number;
  };
  for (const [tag, field] of [
    ['x00281053', 'rescaleSlope'],
    ['x00281052', 'rescaleIntercept'],
  ] as const) {
    const element = frame.elements[tag];
    if (element && element.length > 16) {
      throw new Error('Part 10 rescale slope/intercept is invalid');
    }
    const raw = element
      ? Array.from(
          frame.byteArray.subarray(
            element.dataOffset,
            element.dataOffset + element.length
          ),
          (byte) => String.fromCharCode(byte)
        ).join('')
      : '';
    if (!raw || /^ *$/.test(raw)) {
      transform[field] = undefined;
    } else if (
      !/^ *[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)? *$/.test(raw) ||
      !Number.isFinite(Number(raw)) ||
      !Number.isFinite(transform[field])
    ) {
      throw new Error('Part 10 rescale slope/intercept is invalid');
    }
  }

  const orientation = extractOrientationFromDataset(frame);
  const spacing = extractSpacingFromDataset(frame);
  modules.imagePlaneModule = {
    rows: frame.uint16('x00280010'),
    columns: frame.uint16('x00280011'),
    frameOfReferenceUID: frame.string('x00200052'),
    imageOrientationPatient: orientation,
    rowCosines: orientation?.slice(0, 3),
    columnCosines: orientation?.slice(3, 6),
    imagePositionPatient: extractPositionFromDataset(frame),
    pixelSpacing: spacing,
    rowPixelSpacing: spacing?.[0],
    columnPixelSpacing: spacing?.[1],
    sliceThickness: extractSliceThicknessFromDataset(frame),
    // Unlike the legacy provider, do not manufacture 1mm spacing.
    usingDefaultValues: false,
  };
  entries.set(imageId, modules);
  metaData.addProvider(provider, Number.MAX_SAFE_INTEGER);
  return () => {
    if (entries.get(imageId) === modules) {
      entries.delete(imageId);
      if (!entries.size) {
        metaData.removeProvider(provider);
      }
    }
  };
}

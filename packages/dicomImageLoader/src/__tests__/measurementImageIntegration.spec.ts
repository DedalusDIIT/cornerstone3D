import {
  cache,
  getWebWorkerManager,
  metaData,
  utilities,
} from '@cornerstonejs/core';
import type { Types } from '@cornerstonejs/core';
import type { LoaderDecodeOptions, DICOMLoaderImageOptions } from '../types';
import { decodeImageFrame } from '../decodeImageFrameWorker';
import { loadMeasurementImageFromPart10 } from '../imageLoader/wadouri/loadImage';
// Test-only consumer integration: do not introduce a loader -> tools dependency.
import resolveMeasurementSource from '../../../tools/src/utilities/resolveMeasurementSource';
import RectangleROITool from '../../../tools/src/tools/annotation/RectangleROITool';
import {
  measurementSourceForTarget,
  measurementValue,
  registerMeasurementImageAssociation,
} from '../../../tools/src/utilities/measurementSourceForTarget';

// WASM imports cannot initialize in Jest. The native decoder, postprocessing,
// createImage, cache, metadata and measurement resolver below are all real.
jest.mock('../shared/decoders/decodeJPEGBaseline8Bit', () => jest.fn());
jest.mock('../shared/decoders/decodeJPEGLossless', () => jest.fn());
jest.mock('../shared/decoders/decodeJPEGLS', () => jest.fn());
jest.mock('../shared/decoders/decodeJPEG2000', () => jest.fn());
jest.mock('../shared/decoders/decodeHTJ2K', () => jest.fn());
jest.mock('../shared/decoders/decodeJPEGXL', () => jest.fn());

const sourceId = 'wadors:https://example.test/instances/1.2.3/frames/2';
const measurementId = 'measurement:isolated/frames/2';
const identity = {
  archive: 'test',
  studyInstanceUID: '1.2',
  seriesInstanceUID: '1.2.1',
  sopInstanceUID: '1.2.3',
  frameNumber: 2,
};

function element(tag: string, vr: string, value: string | Buffer): Buffer {
  let bytes = typeof value === 'string' ? Buffer.from(value, 'ascii') : value;
  if (bytes.length % 2) {
    bytes = Buffer.concat([bytes, Buffer.from([vr === 'UI' ? 0 : 32])]);
  }
  const long = ['OB', 'OW', 'SQ'].includes(vr);
  const header = Buffer.alloc(long ? 12 : 8);
  header.writeUInt16LE(parseInt(tag.slice(0, 4), 16), 0);
  header.writeUInt16LE(parseInt(tag.slice(4), 16), 2);
  header.write(vr, 4, 2, 'ascii');
  if (long) {
    header.writeUInt32LE(bytes.length, 8);
  } else {
    header.writeUInt16LE(bytes.length, 6);
  }
  return Buffer.concat([header, bytes]);
}

function us(tag: string, value: number): Buffer {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return element(tag, 'US', bytes);
}

function fd(tag: string, value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value);
  return element(tag, 'FD', bytes);
}

function ul(tag: string, value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return element(tag, 'UL', bytes);
}

function sequence(tag: string, items: Buffer[]): Buffer {
  return element(
    tag,
    'SQ',
    Buffer.concat(
      items.map((item) => {
        const header = Buffer.alloc(8);
        header.writeUInt16LE(0xfffe, 0);
        header.writeUInt16LE(0xe000, 2);
        header.writeUInt32LE(item.length, 4);
        return Buffer.concat([header, item]);
      })
    )
  );
}

/** Synthetic two-frame signed 12-bit CT. No patient identifiers or tokens. */
function part10(
  includeGeometry = true,
  includeScaling = true,
  omitRescale?: 'slope' | 'intercept',
  selectedSlope = '2',
  ultrasound = false,
  selectedIntercept = '-1024',
  modality = ultrasound ? 'US' : 'CT'
): Uint8Array {
  const transform = (slope: string, intercept: string) =>
    sequence('00289145', [
      Buffer.concat([
        ...(omitRescale === 'intercept'
          ? []
          : [element('00281052', 'DS', intercept)]),
        ...(omitRescale === 'slope' ? [] : [element('00281053', 'DS', slope)]),
      ]),
    ]);
  const shared = Buffer.concat([
    ...(includeGeometry
      ? [
          sequence('00289110', [element('00280030', 'DS', '3\\2')]),
          sequence('00209116', [
            element('00200037', 'DS', '0\\1\\0\\-1\\0\\0'),
          ]),
        ]
      : []),
    ...(includeScaling ? [transform('3', '-1')] : []),
  ]);
  const selected = Buffer.concat([
    ...(includeGeometry
      ? [sequence('00209113', [element('00200032', 'DS', '10\\20\\30')])]
      : []),
    ...(includeScaling ? [transform(selectedSlope, selectedIntercept)] : []),
  ]);
  // Frame 2 uses 12-bit signed representations (3996 => -100).
  const pixels = Buffer.alloc(16);
  [1, 2, 3, 4, 3996, 10, 20, 200].forEach((v, i) =>
    pixels.writeUInt16LE(v, 2 * i)
  );
  const preamble = Buffer.alloc(132);
  preamble.write('DICM', 128);
  return new Uint8Array(
    Buffer.concat([
      preamble,
      element('00020010', 'UI', '1.2.840.10008.1.2.1'),
      element('00080016', 'UI', '1.2.840.10008.5.1.4.1.1.2.1'),
      element('00080018', 'UI', identity.sopInstanceUID),
      element('00080060', 'CS', modality),
      element('0020000d', 'UI', identity.studyInstanceUID),
      element('0020000e', 'UI', identity.seriesInstanceUID),
      element('00200052', 'UI', '1.2.4'),
      us('00280002', 1),
      element('00280004', 'CS', 'MONOCHROME2'),
      element('00280008', 'IS', '2'),
      us('00280010', 2),
      us('00280011', 2),
      us('00280100', 16),
      us('00280101', 12),
      us('00280102', 11),
      us('00280103', 1),
      ...(ultrasound
        ? [
            sequence('00186011', [
              Buffer.concat([
                ul('00186018', 0),
                ul('0018601a', 0),
                ul('0018601c', 1),
                ul('0018601e', 1),
                us('00186024', 3),
                us('00186026', 3),
                fd('0018602c', 0.1),
                fd('0018602e', 0.2),
              ]),
            ]),
          ]
        : []),
      ...(includeScaling
        ? [
            ...(omitRescale === 'intercept'
              ? []
              : [element('00281052', 'DS', '9')]),
            ...(omitRescale === 'slope'
              ? []
              : [element('00281053', 'DS', '9')]),
          ]
        : []),
      sequence('52009229', [shared]),
      sequence('52009230', [
        includeScaling ? transform('4', '-2') : Buffer.alloc(0),
        selected,
      ]),
      element('7fe00010', 'OW', pixels),
    ])
  );
}

describe('Part 10 measurement image real decode and resolver integration', () => {
  beforeEach(() => {
    // Replace only worker transport: execute the actual native worker decoder
    // and its sign-extension / modality-rescale postprocessing in-process.
    jest
      .spyOn(getWebWorkerManager(), 'executeTask')
      .mockImplementation(async (_worker, _task, input) => {
        const args = input as {
          imageFrame: Types.IImageFrame;
          transferSyntax: string;
          pixelData: Uint8Array;
          decodeConfig: LoaderDecodeOptions;
          options: DICOMLoaderImageOptions;
        };
        return decodeImageFrame(
          args.imageFrame,
          args.transferSyntax,
          args.pixelData,
          args.decodeConfig,
          args.options
        );
      });
    cache.pinImage(measurementId, 'integration');
  });

  afterEach(() => {
    cache.unpinImage(measurementId, 'integration');
    if (cache.getImageLoadObject(measurementId)) {
      cache.removeImageLoadObject(measurementId);
    }
    jest.restoreAllMocks();
  });

  it('installs byte-derived ultrasound-region calibration on the decoded measurement image', async () => {
    const image = await loadMeasurementImageFromPart10(
      measurementId,
      part10(false, false, undefined, '2', true),
      { sourceImageId: sourceId, ...identity }
    ).promise;
    expect(image.calibration.sequenceOfUltrasoundRegions).toMatchObject([
      {
        regionLocationMinX0: 0,
        regionLocationMaxX1: 1,
        physicalUnitsXDirection: 3,
        physicalUnitsYDirection: 3,
        physicalDeltaX: 0.1,
        physicalDeltaY: 0.2,
      },
    ]);
  });

  it('uses only byte-derived signed pixels, per-frame scaling and geometry with a distinct ID', async () => {
    const conflicting = {
      imagePixelModule: {
        pixelRepresentation: 0,
        bitsStored: 16,
        rows: 99,
        columns: 99,
      },
      modalityLutModule: { rescaleSlope: 100, rescaleIntercept: 500 },
      imagePlaneModule: {
        rowPixelSpacing: 99,
        columnPixelSpacing: 99,
        imagePositionPatient: [0, 0, 0],
      },
      generalSeriesModule: {
        modality: 'PT',
        studyInstanceUID: 'wrong',
        seriesInstanceUID: 'wrong',
      },
      generalImageModule: { sopInstanceUID: 'wrong' },
      naturalized: { PixelRepresentation: 0 },
    };
    const sourceProvider = (type: string, id: unknown) =>
      id === sourceId ? conflicting[type] : undefined;
    metaData.addProvider(sourceProvider, 10000);
    try {
      const image = await loadMeasurementImageFromPart10(
        measurementId,
        part10(),
        { sourceImageId: sourceId, ...identity }
      ).promise;
      expect(image.imageId).toBe(measurementId);
      expect(image.imageFrame.imageId).toBe(measurementId);
      const decodedPixels = image.getPixelData();
      expect(decodedPixels.buffer.byteLength).toBe(decodedPixels.byteLength);
      expect(image.sizeInBytes).toBe(decodedPixels.byteLength);
      expect(image.data).toBeUndefined();
      expect(Array.from(image.getPixelData())).toEqual([
        -1224, -1004, -984, -624,
      ]);
      expect(image).toMatchObject({
        rows: 2,
        columns: 2,
        slope: 2,
        intercept: -1024,
      });
      expect(image.preScale).toMatchObject({ scaled: true });
      expect(metaData.get('imagePixelModule', measurementId)).toMatchObject({
        pixelRepresentation: 1,
        bitsStored: 12,
        rows: 2,
        columns: 2,
      });
      expect(metaData.get('modalityLutModule', measurementId)).toMatchObject({
        rescaleSlope: 2,
        rescaleIntercept: -1024,
      });
      expect(metaData.get('imagePlaneModule', measurementId)).toMatchObject({
        rowCosines: [0, 1, 0],
        columnCosines: [-1, 0, 0],
        imagePositionPatient: [10, 20, 30],
        rowPixelSpacing: 3,
        columnPixelSpacing: 2,
      });
      expect(metaData.get('generalSeriesModule', measurementId)).toMatchObject({
        modality: 'CT',
        studyInstanceUID: identity.studyInstanceUID,
        seriesInstanceUID: identity.seriesInstanceUID,
      });
      expect(metaData.get('generalImageModule', measurementId)).toMatchObject({
        sopInstanceUID: identity.sopInstanceUID,
      });
      const displayedData = {
        ...utilities.getImageDataMetadata(image),
        metadata: { Modality: 'CT', FrameOfReferenceUID: '1.2.4' },
      };
      const result = resolveMeasurementSource(
        {
          getCurrentImageId: () => sourceId,
          getCornerstoneImage: () => ({ imageId: sourceId }),
          getImageData: () => displayedData as unknown as Types.IImageData,
        },
        sourceId,
        {
          fullFrame: true,
          displayed: { imageId: sourceId, identity },
          dicom: { imageId: measurementId, identity },
        }
      );
      expect(result).toMatchObject({
        kind: 'dicom',
        imageId: measurementId,
        isPreScaled: true,
        units: 'HU',
        slope: 2,
        intercept: -1024,
      });
      expect(result.fallbackReason).toBeUndefined();
      expect(Array.from(result.imageData.voxelManager.getScalarData())).toEqual(
        [-1224, -1004, -984, -624]
      );
      for (const [type, value] of Object.entries(conflicting)) {
        expect(metaData.get(type, sourceId)).toBe(value);
      }
      cache.unpinImage(measurementId, 'integration');
      cache.removeImageLoadObject(measurementId);
      expect(metaData.get('imagePixelModule', measurementId)).toBeUndefined();
    } finally {
      metaData.removeProvider(sourceProvider);
    }
  });

  it('recalculates an existing rectangle from decoded DICOM without changing the displayed image', async () => {
    const displayedId =
      'https://example.test/instances/1.2.3/frames/2/rendered';
    const targetId = `imageId:${displayedId}`;
    const jpegModules = {
      imagePlaneModule: {
        rowCosines: [0, 1, 0],
        columnCosines: [-1, 0, 0],
        imagePositionPatient: [10, 20, 30],
        rowPixelSpacing: 3,
        columnPixelSpacing: 2,
        frameOfReferenceUID: '1.2.4',
      },
      imagePixelModule: {
        photometricInterpretation: 'MONOCHROME2',
        bitsAllocated: 8,
      },
      generalSeriesModule: { modality: 'CT' },
    };
    const jpegProvider = (type: string, id: unknown) =>
      id === displayedId ? jpegModules[type] : undefined;
    metaData.addProvider(jpegProvider, 10000);
    try {
      const jpeg = {
        imageId: displayedId,
        rows: 2,
        columns: 2,
        width: 2,
        height: 2,
      } as Types.IImage;
      const displayed = {
        ...utilities.getImageDataMetadata(jpeg),
        metadata: { Modality: 'CT', FrameOfReferenceUID: '1.2.4' },
        hasPixelSpacing: true,
        imageData: {
          worldToIndex: ([x, y]: number[]) => [(y - 20) / 2, (10 - x) / 3, 0],
        },
        voxelManager: utilities.VoxelManager.createImageVoxelManager({
          width: 2,
          height: 2,
          scalarData: new Uint8Array([40, 50, 60, 70]),
        }),
      };
      const viewport = {
        element: document.createElement('div'),
        getCurrentImageId: jest.fn(() => displayedId),
        getCornerstoneImage: () => ({ imageId: displayedId }),
        getCurrentImageIdIndex: () => 1,
        getImageIds: () => [displayedId],
        hasImageURI: () => true,
        getViewReferenceId: () => targetId,
        getImageData: () => displayed,
        worldToCanvas: ([x, y]: number[]) => [y, -x],
        canvasToWorld: ([x, y]: number[]) => [-y, x, 30],
        setStack: jest.fn(),
        render: jest.fn(),
      };
      const annotation = {
        data: {
          cachedStats: { [targetId]: {} },
          handles: {
            points: [
              [10, 20, 30],
              [10, 22, 30],
              [7, 20, 30],
              [7, 22, 30],
            ],
          },
        },
        invalidated: false,
        metadata: {
          referencedImageId: displayedId,
          viewPlaneNormal: [0, 0, 1],
        },
      };
      const tool = new RectangleROITool();
      tool.getTargetImageData = () => displayed as unknown as Types.IImageData;
      let loaded = false;
      const pendingImage = loadMeasurementImageFromPart10(
        measurementId,
        part10(),
        { sourceImageId: sourceId, ...identity }
      ).promise.then((image) => {
        loaded = true;
        return image;
      });
      tool._calculateCachedStats(annotation, [0, 0, 1], [0, 1, 0], {
        viewport,
      });
      expect(loaded).toBe(false);
      expect(annotation.data.cachedStats[targetId].mean).toBe(55);

      const image = await pendingImage;
      expect(image.imageId).toBe(measurementId);
      const unregister = registerMeasurementImageAssociation(
        viewport as unknown as Types.IViewport,
        {
          fullFrame: true,
          displayed: { imageId: displayedId, identity },
          dicom: { imageId: measurementId, identity },
        }
      );
      try {
        annotation.invalidated = true;
        tool._calculateCachedStats(annotation, [0, 0, 1], [0, 1, 0], {
          viewport,
        });
        expect(annotation.data.cachedStats[targetId].mean).toBe(-959);
        expect(viewport.getCurrentImageId()).toBe(displayedId);
        expect(viewport.getImageData()).toBe(displayed);
        expect(viewport.setStack).not.toHaveBeenCalled();
        expect(viewport.render).not.toHaveBeenCalled();
      } finally {
        unregister();
      }
    } finally {
      metaData.removeProvider(jpegProvider);
    }
  });

  it('leaves absent geometry unknown instead of guessing spacing or orientation', async () => {
    await loadMeasurementImageFromPart10(measurementId, part10(false), {
      sourceImageId: sourceId,
      ...identity,
    }).promise;
    expect(metaData.get('imagePlaneModule', measurementId)).toMatchObject({
      rowPixelSpacing: undefined,
      columnPixelSpacing: undefined,
      imagePositionPatient: undefined,
      rowCosines: undefined,
      columnCosines: undefined,
    });
    const result = resolveMeasurementSource(
      {
        getCurrentImageId: () => sourceId,
        getCornerstoneImage: () => ({ imageId: sourceId }),
        getImageData: () =>
          ({
            metadata: { Modality: 'CT' },
          }) as Types.IImageData,
      },
      sourceId,
      {
        fullFrame: true,
        displayed: { imageId: sourceId, identity },
        dicom: { imageId: measurementId, identity },
      }
    );
    expect(result).toMatchObject({
      kind: 'displayed',
      fallbackReason: 'incomplete-source',
    });
  });

  it.each([
    ['MR', 'slope'],
    ['MR', 'intercept'],
    ['US', 'slope'],
    ['US', 'intercept'],
  ] as const)(
    'preserves the incomplete %s rescale %s for source validation',
    async (modality, missing) => {
      const image = await loadMeasurementImageFromPart10(
        measurementId,
        part10(true, true, missing, '2', false, '-1024', modality),
        { sourceImageId: sourceId, ...identity }
      ).promise;
      expect(image.slope).toBe(missing === 'slope' ? undefined : 2);
      expect(image.intercept).toBe(missing === 'intercept' ? undefined : -1024);
      const displayed = {
        ...utilities.getImageDataMetadata(image),
        metadata: { Modality: modality, FrameOfReferenceUID: '1.2.4' },
      };
      const viewport = {
        getCurrentImageId: () => sourceId,
        getCornerstoneImage: () => ({ imageId: sourceId }),
        getCurrentImageIdIndex: () => 1,
        getImageIds: () => [sourceId],
        hasImageURI: () => true,
        getImageData: () => displayed,
      } as unknown as Types.IViewport;
      const unregister = registerMeasurementImageAssociation(viewport, {
        fullFrame: true,
        displayed: { imageId: sourceId, identity },
        dicom: { imageId: measurementId, identity },
      });
      try {
        expect(
          measurementSourceForTarget(viewport, `imageId:${sourceId}`)
        ).toMatchObject({
          kind: 'displayed',
          fallbackReason: 'unsupported-scaling',
        });
      } finally {
        unregister();
      }
    }
  );

  it('does not manufacture absent rescale attributes from rendering defaults', async () => {
    const image = await loadMeasurementImageFromPart10(
      measurementId,
      part10(true, false),
      { sourceImageId: sourceId, ...identity }
    ).promise;
    expect(metaData.get('modalityLutModule', measurementId)).toMatchObject({
      rescaleSlope: undefined,
      rescaleIntercept: undefined,
    });
    expect(image.slope).toBeUndefined();
    expect(image.intercept).toBeUndefined();
    expect(Array.from(image.getPixelData())).toEqual([-100, 10, 20, 200]);
    expect(image.preScale?.scaled).not.toBe(true);
  });

  it.each([
    ['intercept', '1', 1, 0, [-100, 10, 20, 200], false],
    ['intercept', '2', 2, 0, [-200, 20, 40, 400], true],
    ['slope', '2', 1, -1024, [-1124, -1014, -1004, -824], true],
  ] as const)(
    'loads and scales a frame with a missing rescale %s using the legacy default',
    async (missing, selectedSlope, slope, intercept, pixels, preScaled) => {
      const image = await loadMeasurementImageFromPart10(
        measurementId,
        part10(true, true, missing, selectedSlope),
        { sourceImageId: sourceId, ...identity }
      ).promise;

      expect(metaData.get('modalityLutModule', measurementId)).toMatchObject({
        rescaleSlope: missing === 'slope' ? undefined : slope,
        rescaleIntercept: missing === 'intercept' ? undefined : intercept,
      });
      expect(image).toMatchObject({ slope, intercept });
      expect(Array.from(image.getPixelData())).toEqual(pixels);
      expect(image.preScale?.scaled === true).toBe(preScaled);

      const displayed = {
        ...utilities.getImageDataMetadata(image),
        metadata: { Modality: 'CT', FrameOfReferenceUID: '1.2.4' },
      };
      const viewport = {
        getCurrentImageId: () => sourceId,
        getCornerstoneImage: () => ({ imageId: sourceId }),
        getCurrentImageIdIndex: () => 1,
        getImageIds: () => [sourceId],
        hasImageURI: () => true,
        getImageData: () => displayed,
      };
      const typedViewport = viewport as unknown as Types.IViewport;
      const unregister = registerMeasurementImageAssociation(typedViewport, {
        fullFrame: true,
        displayed: { imageId: sourceId, identity },
        dicom: { imageId: measurementId, identity },
      });
      try {
        const source = measurementSourceForTarget(
          typedViewport,
          `imageId:${sourceId}`
        );
        expect(source).toBeDefined();
        if (!source) {
          throw new Error('Measurement source was not resolved');
        }
        expect(source.kind).toBe('dicom');
        expect(measurementValue(source, image.getPixelData()[0])).toBe(
          pixels[0]
        );
        expect(viewport.getCurrentImageId()).toBe(sourceId);
      } finally {
        unregister();
      }
    }
  );

  it.each([
    ['2junk', '-1024'],
    ['2\\3', '-1024'],
    ['0x10', '-1024'],
    ['1e999', '-1024'],
    ['not-a-number', '-1024'],
    ['2', '-1024junk'],
    ['2', 'Infinity'],
    ['\t2', '-1024'],
    ['2\n', '-1024'],
    ['2 3', '-1024'],
    ['12345678901234567', '-1024'],
  ])(
    'rejects malformed present rescale DS values %s / %s',
    async (slope, intercept) => {
      await expect(
        loadMeasurementImageFromPart10(
          measurementId,
          part10(true, true, undefined, slope, false, intercept),
          { sourceImageId: sourceId, ...identity }
        ).promise
      ).rejects.toThrow('Part 10 rescale slope/intercept is invalid');
    }
  );

  it.each([
    [' +2.5e+0 ', ' -1.024E3 ', 2.5, -1024],
    ['.5', '+1.', 0.5, 1],
  ])(
    'accepts valid decimal strings %s / %s',
    async (slope, intercept, expectedSlope, expectedIntercept) => {
      const image = await loadMeasurementImageFromPart10(
        measurementId,
        part10(true, true, undefined, slope, false, intercept),
        { sourceImageId: sourceId, ...identity }
      ).promise;
      expect(image.slope).toBe(expectedSlope);
      expect(image.intercept).toBe(expectedIntercept);
    }
  );

  it.each([
    ['', ''],
    ['  ', ' '],
  ])('treats blank rescale values as absent', async (slope, intercept) => {
    const image = await loadMeasurementImageFromPart10(
      measurementId,
      part10(true, true, undefined, slope, false, intercept),
      { sourceImageId: sourceId, ...identity }
    ).promise;
    expect(image.slope).toBeUndefined();
    expect(image.intercept).toBeUndefined();
    expect(metaData.get('modalityLutModule', measurementId)).toMatchObject({
      rescaleSlope: undefined,
      rescaleIntercept: undefined,
    });
  });
});

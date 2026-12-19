import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import {
  cache,
  Enums,
  eventTarget,
  metaData,
  utilities,
} from '@cornerstonejs/core';
import type { Types } from '@cornerstonejs/core';
import ProbeTool from '../tools/annotation/ProbeTool';
import RectangleROITool from '../tools/annotation/RectangleROITool';
import { annotationRenderingEngine } from '../stateManagement/annotation/AnnotationRenderingEngine';
import {
  getCalibratedLengthUnitsAndScale,
  getCalibratedProbeUnitsAndValue,
} from './getCalibratedUnits';
import {
  getViewportMeasurementStats,
  getViewportMeasurementStatsData,
  measurementSourceForTarget,
  measurementROICalibration,
  measurementValue,
  measurementVoxelManager,
  registerMeasurementImageAssociation,
  setViewportMeasurementStats,
} from './measurementSourceForTarget';

const displayedId = 'displayed:ultrasound-measurement';
const measurementId = 'measurement:ultrasound-frame';
const targetId = `imageId:${displayedId}`;
const sourcePin = 'ultrasound-measurement-test';
const identity = {
  archive: 'archive',
  studyInstanceUID: 'study',
  seriesInstanceUID: 'series',
  sopInstanceUID: 'sop',
  frameNumber: 1,
};

const ultrasoundCalibration = {
  sequenceOfUltrasoundRegions: [
    {
      regionLocationMinX0: 0,
      regionLocationMaxX1: 1,
      regionLocationMinY0: 0,
      regionLocationMaxY1: 1,
      regionDataType: 1,
      physicalUnitsXDirection: 3,
      physicalUnitsYDirection: 3,
      physicalDeltaX: 0.1,
      physicalDeltaY: 0.2,
    },
    {
      regionLocationMinX0: 0,
      regionLocationMaxX1: 1,
      regionLocationMinY0: 0,
      regionLocationMaxY1: 1,
      regionDataType: 1,
      physicalUnitsXDirection: 4,
      physicalUnitsYDirection: 3,
      physicalDeltaX: 0.1,
      physicalDeltaY: 0.2,
    },
  ],
};

function createFixture(
  options: {
    displayColumns?: number;
    sourceCalibration?: unknown;
    displayCalibration?: unknown;
    displayHasPixelSpacing?: boolean;
    modality?: string;
    color?: boolean;
    intercept?: number;
    plane?: Record<string, unknown>;
    slope?: number;
  } = {}
) {
  const { displayColumns = 2 } = options;
  const sourceCalibration = Object.prototype.hasOwnProperty.call(
    options,
    'sourceCalibration'
  )
    ? options.sourceCalibration
    : ultrasoundCalibration;
  const pixels = Int16Array.from([10, 20, 30, 40]);
  const image = {
    imageId: measurementId,
    rows: 2,
    columns: 2,
    width: 2,
    height: 2,
    sizeInBytes: pixels.byteLength,
    rowPixelSpacing: undefined,
    columnPixelSpacing: undefined,
    color: options.color ?? false,
    numberOfComponents: options.color ? 3 : 1,
    imageQualityStatus: Enums.ImageQualityStatus.FULL_RESOLUTION,
    imageQualityPending: false,
    calibration: sourceCalibration ?? {},
    slope: options.slope,
    intercept: options.intercept,
    preScale: { enabled: false, scaled: false },
    getPixelData: () => pixels,
    voxelManager: utilities.VoxelManager.createImageVoxelManager({
      width: 2,
      height: 2,
      scalarData: pixels,
    }),
  } as unknown as Types.IImage;

  const modules = {
    imagePlaneModule: options.plane ?? {},
    imagePixelModule: {
      photometricInterpretation: options.color ? 'RGB' : 'MONOCHROME2',
      rows: 2,
      columns: 2,
      bitsAllocated: 16,
    },
    generalSeriesModule: {
      modality: options.modality ?? 'US',
      studyInstanceUID: identity.studyInstanceUID,
      seriesInstanceUID: identity.seriesInstanceUID,
    },
    generalImageModule: { sopInstanceUID: identity.sopInstanceUID },
  };
  const provider = (type: string, imageId: unknown) =>
    imageId === measurementId ? modules[type] : undefined;
  metaData.addProvider(provider, 10000);
  cache.putImageSync(measurementId, image);
  cache.pinImage(measurementId, sourcePin);

  const displayedVtk = vtkImageData.newInstance();
  displayedVtk.setDimensions(displayColumns, 2, 1);
  displayedVtk.setDirection(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]));
  displayedVtk.setSpacing(1, 1, 1);
  displayedVtk.setOrigin(0, 0, 0);
  const displayed = {
    dimensions: [displayColumns, 2, 1],
    direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    spacing: [1, 1, 1],
    origin: [0, 0, 0],
    imageData: displayedVtk,
    scalarData: Uint8Array.from({ length: displayColumns * 2 }, (_, i) => i),
    metadata: { Modality: 'US', FrameOfReferenceUID: 'frame' },
    hasPixelSpacing: options.displayHasPixelSpacing ?? false,
    calibration: options.displayCalibration ?? {
      sequenceOfUltrasoundRegions: [],
    },
    voxelManager: utilities.VoxelManager.createImageVoxelManager({
      width: displayColumns,
      height: 2,
      scalarData: Uint8Array.from({ length: displayColumns * 2 }, (_, i) => i),
    }),
  };
  const viewport = {
    id: 'viewport:ultrasound-measurement',
    element: document.createElement('div'),
    getCurrentImageId: () => displayedId,
    getCurrentImageIdIndex: () => 0,
    getImageIds: () => [displayedId],
    hasImageURI: () => true,
    getImageData: () => displayed,
    getViewReferenceId: () => targetId,
    worldToCanvas: ([x, y]: Types.Point3) => [x, y],
    canvasToWorld: ([x, y]: Types.Point2) => [x, y, 0],
  };
  const unregister = registerMeasurementImageAssociation(
    viewport as unknown as Types.IViewport,
    {
      fullFrame: true,
      displayed: { imageId: displayedId, identity },
      dicom: { imageId: measurementId, identity },
    }
  );

  return {
    image,
    pixels,
    displayed,
    viewport,
    unregister,
    cleanup: () => {
      unregister();
      cache.unpinImage(measurementId, sourcePin);
      if (cache.getImageLoadObject(measurementId)) {
        cache.removeImageLoadObject(measurementId);
      }
      metaData.removeProvider(provider);
    },
  };
}

function probeAt(
  fixture: ReturnType<typeof createFixture>,
  point: Types.Point3
) {
  const tool = new ProbeTool();
  const annotation = {
    data: {
      cachedStats: { [targetId]: {} },
      handles: { points: [point] },
    },
    invalidated: false,
    metadata: { referencedImageId: displayedId },
  };
  tool._calculateCachedStats(
    annotation,
    undefined,
    { viewport: fixture.viewport, renderingEngineId: 'test' } as never,
    undefined,
    true
  );
  return annotation.data.cachedStats[targetId];
}

describe('measurementSourceForTarget ultrasound full-frame source', () => {
  it('isolates viewport stats and refreshes on association and cache lifecycle changes', () => {
    const renderSpy = jest
      .spyOn(annotationRenderingEngine, 'renderViewport')
      .mockImplementation(() => {});
    const fixture = createFixture();
    const viewportA = fixture.viewport as unknown as Types.IViewport;
    const viewportB = {
      ...fixture.viewport,
      id: 'viewport:ultrasound-measurement-b',
      element: document.createElement('div'),
    } as unknown as Types.IViewport;
    const annotation = {
      data: { cachedStats: { [targetId]: { value: 'persisted' } } },
    };
    let unregisterB: (() => void) | undefined;

    try {
      renderSpy.mockClear();
      unregisterB = registerMeasurementImageAssociation(viewportB, {
        fullFrame: true,
        displayed: { imageId: displayedId, identity },
        dicom: { imageId: measurementId, identity },
      });
      expect(renderSpy).toHaveBeenCalledWith(viewportB.element);

      setViewportMeasurementStats(annotation, viewportA, targetId, {
        value: 'viewport-a',
      });
      setViewportMeasurementStats(annotation, viewportB, targetId, {
        value: 'viewport-b',
      });
      expect(
        getViewportMeasurementStats(annotation, viewportA, targetId)
      ).toEqual({ value: 'viewport-a' });
      expect(
        getViewportMeasurementStats(annotation, viewportB, targetId)
      ).toEqual({ value: 'viewport-b' });
      expect(
        getViewportMeasurementStatsData(annotation, viewportA, [targetId])
          .cachedStats[targetId]
      ).toEqual({ value: 'viewport-a' });
      expect(Object.keys(annotation.data.cachedStats)).toEqual([targetId]);
      expect(annotation.data.cachedStats[targetId]).toEqual({
        value: 'viewport-b',
      });

      renderSpy.mockClear();
      eventTarget.dispatchEvent(
        new CustomEvent(Enums.Events.IMAGE_CACHE_IMAGE_REMOVED, {
          detail: { imageId: measurementId },
        })
      );
      expect(renderSpy).toHaveBeenCalledWith(viewportA.element);
      expect(renderSpy).toHaveBeenCalledWith(viewportB.element);
      expect(
        getViewportMeasurementStats(annotation, viewportA, targetId)
      ).toBeUndefined();
      expect(
        getViewportMeasurementStats(annotation, viewportB, targetId)
      ).toBeUndefined();

      renderSpy.mockClear();
      unregisterB();
      unregisterB = undefined;
      expect(renderSpy).toHaveBeenCalledWith(viewportB.element);
      expect(
        getViewportMeasurementStats(annotation, viewportB, targetId)
      ).toBeUndefined();
    } finally {
      unregisterB?.();
      fixture.cleanup();
      renderSpy.mockRestore();
    }
  });

  it('uses spatial region calibration only when all rectangle corners fit', () => {
    const region = {
      regionLocationMinX0: 0.2,
      regionLocationMaxX1: 0.8,
      regionLocationMinY0: 0.2,
      regionLocationMaxY1: 0.8,
      regionDataType: 1,
      physicalUnitsXDirection: 3,
      physicalUnitsYDirection: 3,
      physicalDeltaX: 0.1,
      physicalDeltaY: 0.2,
    };
    const fixture = createFixture({
      sourceCalibration: { sequenceOfUltrasoundRegions: [region] },
      displayCalibration: { sequenceOfUltrasoundRegions: [] },
    });
    try {
      const source = measurementSourceForTarget(
        fixture.viewport as unknown as Types.IViewport,
        targetId
      );
      if (!source) {
        throw new Error('DICOM ultrasound source was not resolved');
      }

      // These are opposite corners and both lie in the region. The remaining
      // two corners of this rotated rectangle lie outside it.
      const corners: Types.Point3[] = [
        [0.21, 0.21, 0],
        [0.9101219, 0.5, 0],
        [0.0898781, 0.5, 0],
        [0.79, 0.79, 0],
      ];
      const legacyPair = measurementROICalibration(
        source,
        fixture.displayed as unknown as Types.IImageData,
        [corners[0], corners[3]]
      );
      expect(legacyPair).toMatchObject({
        unit: 'mm',
        areaUnit: 'mm²',
        isSpatialUltrasound: true,
      });

      const allCorners = measurementROICalibration(
        source,
        fixture.displayed as unknown as Types.IImageData,
        corners
      );
      expect(allCorners).toMatchObject({
        unit: 'px',
        areaUnit: 'px²',
        scale: 1,
        scaleY: 1,
      });

      const rectangleTool = new RectangleROITool();
      rectangleTool.getTargetImageData = () =>
        fixture.displayed as unknown as Types.IImageData;
      rectangleTool.configuration.statsCalculator = {
        statsCallback: jest.fn(),
        getStatistics: () => ({
          mean: { value: 1 },
          min: { value: 1 },
          max: { value: 1 },
          stdDev: { value: 0 },
          array: [],
        }),
      };
      const annotation = {
        data: {
          cachedStats: { [targetId]: {} },
          handles: { points: corners },
        },
        invalidated: false,
        metadata: { viewPlaneNormal: [0, 0, 1] },
      };
      rectangleTool._calculateCachedStats(annotation, [0, 0, 1], [0, 1, 0], {
        viewport: fixture.viewport,
      } as never);
      expect(annotation.data.cachedStats[targetId].areaUnit).toBe('px²');
    } finally {
      fixture.cleanup();
    }
  });

  it('uses grayscale DICOM pixels while preserving displayed ROI calibration', () => {
    const displayedCalibration = {
      sequenceOfUltrasoundRegions: [
        {
          regionLocationMinX0: 0,
          regionLocationMaxX1: 1,
          regionLocationMinY0: 0,
          regionLocationMaxY1: 1,
          regionDataType: 1,
          physicalUnitsXDirection: 3,
          physicalUnitsYDirection: 3,
          physicalDeltaX: 0.25,
          physicalDeltaY: 0.5,
        },
      ],
    };
    const fixture = createFixture({
      displayCalibration: displayedCalibration,
      displayHasPixelSpacing: true,
    });
    try {
      const source = measurementSourceForTarget(
        fixture.viewport as unknown as Types.IViewport,
        targetId
      );
      expect(source).toMatchObject({
        kind: 'dicom',
        modality: 'US',
        imageId: measurementId,
      });
      expect(source).toBeDefined();
      if (!source) {
        throw new Error('DICOM ultrasound source was not resolved');
      }
      expect(source.imageData.calibration).toBe(displayedCalibration);
      expect(source.imageData.hasPixelSpacing).toBe(true);
      expect(Array.from(source.imageData.voxelManager.getScalarData())).toEqual(
        [10, 20, 30, 40]
      );
      expect(measurementVoxelManager(source).getAtIJKPoint([1, 1, 0])).toBe(40);
      expect(measurementValue(source, 30)).toBe(30);

      const roiCalibration = getCalibratedLengthUnitsAndScale(
        source.imageData,
        [
          [0, 0, 0],
          [1, 1, 0],
        ]
      );
      expect(roiCalibration).toMatchObject({
        unit: 'mm',
        areaUnit: 'mm²',
        scale: 0.4,
        scaleY: 0.2,
      });

      const tool = new RectangleROITool();
      tool.getTargetImageData = () =>
        fixture.displayed as unknown as Types.IImageData;
      const annotation = {
        data: {
          cachedStats: { [targetId]: {} },
          handles: {
            points: [
              [0, 0, 0],
              [1, 0, 0],
              [0, 1, 0],
              [1, 1, 0],
            ],
          },
        },
        invalidated: false,
        metadata: {
          referencedImageId: displayedId,
          viewPlaneNormal: [0, 0, 1],
        },
      };
      tool._calculateCachedStats(annotation, [0, 0, 1], [0, 1, 0], {
        viewport: fixture.viewport,
      } as never);
      expect(annotation.data.cachedStats[targetId]).toMatchObject({
        mean: 25,
        min: 10,
        max: 40,
        areaUnit: 'mm²',
        Modality: 'US',
      });
      expect(annotation.data.cachedStats[targetId].area).toBeCloseTo(12.5);
      expect(fixture.viewport.getCurrentImageId()).toBe(displayedId);
      expect(fixture.viewport.getImageData()).toBe(fixture.displayed);
    } finally {
      fixture.cleanup();
    }
  });

  it('uses pixels without usable source regions and preserves displayed calibration and pixel units', () => {
    const displayedCalibration = {
      sequenceOfUltrasoundRegions: [
        {
          regionLocationMinX0: 0,
          regionLocationMaxX1: 1,
          regionLocationMinY0: 0,
          regionLocationMaxY1: 1,
          regionDataType: 1,
          physicalUnitsXDirection: 4,
          physicalUnitsYDirection: -1,
          physicalDeltaX: 0.5,
          physicalDeltaY: 0.25,
        },
      ],
    };
    const sourceRegionsWithoutDataType = {
      sequenceOfUltrasoundRegions: [0, 1].map((delta) => ({
        regionLocationMinX0: 0,
        regionLocationMaxX1: 1,
        regionLocationMinY0: 0,
        regionLocationMaxY1: 1,
        physicalUnitsXDirection: 3,
        physicalUnitsYDirection: 3,
        physicalDeltaX: 0.1 + delta / 10,
        physicalDeltaY: 0.2 + delta / 10,
      })),
    };
    const fixture = createFixture({
      sourceCalibration: sourceRegionsWithoutDataType,
      displayCalibration: displayedCalibration,
    });
    try {
      const source = measurementSourceForTarget(
        fixture.viewport as unknown as Types.IViewport,
        targetId
      );
      expect(source).toMatchObject({ kind: 'dicom', modality: 'US' });
      if (!source) {
        throw new Error('DICOM ultrasound source was not resolved');
      }
      expect(source.imageData.calibration).toBe(displayedCalibration);
      expect(source.imageData.hasPixelSpacing).toBe(false);
      expect(Array.from(source.imageData.voxelManager.getScalarData())).toEqual(
        [10, 20, 30, 40]
      );
      expect(
        getCalibratedLengthUnitsAndScale(source.imageData, [
          [0, 0, 0],
          [1, 1, 0],
        ]).areaUnit
      ).toBe('px²');
      expect(
        getCalibratedProbeUnitsAndValue(source.imageData, [[1, 1, 0]])
      ).toMatchObject({
        units: ['seconds', 'mV'],
        values: [0.5, 0.25],
      });
    } finally {
      fixture.cleanup();
    }
  });

  it('applies US linear rescale to raw probe pixels, but not region coordinates', () => {
    const rawFixture = createFixture({
      sourceCalibration: {
        sequenceOfUltrasoundRegions: [
          {
            regionLocationMinX0: 0,
            regionLocationMaxX1: 0,
            regionLocationMinY0: 0,
            regionLocationMaxY1: 0,
            regionDataType: 1,
            physicalUnitsXDirection: 3,
            physicalUnitsYDirection: 3,
            physicalDeltaX: 0.1,
            physicalDeltaY: 0.2,
          },
        ],
      },
      slope: 2,
      intercept: 5,
    });
    try {
      expect(probeAt(rawFixture, [1, 1, 0])).toMatchObject({
        value: 85,
        modalityUnit: 'raw',
        Modality: 'US',
      });
    } finally {
      rawFixture.cleanup();
    }

    const calibratedFixture = createFixture({
      sourceCalibration: { sequenceOfUltrasoundRegions: [] },
      displayCalibration: {
        sequenceOfUltrasoundRegions: [
          {
            regionLocationMinX0: 0,
            regionLocationMaxX1: 1,
            regionLocationMinY0: 0,
            regionLocationMaxY1: 1,
            regionDataType: 1,
            physicalUnitsXDirection: 4,
            physicalUnitsYDirection: 3,
            physicalDeltaX: 0.1,
            physicalDeltaY: 0.2,
          },
        ],
      },
      slope: 2,
      intercept: 5,
    });
    try {
      expect(probeAt(calibratedFixture, [1, 1, 0])).toMatchObject({
        value: [0.1, 0.2],
        modalityUnit: ['seconds', 'cm'],
        Modality: 'US',
      });
    } finally {
      calibratedFixture.cleanup();
    }
  });

  it('falls back when the application-supplied image identity differs', () => {
    const fixture = createFixture();
    try {
      fixture.unregister();
      const unregister = registerMeasurementImageAssociation(
        fixture.viewport as unknown as Types.IViewport,
        {
          fullFrame: true,
          displayed: { imageId: displayedId, identity },
          dicom: {
            imageId: measurementId,
            identity: { ...identity, sopInstanceUID: 'other' },
          },
        }
      );
      try {
        expect(
          measurementSourceForTarget(
            fixture.viewport as unknown as Types.IViewport,
            targetId
          )
        ).toMatchObject({
          kind: 'displayed',
          fallbackReason: 'identity-mismatch',
        });
      } finally {
        unregister();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it.each([
    [
      'different frame dimensions',
      { displayColumns: 3 },
      'incompatible-geometry',
    ],
    ['color pixels', { color: true }, 'incomplete-source'],
  ] as const)(
    'falls back to the displayed pixels for %s',
    (_description, fixtureOptions, expectedReason) => {
      const fixture = createFixture(fixtureOptions);
      try {
        expect(
          measurementSourceForTarget(
            fixture.viewport as unknown as Types.IViewport,
            targetId
          )
        ).toMatchObject({
          kind: 'displayed',
          fallbackReason: expectedReason,
        });
      } finally {
        fixture.cleanup();
      }
    }
  );

  it.each([
    ['orientation', { rowCosines: [0, 1, 0] }],
    ['position', { imagePositionPatient: [5, 0, 0] }],
    ['row pixel spacing', { rowPixelSpacing: 2 }],
  ] as const)(
    'rejects a partial source plane with conflicting %s',
    (_description, plane) => {
      const fixture = createFixture({ plane });
      try {
        expect(
          measurementSourceForTarget(
            fixture.viewport as unknown as Types.IViewport,
            targetId
          )
        ).toMatchObject({
          kind: 'displayed',
          fallbackReason: 'incompatible-geometry',
        });
      } finally {
        fixture.cleanup();
      }
    }
  );

  it('allows absent plane fields when known partial source geometry matches', () => {
    const fixture = createFixture({ plane: { rowCosines: [1, 0, 0] } });
    try {
      expect(
        measurementSourceForTarget(
          fixture.viewport as unknown as Types.IViewport,
          targetId
        )
      ).toMatchObject({ kind: 'dicom', modality: 'US' });
    } finally {
      fixture.cleanup();
    }
  });

  it.each([
    ['slope', Number.NaN, 0],
    ['slope', Number.POSITIVE_INFINITY, 0],
    ['slope', Number.NEGATIVE_INFINITY, 0],
    ['intercept', 1, Number.NaN],
    ['intercept', 1, Number.POSITIVE_INFINITY],
    ['intercept', 1, Number.NEGATIVE_INFINITY],
  ] as const)(
    'falls back for a non-finite US rescale %s (%s)',
    (_attribute, slope, intercept) => {
      const fixture = createFixture({ slope, intercept });
      try {
        expect(
          measurementSourceForTarget(
            fixture.viewport as unknown as Types.IViewport,
            targetId
          )
        ).toMatchObject({
          kind: 'displayed',
          fallbackReason: 'unsupported-scaling',
        });
      } finally {
        fixture.cleanup();
      }
    }
  );
});

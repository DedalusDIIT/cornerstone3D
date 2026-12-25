import { cache, Enums, metaData, utilities } from '@cornerstonejs/core';
import ProbeTool from '../src/tools/annotation/ProbeTool';
import RectangleROITool from '../src/tools/annotation/RectangleROITool';
import CircleROITool from '../src/tools/annotation/CircleROITool';
import {
  measurementSourceForTarget,
  registerMeasurementImageAssociation,
} from '../src/utilities/measurementSourceForTarget';

jest.mock('@cornerstonejs/core', () => {
  const actual = jest.requireActual('@cornerstonejs/core');
  return {
    ...actual,
    utilities: {
      ...actual.utilities,
      getViewportsWithImageURI: jest.fn(),
    },
  };
});

describe('DICOM measurement source in pixel and ROI tools', () => {
  const displayedId = 'https://example.test/instances/sop/frames/2/rendered';
  const dicomId = 'wadors:https://example.test/instances/sop/frames/2';
  const targetId = `imageId:${displayedId}`;
  const identity = {
    archive: 'archive',
    studyInstanceUID: 'study',
    seriesInstanceUID: 'series',
    sopInstanceUID: 'sop',
    frameNumber: 2,
  };
  let association;
  let viewport;
  let displayed;
  let source;
  let modules;
  let unregister;

  beforeEach(() => {
    const scalarData = Int16Array.from({ length: 25 }, (_, i) => i - 12);
    source = {
      imageId: dicomId,
      sizeInBytes: scalarData.byteLength,
      rows: 5,
      columns: 5,
      width: 5,
      height: 5,
      color: false,
      numberOfComponents: 1,
      imageQualityStatus: Enums.ImageQualityStatus.FULL_RESOLUTION,
      slope: 2,
      intercept: -100,
      preScale: { enabled: false, scaled: false },
      voxelManager: utilities.VoxelManager.createImageVoxelManager({
        width: 5,
        height: 5,
        scalarData,
      }),
    };
    modules = {
      imagePlaneModule: {
        rowCosines: [1, 0, 0],
        columnCosines: [0, 1, 0],
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        imagePositionPatient: [0, 0, 0],
        columnPixelSpacing: 1,
        rowPixelSpacing: 1,
        columns: 5,
        rows: 5,
        frameOfReferenceUID: 'for',
      },
      imagePixelModule: {
        photometricInterpretation: 'MONOCHROME2',
        bitsAllocated: 16,
      },
      generalSeriesModule: {
        modality: 'CT',
        studyInstanceUID: 'study',
        seriesInstanceUID: 'series',
      },
      generalImageModule: { sopInstanceUID: 'sop' },
    };
    jest.spyOn(metaData, 'get').mockImplementation((type) => modules[type]);
    cache.putImageSync(dicomId, source);
    cache.pinImage(dicomId, 'test');
    const geometry = utilities.getImageDataMetadata(source);
    displayed = {
      ...geometry,
      metadata: { Modality: 'CT', FrameOfReferenceUID: 'for' },
      hasPixelSpacing: true,
      imageData: { worldToIndex: ([x, y, z]) => [x, y, z] },
      voxelManager: { getAtIJKPoint: ([x, y]) => 40 + x + 5 * y },
    };
    viewport = {
      element: document.createElement('div'),
      getCurrentImageId: jest.fn(() => displayedId),
      getCornerstoneImage: jest.fn(() => ({ imageId: displayedId })),
      getCurrentImageIdIndex: () => 1,
      getImageIds: () => [displayedId],
      hasImageURI: () => true,
      getImageData: () => displayed,
      worldToCanvas: ([x, y]) => [x, y],
      canvasToWorld: ([x, y]) => [x, y, 0],
      setStack: jest.fn(),
      render: jest.fn(),
    };
    utilities.getViewportsWithImageURI.mockReturnValue([viewport]);
    association = {
      displayed: { imageId: displayedId, identity: { ...identity } },
      dicom: { imageId: dicomId, identity: { ...identity } },
      fullFrame: true,
    };
    unregister = registerMeasurementImageAssociation(viewport, association);
  });

  afterEach(() => {
    unregister?.();
    if (cache.getImage(dicomId)) {
      cache.removeImageLoadObject(dicomId, { force: true });
    } else if (cache.isImagePinned(dicomId)) {
      cache.unpinImage(dicomId, 'test');
    }
    jest.restoreAllMocks();
  });

  function annotation(points) {
    return {
      data: { cachedStats: { [targetId]: {} }, handles: { points } },
      invalidated: false,
      metadata: {
        referencedImageId: displayedId,
        viewPlaneNormal: [0, 0, 1],
      },
    };
  }

  function probe(point) {
    const tool = new ProbeTool();
    tool.getTargetImageData = () => displayed;
    const item = annotation([point]);
    tool._calculateCachedStats(item, {}, { viewport });
    return item.data.cachedStats[targetId];
  }

  function rectangle() {
    const tool = new RectangleROITool();
    tool.getTargetImageData = () => displayed;
    tool.configuration.storePointData = true;
    const item = annotation([
      [1, 1, 0],
      [3, 1, 0],
      [1, 3, 0],
      [3, 3, 0],
    ]);
    tool._calculateCachedStats(item, [0, 0, 1], [0, 1, 0], { viewport });
    return item.data.cachedStats[targetId];
  }

  function circle() {
    const tool = new CircleROITool();
    tool.getTargetImageData = () => displayed;
    tool.configuration.storePointData = true;
    const item = annotation([
      [2, 2, 0],
      [3, 2, 0],
    ]);
    tool._calculateCachedStats(item, viewport, {}, {});
    return item.data.cachedStats[targetId];
  }

  it.each([
    ['Probe', () => probe([1, 1, 0])],
    ['RectangleROI', rectangle],
    ['CircleROI', circle],
  ])('does not sample the wrong loaded frame in %s', (_name, calculate) => {
    viewport.getCornerstoneImage.mockReturnValue({ imageId: 'jpeg:previous' });
    const stats = calculate();
    expect(stats?.value).toBeUndefined();
    expect(stats?.mean).toBeUndefined();
    expect(stats?.max).toBeUndefined();
    expect(viewport.getCurrentImageId()).toBe(displayedId);
  });

  it('probes a signed DICOM value with its own slope and intercept', () => {
    expect(probe([1, 1, 0])).toMatchObject({
      index: [1, 1, 1],
      value: -112,
      modalityUnit: 'HU',
    });
    expect(viewport.getCurrentImageId()).toBe(displayedId);
    expect(viewport.getImageData()).toBe(displayed);
    expect(viewport.setStack).not.toHaveBeenCalled();
    expect(viewport.render).not.toHaveBeenCalled();
  });

  it('does not rescale an already scaled DICOM voxel twice', () => {
    source.preScale = { enabled: true, scaled: true };
    expect(probe([1, 1, 0])).toMatchObject({ value: -6, modalityUnit: 'HU' });
    expect(rectangle().mean).toBeCloseTo(0);
    expect(circle().mean).toBeCloseTo(0);
  });

  it('resamples each value before computing ROI statistics for a negative slope', () => {
    source.slope = -2;
    expect(probe([1, 1, 0]).value).toBe(-88);
    const result = rectangle();
    expect(result.mean).toBeCloseTo(-100);
    expect(result.min).toBe(-112);
    expect(result.max).toBe(-88);
    expect(result.pointsInShape.map((point) => point.value)).toContain(-112);
  });

  it('uses the DICOM source scaling and units for PET', () => {
    modules.generalSeriesModule.modality = 'PT';
    modules.petSeriesModule = { units: 'BQML' };
    source.preScale = { enabled: true, scaled: true };
    expect(probe([1, 1, 0])).toMatchObject({
      value: -6,
      modalityUnit: 'BQML',
    });
    expect(rectangle().modalityUnit).toBe('BQML');
    source.preScale.scalingParameters = { suvbw: 3 };
    expect(probe([1, 1, 0])).toMatchObject({
      value: -6,
      modalityUnit: 'SUV',
    });
    expect(circle().modalityUnit).toBe('SUV');
  });

  it('does not read an out-of-bounds pixel', () => {
    const getAt = jest.spyOn(source.voxelManager, 'getAtIJKPoint');
    expect(probe([7, 1, 0]).value).toBeUndefined();
    expect(getAt).not.toHaveBeenCalled();
  });

  it('samples a rectangle from DICOM values, with matching geometry and units', () => {
    const result = rectangle();
    expect(result.mean).toBeCloseTo(-100);
    expect(result.min).toBe(-112);
    expect(result.max).toBe(-88);
    expect(result.area).toBeCloseTo(4);
    expect(result.modalityUnit).toBe('HU');
    expect(result.pointsInShape).toHaveLength(9);
    expect(
      result.pointsInShape.map((point) => point.value).sort((a, b) => a - b)
    ).toEqual([-112, -110, -108, -102, -100, -98, -92, -90, -88]);
  });

  it('samples a circle from DICOM values, not the displayed JPEG values', () => {
    const result = circle();
    expect(result.mean).toBeCloseTo(-100);
    expect(result.min).toBe(-110);
    expect(result.max).toBe(-90);
    expect(result.modalityUnit).toBe('HU');
    expect(result.pointsInShape).toHaveLength(5);
  });

  it('preserves displayed calibration when choosing DICOM pixels', () => {
    displayed.hasPixelSpacing = false;
    expect(rectangle().areaUnit).toBe('px\u00b2');
    expect(circle().areaUnit).toBe('px\u00b2');
  });

  it('uses the last matching DICOM ultrasound region in millimeters for ROI measurements', () => {
    modules.generalSeriesModule.modality = 'US';
    displayed.hasPixelSpacing = false;
    source.calibration = {
      sequenceOfUltrasoundRegions: [0.1, 0.3].map((delta) => ({
        regionLocationMinX0: 0,
        regionLocationMaxX1: 4,
        regionLocationMinY0: 0,
        regionLocationMaxY1: 4,
        physicalUnitsXDirection: 3,
        physicalUnitsYDirection: 3,
        physicalDeltaX: delta,
        physicalDeltaY: delta + 0.1,
      })),
    };
    const result = rectangle();
    expect(result.areaUnit).toBe('mm²');
    expect(result.area).toBeCloseTo(48);
    expect(result.mean).toBeCloseTo(-100);
    expect(circle().areaUnit).toBe('mm²');
    expect(circle().area).toBeCloseTo(12 * Math.PI);
    expect(circle().perimeter).toBeCloseTo(22.10349, 4);
    expect(viewport.getCurrentImageId()).toBe(displayedId);
  });

  it('uses native ultrasound regions for rectangle and anisotropic circle areas', () => {
    unregister();
    displayed.metadata.Modality = 'US';
    displayed.hasPixelSpacing = false;
    displayed.calibration = {
      sequenceOfUltrasoundRegions: [
        {
          regionLocationMinX0: 0,
          regionLocationMaxX1: 4,
          regionLocationMinY0: 0,
          regionLocationMaxY1: 4,
          physicalUnitsXDirection: 3,
          physicalUnitsYDirection: 3,
          physicalDeltaX: 0.3,
          physicalDeltaY: 0.4,
        },
      ],
    };
    expect(rectangle().areaUnit).toBe('mm²');
    expect(rectangle().area).toBeCloseTo(48);
    expect(circle().areaUnit).toBe('mm²');
    expect(circle().area).toBeCloseTo(12 * Math.PI);
  });

  it('keeps measurements in pixels when a handle is outside the ultrasound region', () => {
    unregister();
    displayed.metadata.Modality = 'US';
    displayed.hasPixelSpacing = false;
    displayed.calibration = {
      sequenceOfUltrasoundRegions: [
        {
          regionLocationMinX0: 0,
          regionLocationMaxX1: 2.5,
          regionLocationMinY0: 0,
          regionLocationMaxY1: 4,
          physicalUnitsXDirection: 3,
          physicalUnitsYDirection: 3,
          physicalDeltaX: 0.3,
          physicalDeltaY: 0.4,
        },
      ],
    };
    expect(circle().areaUnit).toBe('px²');
    expect(rectangle().areaUnit).toBe('px²');
  });

  it('falls back to pixel area outside valid regions and preserves explicit display calibration', () => {
    modules.generalSeriesModule.modality = 'US';
    displayed.hasPixelSpacing = false;
    source.calibration = {
      sequenceOfUltrasoundRegions: [
        {
          regionLocationMinX0: 0,
          regionLocationMaxX1: 2,
          regionLocationMinY0: 0,
          regionLocationMaxY1: 2,
          physicalUnitsXDirection: 3,
          physicalUnitsYDirection: 3,
          physicalDeltaX: 0.1,
          physicalDeltaY: 0.2,
        },
      ],
    };
    expect(rectangle()).toMatchObject({ areaUnit: 'px²', area: 4 });
    source.calibration.sequenceOfUltrasoundRegions[0].regionLocationMaxX1 = 4;
    source.calibration.sequenceOfUltrasoundRegions[0].regionLocationMaxY1 = 4;
    source.calibration.sequenceOfUltrasoundRegions[0].physicalDeltaX = 0;
    expect(rectangle()).toMatchObject({ areaUnit: 'px²', area: 4 });
    source.calibration.sequenceOfUltrasoundRegions[0].physicalDeltaX = 0.1;
    displayed.calibration = { type: Enums.CalibrationTypes.USER, scale: 2 };
    expect(rectangle()).toMatchObject({ areaUnit: 'px² User', area: 1 });
  });

  it('falls back to existing displayed pixels after release or incompatible geometry', () => {
    unregister();
    expect(probe([1, 1, 0]).value).toBe(46);
    expect(rectangle().mean).toBeCloseTo(52);
    expect(circle().mean).toBeCloseTo(52);
    unregister = registerMeasurementImageAssociation(viewport, association);
    displayed.dimensions = [4, 5, 1];
    expect(probe([1, 1, 0]).value).toBe(46);
    expect(rectangle().mean).toBeCloseTo(52);
  });

  it('keeps color, unsupported scaling and ECG on the old path', () => {
    source.color = true;
    expect(probe([1, 1, 0]).value).toBe(46);
    source.color = false;
    source.modalityLUT = { lut: [1, 2], firstValueMapped: 0 };
    expect(measurementSourceForTarget(viewport, targetId).fallbackReason).toBe(
      'unsupported-scaling'
    );
    expect(probe([1, 1, 0]).value).toBe(46);
    source.modalityLUT = undefined;
    source.slope = undefined;
    expect(probe([1, 1, 0]).value).toBe(46);
    source.slope = 2;
    modules.generalSeriesModule.modality = 'US';
    expect(measurementSourceForTarget(viewport, targetId).kind).toBe('dicom');
    expect(probe([1, 1, 0]).value).toBe(-112);
    modules.generalSeriesModule.modality = 'ECG';
    expect(measurementSourceForTarget(viewport, targetId).kind).toBe(
      'displayed'
    );
  });

  it('scopes registrations by viewport and safely releases replaced associations', () => {
    const releaseOld = unregister;
    const releaseNew = registerMeasurementImageAssociation(
      viewport,
      association
    );
    releaseOld();
    expect(measurementSourceForTarget(viewport, targetId).kind).toBe('dicom');
    const otherViewport = { ...viewport };
    expect(measurementSourceForTarget(otherViewport, targetId)).toMatchObject({
      kind: 'displayed',
      fallbackReason: 'no-association',
      imageId: displayedId,
    });
    expect(
      measurementSourceForTarget(viewport, 'volumeId:other')
    ).toBeUndefined();
    viewport.getCurrentMode = () => 'volume';
    expect(measurementSourceForTarget(viewport, targetId)).toBeUndefined();
    viewport.getCurrentMode = () => 'stack';
    expect(measurementSourceForTarget(viewport, targetId).kind).toBe('dicom');
    releaseNew();
    expect(measurementSourceForTarget(viewport, targetId)).toMatchObject({
      kind: 'displayed',
      fallbackReason: 'no-association',
      imageId: displayedId,
    });
  });
});

import { cache, Enums, metaData, utilities } from '@cornerstonejs/core';
import resolveMeasurementSource from '../src/utilities/resolveMeasurementSource';

describe('measurement source resolution', () => {
  const displayedId = 'https://example.test/instances/sop/frames/2/rendered';
  const dicomId = 'wadors:https://example.test/instances/sop/frames/2';
  const identity = {
    archive: 'archive-a',
    studyInstanceUID: 'study',
    seriesInstanceUID: 'series',
    sopInstanceUID: 'sop',
    frameNumber: 2,
  };
  let association;
  let displayedData;
  let viewport;
  let source;
  let modules;

  beforeEach(() => {
    const scalarData = new Int16Array([-100, 10, 20, 200]);
    source = {
      imageId: dicomId,
      sizeInBytes: scalarData.byteLength,
      rows: 2,
      columns: 2,
      width: 2,
      height: 2,
      color: false,
      numberOfComponents: 1,
      imageQualityStatus: Enums.ImageQualityStatus.FULL_RESOLUTION,
      slope: 2,
      intercept: -1024,
      preScale: { enabled: false, scaled: false },
      voxelManager: utilities.VoxelManager.createImageVoxelManager({
        width: 2,
        height: 2,
        scalarData,
      }),
    };
    modules = {
      imagePlaneModule: {
        rowCosines: [0, 1, 0],
        columnCosines: [-1, 0, 0],
        imageOrientationPatient: [0, 1, 0, -1, 0, 0],
        imagePositionPatient: [10, 20, 30],
        columnPixelSpacing: 2,
        rowPixelSpacing: 3,
        columns: 2,
        rows: 2,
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
    cache.pinImage(dicomId, 'measurement');
    const geometry = utilities.getImageDataMetadata(source);
    displayedData = {
      ...geometry,
      metadata: { Modality: 'CT', FrameOfReferenceUID: 'for' },
      calibration: { scale: 2 },
      imageData: { worldToIndex: jest.fn() },
      voxelManager: { getAtIJKPoint: () => 55 },
    };
    viewport = {
      getCurrentImageId: jest.fn(() => displayedId),
      getCornerstoneImage: jest.fn(() => ({ imageId: displayedId })),
      getImageData: jest.fn(() => displayedData),
      setStack: jest.fn(),
      render: jest.fn(),
    };
    association = {
      displayed: { imageId: displayedId, identity: { ...identity } },
      dicom: { imageId: dicomId, identity: { ...identity } },
      fullFrame: true,
    };
  });

  afterEach(() => {
    if (cache.getImage(dicomId)) {
      cache.removeImageLoadObject(dicomId, { force: true });
    } else if (cache.isImagePinned(dicomId)) {
      cache.unpinImage(dicomId, 'measurement');
    }
    jest.restoreAllMocks();
  });

  it('uses retained DICOM pixels and their geometry without changing the display', () => {
    const result = resolveMeasurementSource(viewport, displayedId, association);

    expect(result.kind).toBe('dicom');
    expect(result.imageId).toBe(dicomId);
    expect(result.imageData.voxelManager.getAtIJKPoint([1, 0, 0])).toBe(10);
    const index = result.imageData.imageData.worldToIndex([10, 22, 30]);
    expect(index[0]).toBeCloseTo(1);
    expect(index[1]).toBeCloseTo(0);
    expect(index[2]).toBeCloseTo(0);
    expect(
      result.imageData.imageData.getPointData().getScalars().getData()
    ).toBe(source.voxelManager.getScalarData());
    expect(result.imageData.calibration).toBe(displayedData.calibration);
    expect(viewport.getCurrentImageId()).toBe(displayedId);
    expect(viewport.getImageData()).toBe(displayedData);
    expect(viewport.setStack).not.toHaveBeenCalled();
    expect(viewport.render).not.toHaveBeenCalled();
  });

  it('does not resolve either source while the requested frame differs from the loaded image', () => {
    viewport.getCornerstoneImage.mockReturnValue({ imageId: 'jpeg:previous' });
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
    ).toBeUndefined();
    expect(resolveMeasurementSource(viewport, displayedId)).toBeUndefined();
    expect(viewport.getImageData).not.toHaveBeenCalled();
  });

  it('accepts an opaque displayed ID for a later explicitly qualified DICOM frame', () => {
    const opaqueId = 'displayed:opaque';
    viewport.getCurrentImageId.mockReturnValue(opaqueId);
    viewport.getCornerstoneImage.mockReturnValue({ imageId: opaqueId });
    association.displayed.imageId = opaqueId;
    expect(resolveMeasurementSource(viewport, opaqueId, association).kind).toBe(
      'dicom'
    );
    association.dicom.imageId = 'measurement:unqualified';
    expect(
      resolveMeasurementSource(viewport, opaqueId, association).fallbackReason
    ).toBe('identity-mismatch');
    association.displayed.imageId = `${opaqueId}?frame=3`;
    viewport.getCurrentImageId.mockReturnValue(association.displayed.imageId);
    viewport.getCornerstoneImage.mockReturnValue({
      imageId: association.displayed.imageId,
    });
    association.dicom.imageId = dicomId;
    expect(
      resolveMeasurementSource(
        viewport,
        association.displayed.imageId,
        association
      ).fallbackReason
    ).toBe('identity-mismatch');
  });

  it.each([
    '?frame=2#view?frame=3',
    '?frame=2&view=other?frame=3',
    '?frame=2&view=/frames/3',
    '?frameNumber=2&simpleFrameList=2#frames/3',
  ])('ignores non-selector query values and fragments %s', (suffix) => {
    const qualifiedId = `measurement:opaque${suffix}`;
    cache.putImageSync(qualifiedId, { ...source, imageId: qualifiedId });
    cache.pinImage(qualifiedId, 'measurement');
    association.dicom.imageId = qualifiedId;
    try {
      expect(
        resolveMeasurementSource(viewport, displayedId, association).kind
      ).toBe('dicom');
    } finally {
      cache.removeImageLoadObject(qualifiedId, { force: true });
    }
  });

  it('rejects conflicting genuine frame selectors even when one matches', () => {
    association.dicom.imageId = 'measurement:opaque?frame=2&frameNumber=3';
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('identity-mismatch');
  });

  it('uses validated display geometry without constructing an absent ultrasound plane', () => {
    modules.generalSeriesModule.modality = 'US';
    displayedData.metadata.Modality = 'US';
    modules.imagePlaneModule = undefined;
    const result = resolveMeasurementSource(viewport, displayedId, association);
    expect(result.kind).toBe('dicom');
    expect(result.imageData.spacing).toBe(displayedData.spacing);
  });

  it.each([
    [undefined, 'HU'],
    [' HU ', 'HU'],
    ['OD', 'OD'],
    ['US', undefined],
    ['', undefined],
  ])(
    'uses CT rescale type %s for its measurement unit',
    (rescaleType, unit) => {
      modules.modalityLutModule = { rescaleType };
      const result = resolveMeasurementSource(
        viewport,
        displayedId,
        association
      );
      expect(result.rescaledUnits).toBe(unit);
      expect(result.units).toBe('raw');
    }
  );

  it('returns source-specific scaling state, slope, intercept and units', () => {
    source.modalityLUT = { firstValueMapped: 0, lut: [1, 2] };
    let result = resolveMeasurementSource(viewport, displayedId, association);
    expect(result).toMatchObject({
      modality: 'CT',
      slope: 2,
      intercept: -1024,
      isPreScaled: false,
      isSuvScaled: false,
      units: 'raw',
      rescaledUnits: 'HU',
      modalityLUT: source.modalityLUT,
    });

    source.preScale = {
      enabled: true,
      scaled: true,
      scalingParameters: { modality: 'PT', suvbw: 3 },
    };
    modules.generalSeriesModule.modality = 'PT';
    result = resolveMeasurementSource(viewport, displayedId, association);
    expect(result).toMatchObject({
      modality: 'PT',
      isPreScaled: true,
      isSuvScaled: true,
      units: 'SUV',
      rescaledUnits: 'SUV',
    });
  });

  it('uses the displayed target when no DICOM association exists', () => {
    const result = resolveMeasurementSource(viewport, displayedId);
    expect(result).toMatchObject({
      kind: 'displayed',
      imageId: displayedId,
      imageData: displayedData,
      fallbackReason: 'no-association',
    });
  });

  it.each([
    'archive',
    'studyInstanceUID',
    'seriesInstanceUID',
    'sopInstanceUID',
    'frameNumber',
  ])('rejects a mismatched %s', (field) => {
    association.dicom.identity[field] = field === 'frameNumber' ? 1 : 'other';
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
    ).toMatchObject({
      kind: 'displayed',
      fallbackReason: 'identity-mismatch',
    });
  });

  it('does not use an association from an earlier viewport image', () => {
    viewport.getCurrentImageId.mockReturnValue('jpeg:frame-3');
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
    ).toBeUndefined();
  });

  it('rejects a frame number that disagrees with either image ID', () => {
    association.dicom.imageId = dicomId.replace('/frames/2', '/frames/1');
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('identity-mismatch');
    association.dicom.imageId = dicomId;
    association.displayed.identity.frameNumber = 1;
    association.dicom.identity.frameNumber = 1;
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('identity-mismatch');
  });

  it('falls back after release, eviction or forced removal', () => {
    cache.unpinImage(dicomId, 'measurement');
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('not-retained');
    cache.removeImageLoadObject(dicomId);
    cache.pinImage(dicomId, 'measurement');
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('not-available');
    cache.unpinImage(dicomId, 'measurement');
    cache.putImageSync(dicomId, source);
    cache.pinImage(dicomId, 'measurement');
    cache.removeImageLoadObject(dicomId, { force: true });
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
    ).toMatchObject({
      kind: 'displayed',
      fallbackReason: 'not-retained',
    });
  });

  it('falls back when the released frame is actually evicted by cache pressure', () => {
    const previousLimit = cache.getMaxCacheSize();
    const otherId = 'other-image';
    try {
      cache.unpinImage(dicomId, 'measurement');
      cache.setMaxCacheSize(source.sizeInBytes);
      cache.putImageSync(otherId, {
        imageId: otherId,
        sizeInBytes: source.sizeInBytes,
      });
      expect(cache.getImage(dicomId)).toBeUndefined();
      cache.pinImage(dicomId, 'measurement');
      expect(
        resolveMeasurementSource(viewport, displayedId, association)
          .fallbackReason
      ).toBe('not-available');
    } finally {
      if (cache.getImage(otherId)) {
        cache.removeImageLoadObject(otherId, { force: true });
      }
      cache.setMaxCacheSize(previousLimit);
    }
  });

  it('rejects partial, pending and color sources', () => {
    source.imageQualityStatus = Enums.ImageQualityStatus.SUBRESOLUTION;
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('incomplete-source');
    source.imageQualityStatus = Enums.ImageQualityStatus.FULL_RESOLUTION;
    source.imageQualityPending = true;
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('incomplete-source');
    source.imageQualityPending = false;
    source.color = true;
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('incomplete-source');
  });

  it('rejects resized or misaligned grids instead of guessing coordinates', () => {
    displayedData.dimensions = [1, 2, 1];
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('incompatible-geometry');
    displayedData.dimensions = [2, 2, 1];
    displayedData.origin = [9, 20, 30];
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('incompatible-geometry');
  });

  it('requires an application-confirmed uncropped frame and reliable source metadata', () => {
    association.fullFrame = false;
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('identity-mismatch');
    association.fullFrame = true;
    delete modules.imagePlaneModule.imagePositionPatient;
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('incomplete-source');
    modules.imagePlaneModule.imagePositionPatient = [10, 20, 30];
    modules.generalImageModule.sopInstanceUID = 'different';
    expect(
      resolveMeasurementSource(viewport, displayedId, association)
        .fallbackReason
    ).toBe('incomplete-source');
  });
});

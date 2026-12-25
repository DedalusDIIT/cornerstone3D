import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import { expect, it } from '@jest/globals';
import { utilities } from '@cornerstonejs/core';
import type { Types } from '@cornerstonejs/core';
import ProbeTool from './ProbeTool';
import CircleROITool from './CircleROITool';
import RectangleROITool from './RectangleROITool';
import * as measurementSources from '../../utilities/measurementSourceForTarget';
import * as calibratedUnits from '../../utilities/getCalibratedUnits';
import { getCircleMeasurementCalibration } from '../../utilities/getCircleMeasurementGeometry';
import type { MeasurementSource } from '../../utilities/resolveMeasurementSource';

const imageId = 'test:current';
const target = `imageId:${imageId}`;
const region = {
  regionLocationMinX0: 0,
  regionLocationMaxX1: 63,
  regionLocationMinY0: 0,
  regionLocationMaxY1: 63,
  regionDataType: 1,
  physicalUnitsXDirection: 3,
  physicalUnitsYDirection: 3,
  physicalDeltaX: 0.1,
  physicalDeltaY: 0.2,
};

function fixture(
  modality = 'US',
  calibration: Partial<Types.IImageCalibration> = {
    sequenceOfUltrasoundRegions: [region],
  },
  depth = 1
) {
  const vtk = vtkImageData.newInstance();
  vtk.setDimensions(64, 64, depth);
  vtk.setDirection(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]));
  vtk.setSpacing([2, 1, 1]);
  vtk.setOrigin([0, 0, 0]);
  const scalarData = new Uint8Array(64 * 64).fill(7);
  const image: Types.IImageData = {
    dimensions: [64, 64, depth],
    direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    spacing: [2, 1, 1],
    origin: [0, 0, 0],
    imageData: vtk,
    metadata: { Modality: modality, FrameOfReferenceUID: 'test-frame' },
    hasPixelSpacing: false,
    calibration: calibration as Types.IImageCalibration,
    scalarData,
    voxelManager: utilities.VoxelManager.createImageVoxelManager({
      width: 64,
      height: 64,
      scalarData,
    }),
  };
  const viewport = {
    element: document.createElement('div'),
    getCurrentImageId: () => imageId,
    getCornerstoneImage: () => ({ imageId }),
    getCurrentImageIdIndex: () => 6,
    getImageIds: () => [imageId],
    hasImageURI: () => true,
    getImageData: () => image,
    worldToCanvas: ([x, y]) => [x / 2, y],
    canvasToWorld: ([x, y]) => [x * 2, y, 0],
  };
  return { image, viewport };
}

function annotation(
  points,
  key = target,
  metadata: { viewPlaneNormal?: number[] } = { viewPlaneNormal: [0, 0, 1] }
) {
  return {
    data: {
      cachedStats: { [key]: {} } as Record<string, Record<string, unknown>>,
      handles: { points },
    },
    invalidated: false,
    metadata: { referencedImageId: imageId, ...metadata },
  };
}

function run(tool, ann, viewport) {
  tool.isSuvScaled = () => false;
  if (tool instanceof ProbeTool) {
    tool._calculateCachedStats(ann, undefined, { viewport }, undefined, true);
  } else if (tool instanceof CircleROITool) {
    tool._calculateCachedStats(ann, viewport, undefined, { viewport });
  } else {
    tool._calculateCachedStats(ann, [0, 0, 1], [0, 1, 0], { viewport });
  }
  return ann.data.cachedStats[Object.keys(ann.data.cachedStats)[0]];
}

describe('measurement geometry and current stack target', () => {
  it('normalizes typed-array index coordinates to point tuples', () => {
    const { image, viewport } = fixture('CT', {});
    const imageWithTypedIndices = {
      ...image,
      imageData: Object.create(image.imageData, {
        worldToIndex: {
          value: (point: Types.Point3) =>
            new Float32Array([point[0] / 2, point[1], point[2]]),
        },
      }),
    };
    const result = getCircleMeasurementCalibration({
      image: imageWithTypedIndices,
      dicomSource: undefined,
      viewport: viewport as unknown as Types.IViewport,
      canvasCenter: [20, 20],
      canvasTop: [22, 20],
      points: [
        [40, 20, 0],
        [44, 20, 0],
      ],
      worldRadius: 4,
      planeBasis: undefined,
    });

    expect(result.handles).toEqual([
      [20, 20, 0],
      [22, 20, 0],
    ]);
  });

  it('keeps ECG image targets on their waveform calibration path', () => {
    const { viewport, image } = fixture('ECG', {});
    const tool = new ProbeTool();
    const lookup = jest.fn<Types.IImageData, [string]>(() => image);
    tool['getTargetImageData'] = lookup;
    const calibrated = jest
      .spyOn(calibratedUnits, 'getCalibratedProbeUnitsAndValue')
      .mockReturnValue({
        values: [0.2, 25],
        units: ['s', 'mV'],
        calibrationType: 'ECG Region',
      });
    try {
      const stats = run(tool, annotation([[40, 20, 0]]), {
        ...viewport,
        getCurrentMode: () => 'ecg',
      });
      expect(stats).toMatchObject({
        value: [0.2, 25],
        modalityUnit: ['s', 'mV'],
      });
      expect(lookup).toHaveBeenCalledWith(target);
      expect(calibrated).toHaveBeenCalled();
    } finally {
      calibrated.mockRestore();
    }
  });

  it('preserves ultrasound spectrum axis units for nonquantitative display pixels', () => {
    const { viewport } = fixture('US');
    const calibrated = jest
      .spyOn(calibratedUnits, 'getCalibratedProbeUnitsAndValue')
      .mockReturnValue({
        values: [0.2, 25],
        units: ['s', 'cm/s'],
        calibrationType: 'US Region',
      });
    try {
      const stats = run(new ProbeTool(), annotation([[40, 20, 0]]), viewport);
      expect(stats).toMatchObject({
        value: [0.2, 25],
        modalityUnit: ['s', 'cm/s'],
        isQuantitative: false,
      });
    } finally {
      calibrated.mockRestore();
    }
  });

  it.each([ProbeTool, CircleROITool, RectangleROITool])(
    'marks displayed fallback nonquantitative and retained DICOM quantitative in %p',
    (Tool) => {
      const { viewport, image } = fixture('CT', {});
      const tool = new Tool();
      const points =
        tool instanceof ProbeTool
          ? [[40, 20, 0]]
          : tool instanceof CircleROITool
            ? [
                [40, 20, 0],
                [44, 20, 0],
              ]
            : [
                [36, 18, 0],
                [44, 18, 0],
                [36, 22, 0],
                [44, 22, 0],
              ];
      const base: Omit<MeasurementSource, 'kind'> = {
        imageId,
        imageData: image,
        modality: 'CT',
        isPreScaled: false,
        isSuvScaled: false,
        slope: 2,
        intercept: -100,
        rescaledUnits: 'HU',
        units: 'raw',
        modalityLUT: undefined,
      };
      const source = jest.spyOn(
        measurementSources,
        'measurementSourceForTarget'
      );
      try {
        source.mockReturnValue({ ...base, kind: 'displayed' });
        const displayed = run(tool, annotation(points), viewport);
        expect(displayed.isQuantitative).toBe(false);
        expect(displayed.modalityUnit).toBeUndefined();
        expect(
          tool instanceof ProbeTool ? displayed.value : displayed.mean
        ).toBe(7);

        source.mockReturnValue({ ...base, kind: 'dicom' });
        const dicom = run(tool, annotation(points), viewport);
        expect(dicom.isQuantitative).toBe(true);
        expect(dicom.modalityUnit).toBe('HU');
        expect(tool instanceof ProbeTool ? dicom.value : dicom.mean).toBe(-86);
      } finally {
        source.mockRestore();
      }
    }
  );
  it.each([ProbeTool, CircleROITool, RectangleROITool])(
    'uses the requesting viewport for current target in %p without an association',
    (Tool) => {
      const { viewport, image } = fixture('CT', undefined);
      const other = fixture('CT', undefined).image;
      other.voxelManager.getAtIJKPoint = () => 99;
      const tool = new Tool();
      const lookup = jest.fn(() => other);
      tool['getTargetImageData'] = lookup;
      const points =
        tool instanceof ProbeTool
          ? [[40, 20, 0]]
          : tool instanceof CircleROITool
            ? [
                [40, 20, 0],
                [44, 20, 0],
              ]
            : [
                [36, 18, 0],
                [44, 18, 0],
                [36, 22, 0],
                [44, 22, 0],
              ];
      const stats = run(tool, annotation(points), viewport);
      expect(viewport.getImageData()).toBe(image);
      expect(lookup).not.toHaveBeenCalled();
      if (tool instanceof ProbeTool) {
        expect(stats).toMatchObject({ value: 7, index: [20, 20, 6] });
      } else {
        expect(stats.mean).toBe(7);
      }
    }
  );

  it.each([ProbeTool, CircleROITool, RectangleROITool])(
    'retains shared lookup for a different target in %p',
    (Tool) => {
      const { viewport, image } = fixture('CT', undefined);
      const tool = new Tool();
      const lookup = jest.fn<Types.IImageData, [string]>(() => image);
      tool['getTargetImageData'] = lookup;
      const points =
        tool instanceof ProbeTool
          ? [[40, 20, 0]]
          : tool instanceof CircleROITool
            ? [
                [40, 20, 0],
                [44, 20, 0],
              ]
            : [
                [36, 18, 0],
                [44, 18, 0],
                [36, 22, 0],
                [44, 22, 0],
              ];
      run(tool, annotation(points, 'volumeId:other'), viewport);
      expect(lookup).toHaveBeenCalledWith('volumeId:other');
    }
  );

  it.each([CircleROITool, RectangleROITool])(
    'retains shared lookup for image targets in volume mode in %p',
    (Tool) => {
      const { viewport, image } = fixture('CT', undefined);
      const volumeViewport = { ...viewport, getCurrentMode: () => 'volume' };
      const tool = new Tool();
      const lookup = jest.fn<Types.IImageData, [string]>(() => image);
      tool['getTargetImageData'] = lookup;
      const points =
        tool instanceof CircleROITool
          ? [
              [40, 20, 0],
              [44, 20, 0],
            ]
          : [
              [36, 18, 0],
              [44, 18, 0],
              [36, 22, 0],
              [44, 22, 0],
            ];
      run(tool, annotation(points), volumeViewport);
      expect(lookup).toHaveBeenCalledWith(target);
    }
  );

  it('uses the index determinant for a rotated US rectangle outside the region', () => {
    const { viewport } = fixture('US', {
      sequenceOfUltrasoundRegions: [{ ...region, regionLocationMaxX1: 1 }],
    });

    const stats = run(
      new RectangleROITool(),
      annotation([
        [40, 20, 0],
        [44, 24, 0],
        [36, 24, 0],
        [40, 28, 0],
      ]),
      viewport
    );
    expect(stats.areaUnit).toBe('px²');
    expect(stats.area).toBeCloseTo(16);
  });

  it('retains calibrated physical rectangle area', () => {
    const { viewport } = fixture();
    const stats = run(
      new RectangleROITool(),
      annotation([
        [40, 20, 0],
        [44, 24, 0],
        [36, 24, 0],
        [40, 28, 0],
      ]),
      viewport
    );
    expect(stats.areaUnit).toBe('mm²');
    expect(stats.area).toBeCloseTo(32);
  });

  it('uses the index determinant for pixel area even on a deeper image', () => {
    const { viewport } = fixture(
      'US',
      {
        sequenceOfUltrasoundRegions: [{ ...region, regionLocationMaxX1: 1 }],
      },
      3
    );
    const stats = run(
      new RectangleROITool(),
      annotation([
        [40, 20, 0],
        [44, 24, 0],
        [36, 24, 0],
        [40, 28, 0],
      ]),
      viewport
    );
    expect(stats.area).toBeCloseTo(16);
  });

  it('uses the pixel determinant when uncalibrated spacing scales are not one', () => {
    const { viewport } = fixture('US', {});
    const stats = run(
      new RectangleROITool(),
      annotation([
        [40, 20, 0],
        [44, 24, 0],
        [36, 24, 0],
        [40, 28, 0],
      ]),
      viewport
    );
    expect(stats.areaUnit).toBe('px²');
    expect(stats.area).toBeCloseTo(16);
  });

  it('never obtains an offscreen stack target from another viewport', () => {
    const { viewport, image } = fixture('CT', {});
    const tool = new ProbeTool();
    const lookup = jest.fn<Types.IImageData, [string]>(() => image);
    tool['getTargetImageData'] = lookup;
    const ann = annotation([[40, 20, 0]]);
    ann.data.cachedStats['imageId:test:offscreen'] = { value: 99 };
    run(tool, ann, viewport);
    expect(lookup).not.toHaveBeenCalled();
    expect(ann.data.cachedStats['imageId:test:offscreen']).toBeUndefined();
    expect(ann.data.cachedStats[target].value).toBe(7);
  });

  it.each([CircleROITool, RectangleROITool])(
    'does not sample an offscreen stack target in %p',
    (Tool) => {
      const { viewport, image } = fixture('CT', {});
      const tool = new Tool();
      const lookup = jest.fn(() => image);
      tool['getTargetImageData'] = lookup;
      const points =
        tool instanceof CircleROITool
          ? [
              [40, 20, 0],
              [44, 20, 0],
            ]
          : [
              [36, 18, 0],
              [44, 18, 0],
              [36, 22, 0],
              [44, 22, 0],
            ];
      const ann = annotation(points);
      ann.data.cachedStats['imageId:test:offscreen'] = { mean: 99 };
      run(tool, ann, viewport);
      expect(lookup).not.toHaveBeenCalled();
      expect(ann.data.cachedStats['imageId:test:offscreen']).toBeUndefined();
    }
  );

  it.each([
    [
      'spatial',
      { sequenceOfUltrasoundRegions: [region] },
      16 * Math.PI,
      2,
      8,
      'mm²',
    ],
    [
      'pixel fallback',
      { sequenceOfUltrasoundRegions: [{ ...region, regionLocationMaxX1: 1 }] },
      8 * Math.PI,
      2,
      4,
      'px²',
    ],
  ])(
    'uses the annotation-plane ellipse for %s irrespective of handle direction',
    (_, calibration, area, minor, major, unit) => {
      const { viewport } = fixture('US', calibration);
      const h = ((major - minor) / (major + minor)) ** 2;
      const perimeter =
        Math.PI * (major + minor) * (1 + (3 * h) / (10 + Math.sqrt(4 - 3 * h)));
      for (const handle of [
        [44, 20, 0],
        [40, 24, 0],
        [40 + Math.sqrt(8), 20 + Math.sqrt(8), 0],
      ]) {
        const stats = run(
          new CircleROITool(),
          annotation([[40, 20, 0], handle]),
          viewport
        );
        expect(stats.areaUnit).toBe(unit);
        expect(stats.area).toBeCloseTo(area, 4);
        expect(stats.perimeter).toBeCloseTo(perimeter, 4);
      }
    }
  );

  it('uses unit pixel scales even without a US region calibration', () => {
    const { viewport } = fixture('US', {});
    const stats = run(
      new CircleROITool(),
      annotation([
        [40, 20, 0],
        [44, 20, 0],
      ]),
      viewport
    );
    expect(stats.areaUnit).toBe('px²');
    expect(stats.radius).toBeCloseTo(2);
    expect(stats.area).toBeCloseTo(8 * Math.PI);
  });

  it('checks the full circle extent, not only its center and handle', () => {
    const { viewport } = fixture('US', {
      sequenceOfUltrasoundRegions: [
        {
          ...region,
          regionLocationMinX0: 18,
          regionLocationMaxX1: 22,
          regionLocationMinY0: 19,
          regionLocationMaxY1: 21,
        },
      ],
    });
    const stats = run(
      new CircleROITool(),
      annotation([
        [40, 20, 0],
        [44, 20, 0],
      ]),
      viewport
    );
    expect(stats.areaUnit).toBe('px²');
    expect(stats.area).toBeCloseTo(8 * Math.PI);
  });

  it('preserves the non-ultrasound circle definition', () => {
    const { viewport } = fixture('CT', {});
    const stats = run(
      new CircleROITool(),
      annotation([
        [40, 20, 0],
        [44, 20, 0],
      ]),
      viewport
    );
    expect(stats.area).toBeCloseTo(16 * Math.PI);
    expect(stats.perimeter).toBeCloseTo(8 * Math.PI);
  });

  it('uses a validated display plane for pixels, never spatial units, when the annotation plane is absent', () => {
    const { viewport } = fixture();
    const h = ((4 - 2) / (4 + 2)) ** 2;
    const perimeter = Math.PI * 6 * (1 + (3 * h) / (10 + Math.sqrt(4 - 3 * h)));
    for (const handle of [
      [44, 20, 0],
      [40, 24, 0],
      [40 + Math.sqrt(8), 20 + Math.sqrt(8), 0],
    ]) {
      const stats = run(
        new CircleROITool(),
        annotation([[40, 20, 0], handle], target, {}),
        viewport
      );
      expect(stats.areaUnit).toBe('px²');
      expect(stats.isEmptyArea).toBe(false);
      expect(stats.area).toBeCloseTo(8 * Math.PI, 4);
      expect(stats.perimeter).toBeCloseTo(perimeter, 4);
    }
  });

  it.each([
    ['off-plane handles', ([x, y]) => [x * 2, y, 0.25]],
    ['degenerate display axes', ([x]) => [x * 2, 20, 0]],
  ])('does not invent a pixel ellipse with %s', (_, canvasToWorld) => {
    const { viewport } = fixture();
    const stats = run(
      new CircleROITool(),
      annotation(
        [
          [40, 20, 0],
          [44, 20, 0],
        ],
        target,
        {}
      ),
      { ...viewport, canvasToWorld }
    );
    expect(stats.areaUnit).toBe('px²');
    expect(stats.isEmptyArea).toBe(true);
    expect(stats.area).toBeNaN();
    expect(stats.perimeter).toBeNaN();
  });

  it('rejects a display mapping that does not round-trip the plane axes', () => {
    const { viewport } = fixture();
    const stats = run(
      new CircleROITool(),
      annotation(
        [
          [40, 20, 0],
          [44, 20, 0],
        ],
        target,
        {}
      ),
      {
        ...viewport,
        worldToCanvas: ([x, y]) => [x / 2, y + (y - 20) ** 2],
      }
    );
    expect(stats.areaUnit).toBe('px²');
    expect(stats.area).toBeNaN();
  });
});

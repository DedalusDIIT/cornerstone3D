import CircleROITool from '../src/tools/annotation/CircleROITool';

describe('Circle ROI ultrasound calibration extents', () => {
  it('uses pixels for a spatial region when circle plane extents are unknown', () => {
    const targetId = 'volumeId:unknown-circle-plane';
    const tool = new CircleROITool();
    const image = {
      dimensions: [20, 20, 1],
      direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      origin: [0, 0, 0],
      spacing: [1, 1, 1],
      hasPixelSpacing: false,
      imageData: { worldToIndex: ([x, y, z]) => [x, y, z] },
      metadata: { Modality: 'US' },
      calibration: {
        sequenceOfUltrasoundRegions: [
          {
            regionLocationMinX0: 0,
            regionLocationMaxX1: 10,
            regionLocationMinY0: 0,
            regionLocationMaxY1: 10,
            physicalUnitsXDirection: 3,
            physicalUnitsYDirection: 3,
            physicalDeltaX: 0.1,
            physicalDeltaY: 0.1,
          },
        ],
      },
      voxelManager: { getAtIJKPoint: () => 1 },
    };
    tool.getTargetImageData = () => image;
    tool.configuration.statsCalculator = {
      statsCallback: jest.fn(),
      getStatistics: () => ({
        mean: { value: 1 },
        max: { value: 1 },
        min: { value: 1 },
        stdDev: { value: 0 },
        array: [],
      }),
    };
    const annotation = {
      invalidated: false,
      metadata: {},
      data: {
        cachedStats: { [targetId]: {} },
        handles: {
          points: [
            [5, 5, 0],
            [8, 5, 0],
          ],
        },
      },
    };
    const viewport = {
      element: document.createElement('div'),
      worldToCanvas: ([x, y]) => [x, y],
      canvasToWorld: ([x, y]) => [x, y, 0],
    };

    tool._calculateCachedStats(annotation, viewport, {}, {});

    expect(annotation.data.cachedStats[targetId].areaUnit).toBe('px²');
    expect(annotation.data.cachedStats[targetId].area).toBeCloseTo(
      Math.PI * 3 * 3
    );
  });

  it('does not apply a spatial region scale when the circle extends outside it', () => {
    const targetId = 'volumeId:test';
    const tool = new CircleROITool();
    const image = {
      dimensions: [20, 20, 1],
      direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      origin: [0, 0, 0],
      spacing: [1, 1, 1],
      hasPixelSpacing: false,
      imageData: {
        worldToIndex: ([x, y, z]) => [x, y, z],
      },
      metadata: { Modality: 'US' },
      calibration: {
        sequenceOfUltrasoundRegions: [
          {
            regionLocationMinX0: 0,
            regionLocationMaxX1: 10,
            regionLocationMinY0: 0,
            regionLocationMaxY1: 7,
            physicalUnitsXDirection: 3,
            physicalUnitsYDirection: 3,
            physicalDeltaX: 0.1,
            physicalDeltaY: 0.1,
          },
        ],
      },
      voxelManager: { getAtIJKPoint: () => 1 },
    };
    tool.getTargetImageData = () => image;
    tool.configuration.statsCalculator = {
      statsCallback: jest.fn(),
      getStatistics: () => ({
        mean: { value: 1 },
        max: { value: 1 },
        min: { value: 1 },
        stdDev: { value: 0 },
        array: [],
      }),
    };
    const annotation = {
      invalidated: false,
      metadata: { viewPlaneNormal: [0, 0, 1] },
      data: {
        cachedStats: { [targetId]: {} },
        handles: {
          points: [
            [5, 5, 0],
            [8, 5, 0],
          ],
        },
      },
    };
    const viewport = {
      element: document.createElement('div'),
      worldToCanvas: ([x, y]) => [x, y],
      canvasToWorld: ([x, y]) => [x, y, 0],
    };

    tool._calculateCachedStats(annotation, viewport, {}, {});

    expect(annotation.data.cachedStats[targetId].areaUnit).toBe('px²');

    image.calibration.sequenceOfUltrasoundRegions[0].regionLocationMaxY1 = 10;
    tool._calculateCachedStats(annotation, viewport, {}, {});

    expect(annotation.data.cachedStats[targetId].areaUnit).toBe('mm²');
    expect(annotation.data.cachedStats[targetId].area).toBeCloseTo(
      Math.PI * 3 * 3
    );
  });
});

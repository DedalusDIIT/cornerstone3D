import { getAnnotations } from '../../stateManagement/annotation/annotationState';
import { expect, it } from '@jest/globals';
import {
  drawHandles,
  drawEllipseByCoordinates,
  drawRectByCoordinates,
} from '../../drawingSvg';
import {
  getViewportMeasurementStats,
  setViewportMeasurementStats,
} from '../../utilities/measurementSourceForTarget';
import { defaultAreaGetTextLines } from '../../utilities/defaultGetTextLines';
import { setLocale } from '../../utilities/localization';
import ProbeTool from './ProbeTool';
import CircleROITool from './CircleROITool';
import RectangleROITool from './RectangleROITool';
import type { Types } from '@cornerstonejs/core';

jest.mock('../../stateManagement/annotation/annotationState', () => ({
  ...jest.requireActual('../../stateManagement/annotation/annotationState'),
  getAnnotations: jest.fn(),
}));
jest.mock('../../stateManagement/annotation/annotationVisibility', () => ({
  ...jest.requireActual(
    '../../stateManagement/annotation/annotationVisibility'
  ),
  isAnnotationVisible: jest.fn(() => true),
}));
jest.mock('../../drawingSvg', () => ({
  ...jest.requireActual('../../drawingSvg'),
  drawHandles: jest.fn(),
  drawTextBox: jest.fn(),
  drawEllipseByCoordinates: jest.fn(),
  drawRectByCoordinates: jest.fn(),
  drawCircle: jest.fn(),
}));

class TestProbeTool extends ProbeTool {
  public getTargetId(...args: Parameters<ProbeTool['getTargetId']>) {
    return super.getTargetId(...args);
  }

  public getAnnotationStyle(
    ...args: Parameters<ProbeTool['getAnnotationStyle']>
  ) {
    return super.getAnnotationStyle(...args);
  }
}

class TestCircleROITool extends CircleROITool {
  public getAnnotationStyle(
    ...args: Parameters<CircleROITool['getAnnotationStyle']>
  ) {
    return super.getAnnotationStyle(...args);
  }

  public getMeasurementTargets(
    ...args: Parameters<CircleROITool['getMeasurementTargets']>
  ) {
    return super.getMeasurementTargets(...args);
  }

  public renderLinkedTextBoxAnnotation(
    ...args: Parameters<CircleROITool['renderLinkedTextBoxAnnotation']>
  ) {
    return super.renderLinkedTextBoxAnnotation(...args);
  }
}

class TestRectangleROITool extends RectangleROITool {
  public getAnnotationStyle(
    ...args: Parameters<RectangleROITool['getAnnotationStyle']>
  ) {
    return super.getAnnotationStyle(...args);
  }

  public getMeasurementTargets(
    ...args: Parameters<RectangleROITool['getMeasurementTargets']>
  ) {
    return super.getMeasurementTargets(...args);
  }

  public renderLinkedTextBoxAnnotation(
    ...args: Parameters<RectangleROITool['renderLinkedTextBoxAnnotation']>
  ) {
    return super.renderLinkedTextBoxAnnotation(...args);
  }
}

describe('measurement render regressions', () => {
  const target = 'imageId:test:current';
  let viewport: ReturnType<typeof createViewport>;
  let ann: ReturnType<typeof createAnnotation>;

  const createViewport = (id = 'viewport') => ({
    id,
    element: document.createElement('div'),
    getCurrentImageId: () => 'test:current',
    getCurrentImageIdIndex: () => 0,
    getImageIds: () => ['test:current'],
    hasImageURI: () => true,
    getRenderingEngine: () => ({}),
    getViewReference: () => ({
      viewUp: [0, 1, 0],
      viewPlaneNormal: [0, 0, 1],
    }),
    getCamera: () => ({ viewUp: [0, 1, 0], viewPlaneNormal: [0, 0, 1] }),
    worldToCanvas: ([x, y]: Types.Point3): Types.Point2 => [x, y],
    canvasToWorld: ([x, y]: Types.Point2): Types.Point3 => [x, y, 0],
  });
  const createAnnotation = () => ({
    annotationUID: 'annotation',
    invalidated: false,
    metadata: { toolName: 'Probe', referencedImageId: 'test:current' },
    data: {
      cachedStats: {} as Record<string, unknown>,
      handles: {
        points: [[1, 1, 0] as Types.Point3],
        activeHandleIndex: null,
      },
    },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    viewport = createViewport();
    ann = createAnnotation();
    (getAnnotations as jest.Mock).mockReturnValue([ann]);
  });

  function prepare(
    tool: TestProbeTool | TestCircleROITool | TestRectangleROITool
  ) {
    jest
      .spyOn(tool, 'filterInteractableAnnotationsForElement')
      .mockImplementation((_element, annotations) => annotations);
    jest.spyOn(tool, 'getAnnotationStyle').mockReturnValue({});
  }

  it('keeps an out-of-bounds probe handle without throwing in the formatter', () => {
    const tool = new TestProbeTool();
    prepare(tool);
    jest.spyOn(tool, 'getTargetId').mockReturnValue(target);
    jest
      .spyOn(tool, 'getLinkedTextBoxStyle')
      .mockReturnValue({ visibility: true } as never);
    setViewportMeasurementStats(ann, viewport as never, target, {
      index: [100, 1, 0],
    });
    expect(tool.renderAnnotation({ viewport } as never, {} as never)).toBe(
      true
    );
    expect(drawHandles).toHaveBeenCalled();
  });

  it('invalidates an edited probe across viewports and drops offscreen stack targets', () => {
    const tool = new TestProbeTool();
    prepare(tool);
    jest.spyOn(tool, 'getTargetId').mockReturnValue(target);
    jest
      .spyOn(tool, 'getLinkedTextBoxStyle')
      .mockReturnValue({ visibility: false } as never);
    const otherViewport = createViewport('other');
    const offscreen = 'imageId:test:offscreen';
    setViewportMeasurementStats(ann, otherViewport as never, offscreen, {
      value: 99,
    });
    setViewportMeasurementStats(ann, otherViewport as never, target, {
      value: 88,
    });
    ann.invalidated = true;
    const calculate = jest
      .spyOn(tool, '_calculateCachedStats')
      .mockImplementation(
        (_ann, _engine, _enabled, _change, _suppress, stats, publish) => {
          expect(Object.keys(stats)).toEqual([target]);
          stats[target] = { index: [1, 1, 0], value: 7 };
          ann.invalidated = false;
          publish(stats);
        }
      );
    expect(tool.renderAnnotation({ viewport } as never, {} as never)).toBe(
      true
    );
    expect(calculate).toHaveBeenCalledTimes(1);
    expect(ann.data.cachedStats[offscreen]).toBeUndefined();
    expect(
      getViewportMeasurementStats(ann, otherViewport as never, target)
    ).toBeUndefined();
  });

  it('shows geometry-only circle readouts despite incomplete intensity stats', () => {
    const tool = new TestCircleROITool();
    prepare(tool);
    ann.metadata.toolName = CircleROITool.toolName;
    ann.data.handles.points.push([3, 1, 0]);
    jest.spyOn(tool, 'getMeasurementTargets').mockReturnValue([target]);
    jest
      .spyOn(tool, '_calculateCachedStatsForViewport')
      .mockImplementation(() => undefined);
    const text = jest
      .spyOn(tool, 'renderLinkedTextBoxAnnotation')
      .mockReturnValue(true);
    setViewportMeasurementStats(ann, viewport as never, target, {
      radius: 2,
      radiusUnit: 'px',
      area: 12.56,
      areaUnit: 'px²',
    });

    expect(tool.renderAnnotation({ viewport } as never, {} as never)).toBe(
      true
    );
    expect(drawEllipseByCoordinates).toHaveBeenCalled();
    expect(text.mock.calls[0][0].textLines).toEqual([
      'Radius: 2 pix',
      'A: 12,56 pix²',
    ]);
  });

  it('shows rectangle area when intensity stats are unavailable', () => {
    const tool = new TestRectangleROITool();
    prepare(tool);
    ann.metadata.toolName = RectangleROITool.toolName;
    ann.data.handles.points = [
      [1, 1, 0],
      [3, 1, 0],
      [1, 3, 0],
      [3, 3, 0],
    ];
    jest.spyOn(tool, 'getMeasurementTargets').mockReturnValue([target]);
    jest
      .spyOn(tool, '_calculateCachedStatsForViewport')
      .mockImplementation(() => undefined);
    const text = jest
      .spyOn(tool, 'renderLinkedTextBoxAnnotation')
      .mockReturnValue(true);
    setViewportMeasurementStats(ann, viewport as never, target, {
      area: 4,
      areaUnit: 'px²',
    });
    expect(tool.renderAnnotation({ viewport } as never, {} as never)).toBe(
      true
    );
    expect(drawRectByCoordinates).toHaveBeenCalled();
    expect(text.mock.calls[0][0].textLines).toEqual(['A: 4 pix²']);
  });

  it('omits absent units in probe, circle and shared ROI formatters', () => {
    const probe = new ProbeTool();
    expect(
      probe.configuration.getTextLines({ cachedStats: {} }, target)
    ).toBeUndefined();
    expect(
      probe.configuration.getTextLines(
        { cachedStats: { [target]: { index: [1, 2, 0], value: 7 } } },
        target
      )
    ).toEqual(['(1, 2, 0)', '7.00']);
    expect(
      defaultAreaGetTextLines(
        { cachedStats: { [target]: { area: 4, mean: 7 } } },
        target
      )
    ).toEqual(['A: 4', 'avg: 7']);
    const circle = new CircleROITool();
    expect(
      circle.configuration.getTextLines(
        { cachedStats: { [target]: { radius: 2, area: 4 } } },
        [target]
      )
    ).toEqual(['Radius: 2', 'A: 4']);
  });

  it('localizes annotation text without changing cached measurements', () => {
    const data = {
      cachedStats: {
        [target]: {
          area: 1234.56,
          areaUnit: 'mm² Proj',
          mean: 7.5,
          modalityUnit: 'HU',
        },
      },
    };
    const original = JSON.parse(JSON.stringify(data));

    try {
      setLocale('de');
      expect(defaultAreaGetTextLines(data, target)).toEqual([
        'A: 1 234,56 mm² (prj)',
        'avg: 7,5 HU',
      ]);
      setLocale('es');
      expect(defaultAreaGetTextLines(data, target)).toEqual([
        'A: 1 234,56 mm² (pry)',
        'M: 7,5 HU',
      ]);
      expect(data).toEqual(original);
    } finally {
      setLocale('en');
    }
  });
});

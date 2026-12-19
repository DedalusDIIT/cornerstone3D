import { getAnnotations } from '../../stateManagement/annotation/annotationState';
import { drawHandles, drawEllipseByCoordinates, drawRectByCoordinates } from '../../drawingSvg';
import {
  getViewportMeasurementStats,
  setViewportMeasurementStats,
} from '../../utilities/measurementSourceForTarget';
import { defaultAreaGetTextLines } from '../../utilities/defaultGetTextLines';
import ProbeTool from './ProbeTool';
import CircleROITool from './CircleROITool';
import RectangleROITool from './RectangleROITool';

jest.mock('../../stateManagement/annotation/annotationState', () => ({
  ...jest.requireActual('../../stateManagement/annotation/annotationState'),
  getAnnotations: jest.fn(),
}));
jest.mock('../../stateManagement/annotation/annotationVisibility', () => ({
  ...jest.requireActual('../../stateManagement/annotation/annotationVisibility'),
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

describe('measurement render regressions', () => {
  const target = 'imageId:test:current';
  let viewport: any;
  let ann: any;

  beforeEach(() => {
    jest.clearAllMocks();
    viewport = {
      id: 'viewport',
      element: document.createElement('div'),
      getCurrentImageId: () => 'test:current',
      getCurrentImageIdIndex: () => 0,
      getImageIds: () => ['test:current'],
      hasImageURI: () => true,
      getRenderingEngine: () => ({}),
      getViewReference: () => ({ viewUp: [0, 1, 0], viewPlaneNormal: [0, 0, 1] }),
      getCamera: () => ({ viewUp: [0, 1, 0], viewPlaneNormal: [0, 0, 1] }),
      worldToCanvas: ([x, y]) => [x, y],
      canvasToWorld: ([x, y]) => [x, y, 0],
    };
    ann = {
      annotationUID: 'annotation',
      invalidated: false,
      metadata: { referencedImageId: 'test:current' },
      data: {
        cachedStats: {},
        handles: { points: [[1, 1, 0]], activeHandleIndex: null },
      },
    };
    (getAnnotations as jest.Mock).mockReturnValue([ann]);
  });

  function prepare(tool: any) {
    jest.spyOn(tool, 'filterInteractableAnnotationsForElement')
      .mockImplementation((_element, annotations) => annotations);
    jest.spyOn(tool, 'getAnnotationStyle').mockReturnValue({});
  }

  it('keeps an out-of-bounds probe handle without throwing in the formatter', () => {
    const tool = new ProbeTool();
    prepare(tool);
    jest.spyOn(tool as any, 'getTargetId').mockReturnValue(target);
    jest.spyOn(tool, 'getLinkedTextBoxStyle').mockReturnValue({ visibility: true } as any);
    setViewportMeasurementStats(ann, viewport, target, { index: [100, 1, 0] });
    expect(tool.renderAnnotation({ viewport } as any, {} as any)).toBe(true);
    expect(drawHandles).toHaveBeenCalled();
  });

  it('invalidates an edited probe across viewports and drops offscreen stack targets', () => {
    const tool = new ProbeTool();
    prepare(tool);
    jest.spyOn(tool as any, 'getTargetId').mockReturnValue(target);
    jest.spyOn(tool, 'getLinkedTextBoxStyle').mockReturnValue({ visibility: false } as any);
    const otherViewport = { ...viewport, id: 'other' };
    const offscreen = 'imageId:test:offscreen';
    setViewportMeasurementStats(ann, otherViewport, offscreen, { value: 99 });
    setViewportMeasurementStats(ann, otherViewport, target, { value: 88 });
    ann.invalidated = true;
    const calculate = jest.spyOn(tool, '_calculateCachedStats').mockImplementation(
      (_ann, _engine, _enabled, _change, _suppress, stats, publish) => {
        expect(Object.keys(stats)).toEqual([target]);
        stats[target] = { index: [1, 1, 0], value: 7 };
        ann.invalidated = false;
        publish(stats);
      }
    );
    expect(tool.renderAnnotation({ viewport } as any, {} as any)).toBe(true);
    expect(calculate).toHaveBeenCalledTimes(1);
    expect(ann.data.cachedStats[offscreen]).toBeUndefined();
    expect(getViewportMeasurementStats(ann, otherViewport, target)).toBeUndefined();
  });

  it('shows geometry-only circle readouts despite incomplete intensity stats', () => {
    const tool = new CircleROITool();
    prepare(tool);
    ann.data.handles.points.push([3, 1, 0]);
    jest.spyOn(tool as any, 'getMeasurementTargets').mockReturnValue([target]);
    jest.spyOn(tool as any, '_calculateCachedStatsForViewport').mockImplementation(() => undefined);
    const text = jest.spyOn(tool as any, 'renderLinkedTextBoxAnnotation').mockReturnValue(true);
    setViewportMeasurementStats(ann, viewport, target, {
      radius: 2, radiusUnit: 'px', area: 12.56, areaUnit: 'px²',
    });

    expect(tool.renderAnnotation({ viewport } as any, {} as any)).toBe(true);
    expect(drawEllipseByCoordinates).toHaveBeenCalled();
    expect(text.mock.calls[0][0].textLines).toEqual(['Radius: 2.00 px', 'Area: 12.6 px²']);
  });

  it('shows rectangle area when intensity stats are unavailable', () => {
    const tool = new RectangleROITool();
    prepare(tool);
    ann.data.handles.points = [
      [1, 1, 0], [3, 1, 0], [1, 3, 0], [3, 3, 0],
    ];
    jest.spyOn(tool as any, 'getMeasurementTargets').mockReturnValue([target]);
    jest.spyOn(tool as any, '_calculateCachedStatsForViewport').mockImplementation(() => undefined);
    const text = jest.spyOn(tool as any, 'renderLinkedTextBoxAnnotation').mockReturnValue(true);
    setViewportMeasurementStats(ann, viewport, target, { area: 4, areaUnit: 'px²' });
    expect(tool.renderAnnotation({ viewport } as any, {} as any)).toBe(true);
    expect(drawRectByCoordinates).toHaveBeenCalled();
    expect(text.mock.calls[0][0].textLines).toEqual(['Area: 4.00 px²']);
  });

  it('omits absent units in probe, circle and shared ROI formatters', () => {
    const probe = new ProbeTool();
    expect(probe.configuration.getTextLines({ cachedStats: {} }, target)).toBeUndefined();
    expect(probe.configuration.getTextLines(
      { cachedStats: { [target]: { index: [1, 2, 0], value: 7 } } }, target
    )).toEqual(['(1, 2, 0)', '7.00']);
    expect(defaultAreaGetTextLines(
      { cachedStats: { [target]: { area: 4, mean: 7 } } }, target
    )).toEqual(['Area: 4.00', 'Mean: 7.00']);
    const circle = new CircleROITool();
    expect(circle.configuration.getTextLines(
      { cachedStats: { [target]: { radius: 2, area: 4 } } }, [target]
    )).toEqual(['Radius: 2.00', 'Area: 4.00']);
  });
});

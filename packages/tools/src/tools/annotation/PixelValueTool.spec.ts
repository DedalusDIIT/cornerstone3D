import {
  eventTarget,
  Enums as CoreEnums,
  getEnabledElementByIds,
  type Types,
} from '@cornerstonejs/core';
import { Events } from '../../enums';
import { drawTextBox } from '../../drawingSvg';
import { getToolGroup } from '../../store/ToolGroupManager';
import triggerAnnotationRender from '../../utilities/triggerAnnotationRender';
import PixelValueTool from './PixelValueTool';

jest.mock('@cornerstonejs/core', () => ({
  ...jest.requireActual('@cornerstonejs/core'),
  getEnabledElementByIds: jest.fn(),
}));
jest.mock('../../store/ToolGroupManager', () => ({
  ...jest.requireActual('../../store/ToolGroupManager'),
  getToolGroup: jest.fn(),
}));
jest.mock('../../utilities/triggerAnnotationRender', () => jest.fn());
jest.mock('../../drawingSvg', () => ({
  ...jest.requireActual('../../drawingSvg'),
  drawTextBox: jest.fn(),
}));
jest.mock('../../utilities/getViewportICamera', () => () => ({
  viewPlaneNormal: [0, 0, 1],
  viewUp: [0, 1, 0],
}));

class TestPixelValueTool extends PixelValueTool {
  public getTargetId(viewport: Types.IViewport) {
    return super.getTargetId(viewport);
  }

  public getReferencedImageId(
    viewport: Types.IViewport,
    worldPos: Types.Point3,
    viewPlaneNormal: Types.Point3,
    viewUp?: Types.Point3
  ) {
    return super.getReferencedImageId(
      viewport,
      worldPos,
      viewPlaneNormal,
      viewUp
    );
  }

  public getTargetImageData(targetId: string) {
    return super.getTargetImageData(targetId);
  }
}

describe('PixelValueTool transient interactions', () => {
  let tool: TestPixelValueTool;
  let element: HTMLDivElement;
  let other: HTMLDivElement;
  let enabled: {
    viewport: {
      id: string;
      element: HTMLDivElement;
      canvasToWorld: (point: [number, number]) => number[];
      getRenderingEngine: () => object;
    };
  };
  let calculate: jest.SpyInstance;
  let targetId: jest.SpyInstance;

  const fire = (el: HTMLElement, type: string, canvas = [10, 20]) =>
    el.dispatchEvent(
      new CustomEvent(type, { detail: { currentPoints: { canvas } } })
    );
  const render = (el = element) =>
    tool.renderAnnotation(
      { ...enabled, viewport: { ...enabled.viewport, element: el } } as never,
      {} as never
    );

  beforeEach(() => {
    jest.clearAllMocks();
    element = document.createElement('div');
    other = document.createElement('div');
    enabled = {
      viewport: {
        id: 'one',
        element,
        canvasToWorld: ([x, y]) => [x, y, 0],
        getRenderingEngine: () => ({}),
      },
    };
    (getToolGroup as jest.Mock).mockReturnValue({
      viewportsInfo: [{ viewportId: 'one', renderingEngineId: 'engine' }],
    });
    (getEnabledElementByIds as jest.Mock).mockImplementation((id) => ({
      viewport: { element: id === 'one' ? element : other },
    }));
    tool = new TestPixelValueTool({ toolGroupId: 'group' });
    targetId = jest.spyOn(tool, 'getTargetId').mockReturnValue('imageId:test');
    jest.spyOn(tool, 'getReferencedImageId').mockReturnValue('test');
    jest.spyOn(tool, 'getLinkedTextBoxStyle').mockReturnValue({} as never);
    calculate = jest
      .spyOn(tool, '_calculateCachedStats')
      .mockImplementation((annotation) => {
        annotation.data.cachedStats['imageId:test'] = {
          value: 42.12349,
          modalityUnit: 'HU',
        };
      });
    tool.onSetToolActive();
  });

  afterEach(() => {
    tool.onSetToolDisabled();
    jest.restoreAllMocks();
  });

  it('updates on mouse hover and drag, calculates at the cursor and never creates an annotation', () => {
    expect(render()).toBe(false);
    fire(element, Events.MOUSE_MOVE);
    expect(render()).toBe(true);
    expect(calculate.mock.calls[0][0].data.handles.points).toEqual([
      [10, 20, 0],
    ]);
    expect(drawTextBox).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(String),
      '0',
      ['42.123 HU'],
      [22, 52],
      expect.anything()
    );
    fire(element, Events.MOUSE_DRAG, [30, 40]);
    render();
    expect(calculate.mock.calls[1][0].data.handles.points).toEqual([
      [30, 40, 0],
    ]);
    expect(tool.addNewAnnotation()).toBeUndefined();
    element.dispatchEvent(new Event('mouseleave'));
    expect(render()).toBe(false);
  });

  it('shows touch start and drag and clears on touch end', () => {
    fire(element, Events.TOUCH_START);
    expect(render()).toBe(true);
    expect(drawTextBox).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(String),
      '0',
      ['42.123 HU'],
      [-60, -30],
      expect.anything()
    );
    fire(element, Events.TOUCH_DRAG, [25, 30]);
    render();
    expect(calculate.mock.calls[1][0].data.handles.points).toEqual([
      [25, 30, 0],
    ]);
    fire(element, Events.TOUCH_END);
    expect(render()).toBe(false);
  });

  it('isolates viewports, handles dynamic additions and removes listeners on removal', () => {
    eventTarget.dispatchEvent(
      new CustomEvent(Events.TOOLGROUP_VIEWPORT_ADDED, {
        detail: {
          toolGroupId: 'group',
          viewportId: 'two',
          renderingEngineId: 'engine',
        },
      })
    );
    fire(element, Events.MOUSE_MOVE);
    expect(render(other)).toBe(false);
    fire(other, Events.MOUSE_MOVE, [3, 4]);
    expect(render(other)).toBe(true);
    eventTarget.dispatchEvent(
      new CustomEvent(Events.TOOLGROUP_VIEWPORT_REMOVED, {
        detail: {
          toolGroupId: 'group',
          viewportId: 'two',
          renderingEngineId: 'engine',
        },
      })
    );
    fire(other, Events.MOUSE_MOVE);
    expect(render(other)).toBe(false);
    expect(render()).toBe(true);
  });

  it.each([
    'onSetToolDisabled',
    'onSetToolEnabled',
    'onSetToolPassive',
  ] as const)('clears and detaches on %s', (mode) => {
    fire(element, Events.MOUSE_MOVE);
    tool[mode]();
    expect(render()).toBe(false);
    (triggerAnnotationRender as jest.Mock).mockClear();
    fire(element, Events.MOUSE_MOVE);
    expect(triggerAnnotationRender).not.toHaveBeenCalled();
  });

  it('clears on element disable and skips non-scalar and missing values', () => {
    fire(element, Events.MOUSE_MOVE);
    calculate.mockImplementation((annotation) => {
      annotation.data.cachedStats['imageId:test'] = { value: [1, 2, 3] };
    });
    expect(render()).toBe(false);
    calculate.mockImplementation(() => undefined);
    expect(render()).toBe(false);
    eventTarget.dispatchEvent(
      new CustomEvent(CoreEnums.Events.ELEMENT_DISABLED, {
        detail: { element },
      })
    );
    fire(element, Events.MOUSE_MOVE);
    expect(render()).toBe(false);
  });

  it('uses the per-image unit hook and does not guess when it returns undefined', () => {
    fire(element, Events.MOUSE_MOVE);
    const getUnit = jest
      .fn()
      .mockReturnValueOnce('SI')
      .mockReturnValueOnce(undefined);
    tool.configuration.getUnit = getUnit;
    render();
    expect(getUnit).toHaveBeenCalledWith('test', undefined, 'HU');
    expect(drawTextBox).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(String),
      '0',
      ['42.123 SI'],
      [22, 52],
      expect.anything()
    );
    render();
    expect(drawTextBox).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(String),
      '0',
      ['42.123'],
      [22, 52],
      expect.anything()
    );
  });

  it('uses the real Probe calculation and suppresses out-of-bounds readings', () => {
    calculate.mockRestore();
    targetId.mockReturnValue('volumeId:test');
    const read = jest.fn(() => -112);
    jest.spyOn(tool, 'getTargetImageData').mockReturnValue({
      dimensions: [5, 5, 1],
      imageData: { worldToIndex: (point) => point },
      metadata: { Modality: 'CT' },
      voxelManager: { getAtIJKPoint: read },
    } as never);
    jest.spyOn(tool, 'isSuvScaled').mockReturnValue(false);
    fire(element, Events.MOUSE_MOVE, [1, 1]);
    expect(render()).toBe(true);
    expect(read).toHaveBeenCalledWith([1, 1, 0]);
    expect(drawTextBox).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(String),
      '0',
      ['-112 HU'],
      [13, 33],
      expect.anything()
    );
    fire(element, Events.MOUSE_MOVE, [8, 1]);
    expect(render()).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('suppresses global modified events for transient stats but preserves Probe default behavior', () => {
    calculate.mockRestore();
    targetId.mockReturnValue('volumeId:test');
    jest.spyOn(tool, 'getTargetImageData').mockReturnValue({
      dimensions: [5, 5, 1],
      imageData: { worldToIndex: (point) => point },
      metadata: { Modality: 'CT' },
      voxelManager: { getAtIJKPoint: () => 7 },
    } as never);
    jest.spyOn(tool, 'isSuvScaled').mockReturnValue(false);
    const modified = jest.fn();
    eventTarget.addEventListener(Events.ANNOTATION_MODIFIED, modified);
    try {
      fire(element, Events.MOUSE_MOVE, [1, 1]);
      expect(render()).toBe(true);
      expect(modified).not.toHaveBeenCalled();

      const annotation = {
        invalidated: false,
        metadata: { referencedImageId: 'test' },
        data: {
          handles: { points: [[1, 1, 0]] },
          cachedStats: { 'volumeId:test': {} },
        },
      };
      tool._calculateCachedStats(annotation, {}, enabled as never);
      expect(modified).toHaveBeenCalledTimes(1);
      expect(annotation.invalidated).toBe(false);
    } finally {
      eventTarget.removeEventListener(Events.ANNOTATION_MODIFIED, modified);
    }
  });
});

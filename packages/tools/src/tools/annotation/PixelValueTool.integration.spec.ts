import {
  cache,
  Enums as CoreEnums,
  eventTarget,
  getEnabledElement,
  getEnabledElementByIds,
  getRenderingEngine,
  getRenderingEngines,
  metaData,
  utilities,
} from '@cornerstonejs/core';
import type { Types } from '@cornerstonejs/core';
import { Events } from '../../enums';
import { drawTextBox } from '../../drawingSvg';
import { addTool } from '../../store/addTool';
import {
  createToolGroup,
  destroyToolGroup,
} from '../../store/ToolGroupManager';
import { annotationRenderingEngine } from '../../stateManagement/annotation/AnnotationRenderingEngine';
import {
  getViewportMeasurementStatsData,
  registerMeasurementImageAssociation,
  setViewportMeasurementStats,
} from '../../utilities/measurementSourceForTarget';
import PixelValueTool from './PixelValueTool';
import { expect, it } from '@jest/globals';

jest.mock('@cornerstonejs/core', () => {
  const core = jest.requireActual('@cornerstonejs/core');
  return {
    ...core,
    utilities: { ...core.utilities, getViewportsWithImageURI: jest.fn() },
    getEnabledElement: jest.fn(),
    getEnabledElementByIds: jest.fn(),
    getRenderingEngine: jest.fn(),
    getRenderingEngines: jest.fn(),
  };
});
// Keep the real annotation render scheduler and group filtering; replace only
// SVG drawing, which requires browser SVG geometry not provided by jsdom.
jest.mock('../../drawingSvg', () => ({
  ...jest.requireActual('../../drawingSvg'),
  draw: (_element, callback) => callback({}),
  drawTextBox: jest.fn(),
}));

describe('PixelValueTool tool-group and render integration', () => {
  const displayedId = 'https://example.test/instances/sop/frames/2/rendered';
  const dicomId = 'wadors:https://example.test/instances/sop/frames/2';
  const groupId = 'pixel-value-lifecycle-test';
  const viewportId = 'pixel-value-viewport';
  const engineId = 'pixel-value-engine';
  const displayedPin = 'pixel-value-rendered-test';
  const identity = {
    archive: 'archive',
    studyInstanceUID: 'study',
    seriesInstanceUID: 'series',
    sopInstanceUID: 'sop',
    frameNumber: 2,
  };
  let element: HTMLDivElement;
  let viewport: ReturnType<typeof createViewport>;
  let displayed: ReturnType<typeof createDisplayed>;
  let group: ReturnType<typeof createToolGroup>;
  let tool: PixelValueTool;
  let frames: FrameRequestCallback[];
  let release: (() => void) | undefined;
  let engine: { id: string; renderViewport: jest.Mock };

  const move = () =>
    element.dispatchEvent(
      new CustomEvent(Events.MOUSE_MOVE, {
        detail: {
          element,
          currentPoints: { canvas: [1, 1], world: [1, 1, 0] },
        },
      })
    );
  const flush = () => {
    const callbacks = frames.splice(0);
    callbacks.forEach((callback) => callback(0));
  };

  const createDisplayed = (
    source: Parameters<typeof utilities.getImageDataMetadata>[0]
  ) => ({
    ...utilities.getImageDataMetadata(source),
    metadata: { Modality: 'CT', FrameOfReferenceUID: 'for' },
    hasPixelSpacing: true,
    imageData: { worldToIndex: ([x, y, z]: Types.Point3) => [x, y, z] },
    voxelManager: { getAtIJKPoint: ([x, y]: Types.Point3) => 40 + x + 5 * y },
  });
  const createViewport = () => ({
    id: viewportId,
    element,
    getCurrentImageId: jest.fn(() => displayedId),
    getCornerstoneImage: jest.fn(() => ({ imageId: displayedId })),
    getCurrentImageIdIndex: () => 1,
    getImageIds: () => [displayedId],
    hasImageURI: () => true,
    getImageData: () => displayed,
    getViewReferenceId: () => `imageId:${displayedId}`,
    getViewReference: () => ({
      viewPlaneNormal: [0, 0, 1] as Types.Point3,
      viewUp: [0, 1, 0] as Types.Point3,
    }),
    getCamera: () => ({
      viewPlaneNormal: [0, 0, 1] as Types.Point3,
      viewUp: [0, 1, 0] as Types.Point3,
    }),
    getRenderingEngine: () => engine,
    canvasToWorld: ([x, y]: Types.Point2): Types.Point3 => [x, y, 0],
    setStack: jest.fn(),
    render: jest.fn(),
  });

  beforeEach(() => {
    frames = [];
    jest
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback) => {
        frames.push(callback);
        return frames.length;
      });
    jest
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation(() => undefined);
    element = document.createElement('div');
    const scalarData = Int16Array.from({ length: 25 }, (_, i) => i - 12);
    const source = {
      imageId: dicomId,
      sizeInBytes: scalarData.byteLength,
      rows: 5,
      columns: 5,
      width: 5,
      height: 5,
      color: false,
      numberOfComponents: 1,
      imageQualityStatus: CoreEnums.ImageQualityStatus.FULL_RESOLUTION,
      slope: 2,
      intercept: -100,
      preScale: { enabled: false, scaled: false },
      voxelManager: utilities.VoxelManager.createImageVoxelManager({
        width: 5,
        height: 5,
        scalarData,
      }),
    };
    const modules = {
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
    cache.putImageSync(dicomId, source as never);
    cache.pinImage(dicomId, 'pixel-value-test');
    displayed = createDisplayed(source as never);
    cache.putImageSync(displayedId, {
      imageId: displayedId,
      rows: 5,
      columns: 5,
      width: 5,
      height: 5,
      sizeInBytes: 75,
      color: true,
      numberOfComponents: 3,
      slope: 1,
      intercept: 0,
      preScale: { enabled: false, scaled: false },
    } as never);
    cache.pinImage(displayedId, displayedPin);
    engine = { id: engineId, renderViewport: jest.fn() };
    viewport = createViewport();
    const enabled = {
      viewport,
      viewportId,
      renderingEngineId: engineId,
      renderingEngine: engine,
    };
    (getEnabledElement as jest.Mock).mockReturnValue(enabled);
    (getEnabledElementByIds as jest.Mock).mockReturnValue(enabled);
    (getRenderingEngine as jest.Mock).mockReturnValue(engine);
    (getRenderingEngines as jest.Mock).mockReturnValue([engine]);
    (utilities.getViewportsWithImageURI as jest.Mock).mockReturnValue([
      viewport,
    ]);
    annotationRenderingEngine.addViewportElement(viewportId, element);
    addTool(PixelValueTool);
    group = createToolGroup(groupId);
    group.addTool(PixelValueTool.toolName);
    group.setToolActive(PixelValueTool.toolName);
    tool = group.getToolInstance(PixelValueTool.toolName) as PixelValueTool;
    group.addViewport(viewportId, engineId);
    engine.renderViewport.mockClear();
    (drawTextBox as jest.Mock).mockClear();
  });

  afterEach(() => {
    release?.();
    release = undefined;
    destroyToolGroup(groupId);
    annotationRenderingEngine.removeViewportElement(viewportId, element);
    if (cache.getImage(dicomId)) {
      cache.removeImageLoadObject(dicomId, { force: true });
    }
    cache.unpinImage(displayedId, displayedPin);
    if (cache.getImage(displayedId)) {
      cache.removeImageLoadObject(displayedId, { force: true });
    }
    jest.restoreAllMocks();
  });

  it('renders the displayed fallback, retained DICOM and fallback again without changing the displayed image', () => {
    const modified = jest.fn();
    eventTarget.addEventListener(Events.ANNOTATION_MODIFIED, modified);
    try {
      move();
      expect(frames).toHaveLength(1);
      flush();
      expect(drawTextBox).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.any(String),
        '0',
        ['46'],
        [13, 33],
        expect.anything()
      );
      release = registerMeasurementImageAssociation(viewport as never, {
        displayed: { imageId: displayedId, identity },
        dicom: { imageId: dicomId, identity },
        fullFrame: true,
      });
      move();
      flush();
      expect(drawTextBox).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.any(String),
        '0',
        ['-112 HU'],
        [13, 33],
        expect.anything()
      );
      release();
      release = undefined;
      move();
      flush();
      expect(drawTextBox).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.any(String),
        '0',
        ['46'],
        [13, 33],
        expect.anything()
      );
      expect(modified).not.toHaveBeenCalled();
      expect(viewport.getCurrentImageId()).toBe(displayedId);
      expect(viewport.getImageData()).toBe(displayed);
      expect(viewport.setStack).not.toHaveBeenCalled();
      expect(viewport.render).not.toHaveBeenCalled();
      expect(engine.renderViewport).not.toHaveBeenCalled();

      group.setToolDisabled(PixelValueTool.toolName);
      flush();
      (drawTextBox as jest.Mock).mockClear();
      move();
      flush();
      expect(drawTextBox).not.toHaveBeenCalled();
    } finally {
      eventTarget.removeEventListener(Events.ANNOTATION_MODIFIED, modified);
    }
  });

  it('tears down an active tool on group destruction without disabling unrelated tools', () => {
    const removeListener = jest.spyOn(element, 'removeEventListener');
    const removeGlobalListener = jest.spyOn(eventTarget, 'removeEventListener');
    const unrelated = createToolGroup('pixel-unrelated');
    unrelated.addTool(PixelValueTool.toolName);
    const otherTool = unrelated.getToolInstance(PixelValueTool.toolName);
    const otherDestroy = jest.spyOn(otherTool, 'onToolGroupDestroyed');
    const unrelatedDisabled = jest.fn();
    const instances = group.getToolInstances();
    instances.unrelated = { onSetToolDisabled: unrelatedDisabled };
    move();
    destroyToolGroup(groupId);
    expect(removeListener).toHaveBeenCalledWith(
      Events.MOUSE_MOVE,
      expect.any(Function)
    );
    for (const event of [
      Events.TOOLGROUP_VIEWPORT_ADDED,
      Events.TOOLGROUP_VIEWPORT_REMOVED,
      CoreEnums.Events.ELEMENT_ENABLED,
      CoreEnums.Events.ELEMENT_DISABLED,
    ]) {
      expect(removeGlobalListener).toHaveBeenCalledWith(
        event,
        expect.any(Function)
      );
    }
    expect(unrelatedDisabled).not.toHaveBeenCalled();
    expect(otherDestroy).not.toHaveBeenCalled();
    flush();
    (drawTextBox as jest.Mock).mockClear();
    move();
    expect(frames).toHaveLength(0);
    flush();
    expect(drawTextBox).not.toHaveBeenCalled();
    destroyToolGroup('pixel-unrelated');
  });

  it('never labels rendered pixels HU even when the unit callback asks for it', () => {
    tool.configuration.getUnit = jest.fn(() => 'HU');
    move();
    flush();
    expect(drawTextBox).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(String),
      '0',
      ['46'],
      [13, 33],
      expect.anything()
    );
    release = registerMeasurementImageAssociation(viewport as never, {
      displayed: { imageId: displayedId, identity },
      dicom: { imageId: dicomId, identity },
      fullFrame: true,
    });

    move();
    flush();
    expect(drawTextBox).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(String),
      '0',
      ['-112 HU'],
      [13, 33],
      expect.anything()
    );
  });

  it('exports persistent probe statistics only after resolving quantitative DICOM', () => {
    const target = `imageId:${displayedId}`;
    const ann = {
      metadata: { toolName: 'Probe', referencedImageId: displayedId },
      invalidated: false,
      data: {
        handles: { points: [[1, 1, 0] as Types.Point3] },
        cachedStats: { [target]: {} } as Record<
          string,
          { value?: number; modalityUnit?: string; isQuantitative?: boolean }
        >,
      },
    };
    const calculate = () => {
      tool._calculateCachedStats(
        ann,
        engine,
        { viewport } as never,
        undefined,
        true
      );
      setViewportMeasurementStats(
        ann,
        viewport as never,
        target,
        ann.data.cachedStats[target]
      );
      return ann.data.cachedStats[target];
    };
    expect(calculate()).toMatchObject({ value: 46, isQuantitative: false });
    expect(ann.data.cachedStats[target].modalityUnit).toBeUndefined();
    expect(
      getViewportMeasurementStatsData(ann, viewport as never, [target])
        .cachedStats
    ).toEqual({});
    release = registerMeasurementImageAssociation(viewport as never, {
      displayed: { imageId: displayedId, identity },
      dicom: { imageId: dicomId, identity },
      fullFrame: true,
    });
    expect(calculate()).toMatchObject({
      value: -112,
      modalityUnit: 'HU',
      isQuantitative: true,
    });
    expect(
      getViewportMeasurementStatsData(ann, viewport as never, [target])
        .cachedStats[target]
    ).toMatchObject({ value: -112 });
  });

  it('does not let a callback relabel a non-HU DICOM source as HU', () => {
    const getMetadata = (metaData.get as jest.Mock).getMockImplementation();
    (metaData.get as jest.Mock).mockImplementation((type, ...args) =>
      type === 'modalityLutModule'
        ? { rescaleType: 'OD' }
        : getMetadata(type, ...args)
    );
    tool.configuration.getUnit = jest.fn(() => 'HU');
    release = registerMeasurementImageAssociation(viewport as never, {
      displayed: { imageId: displayedId, identity },
      dicom: { imageId: dicomId, identity },
      fullFrame: true,
    });
    move();
    flush();
    expect((drawTextBox as jest.Mock).mock.lastCall[3]).toEqual(['-112']);
  });

  it('does not trust an evicted or grayscale rendered image as quantitative', () => {
    const image = cache.getImage(displayedId);
    image.color = false;
    image.numberOfComponents = 1;
    tool.configuration.getUnit = jest.fn(() => 'HU');
    move();
    flush();
    expect((drawTextBox as jest.Mock).mock.lastCall[3]).toEqual(['46']);
    cache.removeImageLoadObject(displayedId, { force: true });
    move();
    flush();
    expect((drawTextBox as jest.Mock).mock.lastCall[3]).toEqual(['46']);
  });

  it('keeps HU for proven native pixels but not mismatched frame pixels', () => {
    const image = cache.getImage(displayedId);
    const pixelData = Int16Array.from({ length: 25 }, (_, i) => 40 + i);
    const voxelManager = utilities.VoxelManager.createImageVoxelManager({
      width: 5,
      height: 5,
      scalarData: pixelData,
    });
    Object.assign(displayed, { voxelManager });
    Object.assign(image, {
      color: false,
      numberOfComponents: 1,
      preScale: { enabled: true, scaled: true },
      voxelManager,
      imageFrame: {
        samplesPerPixel: 1,
        photometricInterpretation: 'MONOCHROME2',
        pixelData,
      },
    });
    move();
    flush();
    expect((drawTextBox as jest.Mock).mock.lastCall[3]).toEqual(['46 HU']);
    image.imageFrame.pixelData = Int16Array.from(pixelData);
    move();
    flush();
    expect((drawTextBox as jest.Mock).mock.lastCall[3]).toEqual(['46']);
  });

  it('reattaches after element enable only for its own viewport', () => {
    eventTarget.dispatchEvent(
      new CustomEvent(CoreEnums.Events.ELEMENT_DISABLED, {
        detail: { element, viewportId, renderingEngineId: engineId },
      })
    );
    flush();
    move();
    expect(frames).toHaveLength(0);
    eventTarget.dispatchEvent(
      new CustomEvent(CoreEnums.Events.ELEMENT_ENABLED, {
        detail: { element, viewportId: 'foreign', renderingEngineId: engineId },
      })
    );
    move();
    expect(frames).toHaveLength(0);
    eventTarget.dispatchEvent(
      new CustomEvent(CoreEnums.Events.ELEMENT_ENABLED, {
        detail: { element, viewportId, renderingEngineId: engineId },
      })
    );
    move();
    flush();
    expect(drawTextBox).toHaveBeenCalled();
  });

  it('detaches on group viewport removal and reattaches when it is added again', () => {
    const removeListener = jest.spyOn(element, 'removeEventListener');
    move();
    flush();
    group.removeViewports(engineId, viewportId);
    expect(removeListener).toHaveBeenCalledWith(
      Events.MOUSE_MOVE,
      expect.any(Function)
    );
    flush();
    (drawTextBox as jest.Mock).mockClear();
    move();
    expect(frames).toHaveLength(0);

    group.addViewport(viewportId, engineId);
    move();
    flush();
    expect(drawTextBox).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      '0',
      ['46'],
      [13, 33],
      expect.anything()
    );
  });
});

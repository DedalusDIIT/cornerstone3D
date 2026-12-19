import {
  cache,
  eventTarget,
  getEnabledElementByIds,
  Enums as CoreEnums,
  utilities,
} from '@cornerstonejs/core';
import type { Types } from '@cornerstonejs/core';
import { Events } from '../../enums';
import { drawTextBox } from '../../drawingSvg';
import { getToolGroup } from '../../store/ToolGroupManager';
import triggerAnnotationRender from '../../utilities/triggerAnnotationRender';
import getViewportICamera from '../../utilities/getViewportICamera';
import { measurementSourceForTarget } from '../../utilities/measurementSourceForTarget';
import type { SVGDrawingHelper } from '../../types';
import type { ProbeAnnotation } from '../../types/ToolSpecificAnnotationTypes';
import ProbeTool from './ProbeTool';

type ViewportInfo = { viewportId: string; renderingEngineId: string };
type Cursor = { canvas: Types.Point2; touch: boolean };

/**
 * Register and add to a tool group, then activate without a mouse binding.
 * Observes normalized mouse hover/drag and touch start/drag without consuming
 * them; the readout is viewport-local, not a stored annotation. Use the usual
 * annotation text styles for this tool. Disable before destroying the group:
 * ToolGroupManager's destroy API does not notify tool instances.
 *
 * `configuration.getUnit(imageId, modality, probeUnit)` can select the unit
 * for each image. For legacy Nova parity, return HU only for CT ORIGINAL,
 * non-LOCALIZER images, otherwise SI; return undefined when image type is
 * unavailable to omit the unit. RGB display fallbacks are never labeled HU,
 * even if the callback returns HU; grayscale DICOM pixels and other callback
 * results retain their configured units. Probe source selection and scaling
 * are reused; this tool does not load or display images.
 */
class PixelValueTool extends ProbeTool {
  static toolName = 'PixelValue';

  private elements = new Map<HTMLDivElement, ViewportInfo>();
  private cursors = new Map<HTMLDivElement, Cursor>();
  private readonly uid = utilities.uuidv4();

  onSetToolActive = (): void => {
    eventTarget.addEventListener(
      Events.TOOLGROUP_VIEWPORT_ADDED,
      this.viewportAdded
    );
    eventTarget.addEventListener(
      Events.TOOLGROUP_VIEWPORT_REMOVED,
      this.viewportRemoved
    );
    eventTarget.addEventListener(
      CoreEnums.Events.ELEMENT_DISABLED,
      this.elementDisabled
    );
    getToolGroup(this.toolGroupId)?.viewportsInfo.forEach((info) =>
      this.attach(info)
    );
  };

  onSetToolPassive = (): void => this.cleanup();
  onSetToolEnabled = (): void => this.cleanup();
  onSetToolDisabled = (): void => this.cleanup();

  private viewportAdded = (evt: CustomEvent): void => {
    if (evt.detail.toolGroupId === this.toolGroupId) {
      this.attach(evt.detail);
    }
  };

  private viewportRemoved = (evt: CustomEvent): void => {
    const { toolGroupId, viewportId, renderingEngineId } = evt.detail;
    if (toolGroupId !== this.toolGroupId) {
      return;
    }
    for (const [element, info] of this.elements) {
      if (
        info.renderingEngineId === renderingEngineId &&
        (!viewportId || info.viewportId === viewportId)
      ) {
        this.detach(element);
      }
    }
  };

  private elementDisabled = (evt: CustomEvent): void => {
    if (this.elements.has(evt.detail.element)) {
      this.detach(evt.detail.element, false);
    }
  };

  private attach(info: ViewportInfo): void {
    const element = getEnabledElementByIds(
      info.viewportId,
      info.renderingEngineId
    )?.viewport.element as HTMLDivElement;
    if (!element || this.elements.has(element)) {
      return;
    }
    this.elements.set(element, info);
    element.addEventListener(Events.MOUSE_MOVE, this.move);
    element.addEventListener(Events.MOUSE_DRAG, this.move);
    element.addEventListener(Events.TOUCH_START, this.move);
    element.addEventListener(Events.TOUCH_DRAG, this.move);
    element.addEventListener(Events.TOUCH_END, this.clear);
    element.addEventListener(Events.TOUCH_TAP, this.clear);
    element.addEventListener('mouseleave', this.clear);
  }

  private detach(element: HTMLDivElement, render = true): void {
    element.removeEventListener(Events.MOUSE_MOVE, this.move);
    element.removeEventListener(Events.MOUSE_DRAG, this.move);
    element.removeEventListener(Events.TOUCH_START, this.move);
    element.removeEventListener(Events.TOUCH_DRAG, this.move);
    element.removeEventListener(Events.TOUCH_END, this.clear);
    element.removeEventListener(Events.TOUCH_TAP, this.clear);
    element.removeEventListener('mouseleave', this.clear);
    const hadCursor = this.cursors.delete(element);
    this.elements.delete(element);
    if (hadCursor && render) {
      triggerAnnotationRender(element);
    }
  }

  private cleanup(): void {
    eventTarget.removeEventListener(
      Events.TOOLGROUP_VIEWPORT_ADDED,
      this.viewportAdded
    );
    eventTarget.removeEventListener(
      Events.TOOLGROUP_VIEWPORT_REMOVED,
      this.viewportRemoved
    );
    eventTarget.removeEventListener(
      CoreEnums.Events.ELEMENT_DISABLED,
      this.elementDisabled
    );
    for (const element of this.elements.keys()) {
      this.detach(element);
    }
  }

  private move = (evt: Event): void => {
    const element = evt.currentTarget as HTMLDivElement;
    const canvas = (evt as CustomEvent).detail?.currentPoints?.canvas;
    if (!canvas) {
      return;
    }
    this.cursors.set(element, {
      canvas: [...canvas] as Types.Point2,
      touch: evt.type === Events.TOUCH_START || evt.type === Events.TOUCH_DRAG,
    });
    triggerAnnotationRender(element);
  };

  private clear = (evt: Event): void => {
    const element = evt.currentTarget as HTMLDivElement;
    if (this.cursors.delete(element)) {
      triggerAnnotationRender(element);
    }
  };

  // Never enter Probe's persistent annotation/drag lifecycle.
  addNewAnnotation = (): ProbeAnnotation => undefined;

  renderAnnotation = (
    enabledElement: Types.IEnabledElement,
    svgDrawingHelper: SVGDrawingHelper
  ): boolean => {
    const { viewport } = enabledElement;
    const cursor = this.cursors.get(viewport.element as HTMLDivElement);
    if (!cursor) {
      return false;
    }

    const targetId = this.getTargetId(viewport);
    if (!targetId) {
      return false;
    }
    const world = viewport.canvasToWorld(cursor.canvas);
    const camera = getViewportICamera(viewport);
    const referencedImageId = this.getReferencedImageId(
      viewport,
      world,
      camera.viewPlaneNormal,
      camera.viewUp
    );
    const annotation = {
      annotationUID: this.uid,
      invalidated: false,
      metadata: { toolName: this.getToolName(), referencedImageId },
      data: {
        handles: { points: [world] },
        cachedStats: { [targetId]: {} },
      },
    };
    this._calculateCachedStats(
      annotation,
      viewport.getRenderingEngine(),
      enabledElement,
      undefined,
      true
    );
    const { value, modalityUnit, Modality } = annotation.data.cachedStats[
      targetId
    ] as {
      value?: number;
      modalityUnit?: string;
      Modality?: string;
    };
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return false;
    }
    const getUnit = this.configuration.getUnit as
      | ((
          imageId: string,
          modality: string | undefined,
          probeUnit: string | undefined
        ) => string | undefined)
      | undefined;
    const source = measurementSourceForTarget(viewport, targetId);
    let unit = getUnit
      ? getUnit(referencedImageId, Modality, modalityUnit)
      : modalityUnit;
    const displayedImage = referencedImageId
      ? cache.getImage(referencedImageId)
      : undefined;
    const isRgbFallback =
      source?.kind !== 'dicom' &&
      displayedImage?.color === true &&
      displayedImage.numberOfComponents > 1;
    const isUnverifiedFallback =
      targetId.startsWith('imageId:') &&
      source?.kind !== 'dicom' &&
      (!displayedImage || isRgbFallback);
    if (isUnverifiedFallback && unit?.trim().toUpperCase() === 'HU') {
      // Nova's callback can infer HU from modality/ImageType metadata. RGB
      // display pixels, or an evicted/unverified displayed image, are not
      // evidence that the sampled values are calibrated grayscale CT values.
      unit = undefined;
    }
    const offset = cursor.touch ? -70 : 12;
    const styleSpecifier = {
      toolGroupId: this.toolGroupId,
      toolName: this.getToolName(),
      viewportId: viewport.id,
      annotationUID: this.uid,
    };
    const textStyle = this.getLinkedTextBoxStyle(styleSpecifier);
    if (textStyle.visibility === false) {
      return false;
    }
    drawTextBox(
      svgDrawingHelper,
      this.uid,
      '0',
      [`${Number.parseFloat(value.toFixed(3))} ${unit || ''}`.trim()],
      [cursor.canvas[0] + offset, cursor.canvas[1] + offset + 20],
      { ...textStyle, padding: 0 }
    );
    return true;
  };
}

export default PixelValueTool;

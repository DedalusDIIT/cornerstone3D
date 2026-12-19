import { AnnotationTool, BaseTool, measurementTargetFilters } from '../base';
import { vec2, vec3 } from 'gl-matrix';

import {
  cache,
  getEnabledElement,
  VolumeViewport,
  utilities as csUtils,
  getEnabledElementByViewportId,
} from '@cornerstonejs/core';
import type { Types } from '@cornerstonejs/core';

import throttle from '../../utilities/throttle';
import {
  addAnnotation,
  getAnnotations,
  removeAnnotation,
} from '../../stateManagement/annotation/annotationState';
import { isAnnotationLocked } from '../../stateManagement/annotation/annotationLocking';
import { isAnnotationVisible } from '../../stateManagement/annotation/annotationVisibility';
import {
  triggerAnnotationCompleted,
  triggerAnnotationModified,
} from '../../stateManagement/annotation/helpers/state';
import {
  drawCircle as drawCircleSvg,
  drawHandles as drawHandlesSvg,
  drawEllipseByCoordinates,
} from '../../drawingSvg';
import { state } from '../../store/state';
import { ChangeTypes, Events, MeasurementType } from '../../enums';
import { getViewportIdsWithToolToRender } from '../../utilities/viewportFilters';
import {
  resetElementCursor,
  hideElementCursor,
} from '../../cursors/elementCursor';
import type {
  EventTypes,
  ToolHandle,
  TextBoxHandle,
  PublicToolProps,
  ToolProps,
  SVGDrawingHelper,
  Annotation,
  Statistics,
} from '../../types';
import type { CircleROIAnnotation } from '../../types/ToolSpecificAnnotationTypes';

import triggerAnnotationRenderForViewportIds from '../../utilities/triggerAnnotationRenderForViewportIds';
import type { StyleSpecifier } from '../../types/AnnotationStyle';
import { getPixelValueUnits } from '../../utilities/getPixelValueUnits';
import { viewportSupportsImageSlices } from '../../utilities/viewportCapabilities';
import { isViewportPreScaled } from '../../utilities/viewport/isViewportPreScaled';
import {
  getViewportMeasurementStats,
  getViewportMeasurementRenderStatsData,
  invalidateViewportMeasurementStats,
  measurementROICalibration,
  measurementSourceForTarget,
  isQuantitativeMeasurementSource,
  measurementVoxelManager,
  setViewportMeasurementStats,
} from '../../utilities/measurementSourceForTarget';
import {
  getCanvasCircleCorners,
  getCanvasCircleRadius,
} from '../../utilities/math/circle';
import { getCanvasEllipseCorners } from '../../utilities/math/ellipse';
import { BasicStatsCalculator } from '../../utilities/math/basic';
import { getStyleProperty } from '../../stateManagement/annotation/config/helpers';
import {
  createGetTextLines,
  type MetricDefinition,
} from '../../utilities/defaultGetTextLines';
import getEllipseWorldCoordinates from '../../utilities/getEllipseWorldCoordinates';
import sampleAreaAnnotationVoxels from '../../utilities/sampleAreaAnnotationVoxels';
import { hasValidAreaAnnotationDimensions } from '../../utilities/areaAnnotationShapeUtils';
import { utilities as cornerstoneUtilities } from '@cornerstonejs/core';

const cs3dLogger = cornerstoneUtilities.logger.toolsLog.getLogger(
  'tools.annotation.CircleROITool'
);

const { transformWorldToIndex } = csUtils;
const { createCircleShape } = csUtils.voxelSlab;

function getCirclePlaneBasis(
  metadata:
    | {
        viewPlaneNormal?: Types.Point3 | null;
        planeRestriction?: {
          inPlaneVector1?: Types.Point3;
          inPlaneVector2?: Types.Point3;
        };
      }
    | undefined
): [Types.Point3, Types.Point3] | undefined {
  let normal = metadata?.viewPlaneNormal;
  if (!normal) {
    const { inPlaneVector1, inPlaneVector2 } = metadata?.planeRestriction ?? {};
    if (inPlaneVector1 && inPlaneVector2) {
      const cross = vec3.cross(
        vec3.create(),
        inPlaneVector1 as vec3,
        inPlaneVector2 as vec3
      );
      normal = [cross[0], cross[1], cross[2]];
    }
  }
  if (
    !normal ||
    !normal.every(Number.isFinite) ||
    vec3.squaredLength(normal as vec3) === 0
  ) {
    return;
  }

  const unitNormal = vec3.normalize(vec3.create(), normal as vec3);
  const referenceAxis =
    Math.abs(unitNormal[0]) < 0.9
      ? vec3.fromValues(1, 0, 0)
      : vec3.fromValues(0, 1, 0);
  const first = vec3.normalize(
    vec3.create(),
    vec3.cross(vec3.create(), unitNormal, referenceAxis)
  );
  const second = vec3.normalize(
    vec3.create(),
    vec3.cross(vec3.create(), unitNormal, first)
  );
  return [
    [first[0], first[1], first[2]],
    [second[0], second[1], second[2]],
  ];
}

/**
 * An old annotation may have no recorded plane. The current display can
 * supply a plane for pixel geometry only if both handles actually lie on it
 * and its canvas axes form a nondegenerate, reversible mapping.
 */
function getDisplayCirclePlaneBasis(
  viewport,
  canvasCenter: Types.Point2,
  canvasHandle: Types.Point2,
  points: Types.Point3[],
  worldRadius: number
): [Types.Point3, Types.Point3] | undefined {
  const canvasRadius = getCanvasCircleRadius([canvasCenter, canvasHandle]);
  if (!Number.isFinite(canvasRadius) || canvasRadius <= 0) {
    return;
  }
  const canvasX: Types.Point2 = [
    canvasCenter[0] + canvasRadius,
    canvasCenter[1],
  ];
  const canvasY: Types.Point2 = [
    canvasCenter[0],
    canvasCenter[1] + canvasRadius,
  ];
  const worldPoints = [canvasCenter, canvasHandle, canvasX, canvasY].map((p) =>
    viewport.canvasToWorld(p)
  );
  if (
    worldPoints.some(
      (point) => !point || point.length !== 3 || !point.every(Number.isFinite)
    )
  ) {
    return;
  }
  const tolerance = 1e-5 * Math.max(1, worldRadius);
  if (
    vec3.distance(worldPoints[0], points[0] as vec3) > tolerance ||
    vec3.distance(worldPoints[1], points[1] as vec3) > tolerance
  ) {
    return;
  }
  const axisX = vec3.subtract(vec3.create(), worldPoints[2], worldPoints[0]);
  const axisY = vec3.subtract(vec3.create(), worldPoints[3], worldPoints[0]);
  const normal = vec3.cross(vec3.create(), axisX, axisY);
  const axisProduct = vec3.length(axisX) * vec3.length(axisY);
  const normalLength = vec3.length(normal);
  if (
    !Number.isFinite(axisProduct) ||
    !Number.isFinite(normalLength) ||
    axisProduct === 0 ||
    normalLength <= axisProduct * 1e-6
  ) {
    return;
  }
  const handle = vec3.subtract(vec3.create(), worldPoints[1], worldPoints[0]);
  if (Math.abs(vec3.dot(handle, normal)) > tolerance * normalLength) {
    return;
  }
  const canvasTolerance = 1e-5 * Math.max(1, canvasRadius);
  const canvasPoints = [canvasCenter, canvasHandle, canvasX, canvasY];
  for (const [index, canvasPoint] of canvasPoints.entries()) {
    const roundTrip = viewport.worldToCanvas(worldPoints[index]);
    if (
      !roundTrip ||
      roundTrip.length !== 2 ||
      !roundTrip.every(Number.isFinite) ||
      Math.hypot(roundTrip[0] - canvasPoint[0], roundTrip[1] - canvasPoint[1]) >
        canvasTolerance
    ) {
      return;
    }
  }
  return getCirclePlaneBasis({
    viewPlaneNormal: [normal[0], normal[1], normal[2]],
  });
}

/**
 * CircleROITool let you draw annotations that measures the statistics
 * such as area, max, mean and stdDev of an elliptical region of interest.
 * You can use CircleROITool in all perpendicular views (axial, sagittal, coronal).
 * Note: annotation tools in cornerstone3DTools exists in the exact location
 * in the physical 3d space, as a result, by default, all annotations that are
 * drawing in the same frameOfReference will get shared between viewports that
 * are in the same frameOfReference. Circle tool's text box lines are dynamically
 * generated based on the viewport's underlying Modality. For instance, if
 * the viewport is displaying CT, the text box will shown the statistics in Hounsfield units,
 * and if the viewport is displaying PET, the text box will show the statistics in
 * SUV units.
 *
 * The resulting annotation's data (statistics) and metadata (the
 * state of the viewport while drawing was happening) will get added to the
 * ToolState manager and can be accessed from the ToolState by calling getAnnotations
 * or similar methods.
 *
 * Changing tool configuration (see below) you can make the tool to draw the center
 * point circle with a given radius.
 *
 * ```js
 * cornerstoneTools.addTool(CircleROITool)
 *
 * const toolGroup = ToolGroupManager.createToolGroup('toolGroupId')
 *
 * toolGroup.addTool(CircleROITool.toolName)
 *
 * toolGroup.addViewport('viewportId', 'renderingEngineId')
 *
 * toolGroup.setToolActive(CircleROITool.toolName, {
 *   bindings: [
 *    {
 *       mouseButton: MouseBindings.Primary, // Left Click
 *     },
 *   ],
 * })
 *
 * // draw a circle at the center point with 4px radius.
 * toolGroup.setToolConfiguration(CircleROITool.toolName, {
 *   centerPointRadius: 4,
 * });
 * ```
 *
 * Read more in the Docs section of the website.
 */

class CircleROITool extends AnnotationTool {
  static toolName = 'CircleROI';

  _throttledCalculateCachedStats: Function;
  editData: {
    annotation: Annotation;
    viewportIdsToRender: Array<string>;
    handleIndex?: number;
    movingTextBox?: boolean;
    newAnnotation?: boolean;
    hasMoved?: boolean;
  } | null;
  isDrawing: boolean;
  isHandleOutsideImage = false;

  constructor(
    toolProps: PublicToolProps = {},
    defaultToolProps: ToolProps = {
      supportedInteractionTypes: ['Mouse', 'Touch'],
      configuration: {
        shadow: true,
        preventHandleOutsideImage: false,
        // Whether to store point data in the annotation
        storePointData: false,
        // Radius of the circle to draw  at the center point of the circle.
        // Set this zero(0) in order not to draw the circle.
        centerPointRadius: 0,
        calculateStats: true,
        getTextLines: defaultGetTextLines,
        statsCalculator: BasicStatsCalculator,
        simplified: true, // If true, only 2 points are used for the handles, otherwise 5 points are used
        // By default show the statistics of every display set containing
        // pixel values (eg both CT and PT on a fusion viewport), but never
        // SEG and the like - see measurementTargetFilters for alternatives
        targetsFilter: measurementTargetFilters.allPixelData,
      },
    }
  ) {
    super(toolProps, defaultToolProps);

    this._throttledCalculateCachedStats = throttle(
      this._calculateCachedStatsForViewport,
      100,
      { trailing: true }
    );
  }

  /**
   * Based on the current position of the mouse and the current imageId to create
   * a CircleROI Annotation and stores it in the annotationManager
   *
   * @param evt -  EventTypes.NormalizedMouseEventType
   * @returns The annotation object.
   *
   */
  addNewAnnotation = (evt: EventTypes.InteractionEventType): Annotation => {
    const eventDetail = evt.detail;
    const { currentPoints, element } = eventDetail;
    const worldPos = currentPoints.world;

    this.isDrawing = true;

    let points;
    if (this.configuration.simplified) {
      points = [[...worldPos], [...worldPos]] as [Types.Point3, Types.Point3];
    } else {
      points = [
        [...worldPos],
        [...worldPos],
        [...worldPos],
        [...worldPos],
        [...worldPos],
      ] as [
        Types.Point3,
        Types.Point3,
        Types.Point3,
        Types.Point3,
        Types.Point3,
      ];
    }

    const annotation = <CircleROIAnnotation>this.createAnnotation(evt, points);

    addAnnotation(annotation, element);

    const viewportIdsToRender = getViewportIdsWithToolToRender(
      element,
      this.getToolName()
    );

    this.editData = {
      annotation,
      viewportIdsToRender,
      newAnnotation: true,
      hasMoved: false,
    };
    this._activateDraw(element);

    hideElementCursor(element);

    evt.preventDefault();

    triggerAnnotationRenderForViewportIds(viewportIdsToRender);

    return annotation;
  };

  /**
   * It returns if the canvas point is near the provided annotation in the provided
   * element or not. A proximity is passed to the function to determine the
   * proximity of the point to the annotation in number of pixels.
   *
   * @param element - HTML Element
   * @param annotation - Annotation
   * @param canvasCoords - Canvas coordinates
   * @param proximity - Proximity to tool to consider
   * @returns Boolean, whether the canvas point is near tool
   */
  isPointNearTool = (
    element: HTMLDivElement,
    annotation: CircleROIAnnotation,
    canvasCoords: Types.Point2,
    proximity: number
  ): boolean => {
    const enabledElement = getEnabledElement(element);
    const { viewport } = enabledElement;

    const { points } = annotation.data.handles;
    // Get the radius in world units from the drag distance
    const ellipseWorldCoordinates = getEllipseWorldCoordinates(
      points.slice(0, 2) as [Types.Point3, Types.Point3],
      viewport
    );

    const ellipseCanvasCoordinates = ellipseWorldCoordinates.map((p) =>
      viewport.worldToCanvas(p)
    ) as [Types.Point2, Types.Point2, Types.Point2, Types.Point2];
    const canvasCorners = getCanvasEllipseCorners(
      ellipseCanvasCoordinates as [
        Types.Point2,
        Types.Point2,
        Types.Point2,
        Types.Point2,
      ]
    );

    const [canvasPoint1, canvasPoint2] = canvasCorners;

    const minorEllipse = {
      left: Math.min(canvasPoint1[0], canvasPoint2[0]) + proximity / 2,
      top: Math.min(canvasPoint1[1], canvasPoint2[1]) + proximity / 2,
      width: Math.abs(canvasPoint1[0] - canvasPoint2[0]) - proximity,
      height: Math.abs(canvasPoint1[1] - canvasPoint2[1]) - proximity,
    };

    const majorEllipse = {
      left: Math.min(canvasPoint1[0], canvasPoint2[0]) - proximity / 2,
      top: Math.min(canvasPoint1[1], canvasPoint2[1]) - proximity / 2,
      width: Math.abs(canvasPoint1[0] - canvasPoint2[0]) + proximity,
      height: Math.abs(canvasPoint1[1] - canvasPoint2[1]) + proximity,
    };

    const pointInMinorEllipse = this._pointInEllipseCanvas(
      minorEllipse,
      canvasCoords
    );
    const pointInMajorEllipse = this._pointInEllipseCanvas(
      majorEllipse,
      canvasCoords
    );

    if (pointInMajorEllipse && !pointInMinorEllipse) {
      return true;
    }

    return false;
  };

  /**
   * This is a temporary function to use the old ellipse's canvas-based
   * calculation for isPointNearTool, we should move the the world-based
   * calculation to the tool's isPointNearTool function.
   *
   * @param ellipse - The ellipse object
   * @param location - The location to check
   * @returns True if the point is inside the ellipse
   */
  _pointInEllipseCanvas(ellipse, location: Types.Point2): boolean {
    const xRadius = ellipse.width / 2;
    const yRadius = ellipse.height / 2;

    if (xRadius <= 0.0 || yRadius <= 0.0) {
      return false;
    }

    const center = [ellipse.left + xRadius, ellipse.top + yRadius];
    const normalized = [location[0] - center[0], location[1] - center[1]];

    const inEllipse =
      (normalized[0] * normalized[0]) / (xRadius * xRadius) +
        (normalized[1] * normalized[1]) / (yRadius * yRadius) <=
      1.0;

    return inEllipse;
  }

  toolSelectedCallback = (
    evt: EventTypes.InteractionEventType,
    annotation: CircleROIAnnotation
  ): void => {
    const eventDetail = evt.detail;
    const { element } = eventDetail;

    annotation.highlighted = true;

    const viewportIdsToRender = getViewportIdsWithToolToRender(
      element,
      this.getToolName()
    );

    this.editData = {
      annotation,
      viewportIdsToRender,
      movingTextBox: false,
    };

    hideElementCursor(element);

    this._activateModify(element);

    triggerAnnotationRenderForViewportIds(viewportIdsToRender);

    evt.preventDefault();
  };

  handleSelectedCallback = (
    evt: EventTypes.InteractionEventType,
    annotation: CircleROIAnnotation,
    handle: ToolHandle
  ): void => {
    const eventDetail = evt.detail;
    const { element } = eventDetail;
    const { data } = annotation;

    annotation.highlighted = true;

    let movingTextBox = false;
    let handleIndex;

    if ((handle as TextBoxHandle).worldPosition) {
      movingTextBox = true;
    } else {
      const { points } = data.handles;

      handleIndex = points.findIndex((p) => p === handle);
    }

    // Find viewports to render on drag.
    const viewportIdsToRender = getViewportIdsWithToolToRender(
      element,
      this.getToolName()
    );

    this.editData = {
      annotation,
      viewportIdsToRender,
      handleIndex,
      movingTextBox,
    };
    this._activateModify(element);

    hideElementCursor(element);

    triggerAnnotationRenderForViewportIds(viewportIdsToRender);

    evt.preventDefault();
  };

  _endCallback = (evt: EventTypes.InteractionEventType): void => {
    const eventDetail = evt.detail;
    const { element } = eventDetail;

    const { annotation, viewportIdsToRender, newAnnotation, hasMoved } =
      this.editData;
    const { data } = annotation;

    if (newAnnotation && !hasMoved) {
      return;
    }

    this.doneEditMemo();

    // Circle ROI tool should reset its highlight to false on mouse up (as opposed
    // to other tools that keep it highlighted until the user moves. The reason
    // is that we use top-left and bottom-right handles to define the circle,
    // and they are by definition not in the circle on mouse up.
    annotation.highlighted = false;
    data.handles.activeHandleIndex = null;

    this._deactivateModify(element);
    this._deactivateDraw(element);

    resetElementCursor(element);

    this.editData = null;
    this.isDrawing = false;

    if (
      this.isHandleOutsideImage &&
      this.configuration.preventHandleOutsideImage
    ) {
      removeAnnotation(annotation.annotationUID);
    }

    triggerAnnotationRenderForViewportIds(viewportIdsToRender);

    if (newAnnotation) {
      triggerAnnotationCompleted(annotation);
    }
  };

  _dragDrawCallback = (evt: EventTypes.InteractionEventType): void => {
    this.isDrawing = true;
    const eventDetail = evt.detail;
    const { element, currentPoints } = eventDetail;
    const { world: worldPos, canvas: currentCanvasPoints } = currentPoints;
    const enabledElement = getEnabledElement(element);
    const { viewport } = enabledElement;
    const { canvasToWorld } = viewport;

    const { annotation, viewportIdsToRender, newAnnotation } = this.editData;
    this.createMemo(element, annotation, { newAnnotation });
    const { data } = annotation;
    const centerWorld = data.handles.points[0];
    const centerCanvas = viewport.worldToCanvas(centerWorld as Types.Point3);

    if (this.configuration.simplified) {
      data.handles.points[1] = worldPos;
    } else {
      const radiusCanvas = vec2.distance(centerCanvas, currentCanvasPoints);

      // Update other handles based on the new radius
      data.handles.points[0] = [...centerWorld];
      data.handles.points[1] = canvasToWorld([
        centerCanvas[0],
        centerCanvas[1] - radiusCanvas,
      ]);
      data.handles.points[2] = canvasToWorld([
        centerCanvas[0],
        centerCanvas[1] + radiusCanvas,
      ]);
      data.handles.points[3] = canvasToWorld([
        centerCanvas[0] - radiusCanvas,
        centerCanvas[1],
      ]);
      data.handles.points[4] = canvasToWorld([
        centerCanvas[0] + radiusCanvas,
        centerCanvas[1],
      ]);
    }

    annotation.invalidated = true;

    this.editData.hasMoved = true;

    triggerAnnotationRenderForViewportIds(viewportIdsToRender);

    triggerAnnotationModified(annotation, element, ChangeTypes.HandlesUpdated);
  };

  _dragModifyCallback = (evt: EventTypes.InteractionEventType): void => {
    this.isDrawing = true;
    const eventDetail = evt.detail;
    const { element } = eventDetail;

    const {
      annotation,
      viewportIdsToRender,
      handleIndex,
      movingTextBox,
      newAnnotation,
    } = this.editData;
    this.createMemo(element, annotation, { newAnnotation });
    const { data } = annotation;

    if (movingTextBox) {
      const { deltaPoints } = eventDetail;
      const worldPosDelta = deltaPoints.world;

      const { textBox } = data.handles;
      const { worldPosition } = textBox;

      worldPosition[0] += worldPosDelta[0];
      worldPosition[1] += worldPosDelta[1];
      worldPosition[2] += worldPosDelta[2];

      textBox.hasMoved = true;
    } else if (handleIndex === undefined) {
      // Moving tool
      const { deltaPoints } = eventDetail;
      const worldPosDelta = deltaPoints.world;

      const points = data.handles.points;

      points.forEach((point) => {
        point[0] += worldPosDelta[0];
        point[1] += worldPosDelta[1];
        point[2] += worldPosDelta[2];
      });
      annotation.invalidated = true;
    } else {
      this._dragHandle(evt);
      annotation.invalidated = true;
    }

    triggerAnnotationRenderForViewportIds(viewportIdsToRender);

    if (annotation.invalidated) {
      triggerAnnotationModified(
        annotation,
        element,
        ChangeTypes.HandlesUpdated
      );
    }
  };

  _dragHandle = (evt: EventTypes.InteractionEventType): void => {
    const eventDetail = evt.detail;
    const { element } = eventDetail;
    const enabledElement = getEnabledElement(element);
    const { canvasToWorld, worldToCanvas } = enabledElement.viewport;

    const { annotation, handleIndex } = this.editData;
    const { data } = annotation;
    const { points } = data.handles;

    const { currentPoints, deltaPoints } = eventDetail;

    // If the handleIndex is 0, it means we are moving the whole ROI
    if (handleIndex === 0) {
      const worldPosDelta = deltaPoints.world;

      points.forEach((point) => {
        vec3.add(point, point, worldPosDelta);
      });
    } else {
      const centerWorld = points[0];
      const centerCanvas = worldToCanvas(centerWorld);
      const currentCanvasPoint = currentPoints.canvas;

      const newRadiusCanvas = vec2.distance(centerCanvas, currentCanvasPoint);
      //Update the handles based on the new radius
      points[1] = canvasToWorld([
        centerCanvas[0],
        centerCanvas[1] - newRadiusCanvas,
      ]); // Top
      points[2] = canvasToWorld([
        centerCanvas[0],
        centerCanvas[1] + newRadiusCanvas,
      ]); // Bottom
      points[3] = canvasToWorld([
        centerCanvas[0] - newRadiusCanvas,
        centerCanvas[1],
      ]); // Left
      points[4] = canvasToWorld([
        centerCanvas[0] + newRadiusCanvas,
        centerCanvas[1],
      ]); // Right
    }
    annotation.invalidated = true;
  };

  cancel = (element: HTMLDivElement) => {
    if (this.isDrawing) {
      this.isDrawing = false;
      this._deactivateDraw(element);
      this._deactivateModify(element);
      resetElementCursor(element);

      const { annotation, viewportIdsToRender, newAnnotation } = this.editData;
      annotation.highlighted = false;
      annotation.data.handles.activeHandleIndex = null;

      triggerAnnotationRenderForViewportIds(viewportIdsToRender);

      if (newAnnotation) {
        triggerAnnotationCompleted(annotation);
      }

      this.editData = null;
      return annotation.annotationUID;
    }
  };

  _activateModify = (element) => {
    state.isInteractingWithTool = true;
    element.addEventListener(Events.MOUSE_UP, this._endCallback);
    element.addEventListener(Events.MOUSE_DRAG, this._dragModifyCallback);
    element.addEventListener(Events.MOUSE_CLICK, this._endCallback);
    element.addEventListener(Events.TOUCH_END, this._endCallback);
    element.addEventListener(Events.TOUCH_DRAG, this._dragModifyCallback);
    element.addEventListener(Events.TOUCH_TAP, this._endCallback);
  };

  _deactivateModify = (element) => {
    state.isInteractingWithTool = false;
    element.removeEventListener(Events.MOUSE_UP, this._endCallback);
    element.removeEventListener(Events.MOUSE_DRAG, this._dragModifyCallback);
    element.removeEventListener(Events.MOUSE_CLICK, this._endCallback);
    element.removeEventListener(Events.TOUCH_END, this._endCallback);
    element.removeEventListener(Events.TOUCH_DRAG, this._dragModifyCallback);
    element.removeEventListener(Events.TOUCH_TAP, this._endCallback);
  };

  _activateDraw = (element) => {
    state.isInteractingWithTool = true;
    element.addEventListener(Events.MOUSE_UP, this._endCallback);
    element.addEventListener(Events.MOUSE_DRAG, this._dragDrawCallback);
    element.addEventListener(Events.MOUSE_MOVE, this._dragDrawCallback);
    element.addEventListener(Events.MOUSE_CLICK, this._endCallback);
    element.addEventListener(Events.TOUCH_END, this._endCallback);
    element.addEventListener(Events.TOUCH_DRAG, this._dragDrawCallback);
    element.addEventListener(Events.TOUCH_TAP, this._endCallback);
  };

  _deactivateDraw = (element) => {
    state.isInteractingWithTool = false;
    element.removeEventListener(Events.MOUSE_UP, this._endCallback);
    element.removeEventListener(Events.MOUSE_DRAG, this._dragDrawCallback);
    element.removeEventListener(Events.MOUSE_MOVE, this._dragDrawCallback);
    element.removeEventListener(Events.MOUSE_CLICK, this._endCallback);
    element.removeEventListener(Events.TOUCH_END, this._endCallback);
    element.removeEventListener(Events.TOUCH_DRAG, this._dragDrawCallback);
    element.removeEventListener(Events.TOUCH_TAP, this._endCallback);
  };

  /**
   * it is used to draw the circleROI annotation in each
   * request animation frame. It calculates the updated cached statistics if
   * data is invalidated and cache it.
   *
   * @param enabledElement - The Cornerstone's enabledElement.
   * @param svgDrawingHelper - The svgDrawingHelper providing the context for drawing.
   */
  renderAnnotation = (
    enabledElement: Types.IEnabledElement,
    svgDrawingHelper: SVGDrawingHelper
  ): boolean => {
    let renderStatus = false;
    const { viewport } = enabledElement;
    const { element } = viewport;

    let annotations = getAnnotations(this.getToolName(), element);

    if (!annotations?.length) {
      return renderStatus;
    }

    annotations = this.filterInteractableAnnotationsForElement(
      element,
      annotations
    );

    if (!annotations?.length) {
      return renderStatus;
    }

    const renderingEngine = viewport.getRenderingEngine();

    const styleSpecifier: StyleSpecifier = {
      toolGroupId: this.toolGroupId,
      toolName: this.getToolName(),
      viewportId: enabledElement.viewport.id,
    };

    for (let i = 0; i < annotations.length; i++) {
      const annotation = annotations[i] as CircleROIAnnotation;
      const { annotationUID, data } = annotation;
      const { handles } = data;
      const { points, activeHandleIndex } = handles;

      const targetIds = this.getMeasurementTargets(viewport, data);
      styleSpecifier.annotationUID = annotationUID;

      const { color, lineWidth, lineDash } = this.getAnnotationStyle({
        annotation,
        styleSpecifier,
      });

      const canvasCoordinates: Types.Point2[] = points.map((p) =>
        viewport.worldToCanvas(p)
      );
      const center = canvasCoordinates[0];
      const radius = getCanvasCircleRadius([center, canvasCoordinates[1]]);
      const canvasCorners = getCanvasCircleCorners([
        center,
        canvasCoordinates[1],
      ]);

      const { centerPointRadius } = this.configuration;

      // If cachedStats does not exist for one of the measurement targets, or
      // is incomplete (see statsNeedUpdate), force to recalculate the stats
      // from the points.  Every filtered target gets seeded here, so a single
      // (eg fusion) viewport computes the stats for all of them even when no
      // other viewport has done so.
      const viewportCachedStats: Record<string, Record<string, unknown>> = {};
      let needsViewportStats = false;
      for (const targetId of targetIds) {
        const stats = getViewportMeasurementStats(
          annotation,
          viewport,
          targetId
        ) as Record<string, unknown> | undefined;
        if (stats === undefined) {
          viewportCachedStats[targetId] = {};
          needsViewportStats = true;
        } else {
          viewportCachedStats[targetId] = stats;
          needsViewportStats ||= this.statsNeedUpdate(stats);
        }
      }
      if (needsViewportStats && !annotation.invalidated) {
        const wasInvalidated = annotation.invalidated;
        this._calculateCachedStatsForViewport(
          annotation,
          viewport,
          renderingEngine,
          enabledElement,
          viewportCachedStats
        );
        if (
          !wasInvalidated &&
          targetIds.some((id) => !this.statsNeedUpdate(data.cachedStats?.[id]))
        ) {
          triggerAnnotationModified(
            annotation,
            element,
            ChangeTypes.StatsUpdated
          );
        }
      } else if (annotation.invalidated) {
        this._throttledCalculateCachedStats(
          annotation,
          viewport,
          renderingEngine,
          enabledElement,
          viewportCachedStats
        );
        // If the invalidated data is as a result of volumeViewport manipulation
        // of the tools, we need to invalidate the related viewports data, so that
        // when scrolling to the related slice in which the tool were manipulated
        // we re-render the correct tool position. This is due to stackViewport
        // which doesn't have the full volume at each time, and we are only working
        // on one slice at a time.
        if (viewport instanceof VolumeViewport) {
          const { referencedImageId } = annotation.metadata;

          // invalidate all the relevant stackViewports if they are not
          // at the referencedImageId
          for (const targetId in data.cachedStats) {
            if (targetId.startsWith('imageId')) {
              const viewports = renderingEngine
                .getViewports()
                .filter(viewportSupportsImageSlices);

              const invalidatedStack = viewports.find((vp) => {
                // The stack viewport that contains the imageId but is not
                // showing it currently
                const referencedImageURI =
                  csUtils.imageIdToURI(referencedImageId);
                const hasImageURI = vp.hasImageURI(referencedImageURI);
                const currentImageURI = csUtils.imageIdToURI(
                  vp.getCurrentImageId()
                );
                return hasImageURI && currentImageURI !== referencedImageURI;
              });

              if (invalidatedStack) {
                delete data.cachedStats[targetId];
              }
            }
          }
        }
      }

      // If rendering engine has been destroyed while rendering
      if (!viewport.getRenderingEngine()) {
        cs3dLogger.warn('Rendering Engine has been destroyed');
        return renderStatus;
      }

      let activeHandleCanvasCoords;

      if (!isAnnotationVisible(annotationUID)) {
        continue;
      }

      if (
        !isAnnotationLocked(annotationUID) &&
        !this.editData &&
        activeHandleIndex !== null
      ) {
        if (this.configuration.simplified) {
          activeHandleCanvasCoords = [canvasCoordinates[activeHandleIndex]];
        } else {
          activeHandleCanvasCoords = canvasCoordinates;
        }
      }

      const showHandlesAlways = Boolean(
        getStyleProperty('showHandlesAlways', {} as StyleSpecifier)
      );
      if (activeHandleCanvasCoords || showHandlesAlways) {
        const handleGroupUID = '0';
        drawHandlesSvg(
          svgDrawingHelper,
          annotationUID,
          handleGroupUID,
          showHandlesAlways ? canvasCoordinates : activeHandleCanvasCoords,
          {
            color,
          }
        );
      }

      const dataId = `${annotationUID}-circle`;
      const circleUID = '0';

      // Get the radius in world units from the drag distance
      const ellipseWorldCoordinates = getEllipseWorldCoordinates(
        [points[0], points[1]],
        viewport
      );

      const ellipseCanvasCoordinates = ellipseWorldCoordinates.map((p) =>
        viewport.worldToCanvas(p)
      ) as [Types.Point2, Types.Point2, Types.Point2, Types.Point2];

      drawEllipseByCoordinates(
        svgDrawingHelper,
        annotationUID,
        circleUID,
        ellipseCanvasCoordinates as [
          Types.Point2,
          Types.Point2,
          Types.Point2,
          Types.Point2,
        ],
        {
          color,
          lineDash,
          lineWidth,
        },
        dataId
      );

      // draw center point, if "centerPointRadius" configuration is valid.
      if (centerPointRadius > 0) {
        if (radius > 3 * centerPointRadius) {
          drawCircleSvg(
            svgDrawingHelper,
            annotationUID,
            `${circleUID}-center`,
            center,
            centerPointRadius,
            {
              color,
              lineDash,
              lineWidth,
            }
          );
        }
      }

      renderStatus = true;

      if (this.configuration.calculateStats) {
        const viewportData = getViewportMeasurementRenderStatsData(
          annotation,
          viewport,
          targetIds
        );
        const textLines = this.configuration.getTextLines(
          viewportData,
          targetIds
        );
        if (!textLines || textLines.length === 0) {
          continue;
        }
        const linkAnchorPoints: Types.Point2[] = [center, canvasCoordinates[1]];
        if (
          !this.renderLinkedTextBoxAnnotation({
            enabledElement,
            svgDrawingHelper,
            annotation,
            styleSpecifier,
            textLines,
            canvasCoordinates: linkAnchorPoints,
            placementPoints: canvasCorners,
          })
        ) {
          continue;
        }
      }
    }

    return renderStatus;
  };

  _calculateCachedStats = (
    annotation,
    viewport,
    _renderingEngine,
    _enabledElement,
    viewportCachedStats?: Record<string, Record<string, unknown>>
  ) => {
    if (!this.configuration.calculateStats) {
      return;
    }
    const { data } = annotation;
    const { element } = viewport;

    const wasInvalidated = annotation.invalidated;

    const { points } = data.handles;

    const canvasCoordinates = points.map((p) => viewport.worldToCanvas(p));
    const canvasCenter = canvasCoordinates[0] as Types.Point2;
    const canvasTop = canvasCoordinates[1] as Types.Point2;
    const [topLeftCanvas, bottomRightCanvas] = <Array<Types.Point2>>(
      getCanvasCircleCorners([canvasCenter, canvasTop])
    );
    const topLeftWorld = viewport.canvasToWorld(topLeftCanvas);
    const bottomRightWorld = viewport.canvasToWorld(bottomRightCanvas);

    const cachedStats =
      viewportCachedStats ?? (data.cachedStats as Record<string, unknown>);
    const worldRadius = vec3.distance(points[0], points[1]);
    const planeBasis = getCirclePlaneBasis(annotation.metadata);

    // On an actual change (invalidation) drop every cached target so stale
    // volumes are removed and the (fixed frame of reference) key set is
    // rebuilt from the current viewport's targets.  This is done at the seam
    // where the invalidated flag is consumed (and reset below), so during a
    // drag it only happens when the throttled calculation actually runs -
    // not every frame.  When not invalidated we keep the existing targets
    // (possibly seeded by other viewports) and just fill/refresh them.
    if (wasInvalidated) {
      // Capture the current targets first (reusing existing keys where the
      // volume already has stats) so this viewport's volumes keep stable
      // keys, then drop everything (removing stale/foreign volumes) and
      // reseed just those targets.
      const currentTargets = this.getMeasurementTargets(viewport, data);
      for (const key of Object.keys(cachedStats)) {
        delete cachedStats[key];
      }
      for (const key of Object.keys(data.cachedStats ?? {})) {
        delete data.cachedStats[key];
      }
      for (const targetId of currentTargets) {
        cachedStats[targetId] = {};
      }
    }

    const targetIds = Object.keys(cachedStats);
    let isHandleOutsideAnyTarget = false;

    for (let i = 0; i < targetIds.length; i++) {
      const targetId = targetIds[i];
      const source = measurementSourceForTarget(viewport, targetId);
      const dicomSource = source?.kind === 'dicom' ? source : undefined;
      const contentMode = csUtils.getViewportContentMode(viewport);
      const isCurrentStackTarget =
        targetId.startsWith('imageId:') &&
        viewportSupportsImageSlices(viewport) &&
        (!contentMode || contentMode === 'stack') &&
        viewport.getCurrentImageId() === targetId.slice('imageId:'.length);
      if (
        targetId.startsWith('imageId:') &&
        viewportSupportsImageSlices(viewport) &&
        (!contentMode || contentMode === 'stack') &&
        !isCurrentStackTarget
      ) {
        delete cachedStats[targetId];
        continue;
      }
      const isQuantitative =
        (!isCurrentStackTarget || !!source) &&
        isQuantitativeMeasurementSource(source);
      const image =
        dicomSource?.imageData ??
        (isCurrentStackTarget
          ? viewport.getImageData()
          : this.getTargetImageData(targetId));

      // If image does not exists for the targetId, skip. This can be due
      // to various reasons such as if the target was a volumeViewport, and
      // the volumeViewport has been decached in the meantime.
      if (!image) {
        // The key may have been created by another viewport that does have
        // this volume - leave it in place so that viewport can compute it.
        // Stale keys are cleared on annotation change, not here.
        continue;
      }

      const { dimensions, imageData, metadata, voxelManager } = image;

      const handles = points.map((point) => imageData.worldToIndex(point));
      const indicesForBasis = (basis: [Types.Point3, Types.Point3]) =>
        basis.map((axis): Types.Point3 => {
          const worldPoint = vec3.scaleAndAdd(
            vec3.create(),
            points[0] as vec3,
            axis as vec3,
            worldRadius
          );
          const index = imageData.worldToIndex([
            worldPoint[0],
            worldPoint[1],
            worldPoint[2],
          ]);
          return [index[0], index[1], index[2]];
        });
      let basisIndices: Types.Point3[] = [];
      let calibrationHandles = handles.slice(0, 2);
      const isUltrasound =
        metadata.Modality === 'US' || dicomSource?.modality === 'US';
      const hasSpatialRegionCalibration = Boolean(
        image.calibration?.sequenceOfUltrasoundRegions?.length ||
          (dicomSource &&
            cache.getImage(dicomSource.imageId)?.calibration
              ?.sequenceOfUltrasoundRegions?.length)
      );
      const hasKnownCircleExtents =
        !!planeBasis && hasValidAreaAnnotationDimensions(worldRadius);
      if (
        isUltrasound &&
        hasSpatialRegionCalibration &&
        !hasKnownCircleExtents
      ) {
        // A center and one radius handle cannot prove that the full circle is
        // inside a spatial region. Fail closed to pixel units when its plane
        // (and therefore its in-plane extents) is unavailable.
        calibrationHandles = [[Number.NaN, Number.NaN, Number.NaN]];
      } else if (isUltrasound && hasKnownCircleExtents) {
        basisIndices = indicesForBasis(planeBasis);
        const calibrationCenter = handles[0];
        const indexExtents = <Types.Point3>[
          Math.hypot(
            basisIndices[0][0] - calibrationCenter[0],
            basisIndices[1][0] - calibrationCenter[0]
          ),
          Math.hypot(
            basisIndices[0][1] - calibrationCenter[1],
            basisIndices[1][1] - calibrationCenter[1]
          ),
          Math.hypot(
            basisIndices[0][2] - calibrationCenter[2],
            basisIndices[1][2] - calibrationCenter[2]
          ),
        ];
        const [i, j, k] = calibrationCenter;
        const [extentI, extentJ] = indexExtents;
        calibrationHandles = [
          [i - extentI, j - extentJ, k],
          [i - extentI, j + extentJ, k],
          [i + extentI, j - extentJ, k],
          [i + extentI, j + extentJ, k],
        ];
      }
      const calibrate = measurementROICalibration(
        dicomSource,
        image,
        calibrationHandles
      );
      const isSpatialUltrasound =
        'isSpatialUltrasound' in calibrate && calibrate.isSpatialUltrasound;
      const isUltrasoundPixelPlane =
        isUltrasound && dimensions[2] === 1 && calibrate.areaUnit === 'px²';
      if (
        isUltrasoundPixelPlane &&
        !planeBasis &&
        hasValidAreaAnnotationDimensions(worldRadius)
      ) {
        // This display plane is not proof of the annotation's full extents;
        // it must never be used to select spatial-region calibration.
        const displayBasis = getDisplayCirclePlaneBasis(
          viewport,
          canvasCenter,
          canvasTop,
          points,
          worldRadius
        );
        if (displayBasis) {
          basisIndices = indicesForBasis(displayBasis);
        }
      }
      // Representation is either simplified 2 points or 5 points, so we need to slice the handles to get the correct handles
      const radius = CircleROITool.calculateLengthInIndex(
        isUltrasoundPixelPlane
          ? { ...calibrate, scale: 1, scaleY: 1, scaleZ: 1 }
          : calibrate,
        handles.slice(0, 2)
      );
      let area = Math.PI * radius * radius;
      let perimeter = 2 * Math.PI * radius;
      const usePlaneEllipse = isSpatialUltrasound || isUltrasoundPixelPlane;
      if (usePlaneEllipse && basisIndices.length === 2) {
        // The annotation-plane basis is independent of the current canvas
        // projection and of which point on the circumference is the handle.
        const scale = isSpatialUltrasound ? calibrate.scale : 1;
        const scaleY = isSpatialUltrasound ? calibrate.scaleY : 1;
        const a = (basisIndices[0][0] - handles[0][0]) / scale;
        const b = (basisIndices[1][0] - handles[0][0]) / scale;
        const c = (basisIndices[0][1] - handles[0][1]) / scaleY;
        const d = (basisIndices[1][1] - handles[0][1]) / scaleY;
        const determinant = Math.abs(a * d - b * c);
        area = Math.PI * determinant;
        const trace = a * a + b * b + c * c + d * d;
        const major = Math.sqrt(
          (trace +
            Math.sqrt(
              Math.max(0, trace * trace - 4 * determinant * determinant)
            )) /
            2
        );
        const minor = major ? determinant / major : 0;
        // Ramanujan's ellipse-perimeter approximation.
        const h = major + minor ? ((major - minor) / (major + minor)) ** 2 : 0;
        perimeter =
          Math.PI *
          (major + minor) *
          (1 + (3 * h) / (10 + Math.sqrt(4 - 3 * h)));
      } else if (usePlaneEllipse && worldRadius !== 0) {
        // A single handle cannot establish the ellipse without its plane.
        area = Number.NaN;
        perimeter = Number.NaN;
      }
      const isEmptyArea =
        radius === 0 || (usePlaneEllipse && !Number.isFinite(area));
      const { unit, areaUnit } = calibrate;

      // Generates a basic cached stats.
      const namedArea: Statistics = {
        name: 'area',
        value: area,
        unit: areaUnit,
        type: MeasurementType.Area,
      };
      const namedCircumference: Statistics = {
        name: 'circumference',
        value: perimeter,
        unit,
        type: MeasurementType.Linear,
      };
      const namedRadius: Statistics = {
        name: 'radius',
        value: radius,
        unit,
        type: MeasurementType.Linear,
      };
      const statsArray = [namedArea, namedRadius, namedCircumference];

      cachedStats[targetId] = {
        Modality: metadata.Modality,
        isQuantitative,
        area,
        isEmptyArea,
        areaUnit,
        radius,
        radiusUnit: unit,
        perimeter,
        statsArray,
      };

      // Check if one of the indexes are inside the volume, this then gives us
      // Some area to do stats over.

      const pos1Index = transformWorldToIndex(imageData, topLeftWorld);
      const pos2Index = transformWorldToIndex(imageData, bottomRightWorld);
      const isHandleOutsideTarget = !BaseTool.isInsideVolume(dimensions, [
        pos1Index,
        pos2Index,
      ]);
      isHandleOutsideAnyTarget ||= isHandleOutsideTarget;

      if (!isHandleOutsideTarget) {
        const pixelUnitsOptions = {
          isPreScaled: isViewportPreScaled(viewport, targetId),
          isSuvScaled: this.isSuvScaled(
            viewport,
            targetId,
            annotation.metadata.referencedImageId
          ),
        };

        const modalityUnit = !isQuantitative
          ? undefined
          : dicomSource
            ? dicomSource.rescaledUnits
            : getPixelValueUnits(
                metadata.Modality,
                annotation.metadata.referencedImageId,
                pixelUnitsOptions
              );

        // A circle drawn on the viewport is a circle in the annotation
        // plane, whatever the orientation of that plane. The shared sampler
        // selects the voxels for it, so the selection matches the polyline
        // and rectangle tools, and it does not depend on the display.
        const pointsInShape = sampleAreaAnnotationVoxels({
          annotation,
          image,
          // Statistics are over scalar values. A colour volume gives an
          // RGB triple, which no statistic here consumes.
          voxelManager: dicomSource
            ? measurementVoxelManager(dicomSource)
            : (voxelManager as Types.IVoxelManager<number>),
          points: points as Types.Point3[],
          // The handles only touch the outline, and the `simplified`
          // representation keeps the centre and one handle, so the radius is
          // what bounds the disc.
          boundsMargin: worldRadius,
          createShape: ({ volume, planePoint, viewPlaneNormal }) => {
            if (!hasValidAreaAnnotationDimensions(worldRadius)) {
              return null;
            }

            return createCircleShape({
              volume,
              planePoint,
              viewPlaneNormal,
              centerWorld: points[0] as Types.Point3,
              radius: worldRadius,
            });
          },
          // A centre and one point on the circle are the whole definition.
          minimumPoints: 2,
          onSample: this.configuration.statsCalculator.statsCallback,
          storePointData: this.configuration.storePointData,
        });
        const stats = this.configuration.statsCalculator.getStatistics();
        const previousStats = cachedStats[targetId];

        cachedStats[targetId] = {
          ...(previousStats && typeof previousStats === 'object'
            ? previousStats
            : {}),
          Modality: metadata.Modality,
          mean: stats.mean?.value,
          max: stats.max?.value,
          min: stats.min?.value,
          pointsInShape,
          stdDev: stats.stdDev?.value,
          modalityUnit,
          statsArray: [...statsArray, ...stats.array],
        };
      }
    }

    // With multiple selected measurement targets, preventHandleOutsideImage
    // should not depend on actor iteration order. The annotation is valid only
    // when its handles fit inside every target for which image data resolved.
    this.isHandleOutsideImage = isHandleOutsideAnyTarget;
    annotation.invalidated = false;

    // Dispatching annotation modified
    if (wasInvalidated && !viewportCachedStats) {
      triggerAnnotationModified(annotation, element, ChangeTypes.StatsUpdated);
    }

    return cachedStats;
  };

  _calculateCachedStatsForViewport = (
    annotation,
    viewport,
    renderingEngine,
    enabledElement,
    viewportCachedStats
  ) => {
    if (!this.configuration.calculateStats) {
      return;
    }
    const wasInvalidated = annotation.invalidated;
    if (wasInvalidated) {
      invalidateViewportMeasurementStats(annotation);
    }
    this._calculateCachedStats(
      annotation,
      viewport,
      renderingEngine,
      enabledElement,
      viewportCachedStats
    );
    for (const targetId of Object.keys(viewportCachedStats)) {
      setViewportMeasurementStats(
        annotation,
        viewport,
        targetId,
        viewportCachedStats[targetId]
      );
    }
    if (wasInvalidated) {
      triggerAnnotationModified(
        annotation,
        viewport.element,
        ChangeTypes.StatsUpdated
      );
    }
  };

  static hydrate = (
    viewportId: string,
    points: Types.Point3[],
    options?: {
      annotationUID?: string;
      toolInstance?: CircleROITool;
      referencedImageId?: string;
      viewplaneNormal?: Types.Point3;
      viewUp?: Types.Point3;
    }
  ): CircleROIAnnotation => {
    const enabledElement = getEnabledElementByViewportId(viewportId);
    if (!enabledElement) {
      return;
    }
    const {
      FrameOfReferenceUID,
      referencedImageId,
      viewPlaneNormal,
      instance,
      viewport,
    } = this.hydrateBase<CircleROITool>(
      CircleROITool,
      enabledElement,
      points,
      options
    );

    // Exclude toolInstance from the options passed into the metadata
    const { toolInstance, ...serializableOptions } = options || {};

    const annotation = {
      annotationUID: options?.annotationUID || csUtils.uuidv4(),
      data: {
        handles: {
          points,
          textBox: {
            hasMoved: false,
            worldPosition: <Types.Point3>[0, 0, 0],
            worldBoundingBox: {
              topLeft: <Types.Point3>[0, 0, 0],
              topRight: <Types.Point3>[0, 0, 0],
              bottomLeft: <Types.Point3>[0, 0, 0],
              bottomRight: <Types.Point3>[0, 0, 0],
            },
          },
          activeHandleIndex: null,
        },
        label: '',
        cachedStats: {},
      },
      highlighted: false,
      autoGenerated: false,
      invalidated: false,
      isLocked: false,
      isVisible: true,
      metadata: {
        toolName: instance.getToolName(),
        viewPlaneNormal,
        FrameOfReferenceUID,
        referencedImageId,
        ...serializableOptions,
      },
    };

    addAnnotation(annotation, viewport.element);

    triggerAnnotationRenderForViewportIds([viewport.id]);
  };

  static readonly CIRCLE_ROI_METRICS: MetricDefinition[] = [
    { name: 'Mean', attribute: 'mean', unitAttribute: 'modalityUnit' },
    { name: 'Max', attribute: 'max', unitAttribute: 'modalityUnit' },
    { name: 'Min', attribute: 'min', unitAttribute: 'modalityUnit' },
    { name: 'Std Dev', attribute: 'stdDev', unitAttribute: 'modalityUnit' },
  ];

  static getTextLines = createGetTextLines(CircleROITool.CIRCLE_ROI_METRICS);
}

function defaultGetTextLines(data, targetIds: string[]): string[] {
  const cachedVolumeStats = data.cachedStats[targetIds[0]];
  const textLines: string[] = [];
  if (!cachedVolumeStats) {
    return textLines;
  }
  const { radius, radiusUnit, area, isEmptyArea, areaUnit } = cachedVolumeStats;

  if (csUtils.isNumber(radius)) {
    const radiusLine = isEmptyArea
      ? `Radius: Oblique not supported`
      : `Radius: ${[csUtils.roundNumber(radius), radiusUnit].filter(Boolean).join(' ')}`;
    textLines.push(radiusLine);
  }

  if (csUtils.isNumber(area)) {
    const areaLine = isEmptyArea
      ? `Area: Oblique not supported`
      : `Area: ${[csUtils.roundNumber(area), areaUnit].filter(Boolean).join(' ')}`;
    textLines.push(areaLine);
  }

  const standardTextLines = CircleROITool.getTextLines(data, targetIds);
  if (standardTextLines) {
    textLines.push(...standardTextLines);
  }

  return textLines;
}

export default CircleROITool;

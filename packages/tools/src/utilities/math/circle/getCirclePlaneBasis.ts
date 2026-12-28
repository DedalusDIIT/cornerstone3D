import { vec3 } from 'gl-matrix';
import type { Types } from '@cornerstonejs/core';
import getCanvasCircleRadius from './getCanvasCircleRadius';

export function getCirclePlaneBasis(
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
export function getDisplayCirclePlaneBasis(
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

import { cache } from '@cornerstonejs/core';
import type { Types } from '@cornerstonejs/core';
import { vec3 } from 'gl-matrix';
import { hasValidAreaAnnotationDimensions } from './areaAnnotationShapeUtils';
import { getDisplayCirclePlaneBasis } from './math/circle';
import { measurementROICalibration } from './measurementSourceForTarget';
import type { MeasurementSource } from './resolveMeasurementSource';

export function getCircleMeasurementCalibration({
  image,
  dicomSource,
  viewport,
  canvasCenter,
  canvasTop,
  points,
  worldRadius,
  planeBasis,
}: {
  image: Types.IImageData | Types.CPUIImageData;
  dicomSource: MeasurementSource | undefined;
  viewport: Types.IViewport;
  canvasCenter: Types.Point2;
  canvasTop: Types.Point2;
  points: Types.Point3[];
  worldRadius: number;
  planeBasis: [Types.Point3, Types.Point3] | undefined;
}) {
  const { dimensions, imageData, metadata } = image;
  const handles = points.map((point): Types.Point3 => {
    const index = imageData.worldToIndex(point);
    return [index[0], index[1], index[2]];
  });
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
  if (isUltrasound && hasSpatialRegionCalibration && !hasKnownCircleExtents) {
    // Unknown full-circle extents must not select a spatial region.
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
    // The display plane cannot establish full extents for spatial calibration.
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
  return {
    handles,
    calibrate,
    basisIndices,
    isSpatialUltrasound,
    isUltrasoundPixelPlane,
  };
}

export function getEllipseAreaAndPerimeter(
  basisIndices: Types.Point3[],
  center: Types.Point3,
  scale: number,
  scaleY: number
): { area: number; perimeter: number } {
  const a = (basisIndices[0][0] - center[0]) / scale;
  const b = (basisIndices[1][0] - center[0]) / scale;
  const c = (basisIndices[0][1] - center[1]) / scaleY;
  const d = (basisIndices[1][1] - center[1]) / scaleY;
  const determinant = Math.abs(a * d - b * c);
  const area = Math.PI * determinant;
  const trace = a * a + b * b + c * c + d * d;
  const major = Math.sqrt(
    (trace +
      Math.sqrt(Math.max(0, trace * trace - 4 * determinant * determinant))) /
      2
  );
  const minor = major ? determinant / major : 0;
  // Ramanujan's ellipse-perimeter approximation.
  const h = major + minor ? ((major - minor) / (major + minor)) ** 2 : 0;
  const perimeter =
    Math.PI * (major + minor) * (1 + (3 * h) / (10 + Math.sqrt(4 - 3 * h)));
  return { area, perimeter };
}

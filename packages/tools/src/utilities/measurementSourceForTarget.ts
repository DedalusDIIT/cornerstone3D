import { cache, utilities as csUtils } from '@cornerstonejs/core';
import type { Types } from '@cornerstonejs/core';
import {
  getCalibratedLengthUnitsAndScale,
  getSpatialUltrasoundCalibration,
} from './getCalibratedUnits';
import resolveMeasurementSource from './resolveMeasurementSource';
import type {
  MeasurementImageAssociation,
  MeasurementSource,
} from './resolveMeasurementSource';
import { viewportSupportsImageSlices } from './viewportCapabilities';

const associations = new WeakMap<
  object,
  Map<string, MeasurementImageAssociation>
>();

/**
 * Register an application-supplied association for one viewport and image.
 * The caller owns cache pins and must release the registration with the
 * returned function. Releasing an older registration cannot remove a newer one.
 */
export function registerMeasurementImageAssociation(
  viewport: Types.IViewport,
  association: MeasurementImageAssociation
): () => void {
  let byImage = associations.get(viewport);
  if (!byImage) {
    byImage = new Map();
    associations.set(viewport, byImage);
  }
  const registered: MeasurementImageAssociation = {
    displayed: {
      imageId: association.displayed.imageId,
      identity: { ...association.displayed.identity },
    },
    dicom: {
      imageId: association.dicom.imageId,
      identity: { ...association.dicom.identity },
    },
    fullFrame: association.fullFrame,
  };
  byImage.set(registered.displayed.imageId, registered);

  return () => {
    if (byImage.get(registered.displayed.imageId) === registered) {
      byImage.delete(registered.displayed.imageId);
      if (!byImage.size) {
        associations.delete(viewport);
      }
    }
  };
}

/** Resolve only the current stack image, never another image or a volume. */
export function measurementSourceForTarget(
  viewport: Types.IViewport,
  targetId: string
): MeasurementSource | undefined {
  if (!targetId.startsWith('imageId:')) {
    return;
  }
  const imageId = targetId.slice('imageId:'.length);
  const association = associations.get(viewport)?.get(imageId);
  if (!association || !viewportSupportsImageSlices(viewport)) {
    return;
  }
  const contentMode = csUtils.getViewportContentMode(viewport);
  if (contentMode && contentMode !== 'stack') {
    return;
  }

  const source = resolveMeasurementSource(viewport, imageId, association);
  if (source?.kind !== 'dicom') {
    return source;
  }

  // ECG has a dedicated calibration path in the probe. US source pixels keep
  // the displayed image's calibration and units.
  if (source.modality === 'ECG') {
    const displayed = resolveMeasurementSource(viewport, imageId);
    return (
      displayed && { ...displayed, fallbackReason: 'unsupported-modality' }
    );
  }
  // An unscaled modality LUT is not equivalent to a linear rescale.
  const hasInvalidUSLinearScaling =
    source.modality === 'US' &&
    ((source.slope === undefined) !== (source.intercept === undefined) ||
      (source.slope !== undefined &&
        (!Number.isFinite(source.slope) ||
          !Number.isFinite(source.intercept))));
  const hasInvalidLinearScaling =
    source.modality !== 'US' &&
    (!Number.isFinite(source.slope) || !Number.isFinite(source.intercept));
  if (
    hasInvalidUSLinearScaling ||
    (!source.isPreScaled && (source.modalityLUT || hasInvalidLinearScaling))
  ) {
    const displayed = resolveMeasurementSource(viewport, imageId);
    return displayed && { ...displayed, fallbackReason: 'unsupported-scaling' };
  }
  return source;
}

/** Convert one source voxel to its measurement value exactly once. */
export function measurementValue(
  source: MeasurementSource,
  value: number
): number {
  if (
    source.modality === 'US' &&
    source.slope === undefined &&
    source.intercept === undefined
  ) {
    return value;
  }
  return source.isPreScaled ? value : value * source.slope + source.intercept;
}

export function measurementVoxelManager(source: MeasurementSource): {
  getAtIJKPoint: (point: Types.Point3) => number;
} {
  return {
    getAtIJKPoint: (point) => {
      const value = source.imageData.voxelManager.getAtIJKPoint(point);
      if (typeof value !== 'number') {
        throw new Error('DICOM measurement source is not scalar');
      }
      return measurementValue(source, value);
    },
  };
}

/** Use Part 10 ultrasound regions for ROI area when the displayed image has no calibration. */
export function measurementROICalibration(
  source: MeasurementSource | undefined,
  image: Types.IImageData | Types.CPUIImageData,
  handles: ReadonlyArray<Types.Point2 | Types.Point3>
): ReturnType<typeof getCalibratedLengthUnitsAndScale> {
  const normal = getCalibratedLengthUnitsAndScale(image, handles);
  const displayedCalibration = image.calibration;
  if (
    source?.kind !== 'dicom' ||
    source.modality !== 'US' ||
    displayedCalibration?.type ||
    displayedCalibration?.scale ||
    displayedCalibration?.rowPixelSpacing ||
    displayedCalibration?.columnPixelSpacing ||
    displayedCalibration?.sequenceOfUltrasoundRegions?.length
  ) {
    return normal;
  }

  const regions = cache.getImage(source.imageId)?.calibration
    ?.sequenceOfUltrasoundRegions;
  if (!regions?.length) {
    return normal;
  }

  const spatial = getSpatialUltrasoundCalibration(regions, handles);
  return spatial
    ? {
        ...normal,
        unit: 'mm',
        areaUnit: 'mm²',
        ...spatial,
        isSpatialUltrasound: true,
      }
    : { ...normal, unit: 'px', areaUnit: 'px²', scale: 1, scaleY: 1 };
}

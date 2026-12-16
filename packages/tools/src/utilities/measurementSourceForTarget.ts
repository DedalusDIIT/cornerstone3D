import { utilities as csUtils } from '@cornerstonejs/core';
import type { Types } from '@cornerstonejs/core';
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
 * Register an application-verified association for one viewport and image.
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

  // US and ECG have dedicated calibration paths in the probe.
  if (source.modality === 'US' || source.modality === 'ECG') {
    const displayed = resolveMeasurementSource(viewport, imageId);
    return (
      displayed && { ...displayed, fallbackReason: 'unsupported-modality' }
    );
  }
  // An unscaled modality LUT is not equivalent to a linear rescale.
  if (
    !source.isPreScaled &&
    (source.modalityLUT ||
      !Number.isFinite(source.slope) ||
      !Number.isFinite(source.intercept))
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

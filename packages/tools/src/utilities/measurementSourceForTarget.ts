import {
  cache,
  Enums as CoreEnums,
  eventTarget,
  metaData,
  getRenderingEngines,
  utilities as csUtils,
} from '@cornerstonejs/core';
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
import triggerAnnotationRender from './triggerAnnotationRender';

const associations = new WeakMap<
  object,
  Map<string, MeasurementImageAssociation>
>();
const registeredViewports = new Set<Types.IViewport>();
const sourceRevisions = new WeakMap<object, Map<string, number>>();
type CachedViewportStats = {
  revision: number;
  stats: unknown;
};
const viewportStats = new WeakMap<
  object,
  WeakMap<object, Map<string, CachedViewportStats>>
>();
const publicStatsOwners = new WeakMap<
  object,
  Map<string, { viewport: object; revision: number }>
>();

function getTargetImageId(targetId: string): string {
  return targetId.startsWith('imageId:')
    ? targetId.slice('imageId:'.length)
    : targetId;
}

function getSourceRevision(viewport: object, targetId: string): number {
  const imageId = getTargetImageId(targetId);
  return sourceRevisions.get(viewport)?.get(imageId) ?? 0;
}

function bumpSourceRevision(viewport: Types.IViewport, imageId: string): void {
  let revisions = sourceRevisions.get(viewport);
  if (!revisions) {
    revisions = new Map();
    sourceRevisions.set(viewport, revisions);
  }
  revisions.set(imageId, (revisions.get(imageId) ?? 0) + 1);
}

function renderViewport(viewport: Types.IViewport): void {
  if (viewport.element) {
    triggerAnnotationRender(viewport.element as HTMLDivElement);
  }
}

function renderIfCurrent(viewport: Types.IViewport, imageId: string): void {
  if (
    viewportSupportsImageSlices(viewport) &&
    viewport.getCurrentImageId() === imageId
  ) {
    renderViewport(viewport);
  }
}

function handleImageCacheRemoval(event: Event): void {
  const imageId = (event as CustomEvent<{ imageId?: string }>).detail?.imageId;
  invalidateImageTargets(imageId);
}

function handleImageCacheAddition(event: Event): void {
  const imageId = (event as CustomEvent<{ image?: { imageId: string } }>).detail
    ?.image?.imageId;
  invalidateImageTargets(imageId);
}

function invalidateImageTargets(imageId: string | undefined): void {
  if (!imageId) {
    return;
  }
  const viewports = new Set(registeredViewports);
  for (const renderingEngine of getRenderingEngines() ?? []) {
    for (const viewport of renderingEngine.getViewports?.() ?? []) {
      viewports.add(viewport);
    }
  }
  for (const viewport of viewports) {
    if (!viewportSupportsImageSlices(viewport)) {
      continue;
    }
    const displayedImageId = viewport.getCurrentImageId();
    const affectedImageIds = new Set<string>();
    const viewportAssociations = associations.get(viewport);
    if (viewportAssociations) {
      for (const [associatedDisplayedId, association] of viewportAssociations) {
        if (
          associatedDisplayedId === imageId ||
          association.dicom.imageId === imageId
        ) {
          affectedImageIds.add(associatedDisplayedId);
        }
      }
    }
    if (displayedImageId === imageId) {
      affectedImageIds.add(displayedImageId);
    }
    for (const affectedImageId of affectedImageIds) {
      bumpSourceRevision(viewport, affectedImageId);
      renderIfCurrent(viewport, affectedImageId);
    }
  }
}

eventTarget.addEventListener(
  CoreEnums.Events.IMAGE_CACHE_IMAGE_REMOVED,
  handleImageCacheRemoval
);
eventTarget.addEventListener(
  CoreEnums.Events.IMAGE_CACHE_IMAGE_ADDED,
  handleImageCacheAddition
);
eventTarget.addEventListener(
  CoreEnums.Events.IMAGE_CACHE_IMAGE_PIN_CHANGED,
  handleImageCacheRemoval
);

function getViewportStatsMap(
  annotation: object,
  viewport: object
): Map<string, CachedViewportStats> {
  let byViewport = viewportStats.get(annotation);
  if (!byViewport) {
    byViewport = new WeakMap();
    viewportStats.set(annotation, byViewport);
  }
  let byTarget = byViewport.get(viewport);
  if (!byTarget) {
    byTarget = new Map();
    byViewport.set(viewport, byTarget);
  }
  return byTarget;
}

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
  registeredViewports.add(viewport);
  bumpSourceRevision(viewport, registered.displayed.imageId);
  renderIfCurrent(viewport, registered.displayed.imageId);

  return () => {
    if (byImage.get(registered.displayed.imageId) === registered) {
      byImage.delete(registered.displayed.imageId);
      bumpSourceRevision(viewport, registered.displayed.imageId);
      if (!byImage.size) {
        associations.delete(viewport);
        registeredViewports.delete(viewport);
      }
      renderIfCurrent(viewport, registered.displayed.imageId);
    }
  };
}

/**
 * Stats remain exported in the public target-keyed annotation shape. The
 * in-memory sidecar prevents one viewport/source from reusing another's data.
 */
export function getViewportMeasurementStats(
  annotation: { data?: { cachedStats?: Record<string, unknown> } },
  viewport: Types.IViewport,
  targetId: string
): unknown {
  const revision = getSourceRevision(viewport, targetId);
  const entry = viewportStats.get(annotation)?.get(viewport)?.get(targetId);
  if (entry?.revision === revision) {
    return entry.stats;
  }

  const publicStats = annotation.data?.cachedStats?.[targetId];
  const owner = publicStatsOwners.get(annotation)?.get(targetId);
  const canAdoptUnownedStats =
    !targetId.startsWith('imageId:') || revision === 0;
  if (
    publicStats !== undefined &&
    ((owner && owner.viewport === viewport && owner.revision === revision) ||
      (!owner && canAdoptUnownedStats))
  ) {
    getViewportStatsMap(annotation, viewport).set(targetId, {
      revision,
      stats: publicStats,
    });
    let owners = publicStatsOwners.get(annotation);
    if (!owners) {
      owners = new Map();
      publicStatsOwners.set(annotation, owners);
    }
    owners.set(targetId, { viewport, revision });
    return publicStats;
  }
}

export function setViewportMeasurementStats(
  annotation: {
    data: { cachedStats?: Record<string, unknown> };
  },
  viewport: Types.IViewport,
  targetId: string,
  stats: unknown
): void {
  const revision = getSourceRevision(viewport, targetId);
  getViewportStatsMap(annotation, viewport).set(targetId, { revision, stats });
  let owners = publicStatsOwners.get(annotation);
  if (!owners) {
    owners = new Map();
    publicStatsOwners.set(annotation, owners);
  }
  owners.set(targetId, { viewport, revision });
  const cachedStats = (annotation.data.cachedStats ??= {});
  cachedStats[targetId] = stats;
}

export function invalidateViewportMeasurementStats(annotation: object): void {
  viewportStats.delete(annotation);
  publicStatsOwners.delete(annotation);
}

/**
 * Selects only the requested viewport's current statistics for rendering or
 * export. Missing entries must be calculated before exporting.
 */
export function getViewportMeasurementStatsData<
  TData extends { cachedStats?: Record<string, unknown> },
>(
  annotation: { data: TData; metadata?: { toolName?: string } },
  viewport: Types.IViewport,
  targetIds: string[]
): TData {
  const cachedStats: Record<string, unknown> = {};
  for (const targetId of targetIds) {
    const stats = getViewportMeasurementStats(annotation, viewport, targetId);
    if (isCompleteMeasurementStats(stats, annotation.metadata?.toolName)) {
      cachedStats[targetId] = stats;
    }

    function isCompleteMeasurementStats(
      stats: unknown,
      toolName?: string
    ): boolean {
      if (!stats || typeof stats !== 'object' || !Object.keys(stats).length) {
        return false;
      }
      const isFiniteValue = (value: unknown) =>
        typeof value === 'number' && Number.isFinite(value);
      if (toolName === 'Probe' || 'index' in stats) {
        if (
          !('value' in stats) ||
          !('index' in stats) ||
          !Array.isArray(stats.index) ||
          stats.index.length !== 3 ||
          !stats.index.every(isFiniteValue)
        ) {
          return false;
        }
        return Array.isArray(stats.value)
          ? stats.value.length > 0 && stats.value.every(isFiniteValue)
          : isFiniteValue(stats.value);
      }
      if (
        toolName === 'RectangleROI' ||
        toolName === 'CircleROI' ||
        'area' in stats
      ) {
        return (
          'area' in stats &&
          isFiniteValue(stats.area) &&
          'mean' in stats &&
          isFiniteValue(stats.mean) &&
          'stdDev' in stats &&
          isFiniteValue(stats.stdDev) &&
          'max' in stats &&
          isFiniteValue(stats.max)
        );
      }
      return true;
    }
  }
  return { ...annotation.data, cachedStats } as TData;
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
  // Linear pre-scaling does not apply a nonlinear modality LUT.
  const hasModalityLUT = Boolean(
    source.modalityLUT ||
      metaData.get('modalityLutModule', source.imageId)?.modalityLUTSequence
        ?.length
  );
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
    hasModalityLUT ||
    (!source.isPreScaled && hasInvalidLinearScaling)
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

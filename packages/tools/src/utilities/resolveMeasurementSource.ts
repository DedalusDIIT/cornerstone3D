import vtkDataArray from '@kitware/vtk.js/Common/Core/DataArray';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import { cache, Enums, metaData, utilities } from '@cornerstonejs/core';
import type { Types } from '@cornerstonejs/core';
import { getPixelValueUnits } from './getPixelValueUnits';

type ImageData = Types.IImageData | Types.CPUIImageData;

/** Identity established by the application for each image ID, including archive and frame. */
export interface MeasurementImageIdentity {
  archive: string;
  studyInstanceUID: string;
  seriesInstanceUID: string;
  sopInstanceUID: string;
  frameNumber: number;
}

export interface MeasurementImageReference {
  imageId: string;
  identity: MeasurementImageIdentity;
}

/**
 * The application must establish that both IDs identify the given instances.
 * The fullFrame flag indicates that the caller assumes or has established that
 * the displayed image is an uncropped, untransformed full-frame rendering.
 * Matching dimensions alone cannot prove that a server did not crop an image.
 */
export interface MeasurementImageAssociation {
  displayed: MeasurementImageReference;
  dicom: MeasurementImageReference;
  fullFrame: true;
}

export type MeasurementSourceReason =
  | 'no-association'
  | 'identity-mismatch'
  | 'not-retained'
  | 'not-available'
  | 'incomplete-source'
  | 'incompatible-geometry'
  | 'unsupported-modality'
  | 'unsupported-scaling';

export interface MeasurementSource {
  kind: 'displayed' | 'dicom';
  imageId: string;
  imageData: ImageData;
  modality: string | undefined;
  isPreScaled: boolean;
  isSuvScaled: boolean;
  slope: number | undefined;
  intercept: number | undefined;
  modalityLUT: Types.IImage['modalityLUT'];
  /** Units of the values currently stored in the voxel manager. */
  units: string | undefined;
  /** Units after applying the modality transformation, when known. */
  rescaledUnits: string | undefined;
  fallbackReason?: MeasurementSourceReason;
}

type MeasurementViewport = {
  getCurrentImageId: () => string;
  getImageData: () => ImageData;
  getCornerstoneImage?: () => Pick<Types.IImage, 'imageId'> | undefined;
};

/**
 * Resolve a retained DICOM frame without changing the displayed image. The
 * association is supplied by the caller so it can be scoped to its viewport
 * and lifetime. Results are snapshots and must be resolved again after a
 * scroll, cache change, calibration change, or source replacement.
 *
 * Undefined means that this viewport no longer displays the requested target.
 * Fallback results include a reason; they can contain approximate JPEG values.
 */
export default function resolveMeasurementSource(
  viewport: MeasurementViewport,
  displayedImageId: string,
  association?: MeasurementImageAssociation
): MeasurementSource | undefined {
  if (
    viewport.getCurrentImageId() !== displayedImageId ||
    viewport.getCornerstoneImage?.()?.imageId !== displayedImageId
  ) {
    return;
  }

  const displayedData = viewport.getImageData();
  if (!displayedData) {
    return;
  }

  const fallback = (fallbackReason: MeasurementSourceReason) =>
    describeSource(
      'displayed',
      displayedImageId,
      displayedData,
      cache.getImage(displayedImageId),
      fallbackReason
    );

  if (!association) {
    return fallback('no-association');
  }
  const { dicom } = association;
  if (!matchesAssociation(association, displayedImageId)) {
    return fallback('identity-mismatch');
  }
  // Only use DICOM pixels while their cache entry is pinned.
  if (!cache.isImagePinned(dicom.imageId)) {
    return fallback('not-retained');
  }

  const image = cache.getImage(dicom.imageId);
  if (!image) {
    return fallback('not-available');
  }
  if (!isCompleteImage(image, dicom.imageId)) {
    return fallback('incomplete-source');
  }

  const metadata = getCompleteMetadata(image, dicom);
  if (!metadata) {
    return fallback('incomplete-source');
  }

  const geometry = getCompatibleGeometry(image, displayedData, metadata);
  if (!geometry) {
    return fallback('incompatible-geometry');
  }

  // The measurement image must contain exactly one scalar per frame pixel.
  const scalarData = image.voxelManager.getScalarData();
  if (!scalarData || scalarData.length !== image.rows * image.columns) {
    return fallback('incomplete-source');
  }

  const vtkImage = vtkImageData.newInstance();
  vtkImage.setDimensions(geometry.dimensions);
  vtkImage.setDirection(new Float32Array(geometry.direction));
  vtkImage.setSpacing(geometry.spacing);
  vtkImage.setOrigin(geometry.origin);
  vtkImage.getPointData().setScalars(
    vtkDataArray.newInstance({
      name: 'Pixels',
      numberOfComponents: 1,
      values: scalarData,
    })
  );

  const imageData: Types.IImageData = {
    dimensions: geometry.dimensions,
    direction: geometry.direction,
    spacing: geometry.spacing,
    origin: geometry.origin,
    imageData: vtkImage,
    scalarData,
    voxelManager: image.voxelManager,
    metadata: {
      Modality: metadata.series.modality,
      FrameOfReferenceUID:
        metadata.plane?.frameOfReferenceUID ??
        displayedData.metadata?.FrameOfReferenceUID,
    },
    hasPixelSpacing: displayedData.hasPixelSpacing,
    calibration: displayedData.calibration,
    preScale: image.preScale,
    scaling: image.scaling,
  };

  return describeSource('dicom', dicom.imageId, imageData, image);
}

function matchesAssociation(
  association: MeasurementImageAssociation,
  displayedImageId: string
): boolean {
  const { displayed, dicom } = association;
  return !(
    association.fullFrame !== true ||
    displayed.imageId !== displayedImageId ||
    !dicom.imageId ||
    dicom.imageId === displayedImageId ||
    !sameIdentity(displayed.identity, dicom.identity) ||
    !frameMatchesId(displayed.imageId, displayed.identity.frameNumber, false) ||
    !frameMatchesId(dicom.imageId, dicom.identity.frameNumber, true)
  );
}

function isCompleteImage(image: Types.IImage, imageId: string): boolean {
  return !(
    image.imageId !== imageId ||
    image.imageQualityStatus !== Enums.ImageQualityStatus.FULL_RESOLUTION ||
    image.imageQualityPending ||
    image.color ||
    image.numberOfComponents !== 1 ||
    !image.voxelManager
  );
}

function getCompleteMetadata(
  image: Types.IImage,
  dicom: MeasurementImageReference
) {
  const modality = metaData.get('generalSeriesModule', dicom.imageId)?.modality;
  const isUltrasound = modality === 'US';
  const plane = metaData.get('imagePlaneModule', dicom.imageId) as
    | Types.ImagePlaneModule
    | undefined;
  const pixel = metaData.get('imagePixelModule', dicom.imageId);
  const series = metaData.get('generalSeriesModule', dicom.imageId);
  const generalImage = metaData.get('generalImageModule', dicom.imageId);
  // Ultrasound instances can omit patient-plane metadata; other modalities
  // require a complete plane before their pixels can be used.
  const hasCompletePlane = !!(
    plane &&
    !plane.usingDefaultValues &&
    plane.rowCosines &&
    plane.columnCosines &&
    plane.imagePositionPatient &&
    plane.rowPixelSpacing &&
    plane.columnPixelSpacing
  );
  if (
    (!isUltrasound && !hasCompletePlane) ||
    !pixel ||
    !['MONOCHROME1', 'MONOCHROME2'].includes(pixel.photometricInterpretation) ||
    !image.rows ||
    !image.columns ||
    (pixel.rows && pixel.rows !== image.rows) ||
    (pixel.columns && pixel.columns !== image.columns) ||
    !series?.modality ||
    (series.studyInstanceUID &&
      series.studyInstanceUID !== dicom.identity.studyInstanceUID) ||
    (series.seriesInstanceUID &&
      series.seriesInstanceUID !== dicom.identity.seriesInstanceUID) ||
    (generalImage?.sopInstanceUID &&
      generalImage.sopInstanceUID !== dicom.identity.sopInstanceUID)
  ) {
    return;
  }
  return { plane, series, isUltrasound, hasCompletePlane };
}

function getCompatibleGeometry(
  image: Types.IImage,
  displayedData: ImageData,
  metadata: NonNullable<ReturnType<typeof getCompleteMetadata>>
) {
  const { plane, isUltrasound, hasCompletePlane } = metadata;
  // For ultrasound without a complete plane, use display geometry only after
  // checking dimensions and any plane attributes the source does provide.
  const useDisplayedGeometry = isUltrasound && !hasCompletePlane;
  const geometry = useDisplayedGeometry
    ? displayedData
    : utilities.getImageDataMetadata(image);
  const geometryMatchesDisplay = useDisplayedGeometry
    ? sameDimensions(geometry, image.columns, image.rows)
    : sameGeometry(geometry, displayedData);
  if (
    !validGeometry(geometry) ||
    !geometryMatchesDisplay ||
    (isUltrasound &&
      !hasCompletePlane &&
      !partialPlaneMatchesDisplay(
        plane,
        displayedData,
        image.columns,
        image.rows
      )) ||
    (plane?.frameOfReferenceUID &&
      displayedData.metadata?.FrameOfReferenceUID &&
      plane.frameOfReferenceUID !== displayedData.metadata.FrameOfReferenceUID)
  ) {
    return;
  }
  return geometry;
}

function sameDimensions(
  geometry: Pick<ImageData, 'dimensions'>,
  columns: number,
  rows: number
): boolean {
  return (
    geometry.dimensions.length === 3 &&
    geometry.dimensions[0] === columns &&
    geometry.dimensions[1] === rows &&
    geometry.dimensions[2] === 1
  );
}

function partialPlaneMatchesDisplay(
  plane: Types.ImagePlaneModule | undefined,
  displayed: ImageData,
  columns: number,
  rows: number
): boolean {
  if (!plane) {
    return true;
  }

  const matches = (source: ArrayLike<number>, target: ArrayLike<number>) =>
    source.length === target.length &&
    Array.from(source).every(
      (value, index) =>
        Number.isFinite(value) &&
        Number.isFinite(target[index]) &&
        Math.abs(value - target[index]) < 1e-5
    );
  const direction = displayed.direction;
  const rowDirection = Array.from(direction).slice(0, 3);
  const columnDirection = Array.from(direction).slice(3, 6);

  if (
    (plane.rows !== undefined && plane.rows !== rows) ||
    (plane.columns !== undefined && plane.columns !== columns) ||
    (plane.imagePositionPatient &&
      !matches(plane.imagePositionPatient, displayed.origin)) ||
    (plane.rowCosines && !matches(plane.rowCosines, rowDirection)) ||
    (plane.columnCosines && !matches(plane.columnCosines, columnDirection)) ||
    (plane.imageOrientationPatient &&
      !matches(plane.imageOrientationPatient, [
        ...rowDirection,
        ...columnDirection,
      ]))
  ) {
    return false;
  }

  if (
    plane.rowPixelSpacing !== undefined &&
    (!Number.isFinite(plane.rowPixelSpacing) ||
      plane.rowPixelSpacing <= 0 ||
      Math.abs(plane.rowPixelSpacing - displayed.spacing[1]) >= 1e-5)
  ) {
    return false;
  }
  if (
    plane.columnPixelSpacing !== undefined &&
    (!Number.isFinite(plane.columnPixelSpacing) ||
      plane.columnPixelSpacing <= 0 ||
      Math.abs(plane.columnPixelSpacing - displayed.spacing[0]) >= 1e-5)
  ) {
    return false;
  }
  if (
    plane.pixelSpacing &&
    (plane.pixelSpacing.length !== 2 ||
      !matches(
        [plane.pixelSpacing[1], plane.pixelSpacing[0]],
        [displayed.spacing[0], displayed.spacing[1]]
      ))
  ) {
    return false;
  }

  return true;
}

function frameMatchesId(
  imageId: string,
  frameNumber: number,
  requireQualifier: boolean
): boolean {
  const withoutFragment = imageId.split('#', 1)[0];
  const queryIndex = withoutFragment.indexOf('?');
  const path =
    queryIndex === -1 ? withoutFragment : withoutFragment.slice(0, queryIndex);
  const frames = Array.from(
    path.matchAll(/\/frames\/([^/]+)/gi),
    (match) => match[1]
  );
  const query = new URLSearchParams(
    queryIndex === -1 ? '' : withoutFragment.slice(queryIndex + 1)
  );
  query.forEach((value, name) => {
    if (/^(?:frame|frameNumber|simpleFrameList)$/i.test(name)) {
      frames.push(value);
    }
  });
  if (!frames.length) {
    return !requireQualifier || frameNumber === 1;
  }
  return frames.every(
    (frame) => /^[1-9]\d*$/.test(frame) && Number(frame) === frameNumber
  );
}

function sameIdentity(
  a: MeasurementImageIdentity,
  b: MeasurementImageIdentity
): boolean {
  return !!(
    a &&
    b &&
    a.archive &&
    a.studyInstanceUID &&
    a.seriesInstanceUID &&
    a.sopInstanceUID &&
    Number.isSafeInteger(a.frameNumber) &&
    a.frameNumber > 0 &&
    a.archive === b.archive &&
    a.studyInstanceUID === b.studyInstanceUID &&
    a.seriesInstanceUID === b.seriesInstanceUID &&
    a.sopInstanceUID === b.sopInstanceUID &&
    a.frameNumber === b.frameNumber
  );
}

function validGeometry(
  geometry: Pick<ImageData, 'dimensions' | 'direction' | 'spacing' | 'origin'>
): boolean {
  const { dimensions, direction, spacing, origin } = geometry;
  if (
    dimensions.length !== 3 ||
    !dimensions.every((v) => Number.isSafeInteger(v) && v > 0) ||
    direction.length !== 9 ||
    !direction.every(Number.isFinite) ||
    spacing.length !== 3 ||
    !spacing.every((v) => Number.isFinite(v) && v > 0) ||
    origin.length !== 3 ||
    !origin.every(Number.isFinite)
  ) {
    return false;
  }
  const dot = (a: number[], b: number[]) =>
    a.reduce((sum, value, i) => sum + value * b[i], 0);
  const row = Array.from(direction).slice(0, 3);
  const column = Array.from(direction).slice(3, 6);
  return (
    Math.abs(dot(row, row) - 1) < 1e-5 &&
    Math.abs(dot(column, column) - 1) < 1e-5 &&
    Math.abs(dot(row, column)) < 1e-5
  );
}

function sameGeometry(
  source: Pick<ImageData, 'dimensions' | 'direction' | 'spacing' | 'origin'>,
  displayed: ImageData
): boolean {
  if (!validGeometry(displayed)) {
    return false;
  }
  return (['dimensions', 'direction', 'spacing', 'origin'] as const).every(
    (key) =>
      source[key].length === displayed[key].length &&
      Array.from(source[key]).every(
        (value, index) => Math.abs(value - displayed[key][index]) < 1e-5
      )
  );
}

function describeSource(
  kind: MeasurementSource['kind'],
  imageId: string,
  imageData: ImageData,
  image?: Types.IImage,
  fallbackReason?: MeasurementSourceReason
): MeasurementSource {
  const modality = imageData.metadata?.Modality;
  const isPreScaled = imageData.preScale?.scaled === true;
  const suvbw = imageData.preScale?.scalingParameters?.suvbw;
  const isSuvScaled = isPreScaled && Number.isFinite(suvbw) && suvbw > 0;
  const rescaledUnits = modality
    ? getPixelValueUnits(modality, imageId, {
        isPreScaled: true,
        isSuvScaled,
      })
    : undefined;
  return {
    kind,
    imageId,
    imageData,
    modality,
    isPreScaled,
    isSuvScaled,
    slope: image?.slope,
    intercept: image?.intercept,
    modalityLUT: image?.modalityLUT,
    units: isPreScaled ? rescaledUnits : 'raw',
    rescaledUnits,
    fallbackReason,
  };
}

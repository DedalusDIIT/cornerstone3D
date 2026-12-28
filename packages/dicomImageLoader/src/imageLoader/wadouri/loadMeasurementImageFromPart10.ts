import type { DataSet } from 'dicom-parser';
import type { Types } from '@cornerstonejs/core';
import { cache, Enums, metaData } from '@cornerstonejs/core';
import createImage from '../createImage';
import type { DICOMLoaderIImage, DICOMLoaderImageOptions } from '../../types';
import getPixelData from './getPixelData';
import { getWordBytes } from './getUncompressedImageFrame';
import { parseDicom } from './parseDicomWithInflater';
import installMeasurementMetadata from './measurementMetadata';
import getDecodeTransferSyntax from './getDecodeTransferSyntax';

const { ImageQualityStatus } = Enums;

export interface MeasurementImageIdentity {
  /** Rendering identity to check for frame agreement; never a metadata source. */
  sourceImageId: string;
  /** DICOM SOP Instance UID expected in the supplied Part 10 bytes. */
  sopInstanceUID: string;
  /** 1-based DICOM frame number; single-frame instances use 1. */
  frameNumber: number;
}

interface PendingMeasurementLoad {
  identity: MeasurementImageIdentity;
  bytes: Uint8Array;
  loadObject: Types.IImageLoadObject;
  allowDedupe: boolean;
}

const pendingMeasurementLoads = new Map<string, PendingMeasurementLoad>();

function copyPart10Bytes(input: ArrayBuffer | Uint8Array): Uint8Array {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
  if (!bytes || bytes.byteLength < 132) {
    throw new Error('Measurement image requires full Part 10 bytes');
  }
  const copy = Uint8Array.from(bytes);
  if (
    copy[128] !== 0x44 ||
    copy[129] !== 0x49 ||
    copy[130] !== 0x43 ||
    copy[131] !== 0x4d
  ) {
    throw new Error('Measurement image requires a Part 10 DICM preamble');
  }
  return copy;
}

function sameMeasurementRequest(
  pending: PendingMeasurementLoad,
  identity: MeasurementImageIdentity,
  bytes: Uint8Array
): boolean {
  if (
    pending.identity.sourceImageId !== identity.sourceImageId ||
    pending.identity.sopInstanceUID !== identity.sopInstanceUID ||
    pending.identity.frameNumber !== identity.frameNumber ||
    pending.bytes.length !== bytes.length
  ) {
    return false;
  }
  for (let i = 0; i < bytes.length; i++) {
    if (pending.bytes[i] !== bytes[i]) {
      return false;
    }
  }
  return true;
}

function imageIdMatchesMeasurementFrame(
  imageId: string,
  frameNumber: number,
  requireFrame: boolean
) {
  const withoutFragment = imageId.split('#', 1)[0];
  const queryStart = withoutFragment.indexOf('?');
  const path =
    queryStart < 0 ? withoutFragment : withoutFragment.slice(0, queryStart);
  const segments = path.split('/');
  const frames: string[] = [];
  for (let i = 1; i < segments.length - 1; i++) {
    if (segments[i].toLowerCase() === 'frames') {
      frames.push(segments[i + 1]);
    }
  }
  if (queryStart >= 0) {
    const parameters = new URLSearchParams(
      withoutFragment.slice(queryStart + 1)
    );
    for (const [key, value] of parameters) {
      const name = key.toLowerCase();
      if (['frame', 'framenumber', 'simpleframelist'].includes(name)) {
        frames.push(value);
      }
    }
  }
  return (
    (frames.length > 0 || !requireFrame) &&
    frames.every(
      (frame) => /^[1-9]\d*$/.test(frame) && Number(frame) === frameNumber
    )
  );
}

function getMeasurementPixelData(dataSet: DataSet, frameIndex: number) {
  const element = dataSet.elements.x7fe00010 || dataSet.elements.x7fe00008;
  if (!element || element.encapsulatedPixelData) {
    return getPixelData(dataSet, frameIndex);
  }

  const rows = dataSet.uint16('x00280010');
  const columns = dataSet.uint16('x00280011');
  const bits = dataSet.uint16('x00280100');
  const samples =
    dataSet.string('x00280004') === 'YBR_FULL_422'
      ? 2
      : dataSet.uint16('x00280002');
  const pixelsPerFrame = rows * columns * samples;
  const startBit = frameIndex * pixelsPerFrame * bits;
  const endBit = startBit + pixelsPerFrame * bits;
  const endByte = Math.ceil(endBit / 8);
  if (
    !Number.isSafeInteger(endBit) ||
    !pixelsPerFrame ||
    ![1, 8, 16, 32].includes(bits) ||
    endByte > element.length ||
    element.dataOffset + endByte > dataSet.byteArray.length
  ) {
    throw new Error('Requested frame exceeds native Pixel Data length');
  }

  if (bits === 1 && startBit % 8) {
    // Native binary frames are packed continuously, not padded per frame.
    const result = new Uint8Array(pixelsPerFrame);
    const swapWords =
      dataSet.string('x00020010') === '1.2.840.10008.1.2.2' &&
      element.vr !== 'OB';
    for (let i = 0; i < pixelsPerFrame; i++) {
      const bit = startBit + i;
      const byteOffset = Math.floor(bit / 8);
      const byteIndex = swapWords
        ? byteOffset + (byteOffset % 2 ? -1 : 1)
        : byteOffset;
      if (
        byteIndex >= element.length ||
        element.dataOffset + byteIndex >= dataSet.byteArray.length
      ) {
        throw new Error('Requested frame exceeds native Pixel Data length');
      }
      const byte = dataSet.byteArray[element.dataOffset + byteIndex];
      result[i] = Math.floor(byte / 2 ** (bit % 8)) % 2;
    }
    return result;
  }

  if (dataSet.string('x00020010') === '1.2.840.10008.1.2.2') {
    const wordBytes = getWordBytes(element.vr);
    // The aligned binary path reads the whole element before unpacking.
    const readEnd =
      Math.ceil((bits === 1 ? element.length : endByte) / wordBytes) *
      wordBytes;
    if (
      readEnd > element.length ||
      element.dataOffset + readEnd > dataSet.byteArray.length
    ) {
      throw new Error('Requested frame exceeds native Pixel Data length');
    }
  }
  return getPixelData(dataSet, frameIndex);
}

/**
 * Decode a measurement-only image from caller-owned full Part 10 bytes.
 *
 * Metadata and pixels are extracted only from copied Part 10 bytes. This path
 * never consults source metadata or performs a WADO network request. The
 * measurementImageId is a separate Cornerstone cache key, so normal rendering
 * images and their metadata remain untouched. Metadata lives until decache.
 * Frames after the first require a matching frame-qualified measurement ID.
 * Default-option in-flight loads deduplicate by exact bytes and identity;
 * explicitly configured decodes require their own cache key.
 * Reduced-resolution decode and caller-owned target buffers are not supported.
 * Decode is not abortable (cancelFn is undefined). Removing an in-flight cache
 * entry releases its metadata and prevents successful admission/reinsertion.
 */
export function loadMeasurementImageFromPart10(
  measurementImageId: string,
  part10: ArrayBuffer | Uint8Array,
  identity: MeasurementImageIdentity,
  options: DICOMLoaderImageOptions = {}
): Types.IImageLoadObject {
  let bytes: Uint8Array | undefined;
  try {
    if (
      !measurementImageId ||
      !identity?.sourceImageId ||
      !identity.sopInstanceUID ||
      !Number.isSafeInteger(identity.frameNumber) ||
      identity.frameNumber < 1
    ) {
      throw new Error('Invalid measurement image identity');
    }
    if (measurementImageId === identity.sourceImageId) {
      throw new Error(
        'Measurement imageId must be distinct from source imageId'
      );
    }
    if (
      (options.decodeLevel !== undefined && options.decodeLevel !== 0) ||
      options.targetBuffer !== undefined
    ) {
      throw new Error(
        'Measurement image requires full-resolution decode without a target buffer'
      );
    }
    if (
      !imageIdMatchesMeasurementFrame(
        identity.sourceImageId,
        identity.frameNumber,
        false
      ) ||
      !imageIdMatchesMeasurementFrame(
        measurementImageId,
        identity.frameNumber,
        identity.frameNumber > 1
      )
    ) {
      throw new Error('Requested frame does not match imageId');
    }
    bytes = copyPart10Bytes(part10);

    const pending = pendingMeasurementLoads.get(measurementImageId);
    if (pending) {
      if (
        pending.allowDedupe &&
        Object.keys(options).length === 0 &&
        sameMeasurementRequest(pending, identity, bytes)
      ) {
        return pending.loadObject;
      }
      throw new Error('Measurement imageId is already loading different data');
    }
    if (
      cache.getImageLoadObject(measurementImageId) ||
      cache.getImage(measurementImageId)
    ) {
      throw new Error('Measurement imageId is already cached');
    }
  } catch (error) {
    return { promise: Promise.reject(error), cancelFn: undefined };
  }

  const start = Date.now();
  let removeMetadata = () => {};
  const promise = (async (): Promise<DICOMLoaderIImage> => {
    const dataSet = parseDicom(bytes);
    const actualSOPInstanceUID = dataSet.string('x00080018');
    if (actualSOPInstanceUID !== identity.sopInstanceUID) {
      throw new Error(
        'Part 10 SOP Instance UID does not match requested identity'
      );
    }

    const numberOfFrames = dataSet.intString('x00280008') ?? 1;
    if (
      !Number.isInteger(numberOfFrames) ||
      numberOfFrames < 1 ||
      identity.frameNumber > numberOfFrames
    ) {
      throw new Error('Requested frame is outside the Part 10 instance');
    }

    const framePixelData = getMeasurementPixelData(
      dataSet,
      identity.frameNumber - 1
    );
    if (!framePixelData?.length) {
      throw new Error(
        'Requested frame has no pixel data in supplied Part 10 bytes'
      );
    }

    const transferSyntax = getDecodeTransferSyntax(dataSet);
    if (!transferSyntax) {
      throw new Error('Part 10 transfer syntax is missing');
    }
    removeMetadata = installMeasurementMetadata(
      measurementImageId,
      dataSet,
      identity.frameNumber
    );
    const image = (await createImage(
      measurementImageId,
      // Native decoders may retain their input buffer; never give them a
      // view into the full multiframe instance.
      framePixelData.slice(),
      transferSyntax,
      { ...options }
    )) as DICOMLoaderIImage;

    image.imageId = measurementImageId;
    const modality = metaData.get('modalityLutModule', measurementImageId);
    const series = metaData.get('generalSeriesModule', measurementImageId);
    const preserveOptionalTransform = ['MR', 'US'].includes(series?.modality);
    const hasRescale =
      modality?.rescaleSlope !== undefined ||
      modality?.rescaleIntercept !== undefined;
    image.slope = preserveOptionalTransform
      ? modality?.rescaleSlope
      : hasRescale
        ? (modality.rescaleSlope ?? 1)
        : undefined;
    image.intercept = preserveOptionalTransform
      ? modality?.rescaleIntercept
      : hasRescale
        ? (modality.rescaleIntercept ?? 0)
        : undefined;
    image.data = undefined;
    image.transferSyntaxUID = transferSyntax;
    image.imageQualityStatus = ImageQualityStatus.FULL_RESOLUTION;
    image.loadTimeInMS = Date.now() - start;
    image.totalTimeInMS = image.loadTimeInMS;
    return image;
  })();

  const loadObject: Types.IImageLoadObject = {
    promise: promise as Promise<Types.IImage>,
    cancelFn: undefined,
    decache: () => {
      removeMetadata();
      removePending();
    },
  };
  // Core captures the decode promise synchronously, but intentionally swallows
  // admission errors. Expose a separate promise that verifies actual retention.
  // Mutating this same load object keeps cache consumers on the strict promise
  // without making the core's admission chain wait on itself.
  const admission = cache.putImageLoadObject(measurementImageId, loadObject);
  loadObject.promise = Promise.all([promise, admission])
    .then(([image]) => {
      if (cache.getImage(measurementImageId) !== image) {
        throw new Error('Measurement image cache admission failed');
      }
      return image;
    })
    .catch((error) => {
      removeMetadata();
      throw error;
    });
  pendingMeasurementLoads.set(measurementImageId, {
    identity: { ...identity },
    bytes,
    loadObject,
    allowDedupe: Object.keys(options).length === 0,
  });
  const removePending = () => {
    if (
      pendingMeasurementLoads.get(measurementImageId)?.loadObject === loadObject
    ) {
      pendingMeasurementLoads.delete(measurementImageId);
    }
    bytes = undefined;
  };
  loadObject.promise.then(removePending, removePending);

  return loadObject;
}

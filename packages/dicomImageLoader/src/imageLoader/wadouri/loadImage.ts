import type { DataSet } from 'dicom-parser';
import type { Types } from '@cornerstonejs/core';
import { cache, Enums, metaData } from '@cornerstonejs/core';
import {
  Enums as MetadataEnums,
  utilities,
  logging,
} from '@cornerstonejs/metadata';
import createImage from '../createImage';
import { xhrRequest } from '../internal/index';
import dataSetCacheManager from './dataSetCacheManager';
import type {
  LoadRequestFunction,
  DICOMLoaderIImage,
  DICOMLoaderImageOptions,
} from '../../types';
import getPixelData from './getPixelData';
import { getWordBytes } from './getUncompressedImageFrame';
import loadFileRequest from './loadFileRequest';
import parseImageId from './parseImageId';
import { parseDicom } from './parseDicomWithInflater';
import installMeasurementMetadata from './measurementMetadata';

const { ImageQualityStatus } = Enums;

const log = logging.loaderLog.getLogger('wadouri');
const { addDicomPart10Instance } = utilities;
const NATURALIZED = MetadataEnums.MetadataModules.NATURALIZED;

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
    for (const parameter of withoutFragment.slice(queryStart + 1).split('&')) {
      const equals = parameter.indexOf('=');
      if (equals < 0) {
        continue;
      }
      const name = parameter.slice(0, equals).toLowerCase();
      if (['frame', 'framenumber', 'simpleframelist'].includes(name)) {
        frames.push(parameter.slice(equals + 1));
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
function loadMeasurementImageFromPart10(
  measurementImageId: string,
  part10: ArrayBuffer | Uint8Array,
  identity: MeasurementImageIdentity,
  options: DICOMLoaderImageOptions = {}
): Types.IImageLoadObject {
  let bytes: Uint8Array;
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

    const pixelData = getMeasurementPixelData(
      dataSet,
      identity.frameNumber - 1
    );
    if (!pixelData?.length) {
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
      pixelData,
      transferSyntax,
      { ...options }
    )) as DICOMLoaderIImage;

    image.imageId = measurementImageId;
    // Match the loader's scaling defaults for a partial transform, while
    // keeping a wholly absent transform unknown to the measurement resolver.
    const modality = metaData.get('modalityLutModule', measurementImageId);
    const hasRescale =
      modality?.rescaleSlope !== undefined ||
      modality?.rescaleIntercept !== undefined;
    image.slope = hasRescale ? (modality.rescaleSlope ?? 1) : undefined;
    image.intercept = hasRescale ? (modality.rescaleIntercept ?? 0) : undefined;
    image.data = dataSet;
    // Account for the retained Part 10 copy and, if distinct, the parser's
    // inflated backing buffer as well as the decoded pixel allocation.
    image.sizeInBytes += bytes.buffer.byteLength;
    if (dataSet.byteArray.buffer !== bytes.buffer) {
      image.sizeInBytes += dataSet.byteArray.buffer.byteLength;
    }
    image.transferSyntaxUID = transferSyntax;
    image.imageQualityStatus = ImageQualityStatus.FULL_RESOLUTION;
    image.loadTimeInMS = Date.now() - start;
    image.totalTimeInMS = image.loadTimeInMS;
    return image;
  })();

  const loadObject: Types.IImageLoadObject = {
    promise: promise as Promise<Types.IImage>,
    cancelFn: undefined,
    decache: () => removeMetadata(),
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
  };
  loadObject.promise.then(removePending, removePending);

  return loadObject;
}

// getPixelData already swapped a big endian frame, so the decoder must see little endian.
function getDecodeTransferSyntax(dataSet: DataSet): string {
  const transferSyntax = dataSet.string('x00020010');
  return transferSyntax === '1.2.840.10008.1.2.2'
    ? '1.2.840.10008.1.2.1'
    : transferSyntax;
}

// add a decache callback function to clear out our dataSetCacheManager
function addDecache(imageLoadObject: Types.IImageLoadObject, imageId: string) {
  imageLoadObject.decache = function () {
    // log.debug('decache');
    const parsedImageId = parseImageId(imageId);

    dataSetCacheManager.unload(parsedImageId.url);
  };
}

/**
 * Given the dataSetPromise and imageId this will return a promise to be
 * resolved with an image object containing the loaded image.
 *
 * @param dataSetPromise - A promise that resolves to a DataSet object.
 * @param imageId - The imageId of the image to be loaded.
 * @param frame - The frame number to be loaded in case of multiframe. it should
 * be noted that this is used to extract the pixelData from dicomParser and
 * dicomParser is 0-based index (the first pixelData is frame 0); however,
 * in metadata and imageId frame is 1-based index (the first frame is frame 1).
 * @param sharedCacheKey -  A key to be used to cache the loaded image.
 * @param options - Options to be used when loading the image.
 * @param callbacks - Callbacks to be called when the image is loaded.
 * @returns An object containing a promise to be resolved with the loaded image
 */
function loadImageFromPromise(
  dataSetPromise: Promise<DataSet>,
  imageId: string,
  frame = 0,
  sharedCacheKey: string,
  options: DICOMLoaderImageOptions,
  callbacks?: {
    imageDoneCallback: (image: DICOMLoaderIImage) => void;
  }
): Types.IImageLoadObject {
  const start = new Date().getTime();
  const imageLoadObject: Types.IImageLoadObject = {
    cancelFn: undefined,
    promise: undefined,
  };

  imageLoadObject.promise = new Promise((resolve, reject) => {
    dataSetPromise.then(
      (dataSet /* , xhr*/) => {
        const pixelData = getPixelData(dataSet, frame);
        const transferSyntax = getDecodeTransferSyntax(dataSet);
        const loadEnd = new Date().getTime();
        const imagePromise = createImage(
          imageId,
          pixelData,
          transferSyntax,
          options
        );

        addDecache(imageLoadObject, imageId);

        imagePromise.then(
          (image) => {
            image = image as DICOMLoaderIImage;
            image.data = dataSet;
            const end = new Date().getTime();

            image.loadTimeInMS = loadEnd - start;
            image.totalTimeInMS = end - start;
            image.imageQualityStatus = ImageQualityStatus.FULL_RESOLUTION;
            if (
              callbacks !== undefined &&
              callbacks.imageDoneCallback !== undefined
            ) {
              callbacks.imageDoneCallback(image);
            }
            resolve(image);
          },
          function (error) {
            // Reject the error, and the dataSet
            reject({
              error,
              dataSet,
            });
          }
        );
      },
      function (error) {
        // Reject the error
        reject({
          error,
        });
      }
    );
  });

  return imageLoadObject;
}

function loadImageFromDataSet(
  dataSet,
  imageId: string,
  frame = 0,
  _sharedCacheKey,
  options
): Types.IImageLoadObject {
  const start = new Date().getTime();

  const promise = new Promise<DICOMLoaderIImage | Types.IImageFrame>(
    (resolve, reject) => {
      const loadEnd = new Date().getTime();

      let imagePromise: Promise<DICOMLoaderIImage | Types.IImageFrame>;

      try {
        const pixelData = getPixelData(dataSet, frame);
        const transferSyntax = getDecodeTransferSyntax(dataSet);

        imagePromise = createImage(imageId, pixelData, transferSyntax, options);
      } catch (error) {
        // Reject the error, and the dataSet
        reject({
          error,
          dataSet,
        });

        return;
      }

      imagePromise.then((image) => {
        image = image as DICOMLoaderIImage;

        image.data = dataSet;
        // image.sharedCacheKey = sharedCacheKey;
        const end = new Date().getTime();

        image.loadTimeInMS = loadEnd - start;
        image.totalTimeInMS = end - start;
        image.imageQualityStatus = ImageQualityStatus.FULL_RESOLUTION;
        resolve(image);
      }, reject);
    }
  );

  return {
    promise: promise as Promise<Types.IImage>,
    cancelFn: undefined,
  };
}

function getLoaderForScheme(scheme: string): LoadRequestFunction {
  if (scheme === 'dicomweb' || scheme === 'wadouri') {
    return xhrRequest as LoadRequestFunction;
  } else if (scheme === 'dicomfile') {
    return loadFileRequest as LoadRequestFunction;
  }
}

const asByteArray = (data) =>
  data instanceof ArrayBuffer ? new Uint8Array(data) : data;

function concatPixelData(pixelData) {
  // Single buffer case
  if (!Array.isArray(pixelData)) {
    return asByteArray(pixelData);
  }

  if (pixelData.length === 0) {
    return undefined;
  }

  if (pixelData.length === 1) {
    return asByteArray(pixelData[0]);
  }

  // Concatenate multiple frames
  let totalLength = 0;
  for (const frame of pixelData) {
    totalLength += asByteArray(frame).length;
  }

  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const frame of pixelData) {
    const view = asByteArray(frame);
    result.set(view, offset);
    offset += view.length;
  }
  return result;
}

/**
 * Loads an image from the NATURALIZED path: ensures NATURALIZED is populated (fetch +
 * addDicomPart10Instance when needed), gets frame pixel data via getMetaData(MetadataModules.COMPRESSED_FRAME_DATA, imageId, `{ frameIndex }`),
 * then creates IImage. Does not use dataSetCacheManager.
 */
function loadImageFromNaturalizedMetadata(
  imageId: string,
  options: DICOMLoaderImageOptions = {}
): Types.IImageLoadObject {
  const parsedImageId = parseImageId(imageId);
  options = Object.assign({}, options);
  delete (options as Record<string, unknown>).loader;

  const schemeLoader = getLoaderForScheme(parsedImageId.scheme);
  const frameIndex =
    parsedImageId.pixelDataFrame !== undefined
      ? parsedImageId.pixelDataFrame
      : 0;

  const promise = (async (): Promise<DICOMLoaderIImage> => {
    const start = Date.now();
    log.info(
      '[dicomImageLoader/wadouri] loadImageFromNaturalizedMetadata: start',
      {
        imageId,
        scheme: parsedImageId.scheme,
        url: parsedImageId.url,
        frameIndex,
      }
    );

    let natural = metaData.get(NATURALIZED, imageId);
    if (!natural) {
      log.info(
        '[dicomImageLoader/wadouri] loadImageFromNaturalizedMetadata: no NATURALIZED metadata, attempting to fetch and populate',
        { imageId }
      );

      if (!schemeLoader) {
        throw new Error(
          `loadImageFromNaturalizedMetadata: no NATURALIZED cache and unknown scheme ${parsedImageId.scheme}`
        );
      }
      const result = (await schemeLoader(parsedImageId.url, imageId)) as
        | ArrayBuffer
        | { arrayBuffer: ArrayBuffer };
      const arrayBuffer =
        result instanceof ArrayBuffer ? result : result.arrayBuffer;
      // Store NATURALIZED under base imageId (no ?frame=) so registration happens once per URL
      const baseImageId = `${parsedImageId.scheme}:${parsedImageId.url}`;
      await addDicomPart10Instance(baseImageId, arrayBuffer);
      natural = metaData.get(NATURALIZED, imageId);
    }

    const loadEnd = Date.now();

    const frameData = metaData.getTyped(
      MetadataEnums.MetadataModules.COMPRESSED_FRAME_DATA,
      imageId,
      { frameIndex }
    );
    if (!frameData) {
      log.warn(
        '[dicomImageLoader/wadouri] loadImageFromNaturalizedMetadata: no COMPRESSED_FRAME_DATA for imageId',
        { imageId, frameIndex }
      );

      throw new Error(
        `loadImageFromNaturalizedMetadata: no pixel data in NATURALIZED for imageId ${imageId}`
      );
    }

    const { pixelData, transferSyntaxUid } = frameData;

    const concatenatedPixelData = concatPixelData(pixelData);

    const image = await createImage(
      imageId,
      concatenatedPixelData,
      transferSyntaxUid,
      options
    );
    const end = Date.now();
    const out = image as DICOMLoaderIImage;
    out.imageQualityStatus = ImageQualityStatus.FULL_RESOLUTION;
    out.data = natural;
    out.loadTimeInMS = loadEnd - start;
    out.totalTimeInMS = end - start;
    return out;
  })();

  return { promise };
}

/**
 * Legacy image loader entry point used when `useLegacyMetadataProvider` is true.
 * This conforms to `Types.ImageLoaderFn` (imageId, options) and internally
 * uses `dataSetCacheManager.load` plus `loadImageFromPromise`.
 *
 * @deprecated This loads images using the legacy URI loader, not the newer @cornerstonejs/metadata framework
 */
const loadImage = (
  imageId: string,
  options: DICOMLoaderImageOptions = {}
): Types.IImageLoadObject => {
  const parsedImageId = parseImageId(imageId);

  const schemeLoader = getLoaderForScheme(parsedImageId.scheme);
  if (!schemeLoader) {
    throw new Error(
      `wadouri loadImage: no loader for scheme '${parsedImageId.scheme}'`
    );
  }

  const frameIndex =
    parsedImageId.pixelDataFrame !== undefined
      ? parsedImageId.pixelDataFrame
      : 0;

  // For legacy wadouri, the shared cache key is the underlying URL without
  // any frame parameter; multiframe helpers handle per-frame metadata.
  const sharedCacheKey = parsedImageId.url;

  const dataSetPromise = dataSetCacheManager.load(
    parsedImageId.url,
    schemeLoader,
    imageId
  ) as Promise<DataSet>;

  return loadImageFromPromise(
    dataSetPromise,
    imageId,
    frameIndex,
    sharedCacheKey,
    options
  );
};

export {
  loadImageFromPromise,
  getLoaderForScheme,
  loadImage,
  loadImageFromNaturalizedMetadata,
  loadMeasurementImageFromPart10,
  loadImageFromDataSet,
};

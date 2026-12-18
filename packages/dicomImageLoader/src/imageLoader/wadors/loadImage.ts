import {
  Enums,
  imageRetrievalPoolManager,
  utilities,
} from '@cornerstonejs/core';
import { Enums as csCoreEnums, type Types } from '@cornerstonejs/core';
import { logging } from '@cornerstonejs/metadata';

import createImage from '../createImage';
import getPixelData from './getPixelData';
import { loadImageFromCompressedFrameRegistry } from './loadImageFromRegistry';
import { DEFAULT_MS_BETWEEN_DECODE } from '../internal/retrieveDefaults';
import type { DICOMLoaderIImage, DICOMLoaderImageOptions } from '../../types';

const log = logging.loaderLog.getLogger('wadors');

const { ProgressiveIterator } = utilities;
const { ImageQualityStatus } = Enums;
const streamableTransferSyntaxes = new Set<string>([
  // Private HTJ2K
  '3.2.840.10008.1.2.4.96',
  // Released HTJ2K - only the RPCL one is definitely streamable.
  '1.2.840.10008.1.2.4.202',
  // HTJ2K lossy might be streamable, so try it.  If it fails it is ok as it will
  // proceed and eventually work.
  '1.2.840.10008.1.2.4.203',
]);

/**
 * Detect the transfer syntax by inspecting the first bytes of the pixel data.
 * This is used as a fallback when the server does not include a transfer-syntax
 * parameter in the Content-Type header.
 */
export function detectTransferSyntaxFromPixelData(
  pixelData: Uint8Array | ArrayBuffer
): string | undefined {
  const data =
    pixelData instanceof Uint8Array ? pixelData : new Uint8Array(pixelData);

  if (data.length < 4) {
    return undefined;
  }

  const isJPEG = data[0] === 0xff && data[1] === 0xd8;
  if (isJPEG) {
    return detectJPEGVariant(data);
  }

  // JPEG 2000 codestream: FF 4F FF 51
  const isJ2KCodestream =
    data[0] === 0xff &&
    data[1] === 0x4f &&
    data[2] === 0xff &&
    data[3] === 0x51;
  if (isJ2KCodestream) {
    return '1.2.840.10008.1.2.4.90';
  }

  // JPEG 2000 JP2 file format: 00 00 00 0C 6A 50
  const isJ2KFile =
    data.length >= 6 &&
    data[0] === 0x00 &&
    data[1] === 0x00 &&
    data[2] === 0x00 &&
    data[3] === 0x0c &&
    data[4] === 0x6a &&
    data[5] === 0x50;
  if (isJ2KFile) {
    return '1.2.840.10008.1.2.4.90';
  }

  return undefined;
}

// SOF marker to DICOM transfer syntax mapping
const jpegSOFMap: Record<number, string> = {
  0xc0: '1.2.840.10008.1.2.4.50', // SOF0 - JPEG Baseline
  0xc3: '1.2.840.10008.1.2.4.70', // SOF3 - JPEG Lossless
  0xf7: '1.2.840.10008.1.2.4.80', // SOF55 - JPEG-LS
};

function detectJPEGVariant(data: Uint8Array): string {
  let i = 2;
  while (i < data.length - 1) {
    // Find the next 0xFF marker prefix
    if (data[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = data[i + 1];

    // Check for SOF markers that identify the JPEG variant
    if (jpegSOFMap[marker]) {
      return jpegSOFMap[marker];
    }
    // SOS = Start of Scan - stop looking for SOF beyond this
    if (marker === 0xda) {
      break;
    }

    // FF 00 is byte stuffing, not a real marker — skip it
    if (marker === 0x00) {
      i += 2;
      continue;
    }

    // Standalone markers (TEM, RST0-RST7, SOI, EOI) have no length field
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      i += 2;
      continue;
    }

    // All other markers have a 2-byte big-endian length field that includes
    // the length bytes themselves. Skip past the entire segment to avoid
    // false matches inside APP marker payloads.
    if (i + 3 < data.length) {
      const segmentLength = (data[i + 2] << 8) | data[i + 3];
      i += 2 + segmentLength;
    } else {
      break;
    }
  }
  // Generic JPEG fallback
  return '1.2.840.10008.1.2.4.50';
}

/**
 * Helper method to extract the transfer-syntax from the response of the server.
 * @param {string} contentType The value of the content-type header as returned by the WADO-RS server.
 * @return The transfer-syntax as announced by the server, or Implicit Little Endian by default.
 */
export function getTransferSyntaxForContentType(contentType: string): string {
  const defaultTransferSyntax = '1.2.840.10008.1.2'; // Default is Implicit Little Endian.
  if (!contentType) {
    return defaultTransferSyntax;
  }

  // Browse through the content type parameters
  const parameters = contentType.split(';');
  const params: Record<string, string> = {};

  parameters.forEach((parameter) => {
    // Look for a transfer-syntax=XXXX pair
    const parameterValues = parameter.split('=');

    if (parameterValues.length !== 2) {
      return;
    }

    const value = parameterValues[1].trim().replace(/"/g, '');

    params[parameterValues[0].trim()] = value;
  });

  // This is useful if the PACS doesn't respond with a syntax
  // in the content type.
  // http://dicom.nema.org/medical/dicom/current/output/chtml/part18/chapter_6.html#table_6.1.1.8-3b
  const defaultTransferSyntaxByType = {
    'image/jpeg': '1.2.840.10008.1.2.4.50',
    'image/x-dicom-rle': '1.2.840.10008.1.2.5',
    'image/x-jls': '1.2.840.10008.1.2.4.80',
    'image/jls': '1.2.840.10008.1.2.4.80',
    'image/jll': '1.2.840.10008.1.2.4.70',
    'image/jp2': '1.2.840.10008.1.2.4.90',
    'image/jpx': '1.2.840.10008.1.2.4.92',
    // image/jxl covers all three JPEG XL syntaxes; PS3.18 Table 8.7.3-5 makes
    // JPEG XL Lossless the default when the response carries no
    // transfer-syntax parameter to disambiguate.
    'image/jxl': '1.2.840.10008.1.2.4.110',
    'application/x-deflate': '1.2.840.10008.1.2.8.1',
    // Temporary types, until ratified by DICOM committed - TODO
    'image/jphc': '3.2.840.10008.1.2.4.96',
  };

  if (params['transfer-syntax']) {
    return params['transfer-syntax'];
  } else if (
    contentType &&
    !Object.keys(params).length &&
    defaultTransferSyntaxByType[contentType]
  ) {
    // dcm4che seems to be reporting the content type as just 'image/jp2'?
    return defaultTransferSyntaxByType[contentType];
  } else if (params.type && defaultTransferSyntaxByType[params.type]) {
    return defaultTransferSyntaxByType[params.type];
  } else if (defaultTransferSyntaxByType[contentType]) {
    return defaultTransferSyntaxByType[contentType];
  }

  return defaultTransferSyntax;
}

function getImageRetrievalPool() {
  return imageRetrievalPoolManager;
}

export interface StreamingData {
  url: string;
  encodedData?: Uint8Array;
  // Some values used by instances of streaming data for range
  totalBytes?: number;
  chunkSize?: number;
  initialChunkSize?: number;
  totalRanges?: number;
  rangesFetched?: number;
}

export interface CornerstoneWadoRsLoaderOptions
  extends DICOMLoaderImageOptions {
  requestType?: csCoreEnums.RequestType;
  additionalDetails?: {
    imageId: string;
  };
  priority?: number;
  addToBeginning?: boolean;
  retrieveType?: string;
  transferSyntaxUID?: string;
  // Retrieve options are stored to provide sub-options for nested calls
  retrieveOptions?: Types.RangeRetrieveOptions;
  // Streaming data adds information about already streamed results.
  streamingData?: StreamingData;
}

// TODO: load bulk data items that we might need

// Uncomment this on to test jpegls codec in OHIF
// const mediaType = 'multipart/related; type="image/x-jls"';
// const mediaType = 'multipart/related; type="application/octet-stream"; transfer-syntax="image/x-jls"';
const mediaType =
  'multipart/related; type=application/octet-stream; transfer-syntax=*';

function loadImage(
  imageId: string,
  options: CornerstoneWadoRsLoaderOptions = {}
): Types.IImageLoadObject {
  // If a full Part 10 instance was prefetched/registered into the NATURALIZED
  // metadata registry, serve this frame from there instead of a per-frame
  // /frames/N request. Returns undefined (and we fall through to the network)
  // when nothing is registered for this frame.
  const registryPromise = loadImageFromCompressedFrameRegistry(
    imageId,
    options
  );
  if (registryPromise) {
    return {
      // A registry frame the worker can't decode must not be terminal: fall
      // back to the network /frames/N path, whose transfer-syntax=*
      // negotiation lets the server transcode to a decodable syntax.
      promise: registryPromise.catch((error) => {
        log.warn(
          `Failed to decode registry frame data for ${imageId}; falling back to network retrieval`,
          error
        );
        return loadImageFromNetwork(imageId, options).promise;
      }) as Promise<Types.IImage>,
      cancelFn: undefined,
    };
  }

  return loadImageFromNetwork(imageId, options);
}

function loadImageFromNetwork(
  imageId: string,
  options: CornerstoneWadoRsLoaderOptions = {}
): Types.IImageLoadObject {
  const imageRetrievalPool = getImageRetrievalPool();

  const start = new Date().getTime();

  const uncompressedIterator = new ProgressiveIterator<DICOMLoaderIImage>(
    'decompress'
  );
  async function sendXHR(imageURI: string, imageId: string, mediaType: string) {
    uncompressedIterator.generate(async (it) => {
      // get the pixel data from the server
      const compressedIt = ProgressiveIterator.as(
        getPixelData(imageURI, imageId, mediaType, options)
      );
      let lastDecodeLevel = 10;
      let lastDecodeTime = 0;
      for await (const result of compressedIt) {
        const {
          pixelData,
          imageQualityStatus = ImageQualityStatus.FULL_RESOLUTION,
          percentComplete,
          done = true,
          extractDone = true,
        } = result;
        let transferSyntax = getTransferSyntaxForContentType(
          result.contentType
        );
        // If the server didn't specify a transfer syntax in Content-Type,
        // detect it from the pixel data bytes.
        if (transferSyntax === '1.2.840.10008.1.2' && pixelData?.length) {
          const detected = detectTransferSyntaxFromPixelData(pixelData);
          if (detected) {
            transferSyntax = detected;
          }
        }
        if (!extractDone && !streamableTransferSyntaxes.has(transferSyntax)) {
          continue;
        }
        const retrieveDecodeLevel = options.retrieveOptions?.decodeLevel;
        // An explicit decodeLevel of 0 means "always decode at full
        // resolution", even from a truncated codestream.  OpenJPH tolerates
        // the truncation, and a full resolution decode of a partial stream
        // loses far less than decoding a sub-resolution image and scaling it
        // back up afterwards.
        const decodeLevel =
          result.decodeLevel ??
          (retrieveDecodeLevel === 0 ||
          imageQualityStatus === ImageQualityStatus.FULL_RESOLUTION
            ? 0
            : decodeLevelFromComplete(percentComplete, retrieveDecodeLevel));
        if (
          !shouldDecodeAgain({
            done,
            decodeLevel,
            lastDecodeLevel,
            lastDecodeTime,
            now: Date.now(),
            msBetweenDecode:
              options.retrieveOptions?.msBetweenDecode ??
              DEFAULT_MS_BETWEEN_DECODE,
          })
        ) {
          // No point trying again yet
          continue;
        }

        try {
          const useOptions = {
            ...options,
            decodeLevel,
          };
          const image = (await createImage(
            imageId,
            pixelData,
            transferSyntax,
            useOptions
          )) as DICOMLoaderIImage;

          // add the loadTimeInMS property
          const end = new Date().getTime();

          image.loadTimeInMS = end - start;
          image.transferSyntaxUID = transferSyntax;
          image.imageQualityStatus = imageQualityStatus;
          // The iteration is done even if the image itself isn't done yet
          it.add(image, done);
          lastDecodeLevel = decodeLevel;
          // Timed from the end of the decode, so a decode slower than the
          // interval does not immediately qualify the next chunk.
          lastDecodeTime = Date.now();
        } catch (e) {
          if (extractDone) {
            log.warn("Couldn't decode", e);
            throw e;
          }
        }
      }
    });
  }

  const requestType =
    options.requestType || csCoreEnums.RequestType.Interaction;
  const additionalDetails = options.additionalDetails || { imageId };
  const priority = options.priority === undefined ? 5 : options.priority;
  const uri = imageId.substring(7);

  imageRetrievalPool.addRequest(
    sendXHR.bind(this, uri, imageId, mediaType),
    requestType,
    additionalDetails,
    priority
  );

  return {
    promise: uncompressedIterator.getDonePromise(),
    cancelFn: undefined,
  };
}

/**
 * Decides whether an incomplete frame is worth decoding again.
 *
 * Two brakes apply, because they bound different things:
 *
 * * How much new data arrived, which is the chunk size. That is applied
 *   upstream - a range retrieve fetches one chunk per stage, and a streaming
 *   retrieve accumulates chunkSize bytes before yielding - so by the time a
 *   result reaches here the data has already grown by a chunk.
 * * How recently the last decode ran, which is this function. Chunk size alone
 *   is not enough on a fast connection: 128k arrives in a few milliseconds on
 *   a local server, so an 8MB frame would decode ~60 times in the time a
 *   viewer can display two or three of them. Decoding costs far more than
 *   receiving, so those extra decodes come straight out of the budget for the
 *   frames that are actually seen.
 *
 * A sub-resolution decode is exempt from the clock but bound by the level
 * instead: it is only worth repeating when the level improves, since decoding
 * the same level twice produces the same image.
 *
 * A finished frame is always decoded, however recently the last one ran, so
 * the throttle only ever delays intermediate versions and never the final one.
 */
export function shouldDecodeAgain({
  done,
  decodeLevel,
  lastDecodeLevel,
  lastDecodeTime,
  now,
  msBetweenDecode,
}: {
  done: boolean;
  decodeLevel: number;
  lastDecodeLevel: number;
  lastDecodeTime: number;
  now: number;
  msBetweenDecode: number;
}): boolean {
  if (done) {
    return true;
  }
  if (decodeLevel > 0) {
    // Sub-resolution: more bytes at the same level produce the same image.
    return decodeLevel < lastDecodeLevel;
  }
  if (decodeLevel < lastDecodeLevel) {
    // First full resolution decode, or an improvement from sub-resolution.
    return true;
  }
  return now - lastDecodeTime >= msBetweenDecode;
}

/** The decode level is based on how much of hte data is needed for
 * each level.  It is a square function, so
 * level 4 only needs 1/25 of the data (eg (4+1)^2).  Add 2% to ensure
 * there is enough space
 */
function decodeLevelFromComplete(percent: number, retrieveDecodeLevel = 4) {
  const testSize = percent / 100 - 0.02;
  if (testSize > 1 / 4) {
    return Math.min(retrieveDecodeLevel, 0);
  }
  if (testSize > 1 / 16) {
    return Math.min(retrieveDecodeLevel, 1);
  }
  if (testSize > 1 / 64) {
    return Math.min(retrieveDecodeLevel, 2);
  }
  return Math.min(retrieveDecodeLevel, 3);
}

export default loadImage;

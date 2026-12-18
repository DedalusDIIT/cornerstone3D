import fs from 'fs';
import path from 'path';
import * as dicomParser from 'dicom-parser';
import { cache, metaData } from '@cornerstonejs/core';
import createImage from '../imageLoader/createImage';
import getPixelData from '../imageLoader/wadouri/getPixelData';
import { loadMeasurementImageFromPart10 } from '../imageLoader/wadouri/loadImage';
import type { DICOMLoaderIImage } from '../types';

jest.mock('../imageLoader/createImage', () => jest.fn());

const TEST_FILE =
  'CTImage.dcm_LittleEndianExplicitTransferSyntax_1.2.840.10008.1.2.1.dcm';
const sourceImageId =
  'wadors:https://dicom.example/studies/study/series/series/instances/1.2.840.113619.2.30.1.1762295590.1623.978668950.109/frames/1';
const measurementImageId = 'measurement:study-series-instance-frame-1';
const cacheIds: string[] = [];
const cachePins: Array<[string, string]> = [];

function getFixtureBytes(): Uint8Array {
  return new Uint8Array(
    fs.readFileSync(
      path.resolve(__dirname, '../../testImages', TEST_FILE)
    )
  );
}

function getIdentity(
  bytes: Uint8Array,
  frameNumber = 1,
  imageId = sourceImageId
) {
  const dataSet = dicomParser.parseDicom(Uint8Array.from(bytes));
  return {
    sourceImageId: imageId,
    sopInstanceUID: dataSet.string('x00080018'),
    frameNumber,
  };
}

function mockDecodedImage() {
  (createImage as jest.Mock).mockImplementation(async () => ({
    imageId: sourceImageId,
    sizeInBytes: 4,
    getPixelData: () => new Uint8Array([1, 2]),
  }));
}

function request(
  id = measurementImageId,
  bytes = getFixtureBytes(),
  frameNumber = 1,
  sourceId = sourceImageId
) {
  cacheIds.push(id);
  return loadMeasurementImageFromPart10(
    id,
    bytes,
    getIdentity(bytes, frameNumber, sourceId)
  );
}

afterEach(() => {
  for (const [imageId, owner] of cachePins.splice(0)) {
    cache.unpinImage(imageId, owner);
  }
  for (const imageId of cacheIds.splice(0)) {
    if (cache.getImageLoadObject(imageId) || cache.getImage(imageId)) {
      cache.removeImageLoadObject(imageId);
    }
  }
  jest.restoreAllMocks();
  (createImage as jest.Mock).mockReset();
});

describe('loadMeasurementImageFromPart10', () => {
  it('decodes the frame from the copied Part 10 bytes and caches it under a distinct imageId', async () => {
    const bytes = getFixtureBytes();
    const identity = getIdentity(bytes);
    const expectedPixelData = getPixelData(
      dicomParser.parseDicom(Uint8Array.from(bytes)),
      0
    );
    const owner = 'provenance-test';
    cache.pinImage(measurementImageId, owner);
    cachePins.push([measurementImageId, owner]);
    mockDecodedImage();

    const loadObject = request(measurementImageId, bytes);
    bytes.fill(0);

    expect(cache.getImageLoadObject(measurementImageId)).toBe(loadObject);
    const image = await loadObject.promise;

    expect(createImage).toHaveBeenCalledWith(
      measurementImageId,
      expectedPixelData,
      '1.2.840.10008.1.2.1',
      {}
    );
    expect(image.imageId).toBe(measurementImageId);
    expect((image as DICOMLoaderIImage).data.string('x00080018')).toBe(identity.sopInstanceUID);
    expect(cache.getImage(measurementImageId)).toBe(image);
    expect(cache.isImagePinned(measurementImageId)).toBe(true);
  });

  it('does not read or replace colliding NATURALIZED metadata for the normal image', async () => {
    const existingNaturalized = { normalRenderingMetadata: true };
    const naturalizedProvider = (type: string, imageId: unknown) =>
      type === 'naturalized' && imageId === sourceImageId
        ? existingNaturalized
        : undefined;
    metaData.addProvider(naturalizedProvider, 10000);
    mockDecodedImage();

    try {
      expect(metaData.get('naturalized', sourceImageId)).toBe(
        existingNaturalized
      );
      const image = await request().promise;

      expect(image.imageId).toBe(measurementImageId);
      expect(metaData.get('naturalized', sourceImageId)).toBe(
        existingNaturalized
      );
    } finally {
      metaData.removeProvider(naturalizedProvider);
    }
  });

  it('rejects a Part 10 instance with no pixel element instead of fetching a frame', async () => {
    const completeBytes = getFixtureBytes();
    const completeDataSet = dicomParser.parseDicom(
      Uint8Array.from(completeBytes)
    );
    const pixelElement = completeDataSet.elements.x7fe00010;
    const pixelTagHeaderLength = 12; // Explicit VR Little Endian OB/OW header
    const missingPixels = completeBytes.slice(
      0,
      pixelElement.dataOffset - pixelTagHeaderLength
    );
    const fetchFallback = jest.fn();
    cacheIds.push(measurementImageId);

    const loadObject = loadMeasurementImageFromPart10(
      measurementImageId,
      missingPixels,
      getIdentity(completeBytes),
      { loader: fetchFallback }
    );

    await expect(loadObject.promise).rejects.toThrow(/no pixel data/i);
    expect(createImage).not.toHaveBeenCalled();
    expect(fetchFallback).not.toHaveBeenCalled();
  });

  it('rejects a frame outside the Part 10 instance and a mismatched frame imageId', async () => {
    const bytes = getFixtureBytes();
    const invalidFrame = request(
      'measurement:invalid-frame',
      bytes,
      2,
      sourceImageId.replace(/\/frames\/1$/, '/frames/2')
    );
    cacheIds.push('measurement:invalid-frame');
    await expect(invalidFrame.promise).rejects.toThrow(/outside/i);

    const mismatchedImageId = request(
      'measurement:mismatched-frame',
      bytes,
      2,
      sourceImageId
    );
    cacheIds.push('measurement:mismatched-frame');
    await expect(mismatchedImageId.promise).rejects.toThrow(/does not match/i);
    expect(createImage).not.toHaveBeenCalled();
  });

  it('rejects when SOP identity differs from the supplied Part 10 instance', async () => {
    const bytes = getFixtureBytes();
    cacheIds.push('measurement:wrong-sop');
    const loadObject = loadMeasurementImageFromPart10(
      'measurement:wrong-sop',
      bytes,
      {
        ...getIdentity(bytes),
        sopInstanceUID: '1.2.3.4',
      }
    );

    await expect(loadObject.promise).rejects.toThrow(/SOP Instance UID/i);
    expect(createImage).not.toHaveBeenCalled();
  });

  it('rejects non-Part-10 bytes', async () => {
    const bytes = getFixtureBytes();
    const datasetOnlyBytes = bytes.subarray(132);
    cacheIds.push('measurement:not-part10');
    const loadObject = loadMeasurementImageFromPart10(
      'measurement:not-part10',
      datasetOnlyBytes,
      getIdentity(bytes)
    );

    await expect(loadObject.promise).rejects.toThrow(/Part 10/i);
    expect(cache.getImageLoadObject('measurement:not-part10')).toBeUndefined();
  });

  it('deduplicates identical in-flight requests and rejects conflicting reuse of the cache key', async () => {
    let finishDecode: (image: unknown) => void;
    (createImage as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishDecode = resolve;
        })
    );
    const bytes = getFixtureBytes();
    const first = request('measurement:dedupe', bytes);
    const duplicate = request('measurement:dedupe', Uint8Array.from(bytes));
    const conflictingBytes = Uint8Array.from(bytes);
    conflictingBytes[5] ^= 0x01;
    const conflicting = loadMeasurementImageFromPart10(
      'measurement:dedupe',
      conflictingBytes,
      getIdentity(conflictingBytes)
    );

    expect(duplicate).toBe(first);
    await expect(conflicting.promise).rejects.toThrow(/different data/i);
    await expect(loadMeasurementImageFromPart10(
      'measurement:dedupe',
      bytes,
      getIdentity(bytes),
      { preScale: { enabled: false } }
    ).promise).rejects.toThrow(/different data/i);
    expect(createImage).toHaveBeenCalledTimes(1);

    finishDecode!({
      imageId: sourceImageId,
      sizeInBytes: 4,
      getPixelData: () => new Uint8Array([1, 2]),
    });
    await first.promise;
  });

  it('retains a pin made before loading and does not fall back after decoder failure', async () => {
    const owner = 'measurement-test';
    cache.pinImage(measurementImageId, owner);
    cachePins.push([measurementImageId, owner]);
    const noNetworkFallback = jest.fn();
    (createImage as jest.Mock).mockRejectedValue(new Error('decoder failed'));

    const loadObject = loadMeasurementImageFromPart10(
      measurementImageId,
      getFixtureBytes(),
      getIdentity(getFixtureBytes()),
      { loader: noNetworkFallback }
    );
    cacheIds.push(measurementImageId);

    expect(cache.isImagePinned(measurementImageId)).toBe(true);
    await expect(loadObject.promise).rejects.toThrow('decoder failed');
    expect(noNetworkFallback).not.toHaveBeenCalled();
    expect(cache.getImage(measurementImageId)).toBeUndefined();
    expect(metaData.get('imagePixelModule', measurementImageId)).toBeUndefined();
  });

  it('surfaces cache registration rejection without hiding it', async () => {
    mockDecodedImage();
    jest.spyOn(cache, 'putImageLoadObject').mockRejectedValue(
      new Error('registration failed')
    );
    await expect(request().promise).rejects.toThrow('registration failed');
    expect(metaData.get('imagePixelModule', measurementImageId)).toBeUndefined();
  });

  it('rejects admission when no bytes are available and all resident images are pinned', async () => {
    const maxSize = cache.getMaxCacheSize();
    const residentId = 'measurement:pinned-resident';
    cacheIds.push(residentId);
    mockDecodedImage();
    const resident = await request(residentId).promise;
    cache.pinImage(residentId, 'resident');
    cachePins.push([residentId, 'resident']);
    cache.setMaxCacheSize(cache.getCacheSize());
    try {
      await expect(request().promise).rejects.toThrow(/cache admission failed/i);
      expect(cache.getImage(measurementImageId)).toBeUndefined();
      expect(metaData.get('imagePixelModule', measurementImageId)).toBeUndefined();
      expect(cache.getImage(residentId)).toBe(resident);
      expect(metaData.get('imagePixelModule', residentId)).toBeDefined();
    } finally {
      cache.setMaxCacheSize(maxSize);
    }
  });

  it('does not reinsert an in-flight image removed from the cache', async () => {
    let finishDecode: (image: unknown) => void;
    (createImage as jest.Mock).mockImplementation(
      () => new Promise((resolve) => { finishDecode = resolve; })
    );
    const loadObject = request();
    expect(loadObject.cancelFn).toBeUndefined();
    cache.removeImageLoadObject(measurementImageId);
    expect(metaData.get('imagePixelModule', measurementImageId)).toBeUndefined();
    finishDecode!({ sizeInBytes: 4, getPixelData: () => new Uint8Array(4) });
    await expect(loadObject.promise).rejects.toThrow(/cache admission failed/i);
    expect(cache.getImage(measurementImageId)).toBeUndefined();
  });
});

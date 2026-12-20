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
    fs.readFileSync(path.resolve(__dirname, '../../testImages', TEST_FILE))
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
    expect((image as DICOMLoaderIImage).data).toBeUndefined();
    expect(
      metaData.get('generalImageModule', measurementImageId).sopInstanceUID
    ).toBe(identity.sopInstanceUID);
    const retainedFrame = (createImage as jest.Mock).mock
      .calls[0][1] as Uint8Array;
    expect(retainedFrame.buffer.byteLength).toBe(expectedPixelData.byteLength);
    expect(retainedFrame.buffer).not.toBe(bytes.buffer);
    expect(image.sizeInBytes).toBe(4);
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
      'measurement:invalid-frame?frame=2',
      bytes,
      2,
      sourceImageId.replace(/\/frames\/1$/, '/frames/2')
    );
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

  it('checks a recognizable measurement imageId frame without interpreting opaque IDs', async () => {
    const bytes = getFixtureBytes();
    for (const id of [
      'measurement:isolated?frame=2',
      'measurement:isolated/frames/2',
      'measurement:isolated?FRAME=2',
      'measurement:isolated?frame=1&frameNumber=2',
      'measurement:isolated?simpleFrameList=1,2',
      'measurement:isolated?frame=',
      'measurement:isolated/frames/',
      'measurement:isolated/frames/?frame=1',
    ]) {
      await expect(request(id, bytes).promise).rejects.toThrow(
        /does not match imageId/i
      );
      expect(cache.getImageLoadObject(id)).toBeUndefined();
    }
    mockDecodedImage();
    await expect(
      request('measurement:opaque-notframe=2', bytes).promise
    ).resolves.toBeDefined();
  });

  it('requires a frame qualifier for subsequent frames before caching', async () => {
    const id = 'measurement:opaque';
    const loadObject = request(
      id,
      getFixtureBytes(),
      2,
      sourceImageId.replace('/frames/1', '/frames/2')
    );
    expect(cache.getImageLoadObject(id)).toBeUndefined();
    await expect(loadObject.promise).rejects.toThrow(/does not match imageId/i);
    expect(createImage).not.toHaveBeenCalled();
  });

  it('rejects explicit mismatched or empty source frame qualifiers before caching', async () => {
    for (const [index, source] of [
      'wadors:opaque?frame=1',
      'wadors:opaque?frame=',
      'wadors:opaque/frames/',
    ].entries()) {
      const id = `measurement:qualified-${index}?frame=2`;
      const loadObject = request(id, getFixtureBytes(), 2, source);
      expect(cache.getImageLoadObject(id)).toBeUndefined();
      await expect(loadObject.promise).rejects.toThrow(
        /does not match imageId/i
      );
    }
    expect(createImage).not.toHaveBeenCalled();
  });

  it('decodes query qualifiers, ignores fragments and unrelated values, and checks all qualifiers', async () => {
    mockDecodedImage();
    const id = 'measurement:decoded?note=frame%3D9&Fr%61me=%31#?frame=9';
    const source = 'wadors:opaque/FRAMES/1?other=frame%3D8#frame=2';
    await expect(
      request(id, getFixtureBytes(), 1, source).promise
    ).resolves.toBeDefined();
    for (const suffix of [
      '?frame=%32',
      '?frame=1&FRAME%4eUMBER=2',
      '?simpleFrameList=1%2C2',
      '?frame',
    ]) {
      await expect(request(`measurement:bad${suffix}`).promise).rejects.toThrow(
        /does not match imageId/i
      );
    }
  });

  it('rejects reduced decoding and target buffers but permits explicit full resolution', async () => {
    const bytes = getFixtureBytes();
    const identity = getIdentity(bytes);
    const targetBuffer = {
      type: 'Uint8Array' as const,
      arrayBuffer: new ArrayBuffer(4),
      length: 4,
      offset: 0,
    };
    for (const options of [{ decodeLevel: 1 }, { targetBuffer }]) {
      await expect(
        loadMeasurementImageFromPart10(
          measurementImageId,
          bytes,
          identity,
          options
        ).promise
      ).rejects.toThrow(/full-resolution/i);
    }
    expect(createImage).not.toHaveBeenCalled();
    expect(cache.getImageLoadObject(measurementImageId)).toBeUndefined();
    mockDecodedImage();
    cacheIds.push(measurementImageId);
    await expect(
      loadMeasurementImageFromPart10(measurementImageId, bytes, identity, {
        decodeLevel: 0,
      }).promise
    ).resolves.toBeDefined();
  });

  it('rejects a native frame extending beyond Pixel Data even when later bytes exist', async () => {
    const bytes = getFixtureBytes();
    const dataSet = dicomParser.parseDicom(bytes);
    const pixel = dataSet.elements.x7fe00010;
    const truncated = Buffer.from(bytes.slice(0, bytes.length - 2));
    truncated.writeUInt32LE(pixel.length - 2, pixel.dataOffset - 4);
    const trailingElement = Buffer.from([
      0x01, 0x80, 0x10, 0x00, 0x4f, 0x42, 0, 0, 4, 0, 0, 0, 1, 2, 3, 4,
    ]);
    const malformed = new Uint8Array(
      Buffer.concat([truncated, trailingElement])
    );

    await expect(
      request('measurement:short-pixels', malformed).promise
    ).rejects.toThrow(/native Pixel Data length/i);
    expect(createImage).not.toHaveBeenCalled();
  });

  it('extracts a non-byte-aligned binary frame with an opaque source ID', async () => {
    const original = getFixtureBytes();
    const dataSet = dicomParser.parseDicom(original);
    const prefix = Buffer.from(
      original.slice(0, dataSet.elements.x7fe00010.dataOffset - 12)
    );
    for (const [tag, value] of [
      ['x00280010', 1],
      ['x00280011', 3],
      ['x00280100', 1],
    ] as const) {
      prefix.writeUInt16LE(value, dataSet.elements[tag].dataOffset);
    }
    const frameCount = Buffer.from([
      0x28, 0, 8, 0, 0x49, 0x53, 2, 0, 0x32, 0x20,
    ]);
    const pixel = Buffer.from([
      0xe0, 0x7f, 0x10, 0, 0x4f, 0x57, 0, 0, 2, 0, 0, 0, 0x2d, 0,
    ]);
    const bytes = new Uint8Array(Buffer.concat([prefix, frameCount, pixel]));
    mockDecodedImage();
    await request(
      'measurement:binary?frame=2',
      bytes,
      2,
      'wadors:opaque-source'
    ).promise;
    expect(createImage).toHaveBeenCalledWith(
      'measurement:binary?frame=2',
      new Uint8Array([1, 0, 1]),
      '1.2.840.10008.1.2.1',
      {}
    );
  });

  it.each([
    [8, 1],
    [1, 3],
  ])(
    'rejects big-endian %i-bit data when a word-aligned read exceeds Pixel Data',
    async (bits, length) => {
      const original = new Uint8Array(
        fs.readFileSync(
          path.resolve(
            __dirname,
            '../../testImages',
            'CTImage.dcm_BigEndianExplicitTransferSyntax_1.2.840.10008.1.2.2.dcm'
          )
        )
      );
      const dataSet = dicomParser.parseDicom(original);
      const pixel = dataSet.elements.x7fe00010;
      const truncated = Buffer.from(
        original.slice(0, pixel.dataOffset + length)
      );
      for (const [tag, value] of [
        ['x00280010', 1],
        ['x00280011', 1],
        ['x00280100', bits],
      ] as const) {
        truncated.writeUInt16BE(value, dataSet.elements[tag].dataOffset);
      }
      truncated.write('OW', pixel.dataOffset - 8, 2, 'ascii');
      truncated.writeUInt32BE(length, pixel.dataOffset - 4);
      const trailing = Buffer.from([
        0x80, 0x01, 0, 0x10, 0x4f, 0x42, 0, 0, 0, 0, 0, 4, 1, 2, 3, 4,
      ]);
      const bytes = new Uint8Array(Buffer.concat([truncated, trailing]));

      await expect(
        request(`measurement:big-endian-${bits}`, bytes).promise
      ).rejects.toThrow(/native Pixel Data length/i);
      expect(createImage).not.toHaveBeenCalled();
    }
  );

  it('accounts only for detached frame pixels and releases them on eviction', async () => {
    const bytes = getFixtureBytes();
    const before = cache.getCacheSize();
    mockDecodedImage();
    const image = await request(measurementImageId, bytes).promise;
    expect(image.sizeInBytes).toBe(4);
    expect((image as DICOMLoaderIImage).data).toBeUndefined();
    expect(cache.getCacheSize()).toBe(before + image.sizeInBytes);
    cache.removeImageLoadObject(measurementImageId);
    expect(cache.getCacheSize()).toBe(before);
  });

  it('admits a frame when only its decoded pixels fit in the cache', async () => {
    const maxSize = cache.getMaxCacheSize();
    const bytes = getFixtureBytes();
    mockDecodedImage();
    cache.setMaxCacheSize(4);
    try {
      const image = await request(measurementImageId, bytes).promise;
      expect(image.sizeInBytes).toBe(4);
      expect(cache.getImage(measurementImageId)).toBe(image);
    } finally {
      cache.setMaxCacheSize(maxSize);
    }
  });

  it('rejects admission when the decoded frame itself exceeds the cache limit', async () => {
    const maxSize = cache.getMaxCacheSize();
    const bytes = getFixtureBytes();
    mockDecodedImage();
    cache.setMaxCacheSize(3);
    try {
      await expect(request(measurementImageId, bytes).promise).rejects.toThrow(
        /cache admission failed/i
      );
      expect(cache.getImage(measurementImageId)).toBeUndefined();
    } finally {
      cache.setMaxCacheSize(maxSize);
    }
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
    await expect(
      loadMeasurementImageFromPart10(
        'measurement:dedupe',
        bytes,
        getIdentity(bytes),
        { preScale: { enabled: false } }
      ).promise
    ).rejects.toThrow(/different data/i);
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
    expect(
      metaData.get('imagePixelModule', measurementImageId)
    ).toBeUndefined();
  });

  it('surfaces cache registration rejection without hiding it', async () => {
    mockDecodedImage();
    jest
      .spyOn(cache, 'putImageLoadObject')
      .mockRejectedValue(new Error('registration failed'));
    await expect(request().promise).rejects.toThrow('registration failed');
    expect(
      metaData.get('imagePixelModule', measurementImageId)
    ).toBeUndefined();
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
      await expect(request().promise).rejects.toThrow(
        /cache admission failed/i
      );
      expect(cache.getImage(measurementImageId)).toBeUndefined();
      expect(
        metaData.get('imagePixelModule', measurementImageId)
      ).toBeUndefined();
      expect(cache.getImage(residentId)).toBe(resident);
      expect(metaData.get('imagePixelModule', residentId)).toBeDefined();
    } finally {
      cache.setMaxCacheSize(maxSize);
    }
  });

  it('does not reinsert an in-flight image removed from the cache', async () => {
    let finishDecode: (image: unknown) => void;
    (createImage as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishDecode = resolve;
        })
    );
    const loadObject = request();
    expect(loadObject.cancelFn).toBeUndefined();
    cache.removeImageLoadObject(measurementImageId);
    expect(
      metaData.get('imagePixelModule', measurementImageId)
    ).toBeUndefined();
    finishDecode!({ sizeInBytes: 4, getPixelData: () => new Uint8Array(4) });
    await expect(loadObject.promise).rejects.toThrow(/cache admission failed/i);
    expect(cache.getImage(measurementImageId)).toBeUndefined();
  });

  it.each(['resolve', 'reject'] as const)(
    'allows immediate retry and ignores stale %s while the new load is pending',
    async (outcome) => {
      const deferred: Array<{
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
      }> = [];
      (createImage as jest.Mock).mockImplementation(
        () =>
          new Promise((resolve, reject) => deferred.push({ resolve, reject }))
      );

      const bytes = getFixtureBytes();
      const first = request(measurementImageId, bytes);
      const firstFailure = expect(first.promise).rejects.toThrow(
        outcome === 'resolve' ? /cache admission failed/i : /stale decode/i
      );
      const oldMetadata = metaData.get('imagePixelModule', measurementImageId);
      cache.removeImageLoadObject(measurementImageId);

      const newBytes = Uint8Array.from(bytes);
      newBytes[5] ^= 1;
      const second = request(measurementImageId, newBytes);
      const newMetadata = metaData.get('imagePixelModule', measurementImageId);
      expect(second).not.toBe(first);
      expect(newMetadata).toBeDefined();
      expect(newMetadata).not.toBe(oldMetadata);
      expect(deferred).toHaveLength(2);

      if (outcome === 'resolve') {
        deferred[0].resolve({
          sizeInBytes: 4,
          getPixelData: () => new Uint8Array(4),
        });
      } else {
        deferred[0].reject(new Error('stale decode'));
      }
      await firstFailure;
      expect(metaData.get('imagePixelModule', measurementImageId)).toBe(
        newMetadata
      );
      expect(request(measurementImageId, newBytes)).toBe(second);
      deferred[1].resolve({
        sizeInBytes: 4,
        getPixelData: () => new Uint8Array(4),
      });
      const image = await second.promise;
      expect(cache.getImage(measurementImageId)).toBe(image);
      expect(metaData.get('imagePixelModule', measurementImageId)).toBe(
        newMetadata
      );
    }
  );

  it('keeps the successful retry and its metadata when the old decode finishes later', async () => {
    const finish: Array<(image: unknown) => void> = [];
    (createImage as jest.Mock).mockImplementation(
      () => new Promise((resolve) => finish.push(resolve))
    );
    const bytes = getFixtureBytes();
    const first = request(measurementImageId, bytes);
    const staleFailure = expect(first.promise).rejects.toThrow(
      /cache admission failed/i
    );
    cache.removeImageLoadObject(measurementImageId);
    const second = request(measurementImageId, bytes);
    const secondMetadata = metaData.get('imagePixelModule', measurementImageId);
    finish[1]({ sizeInBytes: 4, getPixelData: () => new Uint8Array(4) });
    const image = await second.promise;
    finish[0]({ sizeInBytes: 4, getPixelData: () => new Uint8Array(4) });
    await staleFailure;
    first.decache?.();
    expect(cache.getImage(measurementImageId)).toBe(image);
    expect(metaData.get('imagePixelModule', measurementImageId)).toBe(
      secondMetadata
    );
  });
});

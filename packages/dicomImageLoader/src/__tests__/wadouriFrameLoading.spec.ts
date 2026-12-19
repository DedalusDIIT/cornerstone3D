import fs from 'fs';
import path from 'path';
import * as dicomParser from 'dicom-parser';
import { metaData } from '@cornerstonejs/core';
import { Enums, registerDefaultProviders } from '@cornerstonejs/metadata';
import {
  clearCacheData,
  setCacheData,
} from '../../../metadata/src/utilities/metadataProvider/cacheData';
import createImage from '../imageLoader/createImage';
import { xhrRequest } from '../imageLoader/internal';
import parseImageId from '../imageLoader/wadouri/parseImageId';
import {
  loadImageFromNaturalizedMetadata,
  loadImageFromPromise,
} from '../imageLoader/wadouri/loadImage';

jest.mock('../imageLoader/createImage', () => jest.fn());
jest.mock('../imageLoader/internal', () => ({
  ...jest.requireActual('../imageLoader/internal'),
  xhrRequest: jest.fn(),
}));

const base = 'dicomweb:https://example.test/studies/1/series/2/instances/3';
const imageId = `${base}/frames/2?accept=application%2Fdicom`;
const naturalized = Enums.MetadataModules.NATURALIZED;

function fixture() {
  return Uint8Array.from(
    fs.readFileSync(
      path.resolve(
        __dirname,
        '../../testImages/CTImage.dcm_LittleEndianExplicitTransferSyntax_1.2.840.10008.1.2.1.dcm'
      )
    )
  );
}

beforeEach(() => {
  metaData.removeAllProviders();
  clearCacheData();
  registerDefaultProviders();
  (createImage as jest.Mock).mockResolvedValue({ sizeInBytes: 4 });
});

afterEach(() => {
  clearCacheData();
  jest.resetAllMocks();
});

it('retains the frame-resource URL and exposes its selector separately from legacy indexing', () => {
  expect(parseImageId(imageId)).toMatchObject({
    scheme: 'dicomweb',
    url: 'https://example.test/studies/1/series/2/instances/3/frames/2?accept=application%2Fdicom',
    frame: undefined,
    pixelDataFrame: undefined,
    frameResourcePixelDataFrame: 1,
  });
  expect(
    parseImageId('wadouri:https://example.test/instance?frame=2')
  ).toMatchObject({
    url: 'https://example.test/instance',
    frame: 2,
    pixelDataFrame: 1,
  });
});

it('extracts frame two from a prefetched naturalized whole instance without fetching', async () => {
  setCacheData(naturalized, `${base}?accept=application%2Fdicom`, {
    NumberOfFrames: 2,
    TransferSyntaxUID: '1.2.840.10008.1.2.1',
    PixelData: [new Uint8Array([11, 12]), new Uint8Array([21, 22])],
  });
  await loadImageFromNaturalizedMetadata(imageId).promise;
  expect(xhrRequest).not.toHaveBeenCalled();
  expect(createImage).toHaveBeenCalledWith(
    imageId,
    new Uint8Array([21, 22]),
    '1.2.840.10008.1.2.1',
    {}
  );
});

it('fetches the unchanged frame resource and decodes its single-frame Part 10 at index zero', async () => {
  const bytes = fixture();
  (xhrRequest as jest.Mock).mockResolvedValue(bytes.buffer);

  await loadImageFromNaturalizedMetadata(imageId).promise;

  expect(xhrRequest).toHaveBeenCalledWith(
    imageId.slice('dicomweb:'.length),
    imageId
  );
  expect(createImage).toHaveBeenCalledWith(
    imageId,
    expect.any(Uint8Array),
    '1.2.840.10008.1.2.1',
    {}
  );
  expect((createImage as jest.Mock).mock.calls[0][1].length).toBeGreaterThan(0);
});

it('rejects legacy dataset processing and callback errors instead of leaving loads pending', async () => {
  const processingError = new Error('bad pixel element');
  const broken = {
    get elements() {
      throw processingError;
    },
  } as unknown as dicomParser.DataSet;
  await expect(
    loadImageFromPromise(Promise.resolve(broken), base, 0, base, {}).promise
  ).rejects.toEqual({ error: processingError, dataSet: broken });

  const dataSet = dicomParser.parseDicom(fixture());
  const callbackError = new Error('callback failed');
  await expect(
    loadImageFromPromise(
      Promise.resolve(dataSet),
      base,
      0,
      base,
      {},
      {
        imageDoneCallback: () => {
          throw callbackError;
        },
      }
    ).promise
  ).rejects.toEqual({ error: callbackError, dataSet });
});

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

it('retrieves the base Part 10 instance and preserves the frame selector for both loaders', () => {
  expect(parseImageId(imageId)).toMatchObject({
    scheme: 'dicomweb',
    url: 'https://example.test/studies/1/series/2/instances/3?accept=application%2Fdicom',
    frame: 2,
    pixelDataFrame: 1,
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

it.each(['?redirect=/frames/2', '#/frames/2', '?note=frame%3D2'])(
  'does not treat a query value or fragment as a frame selector: %s',
  (suffix) => {
    expect(parseImageId(`${base}${suffix}`)).toMatchObject({
      url: `${base.slice('dicomweb:'.length)}${suffix}`,
      frame: undefined,
      pixelDataFrame: undefined,
    });
    expect(
      parseImageId(`${base}${suffix}`).frameResourcePixelDataFrame
    ).toBeUndefined();
  }
);

it('preserves unrelated query values while decoding escaped frame query selectors', () => {
  expect(
    parseImageId(`${base}?accept=application%2Fdicom&Fr%61me=%32&extra=a%2Fb`)
  ).toMatchObject({
    url: `${base.slice('dicomweb:'.length)}?accept=application%2Fdicom&extra=a%2Fb`,
    frame: 2,
    pixelDataFrame: 1,
  });
  expect(() => parseImageId(`${base}/frames/2?frame=3`)).toThrow(
    'Conflicting imageId frame selectors'
  );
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

it('uses matching naturalized base metadata for encoded query frame selectors', async () => {
  setCacheData(naturalized, `${base}?accept=application%2Fdicom`, {
    NumberOfFrames: 2,
    TransferSyntaxUID: '1.2.840.10008.1.2.1',
    PixelData: [new Uint8Array([11, 12]), new Uint8Array([21, 22])],
  });
  const selected = `${base}?accept=application%2Fdicom&Fr%61me=%32`;
  await loadImageFromNaturalizedMetadata(selected).promise;
  expect(xhrRequest).not.toHaveBeenCalled();
  expect(createImage).toHaveBeenCalledWith(
    selected,
    new Uint8Array([21, 22]),
    '1.2.840.10008.1.2.1',
    {}
  );
});

it('fetches the base instance URL, not RetrieveFrames, for Part 10 decoding', async () => {
  const bytes = fixture();
  const firstFrameId = imageId.replace('/frames/2', '/frames/1');
  (xhrRequest as jest.Mock).mockResolvedValue(bytes.buffer);

  await loadImageFromNaturalizedMetadata(firstFrameId).promise;

  expect(xhrRequest).toHaveBeenCalledWith(
    `${base.slice('dicomweb:'.length)}?accept=application%2Fdicom`,
    firstFrameId
  );
  expect(createImage).toHaveBeenCalledWith(
    firstFrameId,
    expect.any(Uint8Array),
    '1.2.840.10008.1.2.1',
    {}
  );
  expect((createImage as jest.Mock).mock.calls[0][1].length).toBeGreaterThan(0);
});

it('rejects a selector outside a cached full instance instead of reusing frame one', async () => {
  setCacheData(naturalized, `${base}?accept=application%2Fdicom`, {
    NumberOfFrames: 1,
    TransferSyntaxUID: '1.2.840.10008.1.2.1',
    PixelData: [new Uint8Array([11, 12])],
  });

  await expect(
    loadImageFromNaturalizedMetadata(imageId).promise
  ).rejects.toThrow(/outside the Part 10 instance/);
  expect(xhrRequest).not.toHaveBeenCalled();
  expect(createImage).not.toHaveBeenCalled();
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

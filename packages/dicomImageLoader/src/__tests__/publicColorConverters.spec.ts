import * as root from '../index';
import * as imageLoader from '../imageLoader/index';

describe.each([
  ['root', root],
  ['imageLoader', imageLoader],
])('%s public color converters', (_name, entry) => {
  const converters = [
    ['convertRGBColorByPixel', [10, 20, 30], [10, 20, 30, 255]],
    ['convertRGBColorByPlane', [10, 20, 30], [10, 20, 30, 255]],
    ['convertYBRFullByPixel', [100, 128, 128], [100, 100, 100, 255]],
    ['convertYBRFullByPlane', [100, 128, 128], [100, 100, 100, 255]],
  ] as const;

  it.each(converters)(
    '%s returns a promise on success and failure',
    async (name, input, expected) => {
      const convert = entry[name];
      expect(entry.default[name]).toBe(convert);
      const output = new Uint8ClampedArray(4);
      const result = convert(new Uint8Array(input), output, true);

      expect(typeof result.then).toBe('function');
      await result.then((value) => expect(value).toBeUndefined());
      expect(Array.from(output)).toEqual(expected);

      const failure = convert(new Uint8Array([1, 2]), output, true);
      expect(typeof failure.catch).toBe('function');
      await failure.catch((error) =>
        expect(error.message).toMatch(/length 2 must be divisible by 3/)
      );
      await expect(failure).rejects.toThrow();
    }
  );

  it('returns a promise for the color-space dispatcher', async () => {
    const convert = entry.convertColorSpace;
    expect(entry.default.convertColorSpace).toBe(convert);
    const output = new Uint8ClampedArray(4);
    const result = convert(
      {
        photometricInterpretation: 'RGB',
        planarConfiguration: 0,
        pixelData: new Uint8Array([10, 20, 30]),
      },
      output,
      true
    );

    expect(typeof result.then).toBe('function');
    await result.then((value) => expect(value).toBeUndefined());
    expect(Array.from(output)).toEqual([10, 20, 30, 255]);
  });

  it.each([
    ['RGB', 0],
    ['RGB', 1],
    ['YBR_FULL', 0],
    ['YBR_FULL', 1],
    ['YBR_FULL_422', 0],
    ['YBR_RCT', 0],
    ['PALETTE COLOR', 0],
    ['unsupported', 0],
  ])('rejects dispatcher errors for %s planar %i', async (pmi, planar) => {
    const failure = entry.convertColorSpace(
      {
        photometricInterpretation: pmi,
        planarConfiguration: planar,
        pixelData: new Uint8Array([1, 2, 3, 4, 5]),
        rows: 1,
        columns: 1,
      },
      new Uint8ClampedArray(4),
      true
    );

    expect(typeof failure.catch).toBe('function');
    await failure.catch((error) => expect(error).toBeInstanceOf(Error));
    await expect(failure).rejects.toThrow();
  });
});

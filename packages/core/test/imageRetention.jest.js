import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';

import { Cache } from '../src/cache/cache';
import eventTarget from '../src/eventTarget';
import Events from '../src/enums/Events';

describe('image retention', () => {
  let cache;
  let clock;
  const image = (imageId, sizeInBytes = 4) => ({ imageId, sizeInBytes });

  beforeEach(() => {
    cache = new Cache();
    cache.setMaxCacheSize(8);
    clock = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => ++clock);
  });

  afterEach(() => {
    cache.purgeCache();
    jest.restoreAllMocks();
  });

  it('admits a shrinking retained reload after the cache limit is lowered', async () => {
    cache.putImageSync('hq', image('hq', 8));
    cache.pinImage('hq', 'measurement');
    cache.setPartialImage('hq', undefined, true);
    cache.setMaxCacheSize(4);
    const replacement = image('hq', 4);
    await cache.putImageLoadObject('hq', {
      promise: Promise.resolve(replacement),
    });

    expect(cache.getImage('hq')).toBe(replacement);
    expect(cache.getCacheSize()).toBe(4);
    expect(cache.isImagePinned('hq')).toBe(true);
  });

  it('counts released replacement bytes without evicting another retained image', async () => {
    cache.putImageSync('hq', image('hq', 6));
    cache.putImageSync('other', image('other', 2));
    cache.pinImage('hq', 'measurement');
    cache.pinImage('other', 'viewport');
    cache.setPartialImage('hq', undefined, true);
    cache.setMaxCacheSize(6);
    const replacement = image('hq', 4);
    await cache.putImageLoadObject('hq', {
      promise: Promise.resolve(replacement),
    });

    expect(cache.getImage('hq')).toBe(replacement);
    expect(cache.getImage('other')).toBeDefined();
    expect(cache.getCacheSize()).toBe(6);
  });

  it('retains an image until all distinct owners release it', () => {
    cache.putImageSync('hq', image('hq'));
    cache.pinImage('hq', 'viewport');
    cache.pinImage('hq', 'viewport');
    cache.pinImage('hq', 'measurement');
    cache.unpinImage('hq', 'viewport');

    expect(cache.isImagePinned('hq')).toBe(true);
    expect(() => cache.removeImageLoadObject('hq')).toThrow();
    cache.putImageSync('jpeg', image('jpeg'));
    cache.putImageSync('other', image('other'));

    expect(cache.getImage('hq')).toBeDefined();
    expect(cache.getImage('jpeg')).toBeUndefined();
    expect(cache.getCacheSize()).toBe(8);

    cache.unpinImage('hq', 'measurement');
    cache.unpinImage('hq', 'measurement');
    expect(cache.isImagePinned('hq')).toBe(false);
    cache.removeImageLoadObject('hq');
    expect(cache.getCacheSize()).toBe(4);
  });

  it('retains a pending image when it is admitted under cache pressure', async () => {
    let resolve;
    const loading = new Promise((done) => {
      resolve = done;
    });
    cache.pinImage('hq', 'measurement');
    const admitted = cache.putImageLoadObject('hq', { promise: loading });
    cache.putImageSync('jpeg', image('jpeg', 8));

    resolve(image('hq', 4));
    await admitted;

    expect(cache.isLoaded('hq')).toBe(true);
    expect(cache.isImagePinned('hq')).toBe(true);
    expect(cache.getImage('jpeg')).toBeUndefined();
    expect(cache.getCacheSize()).toBe(4);
    cache.putImageSync('other', image('other', 8 - 4));
    expect(() =>
      cache.putImageSync('too-large', image('too-large', 5))
    ).toThrow(Events.CACHE_SIZE_EXCEEDED);
    expect(cache.getImage('hq')).toBeDefined();
  });

  it('notifies source consumers only on first-pin and last-unpin transitions', () => {
    const listener = jest.fn();
    eventTarget.addEventListener(
      Events.IMAGE_CACHE_IMAGE_PIN_CHANGED,
      listener
    );
    try {
      cache.pinImage('hq', 'first');
      cache.pinImage('hq', 'first');
      cache.pinImage('hq', 'second');
      cache.unpinImage('hq', 'first');
      cache.unpinImage('hq', 'missing');
      expect(listener.mock.calls.map(([event]) => event.detail)).toEqual([
        { imageId: 'hq', pinned: true },
      ]);
      cache.unpinImage('hq', 'second');
      cache.unpinImage('hq', 'second');
      expect(listener.mock.calls.map(([event]) => event.detail)).toEqual([
        { imageId: 'hq', pinned: true },
        { imageId: 'hq', pinned: false },
      ]);
    } finally {
      eventTarget.removeEventListener(
        Events.IMAGE_CACHE_IMAGE_PIN_CHANGED,
        listener
      );
    }
  });

  it.each(
    ['purge', 'remove', 'failed reload'].flatMap((operation) => [
      [operation, true],
      [operation, false],
    ])
  )(
    'keeps pixel cleanup through %s with initial pin %s',
    async (operation, initiallyPinned) => {
      const cleanup = jest.fn();
      const retained = image('hq');
      if (initiallyPinned) {
        cache.pinImage('hq', 'measurement');
      }
      await cache.putImageLoadObject('hq', {
        promise: Promise.resolve(retained),
        decache: cleanup,
      });
      cache.setPartialImage('hq', undefined, true);
      expect(cleanup).not.toHaveBeenCalled();
      expect(cache.getCacheSize()).toBe(retained.sizeInBytes);
      if (!initiallyPinned) {
        cache.pinImage('hq', 'measurement');
      }

      if (operation === 'failed reload') {
        const failedCleanup = jest.fn();
        await cache.putImageLoadObject('hq', {
          promise: Promise.reject(new Error('reload failed')),
          decache: failedCleanup,
        });
        expect(failedCleanup).toHaveBeenCalledTimes(1);
        expect(cache.getImage('hq')).toBe(retained);
        expect(cleanup).not.toHaveBeenCalled();
      }
      if (operation === 'purge') {
        cache.purgeCache();
      } else {
        cache.removeImageLoadObject('hq', { force: true });
      }
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(cache.getCacheSize()).toBe(0);
    }
  );

  it('cleans old pixels on successful replacement and new pixels on removal', async () => {
    const oldCleanup = jest.fn();
    const newCleanup = jest.fn();
    cache.pinImage('hq', 'measurement');
    await cache.putImageLoadObject('hq', {
      promise: Promise.resolve(image('hq')),
      decache: oldCleanup,
    });
    cache.setPartialImage('hq', undefined, true);
    await cache.putImageLoadObject('hq', {
      promise: Promise.resolve(image('hq', 6)),
      decache: newCleanup,
    });
    expect(oldCleanup).toHaveBeenCalledTimes(1);
    expect(newCleanup).not.toHaveBeenCalled();
    cache.removeImageLoadObject('hq', { force: true });
    expect(oldCleanup).toHaveBeenCalledTimes(1);
    expect(newCleanup).toHaveBeenCalledTimes(1);
    expect(cache.getCacheSize()).toBe(0);
  });

  it('keeps cleanup ownership when a reload returns the same retained pixels', async () => {
    const cleanup = jest.fn();
    const retained = image('hq');
    cache.pinImage('hq', 'measurement');
    await cache.putImageLoadObject('hq', {
      promise: Promise.resolve(retained),
      decache: cleanup,
    });
    cache.setPartialImage('hq', undefined, true);
    await cache.putImageLoadObject('hq', {
      promise: Promise.resolve(retained),
    });
    expect(cleanup).not.toHaveBeenCalled();
    cache.removeImageLoadObject('hq', { force: true });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cache.getCacheSize()).toBe(0);
  });

  it('releases old cleanup ownership on an explicit unpinned partial replacement', async () => {
    const cleanup = jest.fn();
    cache.pinImage('hq', 'measurement');
    await cache.putImageLoadObject('hq', {
      promise: Promise.resolve(image('hq')),
      decache: cleanup,
    });
    cache.unpinImage('hq', 'measurement');
    const partial = image('hq', 2);
    cache.setPartialImage('hq', partial);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cache.getImage('hq')).toBe(partial);
    expect(cache.getCacheSize()).toBe(0);
    cache.removeImageLoadObject('hq');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('reports capacity exhaustion when all reclaimable bytes are pinned', async () => {
    cache.putImageSync('hq', image('hq', 8));
    cache.pinImage('hq', 'measurement');
    const onExceeded = jest.fn();
    eventTarget.addEventListener(Events.CACHE_SIZE_EXCEEDED, onExceeded);
    const incoming = image('incoming', 1);
    const load = { promise: Promise.resolve(incoming) };

    try {
      const admission = cache.putImageLoadObject('incoming', load);
      await expect(load.promise).resolves.toBe(incoming);
      await admission;

      expect(onExceeded).toHaveBeenCalledTimes(1);
      expect(cache.getImage('incoming')).toBeUndefined();
      expect(cache.getImage('hq')).toBeDefined();
      expect(cache.getCacheSize()).toBe(8);
      expect(cache.isCacheable(1)).toBe(false);
    } finally {
      eventTarget.removeEventListener(Events.CACHE_SIZE_EXCEEDED, onExceeded);
    }
  });

  it('clears pins on load failure, failed admission, forced removal and purge', async () => {
    cache.pinImage('rejected', 'measurement');
    const failure = Promise.reject(new Error('load failed'));
    await cache.putImageLoadObject('rejected', { promise: failure });
    expect(cache.isImagePinned('rejected')).toBe(false);

    cache.pinImage('oversized', 'measurement');
    await cache.putImageLoadObject('oversized', {
      promise: Promise.resolve(image('oversized', 9)),
    });
    expect(cache.isImagePinned('oversized')).toBe(false);
    expect(cache.getImage('oversized')).toBeUndefined();

    cache.putImageSync('forced', image('forced'));
    cache.pinImage('forced', 'measurement');
    cache.removeImageLoadObject('forced', { force: true });
    expect(cache.isImagePinned('forced')).toBe(false);
    expect(cache.getCacheSize()).toBe(0);

    cache.pinImage('not-started', 'viewport');
    cache.purgeCache();
    expect(cache.isImagePinned('not-started')).toBe(false);
  });

  it('keeps volume and measurement ownership independent', () => {
    cache.putImageSync('hq', image('hq', 8));
    cache.putVolumeSync('volume', { imageIds: ['hq'] });
    cache.pinImage('hq', 'measurement');
    cache.unpinImage('hq', 'measurement');
    expect(cache.isCacheable(1)).toBe(false);
    expect(() => cache.removeImageLoadObject('hq')).toThrow();

    cache.pinImage('hq', 'measurement');
    cache.removeVolumeLoadObject('volume');
    expect(cache.isCacheable(1)).toBe(false);
    expect(() => cache.removeImageLoadObject('hq')).toThrow();

    cache.unpinImage('hq', 'measurement');
    expect(cache.isCacheable(1)).toBe(true);
    cache.removeImageLoadObject('hq');
    expect(cache.getCacheSize()).toBe(0);
  });

  it('does not let an old load replace a newer image or its owners', async () => {
    let resolve;
    const oldLoad = new Promise((done) => {
      resolve = done;
    });
    cache.pinImage('hq', 'old-owner');
    const admission = cache.putImageLoadObject('hq', { promise: oldLoad });
    cache.removeImageLoadObject('hq', { force: true });
    cache.pinImage('hq', 'new-owner');
    const replacement = image('hq', 3);
    cache.putImageSync('hq', replacement);

    resolve(image('hq', 5));
    await admission;

    expect(cache.getImage('hq')).toBe(replacement);
    expect(cache.getCacheSize()).toBe(3);
    expect(cache.isImagePinned('hq')).toBe(true);
    cache.unpinImage('hq', 'old-owner');
    expect(cache.isImagePinned('hq')).toBe(true);
    cache.unpinImage('hq', 'new-owner');
    expect(cache.isImagePinned('hq')).toBe(false);
  });

  it('clears and cancels pending loads on purge without admitting late results', async () => {
    let resolve;
    const loading = new Promise((done) => {
      resolve = done;
    });
    const cancelFn = jest.fn();
    cache.pinImage('hq', 'viewport');
    const admission = cache.putImageLoadObject('hq', {
      promise: loading,
      cancelFn,
    });
    cache.purgeCache();
    expect(cancelFn).toHaveBeenCalledTimes(1);
    expect(cache.isImagePinned('hq')).toBe(false);
    resolve(image('hq'));
    await admission;

    expect(cache.getImage('hq')).toBeUndefined();
    expect(cache.getCacheSize()).toBe(0);
  });

  it('does not remove a newer pending load when an old load fails', async () => {
    let rejectOld;
    const oldLoad = new Promise((_, reject) => {
      rejectOld = reject;
    });
    cache.pinImage('hq', 'old-owner');
    const oldAdmission = cache.putImageLoadObject('hq', { promise: oldLoad });
    cache.removeImageLoadObject('hq', { force: true });

    let resolveNew;
    const newLoad = new Promise((resolve) => {
      resolveNew = resolve;
    });
    cache.pinImage('hq', 'new-owner');
    const newAdmission = cache.putImageLoadObject('hq', { promise: newLoad });
    rejectOld(new Error('old load failed'));
    await oldAdmission;
    expect(cache.isImagePinned('hq')).toBe(true);

    const replacement = image('hq', 3);
    resolveNew(replacement);
    await newAdmission;
    expect(cache.getImage('hq')).toBe(replacement);
    expect(cache.getCacheSize()).toBe(3);
  });

  it('reports exhaustion if an eviction listener pins the remaining image', () => {
    cache.putImageSync('first', image('first'));
    cache.putImageSync('second', image('second'));
    const onRemoved = (event) => {
      if (event.detail.imageId === 'first') {
        cache.pinImage('second', 'measurement');
      }
    };
    eventTarget.addEventListener(Events.IMAGE_CACHE_IMAGE_REMOVED, onRemoved);
    try {
      expect(() =>
        cache.putImageSync('incoming', image('incoming', 8))
      ).toThrow(Events.CACHE_SIZE_EXCEEDED);
      expect(cache.getImage('incoming')).toBeUndefined();
      expect(cache.getImage('second')).toBeDefined();
      expect(cache.getCacheSize()).toBe(4);
    } finally {
      eventTarget.removeEventListener(
        Events.IMAGE_CACHE_IMAGE_REMOVED,
        onRemoved
      );
    }
  });

  it('does not admit geometry when an eviction listener pins the remaining image', () => {
    cache.putImageSync('first', image('first'));
    cache.putImageSync('second', image('second'));
    const onRemoved = (event) => {
      if (event.detail.imageId === 'first') {
        cache.pinImage('second', 'measurement');
      }
    };
    eventTarget.addEventListener(Events.IMAGE_CACHE_IMAGE_REMOVED, onRemoved);
    try {
      expect(() =>
        cache.putGeometrySync('geometry', { sizeInBytes: 8 })
      ).toThrow(Events.CACHE_SIZE_EXCEEDED);
      expect(cache.getGeometry('geometry')).toBeUndefined();
      expect(cache.getImage('second')).toBeDefined();
      expect(cache.getCacheSize()).toBe(4);
    } finally {
      eventTarget.removeEventListener(
        Events.IMAGE_CACHE_IMAGE_REMOVED,
        onRemoved
      );
    }
  });

  it('preserves accounting and retained pixels while a progressive image is reloaded', async () => {
    const first = image('hq', 4);
    cache.pinImage('hq', 'measurement');
    cache.putImageSync('hq', first);
    cache.putVolumeSync('volume', { imageIds: ['hq'] });
    cache.setPartialImage('hq', undefined, true);

    expect(cache.getImage('hq')).toBe(first);
    expect(cache.getCacheSize()).toBe(4);

    const final = image('hq', 6);
    await cache.putImageLoadObject('hq', { promise: Promise.resolve(final) });

    expect(cache.getImage('hq')).toBe(final);
    expect(cache.getCacheSize()).toBe(6);
    expect(cache.isImagePinned('hq')).toBe(true);
    cache.unpinImage('hq', 'measurement');
    expect(() => cache.removeImageLoadObject('hq')).toThrow('shared cache key');
  });

  it('keeps the previous retained image if its progressive reload fails', async () => {
    const first = image('hq', 4);
    cache.pinImage('hq', 'measurement');
    cache.putImageSync('hq', first);
    cache.setPartialImage('hq', undefined, true);

    await cache.putImageLoadObject('hq', {
      promise: Promise.reject(new Error('reload failed')),
    });
    expect(cache.getImage('hq')).toBe(first);
    expect(cache.isImagePinned('hq')).toBe(true);
    expect(cache.getCacheSize()).toBe(4);

    cache.unpinImage('hq', 'measurement');
    cache.setPartialImage('hq', image('hq', 2));
    expect(cache.getCacheSize()).toBe(0);
    cache.removeImageLoadObject('hq');
    expect(cache.getCacheSize()).toBe(0);
  });

  it('evicts another image rather than the image being progressively reloaded', async () => {
    const first = image('hq', 4);
    cache.pinImage('hq', 'measurement');
    cache.putImageSync('hq', first);
    cache.setPartialImage('hq', undefined, true);
    let resolve;
    const admission = cache.putImageLoadObject('hq', {
      promise: new Promise((done) => {
        resolve = done;
      }),
    });
    cache.unpinImage('hq', 'measurement');
    cache.putImageSync('other', image('other', 4));

    const final = image('hq', 8);
    resolve(final);
    await admission;

    expect(cache.getImage('hq')).toBe(final);
    expect(cache.getImage('other')).toBeUndefined();
    expect(cache.getCacheSize()).toBe(8);
  });

  it('keeps the old image when a progressive reload cannot fit without evicting it', async () => {
    const first = image('hq', 4);
    cache.pinImage('hq', 'measurement');
    cache.putImageSync('hq', first);
    cache.setPartialImage('hq', undefined, true);
    cache.putImageSync('other', image('other', 4));
    cache.pinImage('other', 'other-owner');
    cache.unpinImage('hq', 'measurement');

    await cache.putImageLoadObject('hq', {
      promise: Promise.resolve(image('hq', 8)),
    });

    expect(cache.getImage('hq')).toBe(first);
    expect(cache.getImage('other')).toBeDefined();
    expect(cache.getCacheSize()).toBe(8);
  });

  it('does not replace retained pixels with an explicit partial image', () => {
    const retained = image('hq', 4);
    cache.pinImage('hq', 'measurement');
    cache.putImageSync('hq', retained);
    const generation = cache.getImageGeneration();
    expect(() => cache.setPartialImage('hq', image('hq', 2))).toThrow(
      'Cannot replace a retained image'
    );
    expect(cache.getImage('hq')).toBe(retained);
    expect(cache.getCacheSize()).toBe(4);
    expect(cache.getImageGeneration()).toBe(generation);
  });
});

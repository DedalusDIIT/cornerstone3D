export interface CornerstoneImageUrl {
  scheme: string;
  url: string;
  frame: number;
  pixelDataFrame: number;
  /** 0-based selector in the original DICOMweb frame-resource URL. */
  frameResourcePixelDataFrame?: number;
}

// build a url by parsing out the url scheme and frame index from the imageId
function parseImageId(imageId: string): CornerstoneImageUrl {
  if (!imageId) {
    return {
      scheme: '',
      url: '',
      frame: 0,
      pixelDataFrame: 0,
    };
  }

  const firstColonIndex = imageId.indexOf(':');
  const scheme = imageId.substring(0, firstColonIndex);
  const originalUrl = imageId.substring(firstColonIndex + 1);
  const fragmentStart = originalUrl.indexOf('#');
  const fragment = fragmentStart < 0 ? '' : originalUrl.slice(fragmentStart);
  const withoutFragment =
    fragmentStart < 0 ? originalUrl : originalUrl.slice(0, fragmentStart);
  const queryStart = withoutFragment.indexOf('?');
  const path =
    queryStart < 0 ? withoutFragment : withoutFragment.slice(0, queryStart);
  const resourceMatch = path.match(/\/frames\/(\d+)$/i);
  const frameValues = resourceMatch ? [resourceMatch[1]] : [];
  const retainedParameters: string[] = [];
  if (queryStart >= 0) {
    for (const parameter of withoutFragment.slice(queryStart + 1).split('&')) {
      const [entry] = new URLSearchParams(parameter);
      if (
        entry &&
        ['frame', 'simpleframelist', 'framenumber'].includes(
          entry[0].toLowerCase()
        )
      ) {
        frameValues.push(entry[1]);
      } else {
        retainedParameters.push(parameter);
      }
    }
  }
  const frames = frameValues.map((value) => {
    const frameNumber = Number(value);
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(frameNumber)) {
      throw new Error('Invalid imageId frame selector');
    }
    return frameNumber;
  });
  const frame = frames[0];
  if (frames.some((value) => value !== frame)) {
    throw new Error('Conflicting imageId frame selectors');
  }
  const basePath = resourceMatch ? path.slice(0, resourceMatch.index) : path;
  const query = retainedParameters.length
    ? `?${retainedParameters.join('&')}`
    : '';
  const url = `${basePath}${query}${fragment}`;
  const pixelDataFrame = frame !== undefined ? frame - 1 : undefined;

  return {
    scheme,
    url,
    frame,
    pixelDataFrame,
    ...(scheme === 'dicomweb' && resourceMatch
      ? { frameResourcePixelDataFrame: Number(resourceMatch[1]) - 1 }
      : {}),
  };
}

export default parseImageId;

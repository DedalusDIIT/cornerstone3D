import {
  convertRGBColorByPixel as convertRGBColorByPixelSync,
  convertRGBColorByPlane as convertRGBColorByPlaneSync,
  convertYBRFullByPixel as convertYBRFullByPixelSync,
  convertYBRFullByPlane as convertYBRFullByPlaneSync,
} from './colorSpaceConverters/index';
import convertColorSpaceSync from './convertColorSpace';

// Keep the public promise-returning API while the loader uses synchronous
// helpers, so conversion errors cannot become unobserved rejections.
export async function convertRGBColorByPixel(
  ...args: Parameters<typeof convertRGBColorByPixelSync>
): Promise<void> {
  convertRGBColorByPixelSync(...args);
}

export async function convertRGBColorByPlane(
  ...args: Parameters<typeof convertRGBColorByPlaneSync>
): Promise<void> {
  convertRGBColorByPlaneSync(...args);
}

export async function convertYBRFullByPixel(
  ...args: Parameters<typeof convertYBRFullByPixelSync>
): Promise<void> {
  convertYBRFullByPixelSync(...args);
}

export async function convertYBRFullByPlane(
  ...args: Parameters<typeof convertYBRFullByPlaneSync>
): Promise<void> {
  convertYBRFullByPlaneSync(...args);
}

export async function convertColorSpace(
  ...args: Parameters<typeof convertColorSpaceSync>
): Promise<void> {
  convertColorSpaceSync(...args);
}

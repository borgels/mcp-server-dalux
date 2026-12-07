import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

/**
 * Photos and drawings made ready to be shown in the conversation as MCP `image` content: decoded, turned upright
 * (EXIF orientation), scaled down so the long edge is at most `maxEdge` pixels and encoded again as JPEG, or kept as
 * PNG when a PNG is already small enough. Re-encoding drops all metadata (EXIF, GPS, camera). Everything happens in
 * memory, one image at a time; nothing is written anywhere.
 *
 * Only JPEG and PNG are read (by their bytes, not their name). Anything else is left for the caller to list.
 */

/** Default long edge: what the AI apps' vision models use without scaling again (Claude: 1568 px). */
export const DEFAULT_MAX_EDGE = 1568;
export const MIN_MAX_EDGE = 256;
export const MAX_MAX_EDGE = 2576;
/**
 * Largest image decoded, in megapixels: a 12 MP phone photo is well inside, and 24 MP decodes within
 * MAX_DECODE_MEMORY_MB. Checked from the file's header before decoding, so a larger image is refused as too large.
 */
export const MAX_DECODE_MEGAPIXELS = 24;
const MAX_DECODE_MEMORY_MB = 512;
/** One shown image is at most this many bytes after encoding; the quality is lowered, then the size, to get there. */
export const MAX_IMAGE_BYTES = 1024 * 1024;
const JPEG_QUALITIES = [82, 70, 58] as const;

export type ImageMime = 'image/jpeg' | 'image/png';

export interface PreparedImage {
  mimeType: ImageMime;
  bytes: Uint8Array;
  width: number;
  height: number;
  /** Width and height of the original, upright. */
  originalWidth: number;
  originalHeight: number;
}

export class ImageNotReadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageNotReadableError';
  }
}

/** The kind of file the bytes are, from their first bytes. */
export function sniffType(bytes: Uint8Array): 'jpeg' | 'png' | 'pdf' | 'gif' | 'webp' | 'heic' | 'unknown' {
  const at = (i: number) => bytes[i] ?? -1;
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'jpeg';
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'png';
  if (at(0) === 0x25 && at(1) === 0x50 && at(2) === 0x44 && at(3) === 0x46) return 'pdf';
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) return 'gif';
  const ascii = (from: number, to: number) => Buffer.from(bytes.subarray(from, to)).toString('latin1');
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(4, 8) === 'ftyp' && /^(heic|heix|mif1|msf1|heif)$/.test(ascii(8, 12))) return 'heic';
  return 'unknown';
}

interface Raster {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel. */
  data: Uint8Array;
}

/** Prepare one JPEG or PNG for the conversation. Throws ImageNotReadableError for anything else or a broken file. */
export function prepareImage(bytes: Uint8Array, maxEdge = DEFAULT_MAX_EDGE): PreparedImage {
  const edge = Math.max(MIN_MAX_EDGE, Math.min(MAX_MAX_EDGE, Math.floor(maxEdge)));
  const kind = sniffType(bytes);
  if (kind === 'png') return preparePng(bytes, edge);
  if (kind === 'jpeg') return prepareJpeg(bytes, edge);
  throw new ImageNotReadableError('Not a JPEG or PNG image.');
}

function prepareJpeg(bytes: Uint8Array, edge: number): PreparedImage {
  const size = jpegSize(bytes);
  if (size && size.width * size.height > MAX_DECODE_MEGAPIXELS * 1_000_000) {
    throw new ImageNotReadableError(tooLarge(size));
  }
  let decoded: Raster;
  try {
    decoded = jpeg.decode(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      maxResolutionInMP: MAX_DECODE_MEGAPIXELS,
      maxMemoryUsageInMB: MAX_DECODE_MEMORY_MB,
    });
  } catch {
    throw new ImageNotReadableError('The JPEG image could not be read.');
  }
  const upright = orient(decoded, exifOrientation(bytes));
  return encodeWithin(upright, edge);
}

/**
 * A PNG is always decoded (the pixel data is checked, not only the header) and encoded again: as PNG when it fits the
 * edge and MAX_IMAGE_BYTES, otherwise scaled and as JPEG. Either way only the image itself goes on, never a text,
 * Exif, XMP or other chunk of the original.
 */
function preparePng(bytes: Uint8Array, edge: number): PreparedImage {
  const size = pngSize(bytes);
  if (!size) throw new ImageNotReadableError('The PNG image could not be read.');
  if (size.width * size.height > MAX_DECODE_MEGAPIXELS * 1_000_000) throw new ImageNotReadableError(tooLarge(size));
  let decoded: Raster;
  try {
    const png = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    decoded = { width: png.width, height: png.height, data: png.data };
  } catch {
    throw new ImageNotReadableError('The PNG image could not be read.');
  }
  if (Math.max(decoded.width, decoded.height) <= edge) {
    const encoded = PNG.sync.write(Object.assign(new PNG({ width: decoded.width, height: decoded.height }), { data: Buffer.from(decoded.data) }));
    if (encoded.byteLength <= MAX_IMAGE_BYTES) {
      return {
        mimeType: 'image/png',
        bytes: new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength),
        width: decoded.width,
        height: decoded.height,
        originalWidth: decoded.width,
        originalHeight: decoded.height,
      };
    }
  }
  return encodeWithin(flatten(decoded), edge);
}

function tooLarge(size: { width: number; height: number }): string {
  const megapixels = Math.round((size.width * size.height) / 100_000) / 10;
  return `The image is too large to show (${megapixels} megapixels; the limit is ${MAX_DECODE_MEGAPIXELS}).`;
}

/** Width and height from a JPEG's frame header (SOF), without decoding it; undefined when none is found. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 9 <= bytes.byteLength) {
    if (view.getUint8(offset) !== 0xff) return undefined;
    const marker = view.getUint8(offset + 1);
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    const length = view.getUint16(offset + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = view.getUint16(offset + 5);
      const width = view.getUint16(offset + 7);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (marker === 0xda || length < 2) return undefined;
    offset += 2 + length;
  }
  return undefined;
}

/** Width and height from a PNG's IHDR chunk, without decoding it. */
function pngSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.byteLength < 24) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/** Scale to the edge and encode as JPEG, lowering the quality and then the size until it fits MAX_IMAGE_BYTES. */
function encodeWithin(source: Raster, edge: number): PreparedImage {
  let target = edge;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const scaled = scaleDown(source, target);
    for (const quality of JPEG_QUALITIES) {
      const encoded = jpeg.encode({ width: scaled.width, height: scaled.height, data: scaled.data }, quality);
      if (encoded.data.byteLength <= MAX_IMAGE_BYTES) {
        return {
          mimeType: 'image/jpeg',
          bytes: new Uint8Array(encoded.data.buffer, encoded.data.byteOffset, encoded.data.byteLength),
          width: scaled.width,
          height: scaled.height,
          originalWidth: source.width,
          originalHeight: source.height,
        };
      }
    }
    target = Math.max(MIN_MAX_EDGE, Math.floor(Math.min(target, Math.max(source.width, source.height)) * 0.75));
  }
  throw new ImageNotReadableError('The image could not be made small enough.');
}

/** Area-average downscale so the long edge is at most `edge`. Returns the source when it already fits. */
export function scaleDown(source: Raster, edge: number): Raster {
  const long = Math.max(source.width, source.height);
  if (long <= edge) return source;
  const factor = edge / long;
  const width = Math.max(1, Math.round(source.width * factor));
  const height = Math.max(1, Math.round(source.height * factor));
  const out = new Uint8Array(width * height * 4);
  const xRatio = source.width / width;
  const yRatio = source.height / height;
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.floor(y * yRatio);
    const y1 = Math.max(y0 + 1, Math.min(source.height, Math.floor((y + 1) * yRatio)));
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.floor(x * xRatio);
      const x1 = Math.max(x0 + 1, Math.min(source.width, Math.floor((x + 1) * xRatio)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        let index = (sy * source.width + x0) * 4;
        for (let sx = x0; sx < x1; sx += 1) {
          r += source.data[index]!;
          g += source.data[index + 1]!;
          b += source.data[index + 2]!;
          a += source.data[index + 3]!;
          index += 4;
        }
      }
      const count = (y1 - y0) * (x1 - x0);
      const target = (y * width + x) * 4;
      out[target] = Math.round(r / count);
      out[target + 1] = Math.round(g / count);
      out[target + 2] = Math.round(b / count);
      out[target + 3] = Math.round(a / count);
    }
  }
  return { width, height, data: out };
}

/** Transparent pixels on white, so a drawing with a transparent background stays readable as JPEG. */
function flatten(source: Raster): Raster {
  const data = new Uint8Array(source.data.length);
  for (let i = 0; i < source.data.length; i += 4) {
    const alpha = source.data[i + 3]! / 255;
    data[i] = Math.round(source.data[i]! * alpha + 255 * (1 - alpha));
    data[i + 1] = Math.round(source.data[i + 1]! * alpha + 255 * (1 - alpha));
    data[i + 2] = Math.round(source.data[i + 2]! * alpha + 255 * (1 - alpha));
    data[i + 3] = 255;
  }
  return { width: source.width, height: source.height, data };
}

/** The EXIF orientation (1-8) of a JPEG, 1 when it has none. */
export function exifOrientation(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.byteLength) {
    if (view.getUint8(offset) !== 0xff) return 1;
    const marker = view.getUint8(offset + 1);
    const length = view.getUint16(offset + 2);
    if (marker === 0xda || length < 2) return 1;
    if (marker === 0xe1 && offset + 10 <= bytes.byteLength && view.getUint32(offset + 4) === 0x45786966) {
      return orientationInTiff(view, offset + 10, Math.min(bytes.byteLength, offset + 2 + length));
    }
    offset += 2 + length;
  }
  return 1;
}

function orientationInTiff(view: DataView, start: number, end: number): number {
  if (start + 8 > end) return 1;
  const order = view.getUint16(start);
  const little = order === 0x4949;
  if (!little && order !== 0x4d4d) return 1;
  const ifd = start + view.getUint32(start + 4, little);
  if (ifd + 2 > end) return 1;
  const entries = view.getUint16(ifd, little);
  for (let i = 0; i < entries; i += 1) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) return 1;
    if (view.getUint16(entry, little) === 0x0112) {
      const value = view.getUint16(entry + 8, little);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

/** The raster turned upright for an EXIF orientation. */
export function orient(source: Raster, orientation: number): Raster {
  if (orientation <= 1 || orientation > 8) return source;
  const swap = orientation >= 5;
  const width = swap ? source.height : source.width;
  const height = swap ? source.width : source.height;
  const out = new Uint8Array(source.data.length);
  for (let y = 0; y < source.height; y += 1) {
    for (let x = 0; x < source.width; x += 1) {
      let tx: number;
      let ty: number;
      switch (orientation) {
        case 2: tx = source.width - 1 - x; ty = y; break;
        case 3: tx = source.width - 1 - x; ty = source.height - 1 - y; break;
        case 4: tx = x; ty = source.height - 1 - y; break;
        case 5: tx = y; ty = x; break;
        case 6: tx = source.height - 1 - y; ty = x; break;
        case 7: tx = source.height - 1 - y; ty = source.width - 1 - x; break;
        default: tx = y; ty = source.width - 1 - x; break; // 8
      }
      const from = (y * source.width + x) * 4;
      const to = (ty * width + tx) * 4;
      out[to] = source.data[from]!;
      out[to + 1] = source.data[from + 1]!;
      out[to + 2] = source.data[from + 2]!;
      out[to + 3] = source.data[from + 3]!;
    }
  }
  return { width, height, data: out };
}

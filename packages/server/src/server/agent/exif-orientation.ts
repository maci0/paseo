// Adapted from @earendil-works/pi-coding-agent (MIT): Photon strips EXIF on re-encode.
import type { PhotonImage } from "@silvia-odwyer/photon-node";
import { isWebp } from "./image-dimensions.js";

type Photon = typeof import("@silvia-odwyer/photon-node");

const EXIF_ORIENTATION_TAG = 0x0112;

function hasExifHeader(bytes: Uint8Array, offset: number): boolean {
  return (
    bytes[offset] === 0x45 &&
    bytes[offset + 1] === 0x78 &&
    bytes[offset + 2] === 0x69 &&
    bytes[offset + 3] === 0x66 &&
    bytes[offset + 4] === 0 &&
    bytes[offset + 5] === 0
  );
}

function readOrientationFromTiff(bytes: Uint8Array, tiffStart: number): number {
  if (tiffStart + 8 > bytes.length) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const endian = view.getUint16(tiffStart, false);
  if (endian !== 0x4949 && endian !== 0x4d4d) return 1;
  const littleEndian = endian === 0x4949;

  const ifdStart = tiffStart + view.getUint32(tiffStart + 4, littleEndian);
  if (ifdStart + 2 > bytes.length) return 1;
  const entryCount = view.getUint16(ifdStart, littleEndian);
  for (let i = 0; i < entryCount; i += 1) {
    const entry = ifdStart + 2 + i * 12;
    if (entry + 12 > bytes.length) return 1;
    if (view.getUint16(entry, littleEndian) === EXIF_ORIENTATION_TAG) {
      const value = view.getUint16(entry + 8, littleEndian);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function findJpegTiffOffset(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset < bytes.length - 1) {
    if (bytes[offset] !== 0xff) return -1;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xe1) {
      const segmentStart = offset + 4;
      if (segmentStart + 6 > bytes.length) return -1;
      if (hasExifHeader(bytes, segmentStart)) return segmentStart + 6;
    }
    if (offset + 4 > bytes.length) return -1;
    const length = view.getUint16(offset + 2, false);
    if (length < 2) return -1;
    offset += 2 + length;
  }
  return -1;
}

function findWebpTiffOffset(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const chunkId = String.fromCharCode(
      bytes[offset]!,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
    const chunkSize = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    if (chunkId === "EXIF") {
      if (dataStart + chunkSize > bytes.length) return -1;
      return chunkSize >= 6 && hasExifHeader(bytes, dataStart) ? dataStart + 6 : dataStart;
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  return -1;
}

export function readExifOrientation(bytes: Uint8Array): number {
  let tiffOffset = -1;
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    tiffOffset = findJpegTiffOffset(bytes);
  } else if (isWebp(bytes)) {
    tiffOffset = findWebpTiffOffset(bytes);
  }
  return tiffOffset === -1 ? 1 : readOrientationFromTiff(bytes, tiffOffset);
}

// Photon's rotate is affine and not pixel-exact for 90° turns.
// Both quarter turns share one span fill: a destination row is a strided
// run of one source column, stepped with two adds a pixel. The direction
// picks which source row the walk starts on and whether it steps down or
// up that column; every index lands on the same bytes as the per-pixel
// form, and the inner loop holds no callback.
function rotate90(photon: Photon, image: PhotonImage, dir: "cw" | "ccw"): PhotonImage {
  const w = image.get_width();
  const h = image.get_height();
  const src = image.get_raw_pixels();
  const dst = new Uint8Array(src.length);
  const rowBytes = w * 4;
  const colStep = h * 4;
  if (dir === "cw") {
    // to = x*h + (h-1-y): dst row x reads source column x, bottom row first.
    for (let x = 0; x < w; x += 1) {
      let to = x * colStep;
      let from = ((h - 1) * w + x) * 4;
      const end = to + colStep;
      while (to < end) {
        dst[to] = src[from]!;
        dst[to + 1] = src[from + 1]!;
        dst[to + 2] = src[from + 2]!;
        dst[to + 3] = src[from + 3]!;
        to += 4;
        from -= rowBytes;
      }
    }
  } else {
    // to = (w-1-x)*h + y: dst row (w-1-x) reads source column x, top row first.
    for (let x = 0; x < w; x += 1) {
      let to = (w - 1 - x) * colStep;
      let from = x * 4;
      const end = to + colStep;
      while (to < end) {
        dst[to] = src[from]!;
        dst[to + 1] = src[from + 1]!;
        dst[to + 2] = src[from + 2]!;
        dst[to + 3] = src[from + 3]!;
        to += 4;
        from += rowBytes;
      }
    }
  }
  return new photon.PhotonImage(dst, h, w);
}

export interface ApplyExifOrientationOptions {
  photon: Photon;
  image: PhotonImage;
  originalBytes: Uint8Array;
}

export function applyExifOrientation(options: ApplyExifOrientationOptions): PhotonImage {
  const { photon, image } = options;
  switch (readExifOrientation(options.originalBytes)) {
    case 2:
      photon.fliph(image);
      return image;
    case 3:
      photon.fliph(image);
      photon.flipv(image);
      return image;
    case 4:
      photon.flipv(image);
      return image;
    case 5: {
      const rotated = rotate90(photon, image, "cw");
      photon.fliph(rotated);
      return rotated;
    }
    case 6:
      return rotate90(photon, image, "cw");
    case 7: {
      const rotated = rotate90(photon, image, "ccw");
      photon.fliph(rotated);
      return rotated;
    }
    case 8:
      return rotate90(photon, image, "ccw");
    default:
      return image;
  }
}

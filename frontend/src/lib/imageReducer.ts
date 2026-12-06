// frontend/src/lib/imageReducer.ts
// "Reduce Picture Size" engine — browser only, no upload.
//
// Everything happens on a canvas, so the web build, the Electron shell and the
// Android WebView run exactly the same code: read the bytes, decode once with
// the EXIF orientation applied, redraw at a smaller size, re-encode, and hand
// back whichever of {candidate, original} is smaller.
//
// Design notes:
//   * PNG output ignores `quality` (PNG is lossless), so PNG inputs can only be
//     shrunk by resizing or by converting to WebP — the UI says so out loud.
//   * Transparency survives because the canvas is created with alpha and JPEG
//     is never used as an output format.
//   * Header sniffing runs before decoding: a 100 MP photo needs ~400 MB as
//     RGBA, which kills an Android WebView, so it is rejected with a clear
//     message instead of a crash.

export type ReduceImageSourceType = 'png' | 'jpeg' | 'webp';

/** Output format choice: keep the input format, or re-encode everything to WebP. */
export type ReduceImageFormat = 'keep' | 'webp';

/** Largest single input accepted. Decoding is memory-hungry on mobile. */
export const MAX_REDUCE_SOURCE_BYTES = 25 * 1024 * 1024;
/** Largest pixel count accepted (checked from the header, before decoding). */
export const MAX_REDUCE_SOURCE_PIXELS = 50_000_000;
/** The quality search never goes below this (0–1) — below it artifacts dominate. */
const MIN_QUALITY = 0.1;
/** How far the target-size search is allowed to shrink the picture. */
const MIN_OUTPUT_EDGE = 64;
/** Resize steps tried when an explicit target size cannot be met by quality alone. */
const MAX_SCALE_ATTEMPTS = 4;

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface ReduceImageOptions {
  /** 10–100 (%). Used for JPEG/WebP output only; PNG ignores it. */
  quality?: number;
  /** Long-edge limit in pixels; `null`/`0` keeps the original width/height. */
  maxWidth?: number | null;
  maxHeight?: number | null;
  /** Optional byte budget the quality/scale search tries to reach. */
  targetBytes?: number | null;
  /** `'keep'` re-encodes in the source format, `'webp'` converts everything. */
  format?: ReduceImageFormat;
}

export interface ReduceImageResult {
  /** Name to save as — the original name when the original bytes are returned. */
  fileName: string;
  mimeType: string;
  blob: Blob;
  /** Size of `blob` in bytes. */
  bytes: number;
  width: number;
  height: number;
  originalBytes: number;
  originalWidth: number;
  originalHeight: number;
  /** `true` when re-encoding could not beat the original and it was kept as-is. */
  keptOriginal: boolean;
  /** Percentage saved, rounded (0 when the original was kept). */
  savingsPercent: number;
  /** Short human summary, e.g. `62% smaller · 4000×3000 → 1920×1440`. */
  detail: string;
}

/** `1234` → `1 KB`, `1536` → `2 KB`, `3_600_000` → `3.4 MB`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((byte, index) => bytes[index] === byte);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let text = '';
  for (let index = 0; index < length; index += 1) {
    text += String.fromCharCode(bytes[offset + index] ?? 0);
  }
  return text;
}

/** Width/height from a JPEG start-of-frame segment. */
function jpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = bytes[offset + 1];
    // Runs of 0xFF are padding; 0x00 is a stuffed byte inside scan data.
    while (marker === 0xff && offset + 2 < bytes.length) {
      offset += 1;
      marker = bytes[offset + 1];
    }
    const isStandalone =
      marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff;
    if (isStandalone) {
      offset += 2;
      continue;
    }
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    const isStartOfFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame) {
      const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (length < 2) return null;
    offset += 2 + length;
  }
  return null;
}

/** Width/height from the WebP RIFF chunks (lossy, lossless and extended). */
function webpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 30) return null;
  const chunk = ascii(bytes, 12, 4);
  if (chunk === 'VP8 ') {
    // Lossy: 3-byte frame tag, then 14-bit dimensions.
    const width = readUint16LE(bytes, 26) & 0x3fff;
    const height = readUint16LE(bytes, 28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8L') {
    // Lossless: a magic byte, then 14 bits of width-1 followed by 14 bits of
    // height-1, packed little-endian (libwebp's VP8LGetInfo reads it as LE32).
    if (bytes[20] !== 0x2f) return null;
    const bits = readUint32LE(bytes, 21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  if (chunk === 'VP8X') {
    // Extended: canvas size minus one, 24 bits each.
    const width = readUint24LE(bytes, 24) + 1;
    const height = readUint24LE(bytes, 27) + 1;
    return { width, height };
  }
  return null;
}

/**
 * Reads the pixel dimensions out of a PNG/JPEG/WebP header. Returns `null` when
 * the format is unknown or the header is truncated — callers then fall back to
 * the decoded size.
 */
export function parseImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47]) && bytes.length >= 24) {
    const width = readUint32BE(bytes, 16);
    const height = readUint32BE(bytes, 20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return jpegDimensions(bytes);
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && ascii(bytes, 8, 4) === 'WEBP') {
    return webpDimensions(bytes);
  }
  return null;
}

/** Reads the first 512 KB of the file and sniffs the dimensions from it. */
export async function readImageDimensions(file: File): Promise<ImageDimensions | null> {
  const head = new Uint8Array(await file.slice(0, Math.min(file.size, 512 * 1024)).arrayBuffer());
  return parseImageDimensions(head);
}

/**
 * Identifies the picture type from the magic bytes, falling back to the MIME
 * type and then the extension (a `content://` File on Android can carry an
 * empty `type`).
 */
export async function sniffImageType(file: File): Promise<ReduceImageSourceType> {
  // A `content://` File on Android can refuse to be read at all; the MIME type
  // and the extension are then used instead of failing outright.
  const bytes = await file
    .slice(0, 16)
    .arrayBuffer()
    .then((buffer) => new Uint8Array(buffer))
    .catch(() => null);

  if (bytes) {
    if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return 'png';
    if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'jpeg';
    if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && ascii(bytes, 8, 4) === 'WEBP') return 'webp';
  }

  const type = file.type.toLowerCase();
  if (type === 'image/png') return 'png';
  if (type === 'image/webp') return 'webp';
  if (type === 'image/jpeg' || type === 'image/jpg') return 'jpeg';

  const name = file.name.toLowerCase();
  if (name.endsWith('.png')) return 'png';
  if (name.endsWith('.webp')) return 'webp';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'jpeg';

  throw new Error(`${file.name} is not a JPG, PNG or WebP picture.`);
}

function assertPixelBudget(file: File, size: ImageDimensions | null): void {
  if (!size) return;
  const pixels = size.width * size.height;
  if (pixels <= MAX_REDUCE_SOURCE_PIXELS) return;
  const megapixels = (pixels / 1_000_000).toFixed(1);
  const limit = (MAX_REDUCE_SOURCE_PIXELS / 1_000_000).toFixed(0);
  throw new Error(
    `${file.name} is ${size.width}×${size.height} (${megapixels} megapixels). ` +
      `Pictures up to ${limit} megapixels can be reduced at a time.`
  );
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

/**
 * Decodes the file with the EXIF orientation already applied, so a photo taken
 * in portrait is not written out sideways. `createImageBitmap` is preferred
 * (fast, WebP capable); the `<img>` path covers browsers that reject the
 * `imageOrientation` option, and applies orientation by default too.
 */
async function decodeImage(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    } catch {
      // Fall through to the <img> decoder below.
    }
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      release: () => URL.revokeObjectURL(objectUrl),
    };
  } catch {
    URL.revokeObjectURL(objectUrl);
    throw new Error(
      `${file.name} could not be opened as a picture. Re-save it as JPG, PNG or WebP and try again.`
    );
  }
}

function drawToCanvas(image: DecodedImage, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  // `alpha: true` is the default, but it is spelled out because keeping
  // transparency is the whole point of the PNG/WebP output paths.
  const context = canvas.getContext('2d', { alpha: true });
  if (!context) throw new Error('Canvas rendering is unavailable in this environment.');
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(image.source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('The picture could not be re-encoded in this browser.'));
          return;
        }
        // A browser without a WebP encoder silently hands back a PNG blob.
        if (mimeType.startsWith('image/') && blob.type && blob.type !== mimeType) {
          reject(
            new Error(
              `This browser cannot write ${mimeType.replace('image/', '').toUpperCase()} pictures. ` +
                'Choose "Keep original" instead.'
            )
          );
          return;
        }
        resolve(blob);
      },
      mimeType,
      quality
    );
  });
}

interface EncodedCandidate {
  blob: Blob;
  quality: number;
}

/**
 * Encodes once at the requested quality and, when a byte budget is set and that
 * result overshoots it, binary-searches for the highest quality that still fits.
 * Returns the overshooting blob when no quality fits — the caller then shrinks
 * the dimensions instead.
 */
async function encodeWithinBudget(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number,
  targetBytes: number | null
): Promise<EncodedCandidate> {
  const first = await canvasToBlob(canvas, mimeType, quality);
  if (!targetBytes || first.size <= targetBytes) return { blob: first, quality };

  let bestFit: EncodedCandidate | null = null;
  let low = MIN_QUALITY;
  let high = quality;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const mid = (low + high) / 2;
    const blob = await canvasToBlob(canvas, mimeType, mid);
    if (blob.size <= targetBytes) {
      bestFit = { blob, quality: mid };
      low = mid;
    } else {
      high = mid;
    }
  }
  return bestFit ?? { blob: first, quality };
}

interface OutputTarget {
  mimeType: string;
  extension: string;
  /** PNG (and any other lossless output) has no quality knob. */
  tunableQuality: boolean;
}

function outputTarget(
  sourceType: ReduceImageSourceType,
  format: ReduceImageFormat,
  originalName: string
): OutputTarget {
  if (format === 'webp') return { mimeType: 'image/webp', extension: 'webp', tunableQuality: true };
  if (sourceType === 'png') return { mimeType: 'image/png', extension: 'png', tunableQuality: false };
  if (sourceType === 'webp') return { mimeType: 'image/webp', extension: 'webp', tunableQuality: true };
  const extension = /\.jpeg$/i.test(originalName) ? 'jpeg' : 'jpg';
  return { mimeType: 'image/jpeg', extension, tunableQuality: true };
}

/** Scale that fits the picture inside the optional width/height limits. */
function fitScale(
  width: number,
  height: number,
  maxWidth: number | null | undefined,
  maxHeight: number | null | undefined
): number {
  const limitWidth = maxWidth && maxWidth > 0 ? maxWidth : Number.POSITIVE_INFINITY;
  const limitHeight = maxHeight && maxHeight > 0 ? maxHeight : Number.POSITIVE_INFINITY;
  const scale = Math.min(1, limitWidth / width, limitHeight / height);
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

function reducedFileName(originalName: string, extension: string): string {
  const base = originalName.replace(/\.[^./\\]+$/, '').trim() || 'picture';
  return `${base}-reduced.${extension}`;
}

/**
 * Reduces one picture. Never returns a file larger than the input: when the
 * re-encode cannot win — a small, already-compressed JPEG often grows when a
 * canvas re-encodes it — the original bytes are returned with `keptOriginal`.
 */
export async function reduceImage(
  file: File,
  options: ReduceImageOptions = {}
): Promise<ReduceImageResult> {
  const format: ReduceImageFormat = options.format === 'webp' ? 'webp' : 'keep';
  const quality = clamp(Math.round(options.quality ?? 75), 10, 100) / 100;
  const targetBytes =
    options.targetBytes && options.targetBytes > 0 ? Math.round(options.targetBytes) : null;

  if (file.size > MAX_REDUCE_SOURCE_BYTES) {
    throw new Error(
      `${file.name} is ${formatBytes(file.size)}. Pictures up to ` +
        `${formatBytes(MAX_REDUCE_SOURCE_BYTES)} can be reduced at a time.`
    );
  }

  const sourceType = await sniffImageType(file);
  // Reject absurd dimensions before the decode allocates the pixel buffer.
  assertPixelBudget(file, await readImageDimensions(file).catch(() => null));

  const decoded = await decodeImage(file);
  try {
    const originalWidth = decoded.width;
    const originalHeight = decoded.height;
    if (originalWidth <= 0 || originalHeight <= 0) {
      throw new Error(`${file.name} has no readable pixel dimensions.`);
    }
    assertPixelBudget(file, { width: originalWidth, height: originalHeight });

    const output = outputTarget(sourceType, format, file.name);
    const baseScale = fitScale(originalWidth, originalHeight, options.maxWidth, options.maxHeight);

    let best: { blob: Blob; width: number; height: number; quality: number } | null = null;
    let scale = baseScale;
    for (let attempt = 0; attempt < MAX_SCALE_ATTEMPTS; attempt += 1) {
      const width = Math.max(1, Math.round(originalWidth * scale));
      const height = Math.max(1, Math.round(originalHeight * scale));
      const canvas = drawToCanvas(decoded, width, height);
      let candidate: EncodedCandidate;
      try {
        candidate = output.tunableQuality
          ? await encodeWithinBudget(canvas, output.mimeType, quality, targetBytes)
          : { blob: await canvasToBlob(canvas, output.mimeType), quality: 1 };
      } finally {
        // Free the backing store immediately: several 12 MP canvases alive at
        // once is enough to hit Android's WebView memory limits.
        canvas.width = 0;
        canvas.height = 0;
      }

      if (!best || candidate.blob.size < best.blob.size) {
        best = { blob: candidate.blob, width, height, quality: candidate.quality };
      }
      // Stop when the budget is met (or was never requested), when the picture
      // is already tiny, or when nothing is left to shrink.
      if (!targetBytes || candidate.blob.size <= targetBytes) break;
      if (width <= MIN_OUTPUT_EDGE && height <= MIN_OUTPUT_EDGE) break;
      if (scale <= 0.05) break;
      scale *= 0.75;
    }

    if (!best || best.blob.size >= file.size) {
      return {
        fileName: file.name,
        mimeType: file.type || output.mimeType,
        blob: file,
        bytes: file.size,
        width: originalWidth,
        height: originalHeight,
        originalBytes: file.size,
        originalWidth,
        originalHeight,
        keptOriginal: true,
        savingsPercent: 0,
        detail:
          output.mimeType === 'image/png' && sourceType === 'png'
            ? 'PNG is lossless, so nothing smaller could be produced — resize it or convert to WebP.'
            : 'Already optimised — the original picture was kept because nothing smaller could be produced.',
      };
    }

    const savingsPercent = Math.max(
      1,
      Math.round(((file.size - best.blob.size) / file.size) * 100)
    );
    const dimensionNote =
      best.width === originalWidth && best.height === originalHeight
        ? `${originalWidth}×${originalHeight}`
        : `${originalWidth}×${originalHeight} → ${best.width}×${best.height}`;
    const qualityNote = output.tunableQuality ? ` · quality ${Math.round(best.quality * 100)}%` : '';

    return {
      fileName: reducedFileName(file.name, output.extension),
      mimeType: output.mimeType,
      blob: best.blob,
      bytes: best.blob.size,
      width: best.width,
      height: best.height,
      originalBytes: file.size,
      originalWidth,
      originalHeight,
      keptOriginal: false,
      savingsPercent,
      detail: `${savingsPercent}% smaller · ${dimensionNote}${qualityNote}`,
    };
  } finally {
    decoded.release();
  }
}

import { PDFDocument } from 'pdf-lib';
import { loadPdfDocument, pdfjsLib } from './pdfjs';

/**
 * pdf-lib's standard fonts use WinAnsi encoding, which cannot represent
 * ligatures, smart quotes, em/en dashes or emoji. Any unencodable glyph makes
 * `drawText()` throw and aborts the whole export, so every string must pass
 * through this sanitizer before it is drawn.
 */
export function sanitizeWinAnsiText(value: string): string {
  return (
    value
      // Ligatures
      .replace(/\ufb00/g, 'ff')
      .replace(/\ufb01/g, 'fi')
      .replace(/\ufb02/g, 'fl')
      .replace(/\ufb03/g, 'ffi')
      .replace(/\ufb04/g, 'ffl')
      .replace(/[\ufb05\ufb06]/g, 'st')
      // Smart quotes, apostrophes and primes
      .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
      .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
      .replace(/[\u2032\u02b9]/g, "'")
      .replace(/[\u2033\u02ba]/g, '"')
      // Dashes, ellipsis, bullets and special spaces
      .replace(/[\u2013\u2014\u2015]/g, '-')
      .replace(/\u2026/g, '...')
      .replace(/[\u2022\u25cf\u25e6\u25aa]/g, '-')
      .replace(/[\u00a0\u2007\u202f\u2009]/g, ' ')
      // Soft hyphen, zero-width joiners/spaces and BOM: dropped outright.
      // eslint-disable-next-line no-misleading-character-class -- individual code points, not emoji sequences
      .replace(/[\u00ad\u200b\u200c\u200d\u2060\ufeff]/g, '')
      // Control characters (tab, CR/LF, ESC) are inside the 0x00–0xFF range but
      // have no WinAnsi glyph, so pdf-lib throws on them. A newline pasted into
      // a single-line label used to abort a whole export; flatten it instead.
      // eslint-disable-next-line no-control-regex -- see comment above
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
      .replace(/[\t\r\n]/g, ' ')
      // Anything left outside the WinAnsi byte range (emoji, CJK, symbols).
      // eslint-disable-next-line no-control-regex -- WinAnsi is a single-byte range starting at 0x00
      .replace(/[^\x00-\xFF]/g, '')
  );
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export interface RenderPageOptions {
  scale?: number;
  rotation?: number;
}

/**
 * Loads a PDF file and renders a specific page onto an HTML5 Canvas.
 */
export async function renderPdfPageToCanvas(
  pdfBuffer: ArrayBuffer,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  options: RenderPageOptions = {}
): Promise<void> {
  const { scale = 1.5, rotation = 0 } = options;

  const loadingTask = loadPdfDocument(pdfBuffer);

  try {
    const pdfDocument = await loadingTask.promise;

    const page = await pdfDocument.getPage(pageNumber);
    const viewport = page.getViewport({ scale, rotation });

    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Canvas 2D context not available');
    }

    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);

    await page.render({
      canvasContext: context,
      viewport,
    }).promise;
    page.cleanup();
  } finally {
    // Without this, every zoom/rotate pass leaks a document + worker pair.
    await loadingTask.destroy();
  }
}

/**
 * Converts all pages of a PDF File into PNG Data URLs (base64) for thumbnailing or exporting.
 */
export async function convertPdfToImages(
  file: File,
  scale = 1.5,
  onProgress?: (current: number, total: number) => void
): Promise<string[]> {
  const loadingTask = loadPdfDocument(await file.arrayBuffer());

  try {
    const pdfDocument = await loadingTask.promise;
    const imageUrls: string[] = [];
    const totalPages = pdfDocument.numPages;

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D context not available');

    for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
      const page = await pdfDocument.getPage(pageNum);
      const viewport = page.getViewport({ scale });

      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);

      await page.render({ canvasContext: context, viewport }).promise;
      page.cleanup();
      imageUrls.push(canvas.toDataURL('image/png'));
      onProgress?.(pageNum, totalPages);
    }

    return imageUrls;
  } finally {
    await loadingTask.destroy();
  }
}

/** Compression presets shared with the PDF Tools UI. */
export type CompressionPresetKey = 'printer' | 'ebook' | 'screen';

export interface CompressPdfOptions {
  /** Raster scale for the page canvas (0.85 – 1.0 keeps text legible). */
  scale?: number;
  /** Target raster resolution in DPI; overrides `scale`/`preset` when set. */
  dpi?: number;
  /** JPEG quality in the 0–1 range (the UI sends its 10–90% slider / 100). */
  quality?: number;
  /** Preset name from the UI; picks a scale when neither DPI nor scale is set. */
  preset?: CompressionPresetKey;
  onProgress?: (current: number, total: number) => void;
}

export interface CompressPdfResult {
  /** Bytes to save: either the re-encoded document or the untouched source. */
  bytes: Uint8Array;
  /**
   * True when re-encoding could not beat the source size, so `bytes` is the
   * original file. Callers must therefore never advertise a saving, and should
   * save under the original name.
   */
  keptOriginal: boolean;
  /** Size of the file that was handed in. */
  originalBytes: number;
  /** Size of the re-encoded document (larger than `originalBytes` when kept). */
  outputBytes: number;
  /** Number of pages that were rasterised. */
  totalPages: number;
}

/** Raster scale per preset — smaller scale means a smaller output file. */
const PRESET_SCALE: Record<CompressionPresetKey, number> = {
  printer: 1,
  ebook: 0.95,
  screen: 0.85,
};

/** PDF user space: one point is 1/72 inch, so 72 DPI renders a page 1:1. */
const DPI_BASE = 72;

/** Hard ceiling for the raster scale (4× ≈ 288 DPI) — protects memory. */
const MAX_RASTER_SCALE = 4;

/** Hard ceiling for a single page raster; bigger pages are scaled down. */
const MAX_RASTER_PIXELS = 30_000_000;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Selects the raster scale for a page: an explicit DPI wins over the preset, and
 * any page whose raster would exceed `MAX_RASTER_PIXELS` is scaled back so a
 * single huge page cannot exhaust the device's memory.
 */
function rasterScale(
  dpi: number | undefined,
  presetScale: number,
  page: { width: number; height: number }
): number {
  const requested = clamp(dpi && dpi > 0 ? dpi / DPI_BASE : presetScale, 0.5, MAX_RASTER_SCALE);
  const pixels = page.width * requested * page.height * requested;
  if (pixels <= MAX_RASTER_PIXELS) return requested;
  return requested * Math.sqrt(MAX_RASTER_PIXELS / pixels);
}

/**
 * Actively re-encodes a PDF: every page is rasterised to a canvas and the
 * document is rebuilt in pdf-lib from JPEG frames (instead of a passive
 * `pdfDoc.save()` pass-through, which could never shrink the file).
 *
 * Consequences the UI states up front: the output has no text layer (nothing is
 * selectable or searchable any more) and no vector content — it is pictures of
 * pages. Original page dimensions are preserved; `dpi`/`scale` only control how
 * much raster detail survives, and the JPEG quality drives the byte size.
 *
 * The result is never bigger than the input: when the re-encode does not win,
 * the original bytes are returned with `keptOriginal: true`.
 */
export async function compressPdfToPdf(
  file: File,
  options: CompressPdfOptions = {}
): Promise<CompressPdfResult> {
  const { preset = 'ebook', dpi, onProgress } = options;
  const presetScale = clamp(options.scale ?? PRESET_SCALE[preset], 0.5, MAX_RASTER_SCALE);
  const quality = clamp(options.quality ?? 0.55, 0.05, 0.95);
  const sourceBytes = new Uint8Array(await file.arrayBuffer());
  const originalBytes = sourceBytes.byteLength;

  const loadingTask = loadPdfDocument(sourceBytes);
  let pdfDocument: pdfjsLib.PDFDocumentProxy | null = null;
  let canvas: HTMLCanvasElement | null = null;

  try {
    pdfDocument = await loadingTask.promise;
    const output = await PDFDocument.create();
    canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('Canvas 2D context not available');

    const total = pdfDocument.numPages;
    for (let pageNumber = 1; pageNumber <= total; pageNumber += 1) {
      const page = await pdfDocument.getPage(pageNumber);
      // The PDF page keeps its own size; the raster is only downsampled.
      const baseViewport = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({
        scale: rasterScale(dpi, presetScale, {
          width: baseViewport.width,
          height: baseViewport.height,
        }),
      });

      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      // JPEG has no alpha channel: paint white first, otherwise transparent
      // regions turn black in the compressed output.
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: context, viewport }).promise;
      page.cleanup();

      const jpegBytes = dataUrlToBytes(canvas.toDataURL('image/jpeg', quality));
      const image = await output.embedJpg(jpegBytes);
      const outputPage = output.addPage([baseViewport.width, baseViewport.height]);
      outputPage.drawImage(image, {
        x: 0,
        y: 0,
        width: baseViewport.width,
        height: baseViewport.height,
      });
      onProgress?.(pageNumber, total);
    }

    const recompressed = await output.save({ useObjectStreams: true });
    // Rasterising a text-heavy or already-optimised PDF can produce *more*
    // bytes than the source. Returning the source keeps the tool's promise that
    // compressing never grows a file.
    if (recompressed.byteLength >= originalBytes) {
      return {
        bytes: sourceBytes,
        keptOriginal: true,
        originalBytes,
        outputBytes: recompressed.byteLength,
        totalPages: pdfDocument.numPages,
      };
    }

    return {
      bytes: recompressed,
      keptOriginal: false,
      originalBytes,
      outputBytes: recompressed.byteLength,
      totalPages: pdfDocument.numPages,
    };
  } finally {
    if (pdfDocument) await pdfDocument.destroy().catch(() => undefined);
    await loadingTask.destroy().catch(() => undefined);
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

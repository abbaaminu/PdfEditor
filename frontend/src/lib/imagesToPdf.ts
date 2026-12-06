// frontend/src/lib/imagesToPdf.ts
// Assembles PNG/JPEG pictures into a single PDF, honouring the page size,
// orientation and margin controls of the “Images to PDF” tool.
//
// Everything happens in the browser (pdf-lib embeds the original bytes — no
// canvas round-trip, so quality is untouched and no server is involved).

import { PDFDocument } from 'pdf-lib';
import { sniffImageType } from './imageReducer';

export type ImagesToPdfPageSize = 'a4' | 'letter' | 'fit';
export type ImagesToPdfOrientation = 'auto' | 'portrait' | 'landscape';
export type ImagesToPdfMargin = 'none' | 'small' | 'large';

export interface ImagesToPdfOptions {
  /** Fixed page size, or `fit` to size each page to its picture. Default `a4`. */
  pageSize?: ImagesToPdfPageSize;
  /** `auto` matches the picture's own aspect ratio. Default `auto`. */
  orientation?: ImagesToPdfOrientation;
  /** Whitespace around the picture on a fixed-size page. Default `small`. */
  margin?: ImagesToPdfMargin;
}

/** Page sizes in PDF points (1 pt = 1/72 in), portrait. */
const PAGE_SIZES: Record<'a4' | 'letter', { width: number; height: number }> = {
  a4: { width: 595.28, height: 841.89 },
  letter: { width: 612, height: 792 },
};

/** Margin per edge in points: none, 1/3 in, 3/4 in. */
const MARGIN_POINTS: Record<ImagesToPdfMargin, number> = {
  none: 0,
  small: 24,
  large: 54,
};

const PAGE_SIZE_LABELS: Record<ImagesToPdfPageSize, string> = {
  a4: 'A4',
  letter: 'US Letter',
  fit: 'picture-sized',
};

const MARGIN_LABELS: Record<ImagesToPdfMargin, string> = {
  none: 'no margins',
  small: 'small margins',
  large: 'large margins',
};

/**
 * Human-readable summary of the applied layout, e.g.
 * `A4 pages, landscape, small margins.` — shown in the success toast so the
 * user can see the controls were actually honoured.
 */
export function describeImagesToPdfLayout(options: ImagesToPdfOptions = {}): string {
  const pageSize = options.pageSize ?? 'a4';
  if (pageSize === 'fit') {
    // Margins/orientation are meaningless when the page is the picture.
    return 'pages sized to each picture';
  }
  const orientation = options.orientation ?? 'auto';
  const orientationLabel =
    orientation === 'auto' ? 'auto orientation' : orientation === 'portrait' ? 'portrait' : 'landscape';
  return `${PAGE_SIZE_LABELS[pageSize]} pages, ${orientationLabel}, ${MARGIN_LABELS[options.margin ?? 'small']}`;
}

/** Reads a picture into bytes and embeds it in the output document. */
async function embedPicture(output: PDFDocument, file: File) {
  const kind = await sniffImageType(file);
  if (kind === 'webp') {
    throw new Error(
      `${file.name} is a WebP picture, which PDF cannot store. Convert it to JPG or PNG ` +
        '(the Reduce Picture Size tool can do that) and add it again.'
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    throw new Error(`${file.name} could not be read. Copy it onto this device and add it again.`);
  }

  return kind === 'png' ? output.embedPng(bytes) : output.embedJpg(bytes);
}

/**
 * Builds a PDF with one page per picture, in queue order.
 *
 * * `pageSize: 'fit'` keeps the old behaviour — the page is exactly the picture.
 * * Otherwise every page is A4/US Letter, rotated by `orientation` (`auto`
 *   follows the picture), with the picture scaled to fit inside the margins and
 *   centred, always preserving its aspect ratio.
 */
export async function imagesToPdf(
  files: File[],
  options: ImagesToPdfOptions = {}
): Promise<Uint8Array> {
  if (files.length === 0) {
    throw new Error('Add at least one picture to assemble a PDF.');
  }

  const pageSize = options.pageSize ?? 'a4';
  const orientation = options.orientation ?? 'auto';
  const marginPoints = MARGIN_POINTS[options.margin ?? 'small'];
  const output = await PDFDocument.create();

  for (const file of files) {
    const image = await embedPicture(output, file);

    if (pageSize === 'fit') {
      const page = output.addPage([image.width, image.height]);
      page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
      continue;
    }

    const base = PAGE_SIZES[pageSize];
    const landscape =
      orientation === 'landscape' || (orientation === 'auto' && image.width > image.height);
    const pageWidth = landscape ? base.height : base.width;
    const pageHeight = landscape ? base.width : base.height;
    const page = output.addPage([pageWidth, pageHeight]);

    // Keep at least 1 pt of drawing area so a huge margin on a tiny page cannot
    // produce a zero/negative scale.
    const maxWidth = Math.max(1, pageWidth - marginPoints * 2);
    const maxHeight = Math.max(1, pageHeight - marginPoints * 2);
    const scale = Math.min(maxWidth / image.width, maxHeight / image.height);
    const drawWidth = image.width * scale;
    const drawHeight = image.height * scale;

    page.drawImage(image, {
      x: (pageWidth - drawWidth) / 2,
      y: (pageHeight - drawHeight) / 2,
      width: drawWidth,
      height: drawHeight,
    });
  }

  return output.save();
}

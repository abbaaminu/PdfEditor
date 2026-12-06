// frontend/src/utils/zip.ts
// Tiny, dependency-free ZIP writer (STORE only — no deflate).
//
// The batch exports built on top of it are already-compressed pictures (JPEG,
// PNG, WebP), so a "stored" entry costs nothing in size and lets the archive be
// produced without pulling in a compression library. ZIP64 is not implemented,
// which is fine because every entry is capped far below 4 GB.

import { sanitizeFileName } from './fileExport';

/** Bytes accepted for one entry. */
export type ZipEntryData = Blob | Uint8Array | ArrayBuffer | string;

export interface ZipEntry {
  /** Path inside the archive (sanitised here, `dir/` prefixes are allowed). */
  name: string;
  data: ZipEntryData;
}

export interface CreateZipOptions {
  /** Modification time stamped on every entry; defaults to "now". */
  date?: Date;
}

const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const END_OF_CENTRAL_DIRECTORY_SIZE = 22;
/** UTF-8 file names (bit 11 of the general purpose flags). */
const FLAG_UTF8 = 0x0800;
/** 4 GB — the point where a ZIP64 record would be required. */
const MAX_ARCHIVE_BYTES = 0xffffffff;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** MS-DOS date/time, the only timestamp format ZIP knows about. */
function toDosDateTime(date: Date): { time: number; day: number } {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const time =
    (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { time, day };
}

async function toBytes(data: ZipEntryData): Promise<Uint8Array<ArrayBuffer>> {
  if (data instanceof Uint8Array) {
    // Re-use the view's memory when it is a plain ArrayBuffer slice; copy only
    // for the exotic SharedArrayBuffer case so the Blob part stays valid.
    return data.buffer instanceof ArrayBuffer
      ? (data as Uint8Array<ArrayBuffer>)
      : new Uint8Array(data);
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === 'string') return new TextEncoder().encode(data);
  return new Uint8Array(await data.arrayBuffer());
}

/** `photo.png` twice in one archive becomes `photo (2).png`. */
function uniqueName(name: string, used: Map<string, number>): string {
  const seen = used.get(name) ?? 0;
  used.set(name, seen + 1);
  if (seen === 0) return name;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  return `${base} (${seen + 1})${extension}`;
}

function sanitizeEntryName(value: string): string {
  // Keep explicit folders, sanitise each segment so `a/b:c.png` cannot escape.
  return value
    .split('/')
    .map((segment) => sanitizeFileName(segment, 'file'))
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
    .join('/') || 'file';
}

/**
 * Builds a ZIP archive from `entries`. Entries are stored uncompressed, and the
 * result is a `Blob` (`application/zip`) ready for `saveFile()`.
 */
export async function createZip(
  entries: ZipEntry[],
  options: CreateZipOptions = {}
): Promise<Blob> {
  if (entries.length === 0) throw new Error('There is nothing to put in the ZIP archive.');

  const { time, day } = toDosDateTime(options.date ?? new Date());
  const usedNames = new Map<string, number>();
  const localParts: Uint8Array<ArrayBuffer>[] = [];
  const centralParts: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;

  for (const entry of entries) {
    const bytes = await toBytes(entry.data);
    const name = uniqueName(sanitizeEntryName(entry.name), usedNames);
    const nameBytes = new TextEncoder().encode(name);
    const crc = crc32(bytes);

    const local = new Uint8Array(LOCAL_HEADER_SIZE + nameBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true); // local file header signature
    localView.setUint16(4, 20, true); // version needed to extract
    localView.setUint16(6, FLAG_UTF8, true); // general purpose flags
    localView.setUint16(8, 0, true); // method: 0 = stored
    localView.setUint16(10, time, true);
    localView.setUint16(12, day, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, bytes.length, true); // compressed size
    localView.setUint32(22, bytes.length, true); // uncompressed size
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true); // extra field length
    local.set(nameBytes, LOCAL_HEADER_SIZE);
    localParts.push(local, bytes);

    const central = new Uint8Array(CENTRAL_HEADER_SIZE + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true); // central directory signature
    centralView.setUint16(4, 20, true); // version made by
    centralView.setUint16(6, 20, true); // version needed to extract
    centralView.setUint16(8, FLAG_UTF8, true);
    centralView.setUint16(10, 0, true); // method: stored
    centralView.setUint16(12, time, true);
    centralView.setUint16(14, day, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, bytes.length, true);
    centralView.setUint32(24, bytes.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint16(30, 0, true); // extra field length
    centralView.setUint16(32, 0, true); // file comment length
    centralView.setUint16(34, 0, true); // disk number start
    centralView.setUint16(36, 0, true); // internal file attributes
    centralView.setUint32(38, 0, true); // external file attributes
    centralView.setUint32(42, offset, true); // relative offset of local header
    central.set(nameBytes, CENTRAL_HEADER_SIZE);
    centralParts.push(central);

    offset += local.length + bytes.length;
    if (offset > MAX_ARCHIVE_BYTES) {
      throw new Error('The selected pictures are too large for a ZIP archive. Save them one by one.');
    }
  }

  const centralSize = centralParts.reduce((total, part) => total + part.length, 0);
  const end = new Uint8Array(END_OF_CENTRAL_DIRECTORY_SIZE);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true); // end of central directory signature
  endView.setUint16(4, 0, true); // number of this disk
  endView.setUint16(6, 0, true); // disk with the central directory
  endView.setUint16(8, entries.length, true); // entries on this disk
  endView.setUint16(10, entries.length, true); // total entries
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true); // central directory offset
  endView.setUint16(20, 0, true); // comment length

  return new Blob([...localParts, ...centralParts, end], { type: 'application/zip' });
}

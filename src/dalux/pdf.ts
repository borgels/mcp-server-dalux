import { inflateSync, constants as zlibConstants } from 'node:zlib';
import { getDocumentProxy } from 'unpdf';
import { runSandboxed, type SandboxOptions } from './sandbox.js';

/**
 * The text of a PDF, read within fixed limits, because every company's files are read in the same process:
 *
 * - The whole reading runs in a worker thread (src/dalux/sandbox.ts) with a heap limit, a watch on the memory it
 *   allocates outside the heap, and a time limit: it is terminated when one is passed, and it never holds up the
 *   event loop of the process. One worker at a time per process.
 * - Inside it, before the PDF reader sees the file, a cheap first filter unpacks every compressed stream with a
 *   ceiling on the total (MAX_PDF_UNPACKED_BYTES): each stream bounded by its /Length (also an indirect one), names
 *   with #-escapes decoded, an indirect /Filter looked up, and every Flate stage of a filter chain unpacked against the
 *   same ceiling. A stream it cannot bound (unknown length, LZW, run-length, ASCII filters, a Crypt filter) and an
 *   encrypted file are refused. It is a first filter only: the worker's limits hold whatever it misses.
 * - The reader reads page by page, stops at the character limit, and reads at most MAX_PDF_PAGES pages per answer.
 */

/** All compressed streams of one PDF together, unpacked. A text PDF of hundreds of pages is far below. */
export const MAX_PDF_UNPACKED_BYTES = 64 * 1024 * 1024;
/** Pages read from one PDF, and from all PDFs of one answer. */
export const MAX_PDF_PAGES = 100;
/** Time to read one PDF. */
export const PDF_TIME_LIMIT_MS = 20_000;

export type PdfRefusal = 'too_large_unpacked' | 'encrypted' | 'unsupported_compression' | 'damaged';

export const PDF_REFUSAL_TEXTS: Record<PdfRefusal | 'time_limit' | 'memory', string> = {
  too_large_unpacked: 'the PDF unpacks to more than the limit for one file',
  encrypted: 'the PDF is encrypted',
  unsupported_compression: 'the PDF uses a compression that is not read here',
  damaged: 'the PDF could not be read',
  time_limit: 'reading the PDF took too long',
  memory: 'reading the PDF needed more memory than allowed',
};

/** Image filters: a stream that ends in one of them is not unpacked by the text reader. */
const IMAGE_FILTERS = new Set(['DCTDecode', 'DCT', 'JPXDecode', 'CCITTFaxDecode', 'CCF', 'JBIG2Decode']);
const FLATE = new Set(['FlateDecode', 'Fl']);

/** A name's #xx escapes decoded (PDF 1.2+), so `/Flate#44ecode` reads as `/FlateDecode`. */
export function decodeNames(text: string): string {
  return text.replace(/\/[^\s/<>[\]()%{}]*/g, name =>
    name.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
  );
}

interface PdfIndex {
  text: string;
  /** "N G" → the object's text between `obj` and `endobj` (or the next object). */
  object(ref: string): string | undefined;
}

function indexOf(text: string): PdfIndex {
  let objects: Map<string, string> | undefined;
  return {
    text,
    object(ref) {
      if (!objects) {
        objects = new Map();
        const header = /(\d+)\s+(\d+)\s+obj\b/g;
        let match: RegExpExecArray | null;
        while ((match = header.exec(text))) {
          const start = match.index + match[0].length;
          const end = text.indexOf('endobj', start);
          objects.set(`${match[1]} ${match[2]}`, text.slice(start, end < 0 ? Math.min(text.length, start + 4096) : end));
        }
      }
      return objects.get(ref);
    },
  };
}

/** A direct value, or the value an indirect reference points at. */
function resolve(index: PdfIndex, value: string): string {
  const ref = /^\s*(\d+)\s+(\d+)\s+R\b/.exec(value);
  if (!ref) return value;
  const body = index.object(`${ref[1]} ${ref[2]}`);
  return body === undefined ? '' : decodeNames(body.split(/\bstream\b/, 1)[0] ?? '');
}

/** The stream's /Length, direct or indirect; undefined when it cannot be read. */
function lengthOf(index: PdfIndex, dictionary: string): number | undefined {
  const match = /\/Length\s+(\d+(?:\s+\d+\s+R)?)/.exec(dictionary);
  if (!match) return undefined;
  const value = resolve(index, match[1]!).trim();
  const number = /^(\d+)/.exec(value);
  return number ? Number(number[1]) : undefined;
}

/** The filter names of a stream, in order; undefined when they cannot be read. */
function filtersOf(index: PdfIndex, dictionary: string): string[] | undefined {
  const match = /\/Filter\s*(\[[^\]]*\]|\/[^\s/<>[\]()]+|\d+\s+\d+\s+R)/.exec(dictionary);
  if (!match) return [];
  const value = resolve(index, match[1]!).trim();
  const names = [...value.matchAll(/\/([^\s/<>[\]()]+)/g)].map(name => name[1]!);
  if (names.length === 0) return undefined;
  return names;
}

/**
 * The cheap first filter: whether the PDF may be given to the reader, with every compressed stream unpacked here
 * against one ceiling. Returns the reason it may not, or undefined.
 */
export function pdfRefusal(bytes: Uint8Array, maxUnpacked = MAX_PDF_UNPACKED_BYTES): PdfRefusal | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Latin-1 keeps one character per byte, so offsets in the text are offsets in the bytes.
  const raw = buffer.toString('latin1');
  const index = indexOf(raw);
  if (/\/Encrypt\b/.test(decodeNames(raw))) return 'encrypted';
  let left = maxUnpacked;
  const keyword = /\bstream(\r\n|\n|\r)/g;
  let match: RegExpExecArray | null;
  while ((match = keyword.exec(raw))) {
    if (raw.slice(Math.max(0, match.index - 3), match.index) === 'end') continue;
    const start = match.index + match[0].length;
    const before = raw.lastIndexOf('obj', match.index);
    const dictionary = decodeNames(raw.slice(before < 0 ? Math.max(0, match.index - 4096) : before, match.index));
    // Bounded by its /Length, as the reader bounds it; a stream whose length cannot be read is not guessed at.
    const length = lengthOf(index, dictionary);
    if (length === undefined || start + length > buffer.byteLength) return 'damaged';
    keyword.lastIndex = start + length;
    const filters = filtersOf(index, dictionary);
    if (filters === undefined) return 'damaged';
    let data: Buffer = buffer.subarray(start, start + length);
    for (const filter of filters) {
      if (IMAGE_FILTERS.has(filter)) break;
      if (filter === 'Crypt') return 'encrypted';
      if (!FLATE.has(filter)) return 'unsupported_compression';
      try {
        data = inflateSync(data, { maxOutputLength: Math.max(1, left + 1), finishFlush: zlibConstants.Z_SYNC_FLUSH });
      } catch (error) {
        if (error instanceof RangeError || (error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') return 'too_large_unpacked';
        return 'damaged';
      }
      // Every stage counts against the same ceiling.
      left -= data.byteLength;
      if (left < 0) return 'too_large_unpacked';
    }
  }
  return undefined;
}

export interface PdfLimits {
  /** Characters left for this answer. */
  chars: number;
  /** Pages left for this answer. */
  pages: number;
  /** When the whole answer must be done (Date.now() ms). */
  deadline: number;
}

export type PdfTextResult =
  | { text: string; pages: number; pagesRead: number; truncated: boolean }
  | { refused: PdfRefusal | 'time_limit' | 'memory' };

/**
 * Inside the worker: the first filter, then the text page by page. Undefined when the reader cannot read it. No time
 * limit here: the worker is terminated from outside.
 */
export async function readPdf(
  bytes: Uint8Array,
  limits: { chars: number; pages: number; skipFirstFilter?: boolean },
): Promise<PdfTextResult | undefined> {
  if (!limits.skipFirstFilter) {
    const refusal = pdfRefusal(bytes);
    if (refusal) return { refused: refusal };
  }
  let document: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    // verbosity 0: never a warning on stdout. No fetching, no scripts, no fonts from outside: only the text layer.
    document = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0, disableFontFace: true, stopAtErrors: false });
    const total = document.numPages;
    const pageLimit = Math.min(total, MAX_PDF_PAGES, limits.pages);
    let out = '';
    let truncated = pageLimit < total;
    let read = 0;
    for (let number = 1; number <= pageLimit; number += 1) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      read += 1;
      let pageText = '';
      for (const item of content.items as Array<{ str?: unknown; hasEOL?: unknown }>) {
        if (typeof item.str === 'string') pageText += item.str;
        if (item.hasEOL === true) pageText += '\n';
      }
      page.cleanup();
      const next = `${total > 1 ? `[page ${number}]\n` : ''}${pageText.trim()}\n`;
      if (out.length + next.length > limits.chars) {
        out += next.slice(0, Math.max(0, limits.chars - out.length));
        truncated = true;
        break;
      }
      out += next;
    }
    return { text: out.trimEnd(), pages: total, pagesRead: read, truncated };
  } catch {
    return undefined;
  } finally {
    await (document as { destroy?: () => Promise<void> } | undefined)?.destroy?.().catch(() => undefined);
  }
}

/**
 * The text of a PDF, read in the worker within the limits; `pagesRead` is taken from limits.pages by the caller.
 * Undefined when the reader cannot read it. `options` is for tests (a lower memory limit, or no first filter).
 */
export async function pdfText(
  bytes: Uint8Array,
  limits: PdfLimits,
  options: { skipFirstFilter?: boolean } & Pick<SandboxOptions, 'memoryLimitBytes'> = {},
): Promise<PdfTextResult | undefined> {
  const outcome = await runSandboxed(
    { kind: 'pdf', bytes, chars: limits.chars, pages: limits.pages, ...(options.skipFirstFilter ? { skipFirstFilter: true } : {}) },
    { deadline: Math.min(limits.deadline, Date.now() + PDF_TIME_LIMIT_MS), ...(options.memoryLimitBytes ? { memoryLimitBytes: options.memoryLimitBytes } : {}) },
  );
  if (outcome.ok) return outcome.value as PdfTextResult | undefined;
  if (outcome.reason === 'time_limit' || outcome.reason === 'memory') return { refused: outcome.reason };
  return undefined;
}

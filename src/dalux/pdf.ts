import { inflateSync, constants as zlibConstants } from 'node:zlib';
import { getDocumentProxy } from 'unpdf';

/**
 * The text of a PDF, read within fixed limits, because every company's files are read in the same process:
 *
 * - Before the PDF reader sees the file, every compressed stream in it is unpacked here with a ceiling on the total
 *   (MAX_PDF_UNPACKED_BYTES): a small file that unpacks to gigabytes is refused before anything is held. A stream
 *   that cannot be unpacked, a filter whose output cannot be bounded (LZW, run-length) and an encrypted file are
 *   refused too: the reader would unpack them without a ceiling.
 * - The reader then reads page by page and stops at the character limit, at most MAX_PDF_PAGES pages per file and
 *   per answer, and within a time limit per file and per answer.
 */

/** All compressed streams of one PDF together, unpacked. A text PDF of hundreds of pages is far below. */
export const MAX_PDF_UNPACKED_BYTES = 64 * 1024 * 1024;
/** Pages read from one PDF, and from all PDFs of one answer. */
export const MAX_PDF_PAGES = 100;
/** Time to read one PDF. */
export const PDF_TIME_LIMIT_MS = 20_000;

export type PdfRefusal = 'too_large_unpacked' | 'encrypted' | 'unsupported_compression' | 'damaged';

export const PDF_REFUSAL_TEXTS: Record<PdfRefusal, string> = {
  too_large_unpacked: 'the PDF unpacks to more than the limit for one file',
  encrypted: 'the PDF is encrypted',
  unsupported_compression: 'the PDF uses a compression that is not read here',
  damaged: 'the PDF could not be read',
};

/** Byte offsets of each stream's data and the dictionary text in front of it. */
function* streams(text: string): Generator<{ dictionary: string; start: number; end: number }> {
  const keyword = /(?<!end)stream(\r\n|\n|\r)/g;
  let match: RegExpExecArray | null;
  while ((match = keyword.exec(text))) {
    const start = match.index + match[0].length;
    const end = text.indexOf('endstream', start);
    if (end < 0) return;
    const before = text.lastIndexOf('obj', match.index);
    const dictionary = text.slice(before < 0 ? Math.max(0, match.index - 4096) : before, match.index);
    yield { dictionary, start, end };
    keyword.lastIndex = end + 'endstream'.length;
  }
}

/**
 * Whether the PDF may be given to the reader: every compressed stream unpacked here with a ceiling on the total. Returns
 * the reason it may not, or undefined.
 */
export function pdfRefusal(bytes: Uint8Array, maxUnpacked = MAX_PDF_UNPACKED_BYTES): PdfRefusal | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Latin-1 keeps one character per byte, so offsets in the text are offsets in the bytes.
  const text = buffer.toString('latin1');
  if (/\/Encrypt\b/.test(text)) return 'encrypted';
  let left = maxUnpacked;
  for (const { dictionary, start, end } of streams(text)) {
    if (/\/(LZWDecode|LZW|RunLengthDecode|RL)\b/.test(dictionary)) return 'unsupported_compression';
    if (!/\/(FlateDecode|Fl)\b/.test(dictionary)) continue;
    // Only the plain case is unpacked here; a chain with an ASCII filter in front of it would be read differently.
    if (/\/(ASCIIHexDecode|AHx|ASCII85Decode|A85)\b/.test(dictionary)) return 'unsupported_compression';
    try {
      const out = inflateSync(buffer.subarray(start, end), {
        maxOutputLength: Math.max(1, left + 1),
        finishFlush: zlibConstants.Z_SYNC_FLUSH,
      });
      left -= out.byteLength;
      if (left < 0) return 'too_large_unpacked';
    } catch (error) {
      if (error instanceof RangeError || (error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') return 'too_large_unpacked';
      return 'damaged';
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
  | { refused: PdfRefusal | 'time_limit' };

class PdfTimeout extends Error {}

function within<T>(promise: Promise<T>, until: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PdfTimeout()), Math.max(0, until - Date.now()));
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/**
 * The text of a PDF, page by page, within the limits; `pagesRead` is taken from limits.pages by the caller. Undefined
 * when the reader cannot read it.
 */
export async function pdfText(bytes: Uint8Array, limits: PdfLimits): Promise<PdfTextResult | undefined> {
  const refusal = pdfRefusal(bytes);
  if (refusal) return { refused: refusal };
  const until = Math.min(limits.deadline, Date.now() + PDF_TIME_LIMIT_MS);
  let document: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    // A copy: the PDF reader takes over the buffer it gets. verbosity 0: never a warning on stdout (stdio transport).
    // No fetching, no scripts, no fonts from outside: only the text layer is read.
    document = await within(
      getDocumentProxy(new Uint8Array(bytes), { verbosity: 0, disableFontFace: true, stopAtErrors: false }),
      until,
    );
    const total = document.numPages;
    const pageLimit = Math.min(total, MAX_PDF_PAGES, limits.pages);
    let out = '';
    let truncated = pageLimit < total;
    let read = 0;
    for (let number = 1; number <= pageLimit; number += 1) {
      const page = await within(document.getPage(number), until);
      const content = await within(page.getTextContent(), until);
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
  } catch (error) {
    if (error instanceof PdfTimeout) return { refused: 'time_limit' };
    return undefined;
  } finally {
    await (document as { destroy?: () => Promise<void> } | undefined)?.destroy?.().catch(() => undefined);
  }
}

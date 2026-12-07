// PDFs and images from a caller are worked on in a worker thread (src/dalux/sandbox.ts): a crafted file can neither take
// the process's memory nor hold up its event loop. The first filter in src/dalux/pdf.ts refuses the known ways of
// hiding a large unpacked size; whatever it misses is held by the worker's limits. All files are built here.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { constants as zlibConstants, createDeflate, deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import jpeg from 'jpeg-js';
import { MAX_PDF_UNPACKED_BYTES, decodeNames, pdfRefusal, pdfText } from '../src/dalux/pdf.js';
import { runSandboxed } from '../src/dalux/sandbox.js';

type Obj = string | { dictionary: string; data: Buffer };

/** A one-page PDF whose page content is object 4, then any extra objects (numbered from 5), with a correct xref. */
function pdfWith(content: Obj, extra: Obj[] = []): Buffer {
  const objects: Obj[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /Contents 4 0 R >>',
    content,
    ...extra,
  ];
  const parts: Buffer[] = [];
  let length = 0;
  const push = (part: string | Buffer) => {
    const bytes = typeof part === 'string' ? Buffer.from(part, 'latin1') : part;
    parts.push(bytes);
    length += bytes.length;
  };
  push('%PDF-1.5\n');
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(length);
    if (typeof body === 'string') {
      push(`${index + 1} 0 obj\n${body}\nendobj\n`);
    } else {
      push(`${index + 1} 0 obj\n${body.dictionary.replace('LENGTH', String(body.data.length))}\nstream\n`);
      push(body.data);
      push('\nendstream\nendobj\n');
    }
  });
  const xref = length;
  push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (const offset of offsets) push(`${String(offset).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}

const TEXT = 'BT /F1 12 Tf 72 720 Td (Hej) Tj ET\n';
/** Page content that says "Hej" and then unpacks to `size` bytes of spaces. */
const bigContent = (size: number) => Buffer.concat([Buffer.from(TEXT, 'latin1'), Buffer.alloc(size, 0x20)]);
const OVER = MAX_PDF_UNPACKED_BYTES + 8 * 1024 * 1024;

/** A zlib stream whose first block is stored and holds `prefix` as it is (so the word shows in the packed bytes). */
async function deflateWithStoredPrefix(prefix: Buffer, rest: Buffer): Promise<Buffer> {
  const deflate = createDeflate({ level: 0 });
  const chunks: Buffer[] = [];
  deflate.on('data', chunk => chunks.push(chunk as Buffer));
  const ended = new Promise(resolve => deflate.on('end', resolve));
  deflate.write(prefix);
  await new Promise<void>(resolve => deflate.flush(() => resolve()));
  await new Promise<void>(resolve => deflate.params(9, zlibConstants.Z_DEFAULT_STRATEGY, () => resolve()));
  deflate.end(rest);
  await ended;
  return Buffer.concat(chunks);
}

const limits = (ms = 30_000) => ({ chars: 10_000, pages: 100, deadline: Date.now() + ms });

describe('the first filter cannot be passed by how the PDF is written', () => {
  it('decodes #-escapes in names', () => {
    expect(decodeNames('/Filter /#46late#44ecode /Length 5')).toBe('/Filter /FlateDecode /Length 5');
  });

  it('refuses the four ways from the review, each unpacking to more than the ceiling', async () => {
    const packed = deflateSync(bigContent(OVER));
    const variants: Record<string, Buffer> = {
      // The filter as an indirect object.
      indirect: pdfWith({ dictionary: '<< /Length LENGTH /Filter 5 0 R >>', data: packed }, ['/FlateDecode']),
      // The filter's name with #-escapes, which the reader decodes.
      escaped: pdfWith({ dictionary: '<< /Length LENGTH /Filter /#46lateDecode >>', data: packed }),
      // Two Flate stages: a few KB that unpack twice.
      twoStages: pdfWith({ dictionary: '<< /Length LENGTH /Filter [/FlateDecode /FlateDecode] >>', data: deflateSync(packed) }),
      // The word endstream inside the packed data (a stored block), with the true /Length.
      endstreamInside: pdfWith({
        dictionary: '<< /Length LENGTH /Filter /FlateDecode >>',
        data: await deflateWithStoredPrefix(Buffer.from(`${TEXT}\nendstream\nendobj\n`, 'latin1'), Buffer.alloc(OVER, 0x20)),
      }),
      // The length as an indirect object.
      indirectLength: pdfWith({ dictionary: `<< /Length 5 0 R /Filter /FlateDecode >>`, data: packed }, [String(packed.length)]),
    };
    expect(variants.twoStages!.length).toBeLessThan(10 * 1024);
    expect(variants.endstreamInside!.includes(Buffer.from('endstream\nendobj', 'latin1'))).toBe(true);
    for (const [name, pdf] of Object.entries(variants)) {
      expect(pdfRefusal(pdf), name).toBe('too_large_unpacked');
      const before = process.memoryUsage();
      expect(await pdfText(pdf, limits()), name).toEqual({ refused: 'too_large_unpacked' });
      // The work was in the worker, and it is gone: the main process holds nothing of it.
      expect(process.memoryUsage().heapUsed - before.heapUsed, name).toBeLessThan(32 * 1024 * 1024);
      expect(process.memoryUsage().arrayBuffers - before.arrayBuffers, name).toBeLessThan(32 * 1024 * 1024);
    }
  }, 120_000);

  it('refuses a stream whose length it cannot read, rather than guessing', () => {
    const data = deflateSync(Buffer.from(TEXT));
    expect(pdfRefusal(pdfWith({ dictionary: '<< /Filter /FlateDecode >>', data }))).toBe('damaged');
    expect(pdfRefusal(pdfWith({ dictionary: '<< /Length 9 0 R /Filter /FlateDecode >>', data }))).toBe('damaged');
    expect(pdfRefusal(pdfWith({ dictionary: '<< /Length 999999 /Filter /FlateDecode >>', data }))).toBe('damaged');
    expect(pdfRefusal(pdfWith({ dictionary: '<< /Length LENGTH /Filter /Crypt >>', data }))).toBe('encrypted');
    expect(pdfRefusal(pdfWith({ dictionary: '<< /Length LENGTH /Filter [/ASCII85Decode /FlateDecode] >>', data }))).toBe('unsupported_compression');
    // An image filter at the end of the chain is not unpacked; the Flate stage in front of it is.
    expect(pdfRefusal(pdfWith('<< /Length 0 >>\nstream\n\nendstream', [{ dictionary: '<< /Length LENGTH /Filter [/FlateDecode /DCTDecode] >>', data }]))).toBeUndefined();
    expect(pdfRefusal(pdfWith({ dictionary: '<< /Length LENGTH /Filter /FlateDecode >>', data }))).toBeUndefined();
  });
});

describe('the worker holds what the first filter misses', () => {
  it('ends a reading that takes more memory than allowed, and the main process keeps none of it', async () => {
    const bomb = pdfWith({ dictionary: '<< /Length LENGTH /Filter /FlateDecode >>', data: deflateSync(bigContent(256 * 1024 * 1024)) });
    const before = process.memoryUsage();
    const result = await pdfText(bomb, limits(), { skipFirstFilter: true, memoryLimitBytes: 64 * 1024 * 1024 });
    expect(result).toEqual({ refused: 'memory' });
    expect(process.memoryUsage().heapUsed - before.heapUsed).toBeLessThan(32 * 1024 * 1024);
  }, 60_000);

  it('reads a normal PDF in the worker', async () => {
    const pdf = pdfWith({ dictionary: '<< /Length LENGTH /Filter /FlateDecode >>', data: deflateSync(Buffer.from(TEXT)) });
    expect(await pdfText(pdf, limits())).toMatchObject({ text: 'Hej', pages: 1, pagesRead: 1 });
  });

  it('does not hold up the event loop while a heavy PDF is read, and stops it at the deadline', async () => {
    // Under the unpacked ceiling, but 100 pages that all draw the same 45 MB of operators: slow to go through.
    const operators = deflateSync(Buffer.concat([Buffer.from(TEXT), Buffer.from('0 0 m 1 1 l S\n'.repeat(3_200_000), 'latin1')]));
    const pages = Array.from({ length: 100 }, () => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>');
    const heavy = pdfWith({ dictionary: '<< /Length LENGTH /Filter /FlateDecode >>', data: operators }, pages);
    const kids = Array.from({ length: 100 }, (_, i) => `${5 + i} 0 R`).join(' ');
    const many = Buffer.from(
      heavy.toString('latin1').replace('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', `<< /Type /Pages /Kids [${kids}] /Count 100 >>`),
      'latin1',
    );
    expect(pdfRefusal(many)).toBeUndefined();
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    const started = Date.now();
    const result = await pdfText(many, limits(1500));
    const took = Date.now() - started;
    delay.disable();
    expect(result).toEqual({ refused: 'time_limit' });
    expect(took).toBeLessThan(3000);
    // The longest the event loop waited, in ms: the work was elsewhere.
    expect(delay.max / 1e6).toBeLessThan(250);
  }, 30_000);

  it('prepares a large photo without holding up the event loop', async () => {
    const width = 4000;
    const height = 3000;
    const photo = jpeg.encode({ width, height, data: Buffer.alloc(width * height * 4, 120) }, 80).data;
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    const outcome = await runSandboxed({ kind: 'image', bytes: photo, maxEdge: 1568 }, { deadline: Date.now() + 20_000 });
    delay.disable();
    expect(outcome.ok).toBe(true);
    expect(outcome.ok && (outcome.value as { width: number }).width).toBe(1568);
    expect(delay.max / 1e6).toBeLessThan(250);
  }, 60_000);

  it('passes our own refusal text out of the worker, and only that', async () => {
    const outcome = await runSandboxed({ kind: 'image', bytes: Buffer.from('GIF89a......'), maxEdge: 1568 }, { deadline: Date.now() + 10_000 });
    expect(outcome).toEqual({ ok: false, reason: 'failed', message: 'Not a JPEG or PNG image.' });
    expect(await runSandboxed({ kind: 'image', bytes: Buffer.from('x'), maxEdge: 1568 }, { deadline: Date.now() - 1 })).toEqual({ ok: false, reason: 'time_limit' });
  });
});

// Showing photos and documents in the conversation (dalux_show_attachments, dalux_show_file): images as MCP image
// content, scaled down and upright, PDFs as text, limits, the key check on the bytes, and that nothing but counts goes
// to the audit log. All data is made up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DaluxClient } from '../src/dalux/client.js';
import { createServer } from '../src/server.js';
import { createDaluxGateway } from '../src/gateway.js';
import { exifOrientation, jpegSize, orient, prepareImage, scaleDown, sniffType } from '../src/dalux/media.js';
import { MAX_PDF_UNPACKED_BYTES, pdfRefusal, pdfText } from '../src/dalux/pdf.js';
import { deflateSync, crc32 } from 'node:zlib';
import { BASE } from './helpers.js';

const ORIGIN = new URL(BASE).origin;
const PROJECT = '100000000000000001';
const KEY = 'tttt-gggg-wwww-vvvv-1';
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('DALUX_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

/** A JPEG of w×h: left half red, right half blue, so orientation and scaling can be checked. */
function jpegOf(width: number, height: number, orientation?: number): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const left = x < width / 2;
      data[i] = left ? 220 : 20;
      data[i + 1] = 20;
      data[i + 2] = left ? 20 : 220;
      data[i + 3] = 255;
    }
  }
  const encoded = jpeg.encode({ width, height, data }, 90).data;
  return orientation ? withExifOrientation(encoded, orientation) : encoded;
}

/** The JPEG with an APP1 Exif segment (big-endian TIFF, one IFD entry: Orientation) right after SOI. */
function withExifOrientation(bytes: Buffer, orientation: number): Buffer {
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10);
  tiff.writeUInt16BE(3, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientation, 18);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([bytes.subarray(0, 2), header, body, bytes.subarray(2)]);
}

function pngOf(width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(128);
  return PNG.sync.write(png);
}

/** A PDF with one page per text, with a correct cross-reference table; `extra` adds a stream object of raw bytes. */
function pdfOf(texts: string | string[], extra?: { dictionary: string; data: Buffer }): Buffer {
  const pages = Array.isArray(texts) ? texts : [texts];
  const objects: Array<string | { dictionary: string; data: Buffer }> = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (const [i, text] of pages.entries()) {
    const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageIds[i]! + 1} 0 R >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  if (extra) objects.push(extra);
  const parts: Buffer[] = [];
  let length = 0;
  const push = (part: string | Buffer) => {
    const bytes = typeof part === 'string' ? Buffer.from(part, 'latin1') : part;
    parts.push(bytes);
    length += bytes.length;
  };
  push('%PDF-1.4\n');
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

/** A PNG with the chunks given inserted right after IHDR. */
function withPngChunks(bytes: Buffer, chunks: Array<[string, Buffer]>): Buffer {
  const made = chunks.map(([type, data]) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  });
  const afterIhdr = 8 + 12 + 13;
  return Buffer.concat([bytes.subarray(0, afterIhdr), ...made, bytes.subarray(afterIhdr)]);
}

function list(items: unknown[]) {
  return { items, metadata: { totalItems: items.length, totalRemainingItems: 0 }, links: [{ rel: 'self', href: 'x', method: 'GET' }] };
}

const download = (n: number, name: string) => `${ORIGIN}/service/FieldBinaryStore/Project/${PROJECT}/Attachment/a${n}/Token/tok${n}/${name}`;

type Route = { json?: unknown; bytes?: Buffer; contentType?: string; status?: number };

function fetchOf(routes: Record<string, Route>) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input).split('?')[0]!;
    const route = routes[url];
    if (!route) return Response.json({ message: 'not found' }, { status: 404 });
    if (route.bytes) {
      return new Response(route.bytes, { status: route.status ?? 200, headers: { 'content-type': route.contentType ?? 'application/octet-stream' } });
    }
    return Response.json(route.json, { status: route.status ?? 200 });
  });
}

function formAttachment(n: number, formId: string, name: string, created: string) {
  return {
    attachmentId: `att-${n}`,
    formId,
    created,
    modified: created,
    deleted: false,
    userDefinedField: { key: 'fk-photo' },
    attachmentData: { mediaFile: { name, fileDownload: download(n, name) } },
  };
}

const big = jpegOf(3000, 2000, 6);
const small = jpegOf(400, 300);
const snapshot = pngOf(200, 100);
const pdf = pdfOf('Railing on level 2 is loose');

function formRoutes(extra: Record<string, Route> = {}): Record<string, Route> {
  return {
    [`${BASE}/1.3/projects/${PROJECT}/forms/f1`]: {
      json: {
        data: {
          formId: 'f1',
          userDefinedFields: { items: [{ key: 'fk-photo', name: 'Photos of the defect', values: [] }] },
          location: { locationImages: [{ name: 'level-2.png', fileDownload: download(90, 'level-2.png') }] },
        },
      },
    },
    [`${BASE}/2.1/projects/${PROJECT}/forms/attachments`]: {
      json: list([
        formAttachment(1, 'f1', 'railing.jpg', '2026-11-02T08:00:00Z'),
        formAttachment(2, 'f1', 'close-up.jpg', '2026-11-02T08:01:00Z'),
        formAttachment(3, 'f1', 'report.pdf', '2026-11-02T08:02:00Z'),
        formAttachment(4, 'f1', 'notes.docx', '2026-11-02T08:03:00Z'),
        formAttachment(5, 'other-form', 'elsewhere.jpg', '2026-11-02T08:04:00Z'),
      ]),
    },
    [download(1, 'railing.jpg')]: { bytes: big, contentType: 'image/jpeg' },
    [download(2, 'close-up.jpg')]: { bytes: small, contentType: 'image/jpeg' },
    [download(3, 'report.pdf')]: { bytes: pdf, contentType: 'application/pdf' },
    [download(4, 'notes.docx')]: { bytes: Buffer.from('PK\u0003\u0004 not really a document'), contentType: 'application/octet-stream' },
    [download(90, 'level-2.png')]: { bytes: snapshot, contentType: 'image/png' },
    ...extra,
  };
}

function gatewayOf(routes: Record<string, Route>, audit?: (record: unknown) => void, apiKey = KEY) {
  const fetchImpl = fetchOf(routes);
  const gw = createDaluxGateway({
    apiKey,
    baseUrl: BASE,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxAttempts: 1,
    policy: { licensePrecheck: false, ...(audit ? { audit } : {}) },
  });
  return { gw, fetchImpl };
}

function decodeShown(data: string): { width: number; height: number; pixel: (x: number, y: number) => number[] } {
  const raw = jpeg.decode(Buffer.from(data, 'base64'), { useTArray: true });
  return {
    width: raw.width,
    height: raw.height,
    pixel: (x, y) => [...raw.data.subarray((y * raw.width + x) * 4, (y * raw.width + x) * 4 + 3)],
  };
}

describe('images', () => {
  it('reads the EXIF orientation and knows a file by its bytes', () => {
    expect(exifOrientation(jpegOf(8, 8, 6))).toBe(6);
    expect(exifOrientation(jpegOf(8, 8))).toBe(1);
    expect(sniffType(jpegOf(8, 8))).toBe('jpeg');
    expect(sniffType(pngOf(2, 2))).toBe('png');
    expect(sniffType(pdfOf('x'))).toBe('pdf');
    expect(sniffType(Buffer.from('GIF89a'))).toBe('gif');
    expect(sniffType(Buffer.from('hello'))).toBe('unknown');
  });

  it('turns a photo upright, scales it to the long edge and drops its metadata', () => {
    const prepared = prepareImage(big, 1568);
    // Orientation 6: the 3000×2000 photo stands upright as 2000×3000, scaled to 1045×1568.
    expect(prepared.mimeType).toBe('image/jpeg');
    expect([prepared.width, prepared.height]).toEqual([1045, 1568]);
    expect([prepared.originalWidth, prepared.originalHeight]).toEqual([2000, 3000]);
    expect(exifOrientation(prepared.bytes)).toBe(1);
    expect(Buffer.from(prepared.bytes).includes(Buffer.from('Exif'))).toBe(false);
    // Rotated clockwise: the red left half is now on top.
    const shown = decodeShown(Buffer.from(prepared.bytes).toString('base64'));
    expect(shown.pixel(500, 100)[0]).toBeGreaterThan(150);
    expect(shown.pixel(500, 1400)[2]).toBeGreaterThan(150);
    expect(prepared.bytes.byteLength).toBeLessThanOrEqual(1024 * 1024);
  });

  it('decodes and encodes a small PNG again, without any of its text, Exif or XMP', () => {
    const gps = Buffer.concat([Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]), Buffer.from('GPSLatitude 55.6761', 'latin1')]);
    const tagged = withPngChunks(snapshot, [
      ['tEXt', Buffer.from('Author\u0000Sara Opdigtet', 'latin1')],
      ['iTXt', Buffer.from('XML:com.adobe.xmp\u0000\u0000\u0000\u0000\u0000<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:Description xmlns:xap="http://ns.adobe.com/xap/1.0/"/></x:xmpmeta>', 'latin1')],
      ['zTXt', Buffer.concat([Buffer.from('Comment\u0000\u0000', 'latin1'), deflateSync(Buffer.from('site notes'))])],
      ['eXIf', gps],
    ]);
    expect(PNG.sync.read(tagged).width).toBe(200);
    const prepared = prepareImage(tagged);
    expect(prepared.mimeType).toBe('image/png');
    expect([prepared.width, prepared.height]).toEqual([200, 100]);
    const out = Buffer.from(prepared.bytes);
    for (const marker of ['tEXt', 'iTXt', 'zTXt', 'eXIf', 'Sara', 'GPSLatitude', 'ns.adobe.com/xap', 'xmpmeta']) {
      expect(out.includes(Buffer.from(marker, 'latin1')), marker).toBe(false);
    }
    // The same pixels.
    expect(Buffer.from(PNG.sync.read(out).data).equals(Buffer.from(PNG.sync.read(snapshot).data))).toBe(true);
  });

  it('refuses an image over the size it can decode as too large, from its header', () => {
    // A JPEG frame header that says 8000×6000 (48 MP), with nothing after it.
    const header = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x17, 0x70, 0x1f, 0x40, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
    expect(jpegSize(header)).toEqual({ width: 8000, height: 6000 });
    expect(() => prepareImage(header)).toThrow(/too large to show \(48 megapixels; the limit is 24\)/);
    expect(jpegSize(jpegOf(40, 30))).toEqual({ width: 40, height: 30 });
    const bigPng = Buffer.from(snapshot);
    bigPng.writeUInt32BE(8000, 16);
    bigPng.writeUInt32BE(6000, 20);
    expect(() => prepareImage(bigPng)).toThrow(/too large to show/);
  });

  it('refuses what is not a JPEG or PNG', () => {
    expect(() => prepareImage(Buffer.from('GIF89a........'))).toThrow(/Not a JPEG or PNG/);
    expect(() => prepareImage(Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2]))).toThrow(/could not be read/);
  });

  it('scales by area and orients each of the eight ways', () => {
    const source = { width: 4, height: 2, data: new Uint8Array(4 * 2 * 4).map((_, i) => i) };
    expect(scaleDown(source, 8)).toBe(source);
    const scaled = scaleDown(source, 2);
    expect([scaled.width, scaled.height]).toEqual([2, 1]);
    for (let o = 1; o <= 8; o += 1) {
      const turned = orient(source, o);
      expect(turned.width * turned.height).toBe(8);
      expect(turned.width).toBe(o >= 5 ? 2 : 4);
    }
  });

  const limits = (chars: number, pages = 100) => ({ chars, pages, deadline: Date.now() + 30_000 });

  it('reads the text of a PDF page by page and stops at the limit', async () => {
    const whole = await pdfText(pdf, limits(10_000));
    expect(whole && 'text' in whole ? whole.text : '').toContain('Railing on level 2 is loose');
    expect(whole).toMatchObject({ pages: 1, pagesRead: 1, truncated: false });
    const three = pdfOf(['First page', 'Second page', 'Third page']);
    const cut = await pdfText(three, limits(15));
    // The first page fills the limit, so the other two are never read.
    expect(cut).toMatchObject({ pages: 3, pagesRead: 1, truncated: true });
    expect(cut && 'text' in cut ? cut.text.length : 99).toBeLessThanOrEqual(15);
    const fewPages = await pdfText(three, limits(10_000, 2));
    expect(fewPages).toMatchObject({ pages: 3, pagesRead: 2, truncated: true });
    expect(fewPages && 'text' in fewPages ? fewPages.text : '').not.toContain('Third page');
    expect(await pdfText(Buffer.from('%PDF-broken'), limits(100))).toBeUndefined();
  });

  it('refuses a small PDF that unpacks to more than the limit before the reader sees it', async () => {
    const packed = deflateSync(Buffer.alloc(MAX_PDF_UNPACKED_BYTES + 1024 * 1024));
    const bomb = pdfOf('Harmless', { dictionary: '<< /Length LENGTH /Filter /FlateDecode >>', data: packed });
    expect(bomb.length).toBeLessThan(200 * 1024);
    expect(pdfRefusal(bomb)).toBe('too_large_unpacked');
    expect(await pdfText(bomb, limits(10_000))).toEqual({ refused: 'too_large_unpacked' });
    // Spread over many streams, the total counts.
    const half = deflateSync(Buffer.alloc(MAX_PDF_UNPACKED_BYTES / 2 + 1024));
    const two = Buffer.concat([
      pdfOf('Harmless', { dictionary: '<< /Length LENGTH /Filter /FlateDecode >>', data: half }),
      Buffer.from(`9 0 obj\n<< /Length ${half.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      half,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
    expect(pdfRefusal(two)).toBe('too_large_unpacked');
    // A packed stream inside the limit is fine, and the text is read.
    const fine = pdfOf('Harmless', { dictionary: '<< /Length LENGTH /Filter /FlateDecode >>', data: deflateSync(Buffer.alloc(1024)) });
    expect(pdfRefusal(fine)).toBeUndefined();
    expect(await pdfText(fine, limits(10_000))).toMatchObject({ text: expect.stringContaining('Harmless') });
  });

  it('refuses a PDF it cannot bound: LZW or run-length, a damaged stream, encryption', () => {
    const withStream = (dictionary: string, data: Buffer) => pdfOf('x', { dictionary, data });
    expect(pdfRefusal(withStream('<< /Length LENGTH /Filter /LZWDecode >>', Buffer.from('abc')))).toBe('unsupported_compression');
    expect(pdfRefusal(withStream('<< /Length LENGTH /Filter [/RunLengthDecode] >>', Buffer.from('abc')))).toBe('unsupported_compression');
    expect(pdfRefusal(withStream('<< /Length LENGTH /Filter /FlateDecode >>', Buffer.from('not deflate at all')))).toBe('damaged');
    expect(pdfRefusal(Buffer.from(pdfOf('x').toString('latin1').replace('/Root 1 0 R', '/Root 1 0 R /Encrypt 9 0 R'), 'latin1'))).toBe('encrypted');
  });
});

describe('dalux_show_attachments through the gateway', () => {
  it('shows the photos of a form as images, the PDF as text, and lists the rest', async () => {
    const records: Array<Record<string, unknown>> = [];
    const { gw } = gatewayOf(formRoutes(), record => void records.push(record as Record<string, unknown>));
    const result = await gw.callTool('show_attachments', { projectId: PROJECT, formId: 'f1' });
    expect(result.isError).toBeFalsy();
    const data = result.structuredContent as {
      attachments: Array<{ attachmentId: string; shown: unknown; reason?: string; fieldName?: string; width?: number }>;
      shownImages: number;
      shownDocuments: number;
      notShown: number;
    };
    expect(data.attachments.map(a => a.attachmentId)).toEqual(['att-1', 'att-2', 'att-3', 'att-4', 'location-1']);
    expect(data.attachments.map(a => a.shown)).toEqual(['image', 'image', 'text', false, 'image']);
    expect(data.attachments[0]!.fieldName).toBe('Photos of the defect');
    expect(data.attachments[3]!.reason).toMatch(/format not shown/);
    expect([data.shownImages, data.shownDocuments, data.notShown]).toEqual([3, 1, 1]);

    // The data as JSON in the text holds no image bytes; the images come in `shown`, each behind a caption.
    expect(JSON.stringify(result.content)).not.toContain('/9j/');
    const shown = result.shown ?? [];
    expect(shown.map(block => block.type)).toEqual(['text', 'image', 'text', 'image', 'text', 'text', 'image']);
    expect(shown[0]).toMatchObject({ type: 'text' });
    expect((shown[0] as { text: string }).text).toContain('railing.jpg');
    expect((shown[4] as { text: string }).text).toContain('Railing on level 2 is loose');
    const first = shown[1] as { data: string; mimeType: string };
    expect(first.mimeType).toBe('image/jpeg');
    expect(decodeShown(first.data).height).toBe(1568);
    // The PNG snapshot is small, so it stays a PNG (decoded and encoded again: the same pixels, no other chunks).
    const last = shown[6] as { data: string; mimeType: string };
    expect(last.mimeType).toBe('image/png');
    expect(Buffer.from(last.data, 'base64').equals(snapshot)).toBe(true);

    // The audit log: counts and sizes, never a file name or content.
    const finish = records.find(record => record.action === 'finish')!;
    expect(finish.details).toMatchObject({ shownImages: 3, shownDocuments: 1, notShown: 1 });
    expect(JSON.stringify(records)).not.toMatch(/railing|close-up|report\.pdf|Railing on level/);
  });

  it('stops at maxImages and says how to get the rest', async () => {
    const { gw, fetchImpl } = gatewayOf(formRoutes());
    const result = await gw.callTool('show_attachments', { projectId: PROJECT, formId: 'f1', maxImages: 1, includeDocuments: false });
    const data = result.structuredContent as { attachments: Array<{ shown: unknown; reason?: string }>; note: string };
    expect(data.attachments.map(a => a.shown)).toEqual(['image', false, false, false, false]);
    expect(data.attachments[1]!.reason).toBe('image limit reached');
    expect(data.attachments[2]!.reason).toBe('documents not asked for');
    expect(data.note).toMatch(/attachmentIds/);
    // A photo over the limit is not downloaded at all.
    const fetched = fetchImpl.mock.calls.map(call => String(call[0]));
    expect(fetched.some(url => url.includes('close-up'))).toBe(false);
    expect(fetched.some(url => url.includes('report.pdf'))).toBe(false);
  });

  it('shows only the attachments asked for', async () => {
    const { gw } = gatewayOf(formRoutes());
    const result = await gw.callTool('show_attachments', { projectId: PROJECT, formId: 'f1', attachmentIds: ['att-2', 'nope'] });
    const data = result.structuredContent as { attachments: Array<{ attachmentId: string }>; note: string };
    expect(data.attachments.map(a => a.attachmentId)).toEqual(['att-2']);
    expect(data.note).toMatch(/1 of the given attachmentIds were not found/);
    expect((result.shown ?? []).filter(block => block.type === 'image')).toHaveLength(1);
  });

  it('shows the photos of a task', async () => {
    const { gw } = gatewayOf({
      [`${BASE}/3.4/projects/${PROJECT}/tasks/t1`]: { json: { data: { taskId: 't1', subject: 'Loose railing' } } },
      [`${BASE}/1.1/projects/${PROJECT}/tasks/attachments`]: {
        json: list([
          { data: { attachmentId: 'ta-1', taskId: 't1', created: '2026-11-03T09:00:00Z', mediaFile: { name: 'defect.jpg', fileDownload: download(7, 'defect.jpg') } } },
          { data: { attachmentId: 'ta-2', taskId: 't2', created: '2026-11-03T09:00:00Z', mediaFile: { name: 'other.jpg', fileDownload: download(8, 'other.jpg') } } },
        ]),
      },
      [download(7, 'defect.jpg')]: { bytes: small, contentType: 'image/jpeg' },
    });
    const result = await gw.callTool('show_attachments', { projectId: PROJECT, taskId: 't1' });
    const data = result.structuredContent as { taskId: string; attachments: Array<{ attachmentId: string; shown: unknown }> };
    expect(data.taskId).toBe('t1');
    expect(data.attachments).toEqual([expect.objectContaining({ attachmentId: 'ta-1', shown: 'image', width: 400, height: 300 })]);
  });

  it('needs exactly one of taskId and formId, and a task or form that exists', async () => {
    const { gw } = gatewayOf(formRoutes());
    const neither = await gw.callTool('show_attachments', { projectId: PROJECT });
    expect(neither.isError).toBe(true);
    expect(neither.content[0]!.text).toContain('Give either taskId or formId.');
    const both = await gw.callTool('show_attachments', { projectId: PROJECT, taskId: 't1', formId: 'f1' });
    expect(both.isError).toBe(true);
    const missing = await gw.callTool('show_attachments', { projectId: PROJECT, formId: 'missing' });
    expect(missing.isError).toBe(true);
    expect(missing.shown).toBeUndefined();
  });

  it('withholds a file whose bytes hold the whole key', async () => {
    const leaky = Buffer.concat([small, Buffer.from(KEY)]);
    const { gw } = gatewayOf(formRoutes({ [download(2, 'close-up.jpg')]: { bytes: leaky, contentType: 'image/jpeg' } }));
    const result = await gw.callTool('show_attachments', { projectId: PROJECT, formId: 'f1', attachmentIds: ['att-2'] });
    const data = result.structuredContent as { attachments: Array<{ shown: unknown; reason?: string }> };
    expect(data.attachments[0]).toMatchObject({ shown: false, reason: expect.stringMatching(/withheld/) });
    expect(result.shown ?? []).toEqual([]);
  });

  it('passes image data on unchanged while the text around it is redacted', async () => {
    // The file name holds the key: its caption is redacted, the image next to it is not touched.
    const name = `photo-${KEY}.jpg`;
    const routes = formRoutes();
    routes[`${BASE}/2.1/projects/${PROJECT}/forms/attachments`] = { json: list([formAttachment(2, 'f1', name, '2026-11-02T08:01:00Z')]) };
    routes[download(2, name)] = { bytes: small, contentType: 'image/jpeg' };
    const { gw } = gatewayOf(routes);
    const result = await gw.callTool('show_attachments', { projectId: PROJECT, formId: 'f1' });
    expect(JSON.stringify(result)).not.toContain(KEY);
    const image = (result.shown ?? []).find(block => block.type === 'image') as { data: string };
    expect(image.data).toBe(Buffer.from(prepareImage(small).bytes).toString('base64'));
  });
});

describe('dalux_show_file through the gateway', () => {
  const area = { projectId: PROJECT, fileAreaId: 'fa1', fileId: 'x1' };
  const fileBase = `${BASE}/5.0/projects/${PROJECT}/file_areas/fa1/files/x1`;
  const content = `${BASE}/2.0/projects/${PROJECT}/file_areas/fa1/files/x1/revisions/r1/content`;
  const metadata = (fileName: string) => ({ json: { data: { fileId: 'x1', fileRevisionId: 'r1', fileName, fileSize: 1000 } } });

  it('shows a PDF as its text', async () => {
    const { gw } = gatewayOf({ [fileBase]: metadata('description.pdf'), [content]: { bytes: pdf, contentType: 'application/pdf' } });
    const result = await gw.callTool('show_file', area);
    expect(result.structuredContent).toMatchObject({ fileRevisionId: 'r1', fileName: 'description.pdf', shown: 'text', pages: 1 });
    expect((result.shown ?? [])[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Railing on level 2 is loose') });
  });

  it('shows an image as an image', async () => {
    const { gw } = gatewayOf({ [fileBase]: metadata('site.jpg'), [content]: { bytes: big, contentType: 'image/jpeg' } });
    const result = await gw.callTool('show_file', { ...area, maxEdge: 800 });
    expect(result.structuredContent).toMatchObject({ shown: 'image', width: 533, height: 800 });
    expect((result.shown ?? []).map(block => block.type)).toEqual(['text', 'image']);
  });

  it('points to a link for a format it does not show', async () => {
    const { gw } = gatewayOf({ [fileBase]: metadata('model.ifc'), [content]: { bytes: Buffer.from('ISO-10303-21;'), contentType: 'application/octet-stream' } });
    const result = await gw.callTool('show_file', area);
    expect(result.structuredContent).toMatchObject({ shown: false, note: expect.stringContaining('dalux_get_file_link') });
    expect(result.shown).toEqual([]);
  });
});

describe('dalux_show_attachments on the MCP server', () => {
  it('returns the images as MCP image content after the data', async () => {
    const fetchImpl = fetchOf(formRoutes());
    const client = new DaluxClient({ apiKey: KEY, fetchImpl: fetchImpl as unknown as typeof fetch, maxAttempts: 1 });
    process.env.DALUX_LICENSE_PRECHECK = 'false';
    const server = createServer({ client });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
    const result = (await mcp.callTool({
      name: 'dalux_show_attachments',
      arguments: { projectId: PROJECT, formId: 'f1', attachmentIds: ['att-2'] },
    })) as { content: Array<{ type: string; data?: string; mimeType?: string; text?: string }> };
    expect(result.content.map(block => block.type)).toEqual(['text', 'text', 'text', 'image']);
    expect(result.content[0]!.text).toContain('"shownImages":1');
    expect(result.content[3]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
    await mcp.close();
  });
});

// What goes back to the caller is matched against whole secrets only (docs/security.md, "Threat model"). Dalux's data is passed
// on as it came: a text that only shares some characters with the key is ordinary data, so nothing in it is replaced
// and nothing is withheld, and the answer is the same whatever the key of the instance. That holds for a result, an
// error text, a downloaded file, a streamed file (also over a chunk boundary), its name, type and size, and the ids a
// host is asked to link. The whole key, in each of its forms, is still removed, and audit records still have every
// piece of it redacted.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STREAM_KEY_REFUSED } from '../src/dalux/client.js';
import { FALLBACK_FILE_NAME } from '../src/dalux/file-links.js';
import { FRAGMENT_LENGTH, redactDeep, SecretRedactor } from '../src/errors.js';
import { createDaluxGateway, type FileLinkRequest } from '../src/gateway.js';
import { BASE } from './helpers.js';

/** Vendor-like keys that our own texts share nothing with. The second has a quote, a backslash and a slash. */
const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU'; // gitleaks:allow
const OTHER_KEY = 'Hd3Lc8yRn4TbWm9Kv2Xp7qZUeQ1sGf6J'; // gitleaks:allow
const ODD_KEY = 'Zq7"pX2\\vK9/mWb4+TnR8=yLc3';
const MARKER = '‹redacted›';
const PROJECT = '100000000000000001';
const FILE = { projectId: PROJECT, fileAreaId: '42', fileId: '99' };
const META = `${BASE}/5.0/projects/${PROJECT}/file_areas/42/files/99`;
const CONTENT = `${BASE}/2.0/projects/${PROJECT}/file_areas/42/files/99/revisions/7/content`;
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('DALUX_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Every piece of FRAGMENT_LENGTH characters of a value. */
function pieces(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + FRAGMENT_LENGTH <= value.length; i += 1) out.push(value.slice(i, i + FRAGMENT_LENGTH));
  return out;
}

interface Upstream {
  task?: unknown;
  file?: { chunks: Uint8Array[]; headers?: Record<string, string> };
  metadata?: Record<string, unknown>;
  bytes?: Uint8Array;
}

/** A body that sends the given chunks, one per read. */
function chunked(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]!);
      else controller.close();
    },
  });
}

function gatewayFor(apiKey: string, upstream: Upstream = {}, extra: { records?: unknown[]; fileLinks?: (file: FileLinkRequest) => Promise<{ url: string; expiresAt: string }> } = {}) {
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input).split('?')[0] ?? '';
    if (url === `${BASE}/5.0/projects/${PROJECT}`) {
      return json({ data: { projectId: PROJECT, projectName: 'Example build', modules: [{ type: 'box', tier: 'pro' }] } });
    }
    if (url === META) {
      return json({ data: { fileId: '99', fileRevisionId: '7', fileName: 'Plan A.pdf', fileSize: 11, fileType: 'drawing', ...upstream.metadata } });
    }
    if (url === CONTENT && upstream.file) {
      return new Response(chunked(upstream.file.chunks), { status: 200, headers: { 'content-type': 'application/pdf', ...upstream.file.headers } });
    }
    if (url === CONTENT && upstream.bytes) {
      return new Response(upstream.bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    if (/\/tasks\/[^/]+$/.test(url)) return json({ data: upstream.task ?? {} });
    return json({ message: 'no stub' }, 404);
  }) as typeof fetch;
  return createDaluxGateway({
    apiKey,
    baseUrl: BASE,
    fetchImpl,
    maxAttempts: 1,
    ...(extra.fileLinks ? { fileLinks: extra.fileLinks } : {}),
    policy: { licensePrecheck: false, ...(extra.records ? { audit: (record: unknown) => void extra.records!.push(record) } : {}) },
  });
}

const getTask = (gw: ReturnType<typeof gatewayFor>) => gw.callTool('get_task', { projectId: PROJECT, taskId: 't1' });

async function readAll(body: ReadableStream<Uint8Array>): Promise<{ text: string; error?: string }> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
  } catch (error) {
    return { text: Buffer.concat(parts).toString('latin1'), error: (error as Error).message };
  }
  return { text: Buffer.concat(parts).toString('latin1') };
}

describe('an answer that holds a piece of the key', () => {
  it('is passed on unchanged, as data and as text', async () => {
    const task = {
      taskId: 't1',
      subject: `${KEY.slice(0, 6)} ${KEY.slice(5, 17)} ${KEY.slice(0, -1)} ${KEY.slice(1)}`,
      [KEY.slice(3, 9)]: KEY.slice(10, 16),
      lines: pieces(KEY),
    };
    const result = await getTask(gatewayFor(KEY, { task }));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ data: task });
    expect(result.content[0]?.text.endsWith(JSON.stringify(result.structuredContent))).toBe(true);
    expect(JSON.stringify(result)).not.toContain(MARKER);
  });

  it('is the same answer whatever the key of the instance', async () => {
    // Many short values that share five characters with the key; one of them shares six.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const values = [...alphabet].map(next => `${KEY.slice(0, 5)}${next}`);
    expect(values.filter(value => KEY.includes(value))).toHaveLength(1);
    const task = { taskId: 't1', subject: values.join(' '), values };
    const result = await getTask(gatewayFor(KEY, { task }));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ data: task });
    expect(result).toEqual(await getTask(gatewayFor(OTHER_KEY, { task })));
  });

  it('is not changed in an error text either: an unknown tool and an unknown field are named as they came', async () => {
    const piece = KEY.slice(4, 12);
    for (const call of [
      (gw: ReturnType<typeof gatewayFor>) => gw.callTool(`get_task_${piece}`, {}),
      (gw: ReturnType<typeof gatewayFor>) => gw.callTool('get_task', { projectId: PROJECT, taskId: 't1', [piece]: 1 }),
    ]) {
      const result = await call(gatewayFor(KEY));
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain(piece);
      expect(JSON.stringify(result)).not.toContain(MARKER);
      expect(result).toEqual(await call(gatewayFor(OTHER_KEY)));
    }
  });
});

describe('the whole key', () => {
  it('is still removed in each of its forms, from values, keys and texts', async () => {
    for (const key of [KEY, ODD_KEY]) {
      const encoded = encodeURIComponent(key);
      const escaped = JSON.stringify(key).slice(1, -1);
      const task = {
        raw: `before ${key} after`,
        url: `https://files.example/?k=${encoded}`,
        json: JSON.stringify({ k: key }),
        [key]: 1,
        deeper: [{ value: key }],
      };
      const result = await getTask(gatewayFor(key, { task }));
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({
        data: {
          raw: `before ${MARKER} after`,
          url: `https://files.example/?k=${MARKER}`,
          json: `{"k":"${MARKER}"}`,
          [MARKER]: 1,
          deeper: [{ value: MARKER }],
        },
      });
      const serialised = JSON.stringify(result);
      for (const form of [key, encoded, escaped]) expect(serialised).not.toContain(form);
    }
  });

  it('is still removed from an error text', async () => {
    const result = await gatewayFor(KEY).callTool(`get_task ${KEY}`, {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(MARKER);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});

describe('a downloaded file', () => {
  const download = (gw: ReturnType<typeof gatewayFor>) =>
    gw.callTool('download_file', { ...FILE, fileRevisionId: '7' });

  it('that only shares some bytes with the key is returned as it came', async () => {
    const bytes = Buffer.from(`head ${KEY.slice(0, 6)} ${KEY.slice(2, 14)} ${KEY.slice(0, -1)} tail`, 'latin1');
    const result = await download(gatewayFor(KEY, { bytes }));
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ encoding: 'base64', content: bytes.toString('base64') });
    expect(result).toEqual(await download(gatewayFor(OTHER_KEY, { bytes })));
  });

  it('that holds the whole key is still refused', async () => {
    const result = await download(gatewayFor(KEY, { bytes: Buffer.from(`head ${KEY} tail`, 'latin1') }));
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(KEY.slice(0, 6));
  });
});

describe('a streamed file', () => {
  const request = { ...FILE, fileRevisionId: '7' };
  const enc = (text: string) => new TextEncoder().encode(text);

  async function stream(key: string, chunks: Uint8Array[], headers?: Record<string, string>, metadata?: Record<string, unknown>) {
    const opened = await gatewayFor(key, { file: { chunks, ...(headers ? { headers } : {}) }, ...(metadata ? { metadata } : {}) }).openFile(request);
    if (!opened.ok) throw new Error(`not opened: ${JSON.stringify(opened.result)}`);
    return { opened, ...(await readAll(opened.body)) };
  }

  it('that only holds a piece of the key comes through whole, also when the piece is split over a chunk boundary', async () => {
    for (const piece of [KEY.slice(3, 9), KEY.slice(2, 14), KEY.slice(0, -1), KEY.slice(1)]) {
      const text = `${'a'.repeat(30)}${piece}${'b'.repeat(30)}`;
      const splits = [
        [enc(text)],
        [enc(text.slice(0, 33)), enc(text.slice(33))],
        [enc(text.slice(0, 30 + piece.length - 1)), enc(text.slice(30 + piece.length - 1))],
        [...text].map(enc),
      ];
      for (const chunks of splits) {
        for (const key of [KEY, OTHER_KEY]) {
          const { text: got, error } = await stream(key, chunks);
          expect(error, piece).toBeUndefined();
          expect(got, piece).toBe(text);
        }
      }
    }
  });

  it('that holds the whole key stops before any of it is passed on, also when the key is split over a chunk boundary', async () => {
    for (const key of [KEY, ODD_KEY]) {
      for (const form of [key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)]) {
        for (const at of [1, 6, form.length >> 1, form.length - 1]) {
          const { text, error } = await stream(key, [enc(`${'a'.repeat(30)}${form.slice(0, at)}`), enc(`${form.slice(at)}${'b'.repeat(30)}`)]);
          expect(error, `${form} at ${at}`).toBe(STREAM_KEY_REFUSED);
          // Only the bytes before the key went on.
          expect(text, `${form} at ${at}`).toMatch(/^a*$/);
        }
      }
    }
  });

  it('keeps a name, type and size that only share a piece with the key, and replaces those that hold it', async () => {
    const piece = KEY.slice(0, -1);
    const kept = await stream(KEY, [enc('x')], { 'content-type': `application/pdf; name=${piece}` }, { fileName: `${piece}.pdf` });
    expect(kept.opened.ok && kept.opened.fileName).toBe(`${piece}.pdf`);
    expect(kept.opened.ok && kept.opened.contentType).toBe(`application/pdf; name=${piece}`);
    const replaced = await stream(KEY, [enc('x')], { 'content-type': `application/pdf; name=${KEY}` }, { fileName: `${KEY}.pdf` });
    expect(replaced.opened.ok && replaced.opened.fileName).toBe(FALLBACK_FILE_NAME);
    expect(replaced.opened.ok && replaced.opened.contentType).toBe('application/octet-stream');

    const DIGITS = '9384127650123456';
    const sized = await stream(DIGITS, [enc('x')], { 'content-length': '93841276' });
    expect(sized.opened.ok && sized.opened.sizeBytes).toBe(93841276);
    const unsized = await stream(DIGITS, [enc('x')], { 'content-length': DIGITS });
    expect(unsized.opened.ok && unsized.opened.sizeBytes).toBeUndefined();
  });
});

describe('a file link', () => {
  it('is asked for ids that only share a piece with the key, as they came', async () => {
    const asked: FileLinkRequest[] = [];
    const fileLinks = async (file: FileLinkRequest) => {
      asked.push(file);
      return { url: 'https://host.example/f/token', expiresAt: '2030-01-01T00:00:00.000Z' };
    };
    const revision = KEY.slice(0, 12);
    const gw = gatewayFor(KEY, { metadata: { fileRevisionId: revision } }, { fileLinks });
    const result = await gw.callTool('get_file_link', FILE);
    expect(result.isError).toBeUndefined();
    expect(asked).toEqual([{ ...FILE, fileRevisionId: revision }]);
  });

  it('is not asked for ids that hold the whole key', async () => {
    const fileLinks = vi.fn(async () => ({ url: 'https://host.example/f/token', expiresAt: '2030-01-01T00:00:00.000Z' }));
    const gw = gatewayFor(KEY, { metadata: { fileRevisionId: KEY } }, { fileLinks });
    const result = await gw.callTool('get_file_link', FILE);
    expect(result.isError).toBe(true);
    expect(fileLinks).not.toHaveBeenCalled();
  });
});

describe('audit records', () => {
  it('still have every piece of the key redacted: they never go back to the caller', async () => {
    const records: unknown[] = [];
    const piece = KEY.slice(4, 12);
    const gw = gatewayFor(KEY, { task: { taskId: 't1' } }, { records });
    await gw.callTool('get_task', { projectId: PROJECT, taskId: 't1' }, { caller: `person ${piece}`, requestId: 'r1' });
    await gw.callTool(`get_task_${piece}`, {}, { caller: 'person-1', requestId: 'r2' });
    expect(records.length).toBeGreaterThan(2);
    const written = JSON.stringify(records);
    expect(written).toContain(MARKER);
    expect(pieces(KEY).filter(part => written.includes(part))).toEqual([]);
  });
});

describe('SecretRedactor', () => {
  it('matches and redacts whole secrets only; forRecords also takes every piece', () => {
    const redactor = new SecretRedactor().addSecret(KEY);
    const piece = KEY.slice(0, 12);
    expect(redactor.matches(piece)).toBe(false);
    expect(redactor.redact(`a ${piece} b`)).toBe(`a ${piece} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor)).toEqual({ [piece]: [piece] });
    expect(redactor.matches(`a ${KEY} b`)).toBe(true);
    expect(redactor.redact(`a ${KEY} b`)).toBe(`a ${MARKER} b`);

    expect(redactor.forRecords.matches(piece)).toBe(true);
    expect(redactor.forRecords.redact(`a ${piece} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.forRecords.redact(`a ${KEY} b`)).toBe(`a ${MARKER} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor.forRecords)).toEqual({ [MARKER]: [MARKER] });
  });

  it('looks for whole secrets only in bytes, and holds back the longest whole form less one between chunks', () => {
    const redactor = new SecretRedactor().addSecret(ODD_KEY);
    const scanner = redactor.byteScanner();
    const longest = Math.max(...[ODD_KEY, encodeURIComponent(ODD_KEY), JSON.stringify(ODD_KEY).slice(1, -1)].map(form => Buffer.byteLength(form)));
    expect(scanner.keep).toBe(longest - 1);
    for (const part of [ODD_KEY.slice(0, 6), ODD_KEY.slice(0, -1), ODD_KEY.slice(1)]) {
      expect(scanner.matches(Buffer.from(`a ${part} b`, 'latin1')), part).toBe(false);
      expect(redactor.matchesBytes(Buffer.from(`a ${part} b`, 'latin1')), part).toBe(false);
    }
    for (const form of [ODD_KEY, encodeURIComponent(ODD_KEY), JSON.stringify(ODD_KEY).slice(1, -1)]) {
      expect(scanner.matches(Buffer.from(`a ${form} b`, 'latin1')), form).toBe(true);
      expect(redactor.matchesBytes(Buffer.from(`a ${form} b`, 'utf8')), form).toBe(true);
    }
  });

  it('replaces the longer of two secrets first, so one that contains another is removed whole', () => {
    const redactor = new SecretRedactor().addSecret(KEY.slice(0, 16)).addSecret(KEY);
    expect(redactor.redact(`a ${KEY} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.redact(`a ${KEY.slice(0, 16)} b`)).toBe(`a ${MARKER} b`);
  });

  it('matches a derived value whole and never by piece, in records either', () => {
    // Base64 of a public id and the secret: its beginning is known to anyone who knows the id.
    const derived = Buffer.from(`public-client-id:${KEY}`).toString('base64');
    const redactor = new SecretRedactor().addSecret(KEY).addDerived(derived);
    expect(redactor.matches(derived)).toBe(true);
    expect(redactor.redact(`Basic ${derived}`)).toBe(`Basic ${MARKER}`);
    for (const view of [redactor, redactor.forRecords]) {
      for (const part of [derived.slice(0, 12), derived.slice(8, 30), derived.slice(-12)]) {
        expect(view.matches(part), part).toBe(false);
        expect(view.redact(`a ${part} b`), part).toBe(`a ${part} b`);
      }
    }
    // The secret itself is still taken by piece in records.
    expect(redactor.forRecords.matches(KEY.slice(0, 8))).toBe(true);
  });
});

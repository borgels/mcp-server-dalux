// Export without storage: export_quality_plans with an exportLinks hook returns a link only, and openExport builds the
// archive as a stream while it is read. Nothing is written to disk.
import { inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsCalls: string[] = [];

/**
 * Every function of a module, wrapped so that each call is recorded (constructors such as WriteStream too): the
 * callback API, the *Sync functions, streams and the promise API alike. Nothing is left out by name.
 */
function spied(actual: Record<string, unknown>, prefix: string): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const name of Object.keys(actual)) {
    const original = actual[name];
    if (name === 'promises' && original && typeof original === 'object') {
      copy[name] = spied(original as Record<string, unknown>, `${prefix}promises.`);
      continue;
    }
    if (typeof original !== 'function') {
      copy[name] = original;
      continue;
    }
    const fn = original as (...args: unknown[]) => unknown;
    const wrapper = function (this: unknown, ...args: unknown[]) {
      fsCalls.push(`${prefix}${name}`);
      return new.target ? Reflect.construct(fn, args, new.target) : fn.apply(this, args);
    };
    Object.defineProperties(wrapper, Object.getOwnPropertyDescriptors(fn));
    copy[name] = wrapper;
  }
  return copy;
}

vi.mock('node:fs/promises', async importOriginal => {
  const mocked = spied(await importOriginal<Record<string, unknown>>(), 'fs/promises.');
  return { ...mocked, default: mocked };
});
vi.mock('node:fs', async importOriginal => {
  const mocked = spied(await importOriginal<Record<string, unknown>>(), 'fs.');
  return { ...mocked, default: mocked };
});

const { createDaluxGateway } = await import('../src/gateway.js');
const { archiveStream } = await import('../src/export/stream.js');
const { runningExports } = await import('../src/export/concurrency.js');
const { SecretRedactor } = await import('../src/errors.js');
const { EXPORT_FILE_REFUSED, EXPORT_STREAM_INTERRUPTED } = await import('../src/fallbacks.js');
const { tableCrc32 } = await import('../src/export/zip.js');
const { BASE } = await import('./helpers.js');

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU'; // gitleaks:allow
const PROJECT = '900000000000000001';
const ORIGIN = new URL(BASE).origin;
const P = `${BASE}/1.2/projects/${PROJECT}`;
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('DALUX_')) delete process.env[name];
  }
  process.env.DALUX_EXPORT_MAX_TOTAL_BYTES = String(16 * 1024 * 1024);
  fsCalls.length = 0;
});

afterEach(() => {
  process.env = { ...originalEnv };
});

// ---------------------------------------------------------------------------
// A small project: one test plan, two control points, two registrations with three photos.

type Route = { status?: number; json?: unknown; bytes?: Buffer; contentType?: string; delayMs?: number };

const list = (items: unknown[]) => ({ items, metadata: { totalItems: items.length, totalRemainingItems: 0 }, links: [] });
const photoLink = (n: number) => `${ORIGIN}/service/FieldBinaryStore/Project/${PROJECT}/ChecklistAttachment/a${n}/Token/t${n}${'z'.repeat(12)}/p${n}.jpg`;
const photo = (n: number, size = 2048) => Buffer.alloc(size, n);

function fixture(): Record<string, Route> {
  const form = (formId: string, created: string) => ({
    formId,
    type: 'regular',
    number: `KS-${formId}`,
    template: { name: 'Checklist' },
    status: 'closed',
    created,
    modified: created,
    createdBy: { userId: 'u1' },
    deleted: false,
    userDefinedFields: { items: [{ key: 'fk', name: 'Comment', values: [{ text: 'ok' }] }] },
  });
  const attachment = (n: number, formId: string) => ({
    attachmentId: `att-${n}`,
    formId,
    created: `2026-03-0${n}T10:00:00Z`,
    deleted: false,
    userDefinedField: { key: 'fk' },
    attachmentData: { mediaFile: { name: `p${n}.jpg`, fileDownload: photoLink(n) } },
  });
  return {
    [`${P}/testPlans`]: { json: list([{ testPlanId: 'tp1', name: 'Facade' }]) },
    [`${BASE}/1.1/projects/${PROJECT}/testPlanItems`]: {
      json: list([
        { testPlanItemId: 'i1', testPlanId: 'tp1', number: '1', subject: 'First' },
        { testPlanItemId: 'i2', testPlanId: 'tp1', number: '2', subject: 'Second' },
      ]),
    },
    [`${BASE}/1.1/projects/${PROJECT}/testPlanItemZones`]: { json: list([]) },
    [`${P}/testPlanRegistrations`]: {
      json: list([
        { status: 'planned', formId: 'f1', testPlanItemId: 'i1' },
        { status: 'planned', formId: 'f2', testPlanItemId: 'i2' },
      ]),
    },
    [`${BASE}/2.2/projects/${PROJECT}/forms`]: {
      json: list([{ data: form('f1', '2026-03-01T09:00:00Z') }, { data: form('f2', '2026-03-02T09:00:00Z') }]),
    },
    [`${BASE}/2.1/projects/${PROJECT}/forms/attachments`]: {
      json: list([attachment(1, 'f1'), attachment(2, 'f1'), attachment(3, 'f2')]),
    },
    [`${P}/users`]: { json: list([{ data: { userId: 'u1', firstName: 'Test', lastName: 'Person' } }]) },
    [`${BASE}/1.0/projects/${PROJECT}/workpackages`]: { json: list([]) },
    [`${BASE}/5.0/projects/${PROJECT}`]: { json: { data: { projectId: PROJECT, projectName: 'Example build', number: 'EX-1' } } },
    [photoLink(1)]: { bytes: photo(1), contentType: 'image/jpeg' },
    [photoLink(2)]: { bytes: photo(2), contentType: 'image/jpeg' },
    [photoLink(3)]: { bytes: photo(3), contentType: 'image/jpeg' },
  };
}

function fakeFetch(routes: Record<string, Route>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).split('?')[0]!;
    const route = routes[url];
    if (!route) return Response.json({ message: 'not found' }, { status: 404 });
    if (route.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, route.delayMs);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal!.reason);
        });
      });
    }
    if (route.bytes) {
      return new Response(route.bytes, {
        status: route.status ?? 200,
        headers: { 'content-type': route.contentType ?? 'application/octet-stream', 'content-length': String(route.bytes.length) },
      });
    }
    return Response.json(route.json ?? { message: 'error' }, { status: route.status ?? 200 });
  });
}

const HOST_LINK = { url: 'https://host.example.test/export/abc', expiresAt: '2026-01-01T00:10:00.000Z' };

function gatewayFor(routes = fixture(), extra: Record<string, unknown> = {}) {
  const fetchImpl = fakeFetch(routes);
  const exportLinks = vi.fn(async () => HOST_LINK);
  const gw = createDaluxGateway({
    apiKey: KEY,
    baseUrl: BASE,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    retryBaseDelayMs: 0,
    policy: {},
    exportLinks,
    ...extra,
  });
  return { gw, fetchImpl, exportLinks };
}

const REQUEST = { export: 'quality_plans' as const, projectId: PROJECT, kind: 'test' as const, includePhotos: true };

async function readAll(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

interface ZipEntry {
  name: string;
  data: Buffer;
}

/** ZIP reader (central directory), independent of the writer. */
function readZip(buf: Buffer): ZipEntry[] {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(eocd).toBeGreaterThan(-1);
  const count = buf.readUInt16LE(eocd + 10);
  expect(buf.readUInt32LE(eocd + 16) + buf.readUInt32LE(eocd + 12)).toBe(eocd);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    expect(buf.readUInt32LE(offset)).toBe(0x02014b50);
    const method = buf.readUInt16LE(offset + 10);
    const crc = buf.readUInt32LE(offset + 16);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const size = buf.readUInt32LE(offset + 24);
    const nameLength = buf.readUInt16LE(offset + 28);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    expect(buf.readUInt32LE(localOffset)).toBe(0x04034b50);
    expect(buf.readUInt32LE(localOffset + 14), name).toBe(crc);
    const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(start, start + compressedSize);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    expect(data.length, name).toBe(size);
    expect(tableCrc32(data), name).toBe(crc);
    entries.push({ name, data });
    offset += 46 + nameLength + buf.readUInt16LE(offset + 30) + buf.readUInt16LE(offset + 32);
  }
  return entries;
}

const json = (entries: ZipEntry[], name: string) => JSON.parse(entries.find(entry => entry.name === name)!.data.toString('utf8'));
const fetched = (fetchImpl: ReturnType<typeof fakeFetch>) => fetchImpl.mock.calls.map(call => String(call[0]));

// ---------------------------------------------------------------------------

describe('the fs spy', () => {
  it('records calls of every kind: callback, sync, stream and promise API, also through fs.promises', async () => {
    const fs = await import('node:fs');
    const fsPromises = await import('node:fs/promises');
    fsCalls.length = 0;
    fs.existsSync('.');
    fs.stat('.', () => undefined);
    await fs.promises.stat('.');
    await fsPromises.stat('.');
    expect(fsCalls).toEqual(['fs.existsSync', 'fs.stat', 'fs.promises.stat', 'fs/promises.stat']);
    expect(typeof fs.WriteStream).toBe('function');
  });
});

describe('export link (exportLinks)', () => {
  it('returns the host link and gives the host the parameters only; nothing is built or written', async () => {
    const { gw, fetchImpl, exportLinks } = gatewayFor();
    fsCalls.length = 0;
    const result = await gw.callTool('export_quality_plans', { projectId: PROJECT, kind: 'test', plans: ['facade'] });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expect(exportLinks).toHaveBeenCalledTimes(1);
    expect(exportLinks.mock.calls[0]).toEqual([
      { export: 'quality_plans', projectId: PROJECT, kind: 'test', plans: ['facade'], includePhotos: true },
    ]);
    expect(result.structuredContent).toMatchObject({ delivery: 'link', ...HOST_LINK, contentType: 'application/zip', kind: 'test' });
    // No photo, form or attachment is read: only the project and the plan list, to check the filter.
    expect(fetched(fetchImpl).sort()).toEqual([`${BASE}/5.0/projects/${PROJECT}`, `${P}/testPlans`].sort());
    expect(fsCalls).toEqual([]);
  });

  it('refuses a plan filter that matches no plan, and an invalid date, without asking the host', async () => {
    const { gw, exportLinks } = gatewayFor();
    const unmatched = await gw.callTool('export_quality_plans', { projectId: PROJECT, kind: 'test', plans: ['Nope'] });
    expect(unmatched.isError).toBe(true);
    expect(unmatched.content[0]!.text).toContain('No plan with this id or name: Nope');
    const badDate = await gw.callTool('export_quality_plans', { projectId: PROJECT, since: '2026-13-01' });
    expect(badDate.isError).toBe(true);
    expect(exportLinks).not.toHaveBeenCalled();
    // A list that cannot be read (here the inspection plans) is no reason to refuse: the export reports it.
    const partly = await gw.callTool('export_quality_plans', { projectId: PROJECT, plans: ['Nope'] });
    expect(partly.isError).toBeFalsy();
  });

  it('refuses a link the host gives that is not https', async () => {
    const { gw } = gatewayFor(fixture(), { exportLinks: async () => ({ url: 'http://host.example.test/x', expiresAt: 'soon' }) });
    const result = await gw.callTool('export_quality_plans', { projectId: PROJECT });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('did not give a usable link');
  });

  it('does not ask the host for a link when a parameter holds the key', async () => {
    const { gw, exportLinks } = gatewayFor();
    const result = await gw.callTool('export_quality_plans', { projectId: PROJECT, plans: [`x${KEY}`] });
    expect(result.isError).toBe(true);
    expect(exportLinks).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});

describe('openExport', () => {
  it('streams a valid ZIP with the photos and then the index files, and writes nothing to disk', async () => {
    const { gw } = gatewayFor();
    fsCalls.length = 0;
    const opened = await gw.openExport(REQUEST);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.contentType).toBe('application/zip');
    expect(opened.fileName).toMatch(/^dalux-quality-plans-900000000000000001-\d{8}-\d{6}Z\.zip$/);
    const entries = readZip(await readAll(opened.body));
    expect(entries.map(entry => entry.name)).toEqual([
      'photos/test-tp1/f1-1.jpg',
      'photos/test-tp1/f1-2.jpg',
      'photos/test-tp1/f2-1.jpg',
      'index.json',
      'index.csv',
      'registrations.csv',
    ]);
    expect(entries[0]!.data.equals(photo(1))).toBe(true);
    expect(entries[2]!.data.equals(photo(3))).toBe(true);
    const index = json(entries, 'index.json');
    expect(index.summary).toMatchObject({ plans: 1, controlPoints: 2, registrations: 2, photos: 3, photosFailed: 0 });
    expect(index.plans[0].controlPoints[0].registrations[0].photos[0].path).toBe('photos/test-tp1/f1-1.jpg');
    expect(fsCalls).toEqual([]);
    expect(runningExports()).toBe(0);
  });

  it('audits the opening as a call of export_quality_plans and applies the policy', async () => {
    const records: Array<Record<string, unknown>> = [];
    const audit = (record: Record<string, unknown>) => {
      records.push(record);
    };
    const { gw } = gatewayFor(fixture(), { policy: { audit } });
    const opened = await gw.openExport(REQUEST, { caller: 'person@example.test' });
    expect(opened.ok).toBe(true);
    if (opened.ok) await readAll(opened.body);
    expect(records.map(record => [record.tool, record.action])).toEqual([
      ['dalux_export_quality_plans', 'start'],
      ['dalux_export_quality_plans', 'finish'],
    ]);
    expect((records[1]!.details as Record<string, unknown>).delivery).toBe('stream');

    const denied = gatewayFor(fixture(), { policy: { allowedProjectIds: ['900000000000000002'] } });
    const refused = await denied.gw.openExport(REQUEST);
    expect(refused.ok).toBe(false);
    expect(denied.fetchImpl).not.toHaveBeenCalled();

    const disabled = gatewayFor(fixture(), { policy: { disabledTools: ['export_quality_plans'] } });
    expect((await disabled.gw.openExport(REQUEST)).ok).toBe(false);
  });

  it('refuses parameters that are not an export link request', async () => {
    const { gw, fetchImpl } = gatewayFor();
    for (const request of [{ ...REQUEST, export: 'files' }, { ...REQUEST, projectId: 'EX-1' }, { ...REQUEST, extra: 1 }, null]) {
      const opened = await gw.openExport(request as never);
      expect(opened.ok, JSON.stringify(request)).toBe(false);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('gives an error result, not a stream, when no plan list can be read', async () => {
    const routes = fixture();
    delete routes[`${P}/testPlans`];
    const { gw } = gatewayFor(routes);
    const opened = await gw.openExport(REQUEST);
    expect(opened.ok).toBe(false);
    expect(runningExports()).toBe(0);
  });

  it('leaves out a photo that holds the key and redacts the index, and the key never leaves', async () => {
    const routes = fixture();
    routes[photoLink(2)] = { bytes: Buffer.concat([photo(2, 100), Buffer.from(KEY, 'latin1')]), contentType: 'image/jpeg' };
    (routes[`${P}/testPlans`]!.json as { items: Array<{ name: string }> }).items[0]!.name = `Facade ${KEY}`;
    const { gw } = gatewayFor(routes);
    const opened = await gw.openExport(REQUEST);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const bytes = await readAll(opened.body);
    expect(bytes.toString('latin1')).not.toContain(KEY);
    const entries = readZip(bytes);
    expect(entries.map(entry => entry.name)).not.toContain('photos/test-tp1/f1-2.jpg');
    const index = json(entries, 'index.json');
    expect(index.failures).toContainEqual(
      expect.objectContaining({ scope: 'photo', message: 'Left out: the file contains text that matches the API key.' }),
    );
    expect(index.plans[0].name).toBe('Facade ‹redacted›');
  });

  it('keeps the file count limit and marks the archive truncated', async () => {
    process.env.DALUX_EXPORT_MAX_FILES = '1';
    const { gw } = gatewayFor();
    const opened = await gw.openExport(REQUEST);
    if (!opened.ok) throw new Error('not opened');
    const entries = readZip(await readAll(opened.body));
    expect(entries.filter(entry => entry.name.startsWith('photos/'))).toHaveLength(1);
    expect(json(entries, 'index.json').truncated).toBe(true);
  });

  it('keeps the per-file size limit', async () => {
    process.env.DALUX_EXPORT_MAX_FILE_BYTES = '1024';
    const { gw } = gatewayFor();
    const opened = await gw.openExport(REQUEST);
    if (!opened.ok) throw new Error('not opened');
    const entries = readZip(await readAll(opened.body));
    expect(entries.filter(entry => entry.name.startsWith('photos/'))).toHaveLength(0);
    expect(json(entries, 'index.json').summary.photosFailed).toBe(3);
  });

  it('downloads one file at a time and waits for the reader', async () => {
    const { gw, fetchImpl } = gatewayFor();
    const opened = await gw.openExport(REQUEST);
    if (!opened.ok) throw new Error('not opened');
    const reader = opened.body.getReader();
    await reader.read();
    await new Promise(resolve => setTimeout(resolve, 50));
    // The reader has taken one chunk: the writer waits, so not every photo has been fetched yet.
    const photosFetched = fetched(fetchImpl).filter(url => url.includes('FieldBinaryStore'));
    expect(photosFetched.length).toBeLessThan(3);
    await reader.cancel();
  });

  it('stops fetching and frees its slot when the reader cancels', async () => {
    const routes = fixture();
    routes[photoLink(2)] = { ...routes[photoLink(2)]!, delayMs: 5_000 };
    const { gw, fetchImpl } = gatewayFor(routes);
    const opened = await gw.openExport(REQUEST);
    if (!opened.ok) throw new Error('not opened');
    expect(runningExports()).toBe(1);
    const reader = opened.body.getReader();
    // Read until the slow download has started (the last read waits for it), then cancel.
    void (async () => {
      for (;;) if ((await reader.read()).done) return;
    })().catch(() => undefined);
    await vi.waitFor(() => expect(fetched(fetchImpl)).toContain(photoLink(2)));
    const slow = fetchImpl.mock.calls.find(call => String(call[0]) === photoLink(2))!;
    await reader.cancel();
    await vi.waitFor(() => expect(runningExports()).toBe(0));
    expect((slow[1] as RequestInit).signal!.aborted).toBe(true);
    expect(fetched(fetchImpl)).not.toContain(photoLink(3));
  });

  it('stops waiting to retry a download at once when the reader cancels', async () => {
    const routes = fixture();
    routes[photoLink(2)] = { status: 503, json: { message: 'busy' } };
    // A retry would wait about a minute; cancelling must not wait for it.
    const { gw, fetchImpl } = gatewayFor(routes, { retryBaseDelayMs: 60_000, retryBudgetMs: 600_000 });
    const opened = await gw.openExport(REQUEST);
    if (!opened.ok) throw new Error('not opened');
    const reader = opened.body.getReader();
    void (async () => {
      for (;;) if ((await reader.read()).done) return;
    })().catch(() => undefined);
    await vi.waitFor(() => expect(fetched(fetchImpl)).toContain(photoLink(2)));
    await new Promise(resolve => setTimeout(resolve, 20));
    const cancelledAt = Date.now();
    await reader.cancel();
    await vi.waitFor(() => expect(runningExports()).toBe(0), { timeout: 1_000 });
    expect(Date.now() - cancelledAt).toBeLessThan(1_000);
    // No second attempt and no later photo.
    expect(fetched(fetchImpl).filter(url => url === photoLink(2))).toHaveLength(1);
    expect(fetched(fetchImpl)).not.toContain(photoLink(3));
  });

  it('refuses a person who is not a user of the project (actAs, actAsProjects own)', async () => {
    const routes = fixture();
    routes[`${P}/users`] = {
      json: list([{ data: { userId: 'u1', userType: 'end_user', email: 'someone.else@example.test' } }]),
    };
    const { gw, fetchImpl } = gatewayFor(routes, { policy: { actAsProjects: 'own' } });
    const opened = await gw.openExport(REQUEST, { actAs: { email: 'person@example.test' } });
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.result.refused).toBe('project_not_allowed');
    // Only the project's users were read: no list of the export, no photo.
    expect(fetched(fetchImpl).every(url => url === `${P}/users`)).toBe(true);
    expect(runningExports()).toBe(0);
  });

  it('counts a stream against the concurrent exports until it has ended', async () => {
    process.env.DALUX_EXPORT_MAX_CONCURRENT = '1';
    const { gw } = gatewayFor();
    const first = await gw.openExport(REQUEST);
    expect(first.ok).toBe(true);
    const second = await gw.openExport(REQUEST);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.result.content[0]!.text).toContain('already running');
    if (first.ok) await readAll(first.body);
    const third = await gw.openExport(REQUEST);
    expect(third.ok).toBe(true);
    if (third.ok) await third.body.cancel();
    await vi.waitFor(() => expect(runningExports()).toBe(0));
  });

  it('stops a stream nobody reads after twice the time limit', async () => {
    process.env.DALUX_EXPORT_TIMEOUT_MS = '1000';
    const { gw } = gatewayFor();
    const opened = await gw.openExport(REQUEST);
    if (!opened.ok) throw new Error('not opened');
    const reader = opened.body.getReader();
    await reader.read();
    await new Promise(resolve => setTimeout(resolve, 2_200));
    await expect(
      (async () => {
        for (;;) {
          const { done } = await reader.read();
          if (done) return;
        }
      })(),
    ).rejects.toThrow(EXPORT_STREAM_INTERRUPTED);
    expect(runningExports()).toBe(0);
  });
});

describe('archiveStream', () => {
  const scanner = () => new SecretRedactor().addSecret(KEY).byteScanner();

  it('fails before the key leaves when it only appears across an entry name and its data', async () => {
    const settled = vi.fn();
    const body = archiveStream(
      scanner(),
      new Date(),
      { maxTotalBytes: 1024 * 1024, hardLimitMs: 10_000 },
      async zip => {
        await zip.add(`a/${KEY.slice(0, 12)}`, new TextEncoder().encode(`${KEY.slice(12)}tail`));
      },
      settled,
    );
    const seen: Buffer[] = [];
    const reader = body.getReader();
    await expect(
      (async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          seen.push(Buffer.from(value));
        }
      })(),
    ).rejects.toThrow(EXPORT_FILE_REFUSED);
    expect(Buffer.concat(seen).toString('latin1')).not.toContain(KEY);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
  });

  it('fails the stream when the archive would exceed the total size', async () => {
    const body = archiveStream(
      scanner(),
      new Date(),
      { maxTotalBytes: 1000, hardLimitMs: 10_000 },
      async zip => {
        await zip.add('a.bin', new Uint8Array(2000));
      },
      () => undefined,
    );
    await expect(readAll(body)).rejects.toThrow('archive size limit');
  });

  it('sends large entries in pieces', async () => {
    const body = archiveStream(
      scanner(),
      new Date(),
      { maxTotalBytes: 8 * 1024 * 1024, hardLimitMs: 10_000 },
      async zip => {
        await zip.add('big.bin', new Uint8Array(1024 * 1024).fill(7));
      },
      () => undefined,
    );
    const reader = body.getReader();
    let chunks = 0;
    const parts: Buffer[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks += 1;
      expect(value.byteLength).toBeLessThanOrEqual(256 * 1024 + 64);
      parts.push(Buffer.from(value));
    }
    expect(chunks).toBeGreaterThan(3);
    expect(readZip(Buffer.concat(parts))[0]!.data.length).toBe(1024 * 1024);
  });
});

// The sink check (docs/security.md, "Threat model"): nothing that leaves a gateway holds a piece of 6 characters of the key.
// Every output is checked in its final form; known counterexamples and keys spliced from real outputs. The
// export archive is covered in export.test.ts.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDaluxGateway } from '../src/gateway.js';
import { visibleTexts } from '../src/key-admission.js';
import { BASE } from './helpers.js';

const PROJECT = '100000000000000001';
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

/** A vendor-like value that our texts do not share. */
const PLAIN = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU';

function pieces(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 6 <= value.length; i += 1) out.push(value.slice(i, i + 6));
  return out;
}

function leaked(key: string, outputs: unknown[]): string[] {
  const texts = outputs.flatMap(output => (typeof output === 'string' ? [output] : visibleTexts(output)));
  return pieces(key).filter(piece => texts.some(text => text.includes(piece)));
}

const upstream = (body: unknown = { data: { taskId: 't1', subject: 'Check the railing', status: 'open', riskLevel: 'low' } }): typeof fetch =>
  async input => {
    const path = (String(input).split('?')[0] ?? '').slice(BASE.length);
    if (path === `/5.0/projects/${PROJECT}`) return json({ data: { projectId: PROJECT, projectName: 'Example build' } });
    if (/\/tasks\/t1$/.test(path)) return json(body);
    return json({ message: 'no stub' }, 404);
  };

async function outputs(apiKey: string): Promise<{ refused?: string; outputs: unknown[] }> {
  const records: unknown[] = [];
  let gw: ReturnType<typeof createDaluxGateway>;
  try {
    gw = createDaluxGateway({
      apiKey,
      baseUrl: BASE,
      fetchImpl: upstream(),
      maxAttempts: 1,
      policy: { licensePrecheck: false, audit: record => void records.push(record) },
    });
  } catch (error) {
    return { refused: (error as Error).message, outputs: [(error as Error).message, (error as Error).name] };
  }
  const results = [
    await gw.callTool('get_task', { projectId: PROJECT, taskId: 't1' }, { caller: 'person@example.test', requestId: 'r1' }),
    await gw.callTool('get_task', { projectId: PROJECT, taskId: 'missing' }),
    await gw.callTool('no_such_tool', {}),
    await gw.callTool('get_task', { unknown: 1 }),
  ];
  return { outputs: [gw.tools, ...results, ...records] };
}

describe('the sink check', () => {
  it('holds for known counterexamples', async () => {
    for (const apiKey of [
      'Zq7pX2-kind,p-Wb4TnR',
      'riskLevelQz7pX2vK9mWb',
      'Zq7pX2visError9mWb4TnR',
      'qz7":"staV8k2mP9',
      'x"ok":y-0123456789',
      'URI malformedQz7pX2vK9mWb\uD800',
      // Pieces of field names in error answers ("httpStatus", "errorCode"), built of parts. The field names are in the
      // corpus since 0.8.1, so such a key is refused (test/fixed-corpus.test.ts fails without them).
      ['Zq7pX2vK9mW', 'httpSt', 'atusHd3J'].join(''),
      ['Zq7pX2vK9mWb', 'error', 'CodeHd3J'].join(''),
    ]) {
      const { refused, outputs: seen } = await outputs(apiKey);
      if (refused !== undefined) expect(refused, apiKey).toMatch(/key was refused/);
      expect(leaked(apiKey, seen), apiKey).toEqual([]);
    }
  });

  it('refuses a key that is not printable ASCII before anything is built from it', () => {
    for (const apiKey of ['URI malformedQz7pX2vK9mWb\uD800', 'Zq7pX2vK9mWb4TnRé', 'Zq7pX2 vK9mWb4TnR8y']) {
      expect(() => createDaluxGateway({ apiKey, baseUrl: BASE }), apiKey).toThrow(/key was refused/);
    }
    expect(() => createDaluxGateway({ apiKey: 'riskLevelQz7pX2vK9mWb', baseUrl: BASE })).toThrow(/key was refused/);
  });

  it('holds for keys spliced from the outputs of a normal session', async () => {
    const base = await outputs('Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU');
    expect(base.refused).toBeUndefined();
    // The caller's own text (an unknown tool name) and Dalux's content (the task) come back as they came (0.6.2):
    // they are not ours, so they are not a source of keys for this check.
    const usable = (output: unknown) =>
      visibleTexts(output).filter(text => text.length >= 6 && !text.includes('no_such_tool') && !text.includes('Check the railing'));
    // Every second window from the tool list, the others from the results and audit records: the tool list (with the
    // answer forms, 0.9.0) holds far more texts, so drawing from all at once would rarely reach the rest.
    const [toolList, ...rest] = base.outputs;
    const pools = [usable(toolList), rest.flatMap(usable)];
    let seed = 13;
    const random = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const filler = (n: number) => Array.from({ length: n }, () => String.fromCharCode(0x30 + random(43))).join('');
    let admitted = 0;
    // Most windows come from our own texts (the tool list) and are refused; enough rounds that some are admitted.
    for (let round = 0; round < 120; round += 1) {
      const texts = pools[round % 2]!;
      const text = texts[random(texts.length)]!;
      const start = random(text.length - 5);
      const window = text.slice(start, start + 6);
      if (!/^[\x21-\x7E]{6}$/.test(window)) continue;
      const apiKey = `${filler(6)}${window}${filler(6)}`;
      const { refused, outputs: seen } = await outputs(apiKey);
      if (refused === undefined) admitted += 1;
      expect(leaked(apiKey, seen), apiKey).toEqual([]);
    }
    expect(admitted).toBeGreaterThan(0);
  });
});

describe('failure texts', () => {
  it('replaces texts in failure lists of a successful answer', async () => {
    const gw = createDaluxGateway({
      apiKey: PLAIN,
      baseUrl: BASE,
      maxAttempts: 1,
      policy: { licensePrecheck: false },
      fetchImpl: upstream({ data: { failures: ['Vendor diagnostic'], errors: ['Vendor diagnostic'] } }),
    });
    const result = await gw.callTool('get_task', { projectId: PROJECT, taskId: 't1' });
    expect(JSON.stringify(result)).not.toContain('Vendor');
    expect(result.structuredContent).toMatchObject({
      data: { failures: [{ message: 'Dalux reported a failure.' }], errors: [{ message: 'Dalux reported a failure.' }] },
    });
  });
});

describe('construction errors and failure lists in final form', () => {
  it('throws construction errors in final form: no frames or paths in the stack, no cause', () => {
    for (const [apiKey, baseUrl] of [
      ['Zq7pX2-node:i-Wb4TnR', 'bad'],
      ['Zq7pX2-node:i-Wb4TnR', ''],
      ['short', 'bad'],
    ] as const) {
      let caught: Error | undefined;
      try {
        createDaluxGateway({ apiKey, baseUrl });
      } catch (error) {
        caught = error as Error;
      }
      expect(caught, apiKey).toBeInstanceOf(Error);
      const stack = String(caught!.stack);
      expect(stack).toBe(`${caught!.name}: ${caught!.message}`);
      expect(stack).not.toMatch(/\n\s+at /);
      expect((caught as { cause?: unknown }).cause).toBeUndefined();
      expect(leaked(apiKey, [stack, caught!.message, caught!.name, caught])).toEqual([]);
    }
  });

  it('reduces every element of a failure list, whatever its fields, also below a wrapper', async () => {
    for (const body of [
      { data: { failures: [{ reason: 'Vendor diagnostic' }], errors: [{ code: 'Vendor diagnostic' }] } },
      { failures: [{ code: 'Vendor diagnostic' }] },
    ]) {
      const gw = createDaluxGateway({
        apiKey: PLAIN,
        baseUrl: BASE,
        maxAttempts: 1,
        policy: { licensePrecheck: false },
        fetchImpl: upstream(body),
      });
      const result = await gw.callTool('get_task', { projectId: PROJECT, taskId: 't1' });
      expect(JSON.stringify(result)).not.toContain('Vendor');
    }
  });
});

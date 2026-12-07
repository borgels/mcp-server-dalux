// The standalone server redacts its key from successful results, as the gateway does (docs/security.md, "Scope"):
// Dalux's data can echo the key. Only the whole key, as it is, URL-encoded or JSON-escaped, is matched; a text that
// only shares some characters with the key is ordinary data and passed on as it came.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DaluxClient } from '../src/dalux/client.js';
import { FRAGMENT_LENGTH } from '../src/errors.js';
import { createServer } from '../src/server.js';
import { BASE, stubFetch } from './helpers.js';

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU'; // gitleaks:allow
const ODD_KEY = 'Zq7"pX2\vK9/mWb4+TnR8=yLc3';
const MARKER = '‹redacted›';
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

async function getProject(apiKey: string, project: Record<string, unknown>) {
  const fetchImpl = stubFetch({ [`${BASE}/5.0/projects/${PROJECT}`]: { body: { data: { projectId: PROJECT, ...project } } } });
  const client = new DaluxClient({ apiKey, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
  const server = createServer({ client });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  const result = await mcpClient.callTool({ name: 'dalux_get_project', arguments: { projectId: PROJECT } });
  return { result, all: JSON.stringify(result) };
}

describe('standalone server: key redacted from successful results', () => {
  it('redacts the whole key in a field, a key name and its URL-encoded form', async () => {
    const { result, all } = await getProject(KEY, {
      projectName: `Echo ${KEY} here`,
      [`note-${KEY}`]: 'x',
      link: `https://example.test/?k=${encodeURIComponent(ODD_KEY)}`,
    });
    expect(result.isError).toBeFalsy();
    expect(all).not.toContain(KEY);
    expect(all).toContain(MARKER);
    expect(all).toContain('Echo');
  });

  it('redacts a key with characters JSON escapes', async () => {
    const { result, all } = await getProject(ODD_KEY, {
      projectName: `Echo ${ODD_KEY} here`,
      link: `https://example.test/?k=${encodeURIComponent(ODD_KEY)}`,
    });
    expect(result.isError).toBeFalsy();
    expect(all).not.toContain(JSON.stringify(ODD_KEY).slice(1, -1));
    expect(all).not.toContain(encodeURIComponent(ODD_KEY));
    expect(all).toContain(MARKER);
  });

  it('passes a piece of the key on as it came', async () => {
    const piece = KEY.slice(3, 3 + FRAGMENT_LENGTH + 4);
    const { result, all } = await getProject(KEY, { projectName: `Code ${piece}` });
    expect(result.isError).toBeFalsy();
    expect(all).toContain(`Code ${piece}`);
    expect(all).not.toContain(MARKER);
  });
});

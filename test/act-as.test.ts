import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaluxGateway, type DaluxInstancePolicy } from '../src/gateway.js';
import { normaliseActAs } from '../src/act-as.js';
import { BASE } from './helpers.js';

// Invented projects and people. P1: the person is an end_user. P2: only an API identity has the person's email.
// P3: its users cannot be read. P4: Box light.
const P1 = '100000000000000001';
const P2 = '100000000000000002';
const P3 = '100000000000000003';
const P4 = '100000000000000004';
const P5 = '100000000000000005';
const EMAIL = 'sara.jensen@example.test';
const SAMPLE_CREDENTIAL = ['actas', 'Qz7pX2vK9mWb'].join('-');

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('DALUX_')) delete process.env[name];
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const project = (id: string, name: string, tier = 'pro') => ({
  data: { projectId: id, projectName: name, number: `N-${id.slice(-1)}`, modules: [{ type: 'box', tier }, { type: 'field', tier: 'field' }] },
});

function daluxStub() {
  const calls: Array<{ method: string; path: string; query: string }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.slice(new URL(BASE).pathname.length);
    calls.push({ method: init?.method ?? 'GET', path, query: url.search });
    if (path === '/5.1/projects') {
      // P5 has the same name as P1, and the person is not on it.
      return json({ items: [project(P1, 'Havnegade'), project(P2, 'Skolevej'), project(P3, 'Kirkebakken'), project(P4, 'Engvej', 'light'), project(P5, 'Havnegade')], metadata: { totalItems: 5 } });
    }
    const one = /^\/5\.0\/projects\/(\d+)$/.exec(path);
    if (one && (init?.method ?? 'GET') === 'GET') {
      const id = one[1]!;
      return json(project(id, 'Projekt', id === P4 ? 'light' : 'pro'));
    }
    if (path === `/1.2/projects/${P1}/users`) {
      return json({ items: [{ data: { userId: 'u-other', email: 'ole@example.test', userType: 'end_user' } }, { data: { userId: 'u-sara', email: ' Sara.Jensen@Example.TEST ', userType: 'end_user' } }] });
    }
    if (path === `/1.2/projects/${P2}/users`) {
      return json({ items: [{ data: { userId: 'u-api', email: EMAIL, userType: 'api_identity' } }] });
    }
    if (path === `/1.2/projects/${P3}/users`) return json({ message: 'down' }, 500);
    if (path === `/1.2/projects/${P4}/users`) return json({ items: [{ data: { userId: 'u-sara4', email: EMAIL, userType: 'end_user' } }] });
    if (path === `/1.2/projects/${P5}/users`) return json({ items: [{ data: { userId: 'u-ole5', email: 'ole@example.test', userType: 'end_user' } }] });
    if (/\/tasks\/t1$/.test(path)) return json({ data: { taskId: 't1', subject: 'Revne', createdBy: { userId: 'u-sara' } } });
    if (/^\/5\.2\/projects\/\d+\/tasks$/.test(path)) {
      return json({ items: [{ data: { taskId: 't1', usage: 'Task', createdBy: { userId: 'u-sara' } } }, { data: { taskId: 't2', usage: 'Task', createdBy: { userId: 'u-other' } } }] });
    }
    if (/^\/2\.3\/projects\/\d+\/tasks\/changes$/.test(path)) {
      return json({ items: [
        { taskId: 't1', timestamp: '2026-10-01T08:00:00Z', fields: { status: 'Open', currentResponsible: { userId: 'u-other' } } },
        { taskId: 't2', timestamp: '2026-10-01T08:00:00Z', fields: { status: 'Open', currentResponsible: { userId: 'u-sara' } } },
      ] });
    }
    if (path === '/5.0/projects' && init?.method === 'POST') {
      return url.searchParams.get('adminEmail') === EMAIL
        ? json({ errorCode: 'E40002', message: 'Malformed parameter adminEmail' }, 400)
        : json({ data: { projectId: '100000000000000009' } });
    }
    return json({ errorCode: 'E40401', message: 'not found' }, 404);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

function gatewayWith(policy: DaluxInstancePolicy = {}, records: unknown[] = []) {
  const stub = daluxStub();
  const gw = createDaluxGateway({
    apiKey: SAMPLE_CREDENTIAL,
    baseUrl: BASE,
    fetchImpl: stub.fetchImpl,
    maxAttempts: 1,
    policy: { enableWrites: true, audit: record => void records.push(record), ...policy },
  });
  return { gw, calls: stub.calls };
}

const person = { actAs: { email: 'SARA.JENSEN@example.test' } };
const data = (result: { structuredContent?: unknown }) => result.structuredContent as Record<string, any>;

describe('actAs: the person’s own projects', () => {
  it('lists only the projects where the person is an end_user with their email', async () => {
    const { gw } = gatewayWith();
    const result = await gw.callTool('list_projects', {}, person);
    expect(result.isError).toBeUndefined();
    expect(data(result).items.map((item: any) => item.data.projectId)).toEqual([P1, P4]);
    expect(data(result)).toMatchObject({ filteredByActAs: true, unreadableProjects: 1 });
    expect(data(result).totalItems).toBeUndefined();
  });

  it('refuses a project the person is not on before anything of it is read, with a reason', async () => {
    const { gw, calls } = gatewayWith();
    const result = await gw.callTool('get_project', { projectId: P2 }, person);
    expect(result).toMatchObject({ isError: true, refused: 'project_not_allowed' });
    expect(calls.map(call => call.path)).toEqual([`/1.2/projects/${P2}/users`]);
  });

  it('answers a name or number of a project that is not the person’s as not found', async () => {
    const { gw } = gatewayWith();
    expect(await gw.callTool('get_project', { projectId: 'Skolevej' }, person)).toMatchObject({ refused: 'project_not_found' });
    expect(await gw.callTool('get_project', { projectId: 'Ingen sådan' }, person)).toMatchObject({ refused: 'project_not_found' });
    const own = await gw.callTool('get_project', { projectId: 'Havnegade' }, person);
    expect(own.isError).toBeUndefined();
    expect(data(own).resolvedProject.projectId).toBe(P1);
  });

  it('resolves a name among the person’s projects only, also when a project they are not on has the same name', async () => {
    const { gw } = gatewayWith();
    const result = await gw.callTool('get_project', { projectId: 'havnegade' }, person);
    expect(result.isError).toBeUndefined();
    expect(data(result).resolvedProject.projectId).toBe(P1);
    // Without a person the same name is two projects.
    const keyWide = await gatewayWith().gw.callTool('get_project', { projectId: 'Havnegade' });
    expect(keyWide.isError).toBe(true);
    expect(keyWide.content[0]!.text).toContain('matches 2 projects');
  });

  it('follows a pageLink only into the project named, and only the person’s', async () => {
    const { gw } = gatewayWith();
    const own = await gw.callTool('list_tasks', { projectId: P1, pageLink: `${BASE}/5.2/projects/${P1}/tasks?bookmark=b2` }, person);
    expect(own.isError).toBeUndefined();
    const other = await gw.callTool('list_tasks', { projectId: P1, pageLink: `${BASE}/5.2/projects/${P2}/tasks?bookmark=b2` }, person);
    expect(other).toMatchObject({ isError: true, refused: 'project_not_allowed' });
    const notMine = await gw.callTool('list_tasks', { projectId: P2, pageLink: `${BASE}/5.2/projects/${P2}/tasks?bookmark=b2` }, person);
    expect(notMine).toMatchObject({ isError: true, refused: 'project_not_allowed' });
  });

  it('refuses when the users of the project cannot be read', async () => {
    const { gw } = gatewayWith();
    expect(await gw.callTool('get_project', { projectId: P3 }, person)).toMatchObject({ refused: 'membership_unreadable' });
  });

  it('applies the host’s allowedProjectIds on top', async () => {
    const { gw } = gatewayWith({ allowedProjectIds: [P2] });
    expect(await gw.callTool('get_project', { projectId: P1 }, person)).toMatchObject({ refused: 'project_not_allowed' });
    const list = await gw.callTool('list_projects', {}, person);
    expect(list).toMatchObject({ isError: true, refused: 'not_a_project_user' });
  });

  it('sees every project with actAsProjects all, and still gives the person’s user id', async () => {
    const { gw } = gatewayWith({ actAsProjects: 'all' });
    expect((await gw.callTool('get_project', { projectId: P2 }, person)).isError).toBeUndefined();
    const task = await gw.callTool('get_task', { projectId: P1, taskId: 't1' }, person);
    expect(data(task).actingUser).toEqual({ userId: 'u-sara' });
  });

  it('runs without actAs as before: every project the key sees', async () => {
    const { gw } = gatewayWith();
    const result = await gw.callTool('list_projects', {});
    expect(data(result).items).toHaveLength(5);
  });
});

describe('actAs: "me"', () => {
  it('fills in the person’s own user id on the project', async () => {
    const { gw } = gatewayWith();
    const mine = await gw.callTool('task_overview', { projectId: P1, responsibleUserId: 'me' }, person);
    expect(data(mine).tasks.map((row: any) => row.taskId)).toEqual(['t2']);
    expect(data(mine).actingUser).toEqual({ userId: 'u-sara' });
    const created = await gw.callTool('list_tasks', { projectId: P1, createdByUserId: 'me' }, person);
    expect(data(created).items.map((item: any) => item.data.taskId)).toEqual(['t1']);
  });

  it('refuses "me" without a person, and for a person who is not on the project', async () => {
    const { gw } = gatewayWith({ actAsProjects: 'all' });
    const none = await gw.callTool('task_overview', { projectId: P1, responsibleUserId: 'me' });
    expect(none.isError).toBe(true);
    expect(none.content[0]!.text).toContain('needs the person');
    expect(await gw.callTool('task_overview', { projectId: P2, responsibleUserId: 'me' }, person)).toMatchObject({ refused: 'not_a_project_user' });
  });
});

describe('actAs: a new project', () => {
  it('makes the person its administrator when none is named, and says when Dalux does not know them', async () => {
    const { gw, calls } = gatewayWith();
    const result = await gw.callTool('change_project', { action: 'create', body: { projectName: 'Ny' } }, person);
    expect(result).toMatchObject({ isError: true, refused: 'admin_not_a_user', failure: { httpStatus: 400, errorCode: 'E40002' } });
    const post = calls.find(call => call.method === 'POST')!;
    expect(new URLSearchParams(post.query).get('adminEmail')).toBe(EMAIL);
  });

  it('keeps a named administrator', async () => {
    const { gw, calls } = gatewayWith();
    const result = await gw.callTool('change_project', { action: 'create', adminEmail: 'ole@example.test', body: { projectName: 'Ny' } }, person);
    expect(result.isError).toBeUndefined();
    expect(new URLSearchParams(calls.find(call => call.method === 'POST')!.query).get('adminEmail')).toBe('ole@example.test');
  });
});

describe('refusals a host can read', () => {
  it('refuses a malformed actAs without asking Dalux', async () => {
    for (const actAs of [null, 'sara', { email: 'not-an-email' }, { email: 42 }]) {
      const { gw, calls } = gatewayWith();
      const result = await gw.callTool('list_projects', {}, { actAs } as never);
      expect(result, JSON.stringify(actAs)).toMatchObject({ isError: true, actAsRefused: 'invalid' });
      expect(calls).toHaveLength(0);
    }
  });

  it('gives the license reason and Dalux’s documented error code', async () => {
    const { gw } = gatewayWith();
    expect(await gw.callTool('list_file_areas', { projectId: P4 }, person)).toMatchObject({ refused: 'license' });
    const missing = await gw.callTool('get_task', { projectId: P1, taskId: 'missing' }, person);
    expect(missing).toMatchObject({ isError: true, failure: { httpStatus: 404, errorCode: 'E40401' } });
  });

  it('writes the person’s email nowhere: not in a result of ours, not in the audit', async () => {
    const records: unknown[] = [];
    const { gw } = gatewayWith({}, records);
    const outputs = [
      await gw.callTool('get_project', { projectId: P2 }, person),
      await gw.callTool('get_task', { projectId: P1, taskId: 't1' }, person),
      await gw.callTool('list_projects', {}, person),
    ];
    const text = JSON.stringify([outputs, records]).toLowerCase();
    expect(text).not.toContain('sara.jensen');
    expect(records.some(record => (record as { reason?: string }).reason === 'refused: project_not_allowed')).toBe(true);
  });

  it('normalises actAs as the shared template does', () => {
    expect(normaliseActAs(undefined)).toBeUndefined();
    expect(normaliseActAs({ email: ' Sara@Example.TEST ' })).toEqual({ email: 'sara@example.test' });
    expect(() => normaliseActAs(null)).toThrow();
  });
});

// The two summaries (0.9.0): changes since a date and readiness for handover. Invented data in the shapes the Dalux
// Build API 4.15 returns (seen live: registrations carry only status, formId and the control point id; the
// registration's date is its form's).
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaluxClient } from '../src/dalux/client.js';
import { handoverReadiness, projectChangesSince } from '../src/dalux/summaries.js';
import { createDaluxGateway, daluxGatewayTools, daluxToolCatalog } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { findDaluxTool } from '../src/tools/dalux.js';
import { BASE } from './helpers.js';

const P = '100000000000000001';
const Q = '100000000000000002';
const NOW = Date.parse('2026-12-07T12:00:00Z');
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('DALUX_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Body = Record<string, unknown>;
type Route = Body | ((url: URL) => Body | Response);

/** A list answer; with `next`, a nextPage link to that page of the same list. */
function page(path: string, items: unknown[], next?: string): Body {
  const self = `${BASE}${path}`;
  return {
    items,
    links: [{ rel: 'self', href: self }, ...(next ? [{ rel: 'nextPage', href: `${BASE}${next}` }] : [])],
  };
}

/** Two pages of one list: the first half, and the rest behind a nextPage link. */
function twoPages(path: string, items: unknown[]): Record<string, Body> {
  const half = Math.ceil(items.length / 2);
  return {
    [path]: page(path, items.slice(0, half), `${path}?bookmark=2`),
    [`${path}?bookmark=2`]: page(`${path}?bookmark=2`, items.slice(half)),
  };
}

/** A fetch stub keyed by path and query; unknown paths answer 404 (as Dalux for an empty change feed). */
function routeFetch(routes: Record<string, Route>) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const key = `${url.pathname.slice(new URL(BASE).pathname.length)}${url.search}`;
    calls.push(key);
    const route = routes[key];
    if (route === undefined) return new Response(JSON.stringify({ message: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    const body = typeof route === 'function' ? route(url) : route;
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

const client = (routes: Record<string, Route>) =>
  new DaluxClient({ apiKey: 'k', fetchImpl: routeFetch(routes).fetchImpl, maxAttempts: 1 });

const task = (taskId: string, created: string, usage = 'Task', number = taskId.toUpperCase()) => ({
  data: { taskId, number, subject: `Emne ${taskId}`, usage, type: { typeId: 'ty1', name: 'Mangel' }, created, createdBy: { userId: 'u3' } },
});
const change = (taskId: string, timestamp: string, fields: Body) => ({ taskId, timestamp, action: 'update', fields });
const user = (userId: string, companyId: string, email: string) => ({ data: { userId, companyId, email, userType: 'end_user', firstName: 'Fornavn', lastName: userId } });
const form = (formId: string, created: string, template: string, status: string, extra: Body = {}) => ({
  data: { formId, number: formId.toUpperCase(), template: { name: template }, type: 'simple', status, created, createdBy: { userId: 'u3' }, workpackageId: 'wp1', ...extra },
});

function people(project: string): Record<string, Body> {
  return {
    [`/1.2/projects/${project}/users`]: page(`/1.2/projects/${project}/users`, [
      user('u1', 'c1', 'anna@alfa.example'),
      user('u2', 'c2', 'bo@beta.example'),
      user('u3', 'c3', 'site.lead@gamma.example'),
    ]),
    [`/3.1/projects/${project}/companies`]: page(`/3.1/projects/${project}/companies`, [
      { data: { companyId: 'c1', name: 'Alfa Tømrer ApS' } },
      { data: { companyId: 'c2', name: 'Beta El A/S' } },
      { data: { companyId: 'c3', name: 'Gamma Byg A/S' } },
    ]),
  };
}

const emptyPlans = (project: string, kinds: Array<'inspection' | 'test'> = ['inspection', 'test']): Record<string, Body> => {
  const out: Record<string, Body> = {};
  for (const kind of kinds) {
    const paths = kind === 'inspection'
      ? ['/1.2/projects/{p}/inspectionPlans', '/1.1/projects/{p}/inspectionPlanItems', '/1.1/projects/{p}/inspectionPlanItemZones', '/2.1/projects/{p}/inspectionPlanRegistrations']
      : ['/1.2/projects/{p}/testPlans', '/1.1/projects/{p}/testPlanItems', '/1.1/projects/{p}/testPlanItemZones', '/1.2/projects/{p}/testPlanRegistrations'];
    for (const path of paths) out[path.replace('{p}', project)] = page(path.replace('{p}', project), []);
  }
  return out;
};

// ------------------------------------------------------------------ changes since

// The period 20.10–3.11.2026 in Copenhagen crosses the end of summer time (25.10): it starts at 22:00 UTC the day
// before (CEST) and ends at 23:00 UTC the day before (CET).
const PERIOD = { since: '2026-10-20', until: '2026-11-03', timeZone: 'Europe/Copenhagen' };

function changesProject(project: string): Record<string, Route> {
  return {
    ...twoPages(`/5.2/projects/${project}/tasks`, [
      task('t1', '2026-10-19T22:30:00Z'), // 20.10 00:30 CEST: in
      task('t2', '2026-10-01T08:00:00Z'), // before; closed in the period
      task('t5', '2026-10-26T10:00:00Z', 'SafetyObservation'), // in
      task('t3', '2026-11-02T22:30:00Z'), // 2.11 23:30 CET: in
      task('t4', '2026-11-02T23:30:00Z'), // 3.11 00:30 CET: out
      task('t6', '2026-09-01T08:00:00Z'), // closed 3.11 00:30 CET: out
      task('t0', '2026-10-19T21:30:00Z'), // 19.10 23:30 CEST: out
    ]),
    ...twoPages(`/2.3/projects/${project}/tasks/changes`, [
      change('t1', '2026-10-19T22:30:00Z', { status: 'Open', currentResponsible: { userId: 'u1' } }),
      change('t2', '2026-10-01T08:00:00Z', { status: 'Open', currentResponsible: { userId: 'u1' } }),
      // Closed: handed back to the site lead (Gamma) for approval; the one who fixed it was Alfa.
      change('t2', '2026-10-28T10:00:00Z', { status: 'Approved closed', currentResponsible: { userId: 'u3' } }),
      change('t3', '2026-11-02T22:30:00Z', { status: 'Open', currentResponsible: { userId: 'u2' } }),
      change('t4', '2026-11-02T23:30:00Z', { status: 'Open', currentResponsible: { userId: 'u2' } }),
      change('t5', '2026-10-26T10:00:00Z', { status: 'Open', currentResponsible: { userId: 'u2' } }),
      change('t6', '2026-09-01T08:00:00Z', { status: 'Open', currentResponsible: { userId: 'u2' } }),
      change('t6', '2026-11-02T23:30:00Z', { status: 'closed', currentResponsible: { userId: 'u3' } }),
      change('t0', '2026-10-19T21:30:00Z', { status: 'Open', currentResponsible: { userId: 'u1' } }),
    ]),
    ...people(project),
    ...twoPages(`/2.2/projects/${project}/forms`, [
      form('f1', '2026-10-21T08:00:00Z', 'KS Beton', 'closed'),
      form('f2', '2026-10-30T08:00:00Z', 'Sikkerhedsrunde', 'open'),
      form('f3', '2026-10-10T08:00:00Z', 'KS Beton', 'closed'),
      form('f4', '2026-10-22T08:00:00Z', 'KS Beton', 'closed', { deleted: true }),
    ]),
    ...emptyPlans(project, ['inspection']),
    [`/1.2/projects/${project}/testPlans`]: page(`/1.2/projects/${project}/testPlans`, [
      { data: { testPlanId: 'tp1', name: 'Beton', workpackageId: 'wp1' } },
      { data: { testPlanId: 'tp2', name: 'Tag', workpackageId: 'wp1' } },
    ]),
    ...twoPages(`/1.1/projects/${project}/testPlanItems`, [
      { data: { testPlanItemId: 'i1', testPlanId: 'tp1', number: '1', subject: 'Armering' } },
      { data: { testPlanItemId: 'i2', testPlanId: 'tp1', number: '2', subject: 'Støbning' } },
      { data: { testPlanItemId: 'i3', testPlanId: 'tp2', number: '1', subject: 'Membran' } },
    ]),
    [`/1.1/projects/${project}/testPlanItemZones`]: page(`/1.1/projects/${project}/testPlanItemZones`, []),
    ...twoPages(`/1.2/projects/${project}/testPlanRegistrations`, [
      { status: 'not_planned', formId: 'f1', testPlanItemId: 'i1' },
      { status: 'not_planned', formId: 'f1', testPlanItemId: 'i2' },
      { status: 'not_planned', formId: 'f3', testPlanItemId: 'i3' },
      { status: 'not_planned', formId: 'f4', testPlanItemId: 'i3' },
    ]),
  };
}

describe('changes since a date', () => {
  it('counts one project across every page, in the time zone, across the end of summer time', async () => {
    const result = await projectChangesSince(client(changesProject(P)), { projectId: P, ...PERIOD }, NOW);
    expect(result.period).toEqual({ since: '2026-10-19T22:00:00.000Z', until: '2026-11-02T23:00:00.000Z', timeZone: 'Europe/Copenhagen' });
    expect(result.complete).toBe(true);
    const [project] = result.projects;
    expect(project!.tasks).toEqual({
      opened: 3,
      closed: 1,
      openNow: 5,
      openedByUsage: { Task: 2, SafetyObservation: 1 },
      closedByUsage: { Task: 1 },
      openedByCompany: { 'Beta El A/S': 2, 'Alfa Tømrer ApS': 1 },
      // The company that held it before it was closed, not the one approving the closing.
      closedByCompany: { 'Alfa Tømrer ApS': 1 },
    });
    expect(project!.openedTasks!.map(row => row.taskId)).toEqual(['t1', 't5', 't3']);
    expect(project!.closedTasks).toEqual([
      expect.objectContaining({ taskId: 't2', closedAt: '2026-10-28T10:00:00Z', company: { companyId: 'c1', name: 'Alfa Tømrer ApS' } }),
    ]);
    // f1 registers two control points of one plan: one registration of that plan. f3 is before the period, f4 deleted.
    expect(project!.registrations).toEqual({ total: 1, byPlan: [{ kind: 'test', planId: 'tp1', name: 'Beton', registrations: 1 }] });
    expect(project!.forms).toEqual({ created: 2, byTemplate: { 'KS Beton': 1, Sikkerhedsrunde: 1 } });
    expect(result.totals).toEqual({ projects: 1, tasksOpened: 3, tasksClosed: 1, openNow: 5, registrations: 1, forms: 2 });
  });

  it('names no person: no user id, name or email of anyone', async () => {
    const result = await projectChangesSince(client(changesProject(P)), { projectId: P, ...PERIOD }, NOW);
    const text = JSON.stringify(result);
    for (const value of ['u1', 'u2', 'u3', '@', 'userId', 'Fornavn', 'createdBy', 'responsibleUserId']) expect(text).not.toContain(value);
  });

  it('reads every reachable project with numbers only, and says which one could not be read', async () => {
    const routes: Record<string, Route> = {
      '/5.1/projects': page('/5.1/projects', [
        { data: { projectId: P, projectName: 'Havnegade', number: '2026-01' } },
        { data: { projectId: Q, projectName: 'Skovvej', number: '2026-02' } },
      ]),
      ...changesProject(P),
      [`/5.2/projects/${Q}/tasks`]: () => new Response('{}', { status: 500 }),
    };
    const result = await projectChangesSince(client(routes), PERIOD, NOW);
    expect(result.complete).toBe(false);
    expect(result.incomplete).toEqual([{ projectId: Q, reason: 'unreadable' }]);
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]).toMatchObject({ projectId: P, projectName: 'Havnegade', number: '2026-01' });
    expect(result.projects[0]).not.toHaveProperty('openedTasks');
    expect(result.totals.tasksOpened).toBe(3);
  });

  it('says complete: false with the project when a list has more pages than are read', async () => {
    const routes = changesProject(P);
    const endless: Route = url => {
      const n = Number(url.searchParams.get('bookmark') ?? '1');
      return page(`/2.2/projects/${P}/forms?bookmark=${n}`, [], `/2.2/projects/${P}/forms?bookmark=${n + 1}`);
    };
    for (let n = 1; n <= 30; n += 1) routes[`/2.2/projects/${P}/forms${n === 1 ? '' : `?bookmark=${n}`}`] = endless;
    const result = await projectChangesSince(client(routes), { projectId: P, ...PERIOD }, NOW);
    expect(result.complete).toBe(false);
    expect(result.incomplete).toEqual([{ projectId: P, reason: 'list_too_long' }]);
    expect(result.projects[0]!.complete).toBe(false);
  });

  it('refuses an impossible period', async () => {
    await expect(projectChangesSince(client({}), { projectId: P, since: '2026-02-30' }, NOW)).rejects.toThrow(/not a real date/);
    await expect(projectChangesSince(client({}), { projectId: P, since: '2026-11-01', until: '2026-10-01' }, NOW)).rejects.toThrow(/after since/);
  });
});

// ------------------------------------------------------------------ handover

function handoverProject(project: string): Record<string, Route> {
  return {
    ...twoPages(`/5.2/projects/${project}/tasks`, [
      task('a1', '2026-09-01T08:00:00Z'),
      task('a2', '2026-09-02T08:00:00Z', 'SafetyObservation'),
      task('a3', '2026-09-03T08:00:00Z'),
      task('a4', '2026-09-04T08:00:00Z'),
      task('a5', '2026-09-05T08:00:00Z', 'SafetyIssue'),
    ]),
    ...twoPages(`/2.3/projects/${project}/tasks/changes`, [
      change('a1', '2026-09-01T08:00:00Z', { status: 'Open', currentResponsible: { userId: 'u1' } }),
      change('a2', '2026-09-02T08:00:00Z', { status: 'Open', currentResponsible: { userId: 'u2' } }),
      // a3 has no changes: its state is unknown.
      change('a4', '2026-09-04T08:00:00Z', { status: 'Open', currentResponsible: { userId: 'u2' } }),
      change('a4', '2026-09-10T08:00:00Z', { status: 'closed' }),
      change('a5', '2026-09-05T08:00:00Z', { status: 'Open', currentResponsible: { userId: 'u2' } }),
    ]),
    ...people(project),
    ...twoPages(`/2.2/projects/${project}/forms`, [
      form('fc', '2026-10-01T08:00:00Z', 'KS Beton', 'closed'),
      form('fo', '2026-10-02T08:00:00Z', 'KS Beton', 'open'),
      form('fz', '2026-10-03T08:00:00Z', 'KS Tag', 'closed'),
      form('fd', '2026-10-04T08:00:00Z', 'KS Beton', 'closed', { deleted: true }),
      form('fa', '2026-09-20T08:00:00Z', 'APV', 'open'),
    ]),
    [`/1.2/projects/${project}/testPlans`]: page(`/1.2/projects/${project}/testPlans`, [{ data: { testPlanId: 'tp1', name: 'Beton', workpackageId: 'wp1' } }]),
    ...twoPages(`/1.1/projects/${project}/testPlanItems`, [
      { data: { testPlanItemId: 'i1', testPlanId: 'tp1', number: '1', subject: 'Armering', heading: 'Fundament' } },
      { data: { testPlanItemId: 'i2', testPlanId: 'tp1', number: '2', subject: 'Støbning', heading: 'Fundament' } },
      { data: { testPlanItemId: 'i3', testPlanId: 'tp1', number: '3', subject: 'Udtørring', heading: 'Fundament' } },
      { data: { testPlanItemId: 'i4', testPlanId: 'tp1', number: '4', subject: 'Tagfod', heading: 'Tag' } },
    ]),
    [`/1.1/projects/${project}/testPlanItemZones`]: page(`/1.1/projects/${project}/testPlanItemZones`, [
      { data: { testPlanItemZoneId: 'z1', testPlanItemId: 'i4', name: 'Nord' } },
      { data: { testPlanItemZoneId: 'z2', testPlanItemId: 'i4', name: 'Syd' } },
    ]),
    ...twoPages(`/1.2/projects/${project}/testPlanRegistrations`, [
      { status: 'not_planned', formId: 'fc', testPlanItemId: 'i1' },
      { status: 'not_planned', formId: 'fo', testPlanItemId: 'i2' },
      { status: 'not_planned', formId: 'fz', testPlanItemId: 'i4', testPlanItemZoneId: 'z1' },
    ]),
    [`/1.2/projects/${project}/inspectionPlans`]: page(`/1.2/projects/${project}/inspectionPlans`, [{ data: { inspectionPlanId: 'ip1', name: 'Tilsyn', workpackageId: 'wp2' } }]),
    [`/1.1/projects/${project}/inspectionPlanItems`]: page(`/1.1/projects/${project}/inspectionPlanItems`, [
      { data: { inspectionPlanItemId: 'k1', inspectionPlanId: 'ip1', number: '1', subject: 'Afdækning' } },
    ]),
    [`/1.1/projects/${project}/inspectionPlanItemZones`]: page(`/1.1/projects/${project}/inspectionPlanItemZones`, []),
    // Its form is deleted: the control point has no registration.
    [`/2.1/projects/${project}/inspectionPlanRegistrations`]: page(`/2.1/projects/${project}/inspectionPlanRegistrations`, [
      { status: 'not_planned', formId: 'fd', inspectionPlanItemId: 'k1' },
    ]),
  };
}

describe('ready for handover', () => {
  it('finds control points without registration, with only open ones, zones, open forms and open tasks', async () => {
    const result = await handoverReadiness(client(handoverProject(P)), { projectId: P }, NOW);
    expect(result.status).toBe('not_ready');
    expect(result.complete).toBe(true);
    expect(result.blockers).toEqual([
      { kind: 'control_points_without_registration', count: 2 },
      { kind: 'control_points_with_open_registration', count: 1 },
      { kind: 'zones_without_registration', count: 1 },
      { kind: 'open_forms', count: 2 },
      { kind: 'open_tasks', count: 2 },
    ]);
    expect(result.controlPoints).toMatchObject({ total: 5, withoutRegistration: 2, withOpenRegistration: 1, zonesWithoutRegistration: 1 });
    expect(result.controlPoints.missing.map(point => [point.planId, point.number, point.reason, point.zone])).toEqual([
      ['ip1', '1', 'no_registration', null],
      ['tp1', '2', 'open_registration', null],
      ['tp1', '3', 'no_registration', null],
      ['tp1', '4', 'zone_without_registration', 'Syd'],
    ]);
    expect(result.openForms).toMatchObject({ count: 2, byTemplate: { APV: 1, 'KS Beton': 1 } });
    expect(result.openForms.oldest.map(row => row.formId)).toEqual(['fa', 'fo']);
    expect(result.openForms.oldest[0]!.daysOpen).toBe(78);
    // Safety observations do not block; a task without changes leaves the state unknown.
    expect(result.openTasks).toMatchObject({ blocking: 2, other: 1, byUsage: { SafetyIssue: 1, SafetyObservation: 1, Task: 1 }, blockingByCompany: { 'Alfa Tømrer ApS': 1, 'Beta El A/S': 1 } });
    expect(result.openTasks.oldest.map(row => row.taskId)).toEqual(['a1', 'a5']);
    expect(result.unknownState.tasks).toBe(1);
    const text = JSON.stringify(result);
    for (const value of ['u1', 'u2', 'u3', '@', 'userId']) expect(text).not.toContain(value);
  });

  it('is ready when everything is registered and closed, and unknown when a list could not be read to its end', async () => {
    const routes: Record<string, Route> = {
      ...emptyPlans(P),
      [`/5.2/projects/${P}/tasks`]: page(`/5.2/projects/${P}/tasks`, [task('a4', '2026-09-04T08:00:00Z')]),
      [`/2.3/projects/${P}/tasks/changes`]: page(`/2.3/projects/${P}/tasks/changes`, [change('a4', '2026-09-10T08:00:00Z', { status: 'closed' })]),
      ...people(P),
      [`/2.2/projects/${P}/forms`]: page(`/2.2/projects/${P}/forms`, [form('fc', '2026-10-01T08:00:00Z', 'KS Beton', 'closed')]),
    };
    expect((await handoverReadiness(client(routes), { projectId: P }, NOW)).status).toBe('ready');
    const endless: Route = url => {
      const n = Number(url.searchParams.get('bookmark') ?? '1');
      return page(`/2.2/projects/${P}/forms?bookmark=${n}`, [], `/2.2/projects/${P}/forms?bookmark=${n + 1}`);
    };
    for (let n = 1; n <= 30; n += 1) routes[`/2.2/projects/${P}/forms${n === 1 ? '' : `?bookmark=${n}`}`] = endless;
    const partial = await handoverReadiness(client(routes), { projectId: P }, NOW);
    expect(partial).toMatchObject({ status: 'unknown', complete: false, incomplete: [{ projectId: P, reason: 'list_too_long' }] });
  });

  it('keeps to one work package', async () => {
    const result = await handoverReadiness(client(handoverProject(P)), { projectId: P, workpackageId: 'wp2' }, NOW);
    expect(result.controlPoints.plans.map(plan => plan.planId)).toEqual(['ip1']);
    expect(result.openForms.count).toBe(0);
  });
});

// ------------------------------------------------------------------ the fixed form, actAs and the catalog

describe('the tools', () => {
  const PERSON = { actAs: { email: 'site.lead@gamma.example' } };

  function gw(routes: Record<string, Route>, policy = {}) {
    const stub = routeFetch(routes);
    return { gw: createDaluxGateway({ apiKey: 'tttt-gggg-wwww-vvvv-1', baseUrl: BASE, fetchImpl: stub.fetchImpl, maxAttempts: 1, policy }), calls: stub.calls };
  }

  it('declare their answer form in the catalog, marked without people', () => {
    for (const name of ['project_changes_since', 'handover_readiness']) {
      const entry = daluxToolCatalog.find(tool => tool.name === name)!;
      expect(entry.outputSchema?.type, name).toBe('object');
      expect(entry.withoutPeople, name).toBe(true);
      expect(JSON.stringify(entry.outputSchema)).not.toMatch(/"format"|\$schema/);
      expect(daluxGatewayTools.find(tool => tool.name === name)?.outputSchema).toEqual(entry.outputSchema);
    }
    expect(daluxToolCatalog.find(tool => tool.name === 'task_overview')).not.toHaveProperty('outputSchema');
  });

  it('answer in the form through the gateway, held to the person’s projects, without the person’s own user id', async () => {
    const routes: Record<string, Route> = {
      '/5.1/projects': page('/5.1/projects', [{ data: { projectId: P, projectName: 'Havnegade' } }, { data: { projectId: Q, projectName: 'Skovvej' } }]),
      ...changesProject(P),
      [`/1.2/projects/${Q}/users`]: page(`/1.2/projects/${Q}/users`, [user('u9', 'c9', 'someone.else@delta.example')]),
    };
    const { gw: gateway, calls } = gw(routes);
    const result = await gateway.callTool('project_changes_since', PERIOD, PERSON);
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as { projects: Array<{ projectId: string }>; complete: boolean };
    expect(findDaluxTool('dalux_project_changes_since')!.outputSchema!.safeParse(data).success).toBe(true);
    expect(data.projects.map(project => project.projectId)).toEqual([P]);
    expect(data.complete).toBe(true);
    // Q was asked only who its users are.
    expect(calls.filter(call => call.includes(Q))).toEqual([`/1.2/projects/${Q}/users`]);
    expect(data).not.toHaveProperty('actingUser');

    const one = await gateway.callTool('handover_readiness', { projectId: P }, PERSON);
    expect(one.isError).toBeUndefined();
    expect(one.structuredContent).not.toHaveProperty('actingUser');
    expect(findDaluxTool('dalux_handover_readiness')!.outputSchema!.safeParse(one.structuredContent).success).toBe(true);

    // A project the person is not on is refused before anything of it is read.
    const refused = await gateway.callTool('handover_readiness', { projectId: Q }, PERSON);
    expect(refused).toMatchObject({ isError: true, refused: 'project_not_allowed' });
  });

  it('keep to the allowlist when no project is named', async () => {
    const routes: Record<string, Route> = {
      '/5.1/projects': page('/5.1/projects', [{ data: { projectId: P } }, { data: { projectId: Q } }]),
      ...changesProject(P),
    };
    const { gw: gateway, calls } = gw(routes, { allowedProjectIds: [P] });
    const result = await gateway.callTool('project_changes_since', PERIOD);
    expect((result.structuredContent as { projects: Array<{ projectId: string }> }).projects.map(p => p.projectId)).toEqual([P]);
    expect(calls.some(call => call.includes(Q))).toBe(false);
  });

  it('return structuredContent on the MCP server, which the SDK client checks against the form', async () => {
    const stub = routeFetch(handoverProject(P));
    const server = createServer({ client: new DaluxClient({ apiKey: 'k', fetchImpl: stub.fetchImpl, maxAttempts: 1 }) });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
    const { tools } = await mcp.listTools();
    expect(tools.find(tool => tool.name === 'dalux_handover_readiness')?.outputSchema?.type).toBe('object');
    const result = await mcp.callTool({ name: 'dalux_handover_readiness', arguments: { projectId: P } });
    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as { status: string }).status).toBe('not_ready');
  });
});

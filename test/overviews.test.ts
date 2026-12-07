import { describe, expect, it } from 'vitest';
import { DaluxClient } from '../src/dalux/client.js';
import { formOverview, qualityOverview, taskOverview, taskState, trendPeriods } from '../src/dalux/overviews.js';
import { BASE, gateway, stubFetch, type Stub } from './helpers.js';

// Invented data in the shapes the Dalux Build API 4.15 returns.
const P = '1001';
const self = (path: string) => ({ links: [{ rel: 'self', href: `${BASE}${path}` }] });

const TASKS: Record<string, Stub> = {
  [`${BASE}/5.2/projects/${P}/tasks`]: {
    body: {
      ...self(`/5.2/projects/${P}/tasks`),
      items: [
        { data: { taskId: 't1', number: 'M-1', subject: 'Revne i flise', usage: 'Task', type: { typeId: 'ty1', name: 'Mangel' }, created: '2026-10-01T08:00:00Z', createdBy: { userId: 'u1' }, location: { building: { name: 'Hus A' }, drawing: { name: 'Plan 1' } } } },
        { data: { taskId: 't2', number: 'M-2', subject: 'Manglende fuge', usage: 'Task', type: { typeId: 'ty1', name: 'Mangel' }, created: '2026-10-02T08:00:00Z', createdBy: { userId: 'u1' } } },
        { data: { taskId: 't3', number: 'S-1', subject: 'Åbent hul i dæk', usage: 'SafetyIssue', type: { typeId: 'ty2', name: 'Sikkerhed' }, created: '2026-10-03T08:00:00Z', createdBy: { userId: 'u2' } } },
        { data: { taskId: 't4', number: 'M-3', subject: 'Uden ændringer', usage: 'Task', type: { typeId: 'ty1', name: 'Mangel' }, created: '2026-10-04T08:00:00Z', createdBy: { userId: 'u2' } } },
        // An incremental list repeats an item later: the latest occurrence wins.
        { data: { taskId: 't2', number: 'M-2', subject: 'Manglende fuge, rettet', usage: 'Task', type: { typeId: 'ty1', name: 'Mangel' }, created: '2026-10-02T08:00:00Z', createdBy: { userId: 'u1' } } },
      ],
    },
  },
  [`${BASE}/2.3/projects/${P}/tasks/changes`]: {
    body: {
      ...self(`/2.3/projects/${P}/tasks/changes`),
      items: [
        { taskId: 't1', timestamp: '2026-10-01T08:00:00Z', action: 'assign', fields: { status: 'Open', currentResponsible: { userId: 'u3' }, assignedTo: { roleId: 'r1', roleName: 'Udfører' }, workpackageId: 'wp1' } },
        { taskId: 't2', timestamp: '2026-10-02T08:00:00Z', action: 'assign', fields: { status: 'Open', currentResponsible: { userId: 'u3' }, workpackageId: 'wp1' } },
        { taskId: 't3', timestamp: '2026-10-03T08:00:00Z', action: 'assign', fields: { status: 'Open', currentResponsible: { userId: 'u4' }, workpackageId: 'wp2' } },
        { taskId: 't2', timestamp: '2026-10-05T08:00:00Z', action: 'complete', fields: { status: 'Approved closed', currentResponsible: { userId: 'u1' } } },
        // Out of order on the page: still applied by its time.
        { taskId: 't1', timestamp: '2026-10-01T07:00:00Z', action: 'assign', fields: { status: 'Draft' } },
      ],
    },
  },
};

function client(routes: Record<string, Stub>) {
  return new DaluxClient({ apiKey: 'k', fetchImpl: stubFetch(routes) as unknown as typeof fetch });
}

describe('task overview', () => {
  it('keeps the latest status and responsible per task from the change feed', async () => {
    const result = await taskOverview(client(TASKS), { projectId: P, state: 'any' });
    expect(result.complete).toBe(true);
    expect(result.counts).toMatchObject({ tasks: 4, open: 2, closed: 1, unknown: 1 });
    expect(result.counts.byStatus).toEqual({ Open: 2, 'Approved closed': 1, '(none)': 1 });
    expect(result.counts.openByResponsibleUserId).toEqual({ u3: 1, u4: 1 });
    const t1 = result.tasks.find(row => row.taskId === 't1')!;
    expect(t1).toMatchObject({ status: 'Open', state: 'open', responsibleUserId: 'u3', assignedToRole: 'Udfører', workpackageId: 'wp1', createdByUserId: 'u1', location: { building: 'Hus A', drawing: 'Plan 1', level: null } });
    const t2 = result.tasks.find(row => row.taskId === 't2')!;
    expect(t2).toMatchObject({ subject: 'Manglende fuge, rettet', state: 'closed', responsibleUserId: 'u1', workpackageId: 'wp1', lastChange: '2026-10-05T08:00:00Z' });
    // Open first, longest waiting on top; closed last.
    expect(result.tasks.map(row => row.taskId)).toEqual(['t1', 't3', 't4', 't2']);
  });

  it('gives days open on open tasks and orders them by creation on request', async () => {
    const changes = TASKS[`${BASE}/2.3/projects/${P}/tasks/changes`]!.body as { items: unknown[] };
    const routes = {
      ...TASKS,
      [`${BASE}/2.3/projects/${P}/tasks/changes`]: {
        body: { ...changes, items: [...changes.items, { taskId: 't1', timestamp: '2026-10-20T08:00:00Z', action: 'comment', fields: { status: 'Open' } }] },
      },
    };
    const c = client(routes);
    const waiting = await taskOverview(c, { projectId: P });
    expect(waiting.tasks.map(r => r.taskId)).toEqual(['t3', 't1']);
    const oldest = await taskOverview(c, { projectId: P, orderBy: 'created' });
    expect(oldest.tasks.map(r => r.taskId)).toEqual(['t1', 't3']);
    const days = Math.floor((Date.now() - Date.parse('2026-10-01T08:00:00Z')) / 86_400_000);
    expect(oldest.tasks[0]!.daysOpen).toBe(days);
    const closed = await taskOverview(c, { projectId: P, state: 'closed' });
    expect(closed.tasks[0]!.daysOpen).toBeNull();
  });

  it('filters on state, usage, responsible, creator and work package', async () => {
    const c = client(TASKS);
    expect((await taskOverview(c, { projectId: P })).tasks.map(r => r.taskId)).toEqual(['t1', 't3']);
    expect((await taskOverview(c, { projectId: P, state: 'closed' })).tasks.map(r => r.taskId)).toEqual(['t2']);
    expect((await taskOverview(c, { projectId: P, usage: 'SafetyIssue' })).tasks.map(r => r.taskId)).toEqual(['t3']);
    expect((await taskOverview(c, { projectId: P, responsibleUserId: 'u3' })).tasks.map(r => r.taskId)).toEqual(['t1']);
    expect((await taskOverview(c, { projectId: P, state: 'any', createdByUserId: 'u2' })).tasks.map(r => r.taskId)).toEqual(['t3', 't4']);
    expect((await taskOverview(c, { projectId: P, state: 'any', workpackageId: 'wp1' })).tasks.map(r => r.taskId)).toEqual(['t1', 't2']);
  });

  it('filters on a period of the last change or the creation date, and lists closed tasks newest first', async () => {
    const changes = TASKS[`${BASE}/2.3/projects/${P}/tasks/changes`]!.body as { items: unknown[] };
    const routes = {
      ...TASKS,
      [`${BASE}/2.3/projects/${P}/tasks/changes`]: {
        body: { ...changes, items: [...changes.items, { taskId: 't3', timestamp: '2026-10-09T08:00:00Z', action: 'approve', fields: { status: 'Approved closed' } }] },
      },
    };
    const c = client(routes);
    const closed = await taskOverview(c, { projectId: P, state: 'closed' });
    expect(closed.tasks.map(r => r.taskId)).toEqual(['t3', 't2']);
    // Closed in the week of 5 October (until is exclusive).
    expect((await taskOverview(c, { projectId: P, state: 'closed', since: '2026-10-05', until: '2026-10-09' })).tasks.map(r => r.taskId)).toEqual(['t2']);
    // Created in the period, whatever happened since.
    expect((await taskOverview(c, { projectId: P, state: 'any', periodOf: 'created', since: '2026-10-03', until: '2026-10-04' })).tasks.map(r => r.taskId)).toEqual(['t3']);
    await expect(taskOverview(c, { projectId: P, since: '2026-10-09', until: '2026-10-01' })).rejects.toThrow('until must be after since');
  });

  it('refuses a date that does not exist and counts dates in the time zone asked for', async () => {
    const c = client(TASKS);
    await expect(taskOverview(c, { projectId: P, since: '2026-02-30' })).rejects.toThrow('not a real date');
    await expect(formOverview(client(FORMS), { projectId: P, until: '2026-02-30T10:00:00Z' })).rejects.toThrow('not a real date');
    await expect(taskOverview(c, { projectId: P, since: '2026-10-01', timeZone: 'Mars/Olympus' })).rejects.toThrow('IANA time zone');
    const day = { projectId: P, state: 'any' as const, periodOf: 'created' as const };
    // Created: t1 2026-10-01T08:00Z, t2 10-02T08:00Z, t3 10-03T08:00Z, t4 10-04T08:00Z.
    const createdOn = async (since: string, until: string, timeZone?: string) =>
      (await taskOverview(c, { ...day, since, until, ...(timeZone ? { timeZone } : {}) })).tasks.map(r => r.taskId);
    expect(await createdOn('2026-10-03', '2026-10-04')).toEqual(['t3']);
    // Europe/Copenhagen (UTC+2): 1 October is 09-30T22:00Z to 10-01T22:00Z.
    expect(await createdOn('2026-10-01', '2026-10-02', 'Europe/Copenhagen')).toEqual(['t1']);
    // Pacific/Kiritimati (UTC+14): 4 October is 10-03T10:00Z to 10-04T10:00Z (t4), 3 October the day before (t3).
    expect(await createdOn('2026-10-04', '2026-10-05', 'Pacific/Kiritimati')).toEqual(['t4']);
    expect(await createdOn('2026-10-03', '2026-10-04', 'Pacific/Kiritimati')).toEqual(['t3']);
    // America/Los_Angeles (UTC-7): 2 October is 10-02T07:00Z to 10-03T07:00Z.
    expect(await createdOn('2026-10-02', '2026-10-03', 'America/Los_Angeles')).toEqual(['t2']);
    // The day daylight saving ends in Copenhagen (25 October 2026) starts at 24 October 22:00Z.
    const { periodBounds } = await import('../src/dalux/overviews.js');
    expect(new Date(periodBounds('2026-10-25', undefined, 'Europe/Copenhagen').from!).toISOString()).toBe('2026-10-24T22:00:00.000Z');
    expect(new Date(periodBounds('2026-10-26', undefined, 'Europe/Copenhagen').from!).toISOString()).toBe('2026-10-25T23:00:00.000Z');
  });

  it('says when the change feed was stopped before its end', async () => {
    const changes = TASKS[`${BASE}/2.3/projects/${P}/tasks/changes`]!.body as { items: unknown[] };
    const routes = {
      ...TASKS,
      [`${BASE}/2.3/projects/${P}/tasks/changes`]: {
        body: { items: changes.items, links: [{ rel: 'self', href: `${BASE}/2.3/projects/${P}/tasks/changes?p=1` }, { rel: 'nextPage', href: `${BASE}/2.3/projects/${P}/tasks/changes?p=2` }] },
      },
    };
    const result = await taskOverview(client(routes), { projectId: P });
    expect(result.complete).toBe(false);
    expect(result.note).toContain('latest changes were not read');
  });

  it('sends the type filter to Dalux and lists at most limit rows while counting all', async () => {
    const fetchImpl = stubFetch(TASKS);
    const c = new DaluxClient({ apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await taskOverview(c, { projectId: P, state: 'any', typeId: "ty'1", limit: 1 });
    const first = String(fetchImpl.mock.calls[0]?.[0]);
    expect(new URL(first).searchParams.get('$filter')).toBe("data/type/typeId eq 'ty''1'");
    expect(result.tasks).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.counts.tasks).toBe(4);
  });

  it('treats a project without changes as tasks with unknown state', async () => {
    const routes = { ...TASKS, [`${BASE}/2.3/projects/${P}/tasks/changes`]: { status: 404, body: { message: 'No task changes on project' } } };
    const result = await taskOverview(client(routes), { projectId: P, state: 'any' });
    expect(result.counts).toMatchObject({ tasks: 4, unknown: 4 });
  });

  it('gives the responsible company per row and counts open tasks per company and work package', async () => {
    const routes = {
      ...TASKS,
      [`${BASE}/1.2/projects/${P}/users`]: {
        body: { ...self(`/1.2/projects/${P}/users`), items: [{ data: { userId: 'u3', companyId: 'c1' } }, { data: { userId: 'u4', companyId: 'c2' } }, { data: { userId: 'u1', companyId: 'c1' } }] },
      },
      [`${BASE}/3.1/projects/${P}/companies`]: {
        body: { ...self(`/3.1/projects/${P}/companies`), items: [{ data: { companyId: 'c1', name: 'Kragh Tømrer' } }, { data: { companyId: 'c2', name: 'Fjord El' } }] },
      },
    };
    const result = await taskOverview(client(routes), { projectId: P, byCompany: true });
    expect(result.counts.openByResponsibleCompany).toEqual({ 'Fjord El': 1, 'Kragh Tømrer': 1 });
    expect(result.counts.openByWorkpackageId).toEqual({ wp1: 1, wp2: 1 });
    expect(result.tasks.find(row => row.taskId === 't1')?.responsibleCompany).toEqual({ companyId: 'c1', name: 'Kragh Tømrer' });
    // Without byCompany the users and companies are not read.
    const plain = await taskOverview(client(TASKS), { projectId: P });
    expect(plain.counts).not.toHaveProperty('openByResponsibleCompany');
    expect(plain.tasks[0]).not.toHaveProperty('responsibleCompany');
  });

  it('says when a task was closed, and forgets it when the task is reopened', async () => {
    const changes = TASKS[`${BASE}/2.3/projects/${P}/tasks/changes`]!.body as { items: unknown[] };
    const routes = {
      ...TASKS,
      [`${BASE}/2.3/projects/${P}/tasks/changes`]: {
        body: {
          ...changes,
          items: [
            ...changes.items,
            { taskId: 't3', timestamp: '2026-10-06T08:00:00Z', action: 'complete', fields: { status: 'closed' } },
            { taskId: 't3', timestamp: '2026-10-07T08:00:00Z', action: 'reopen', fields: { status: 'Open' } },
            // A later closed status after a closed one keeps the first time.
            { taskId: 't2', timestamp: '2026-10-08T08:00:00Z', action: 'edit', fields: { status: 'Approved closed' } },
          ],
        },
      },
    };
    const result = await taskOverview(client(routes), { projectId: P, state: 'any' });
    const row = (id: string) => result.tasks.find(r => r.taskId === id)!;
    expect(row('t2').closedAt).toBe('2026-10-05T08:00:00Z');
    expect(row('t3')).toMatchObject({ state: 'open', closedAt: null });
    expect(row('t1').closedAt).toBeNull();
  });

  it('draws the course per week: opened, closed and open at the end, over the filters but state and period', async () => {
    const result = await taskOverview(client(TASKS), { projectId: P, trend: 'week', since: '2026-09-28', until: '2026-10-12' });
    // t1-t4 created 1-4 October (week 40); t2 closed 5 October (week 41); t4 has no changes (unknown).
    expect(result.trend).toEqual([
      { period: '2026-W40', from: '2026-09-28', until: '2026-10-05', opened: 4, closed: 0, openAtEnd: 3 },
      { period: '2026-W41', from: '2026-10-05', until: '2026-10-12', opened: 0, closed: 1, openAtEnd: 2 },
    ]);
    expect(result.note).toContain('trend counts every task');
    const safety = await taskOverview(client(TASKS), { projectId: P, trend: 'month', usage: 'SafetyIssue', since: '2026-10-01', until: '2026-11-01' });
    expect(safety.trend).toEqual([{ period: '2026-10', from: '2026-10-01', until: '2026-11-01', opened: 1, closed: 0, openAtEnd: 1 }]);
    await expect(taskOverview(client(TASKS), { projectId: P, trend: 'week', since: '2025-01-01', until: '2026-01-01' })).rejects.toThrow('at most 26 periods');
  });

  it('says so when the trend starts after today, and says how openAtEnd is counted', async () => {
    const result = await taskOverview(client(TASKS), { projectId: P, trend: 'week', since: '2099-01-05', until: '2099-01-19' });
    expect(result.trend?.map(p => p.opened)).toEqual([0, 0]);
    expect(result.note).toContain('since is after today');
    expect(result.note).toContain('present status');
    const forms = await formOverview(client(FORMS), { projectId: P, trend: 'month', since: '2099-01-01', until: '2099-02-01' });
    expect(forms.note).toContain('since is after today');
    expect((await taskOverview(client(TASKS), { projectId: P, trend: 'week', since: '2026-09-28', until: '2026-10-12' })).note).not.toContain('since is after today');
  });

  it('gives the last eight weeks when no period is given', () => {
    const periods = trendPeriods('week', {}, Date.parse('2026-12-07T10:00:00Z'));
    expect(periods).toHaveLength(8);
    expect(periods[0]).toMatchObject({ period: '2026-W43', from: '2026-10-19' });
    expect(periods[7]).toMatchObject({ period: '2026-W50', from: '2026-12-07', until: '2026-12-14' });
    expect(trendPeriods('month', {}, Date.parse('2026-12-07T10:00:00Z')).map(p => p.period)).toEqual(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    expect(trendPeriods('week', { from: Date.parse('2026-12-31'), to: Date.parse('2027-01-11') }).map(p => p.period)).toEqual(['2026-W53', '2027-W01']);
    // In Copenhagen a week starts at Monday midnight local time (23:00 UTC on Sunday in winter, 22:00 in summer).
    const cph = trendPeriods('week', { from: Date.parse('2026-11-01T23:00:00Z'), to: Date.parse('2026-11-15T23:00:00Z') }, 0, 'Europe/Copenhagen');
    expect(cph.map(p => [p.period, p.from, new Date(p.start).toISOString()])).toEqual([
      ['2026-W45', '2026-11-02', '2026-11-01T23:00:00.000Z'],
      ['2026-W46', '2026-11-09', '2026-11-08T23:00:00.000Z'],
    ]);
    const summer = trendPeriods('month', { from: Date.parse('2026-06-30T22:00:00Z'), to: Date.parse('2026-07-31T22:00:00Z') }, 0, 'Europe/Copenhagen');
    expect(summer.map(p => [p.period, new Date(p.start).toISOString(), new Date(p.end).toISOString()])).toEqual([['2026-07', '2026-06-30T22:00:00.000Z', '2026-07-31T22:00:00.000Z']]);
  });

  it('reads Dalux status names as open or closed', () => {
    expect(taskState('Open')).toBe('open');
    expect(taskState('Reported ready')).toBe('open');
    expect(taskState('closed')).toBe('closed');
    expect(taskState('Rejected closed')).toBe('closed');
    expect(taskState(null)).toBe('unknown');
  });

  it('is a read tool of the gateway with the answer in a fixed form', async () => {
    const { gw } = gateway(TASKS);
    expect(gw.tools.find(tool => tool.name === 'task_overview')?.riskLevel).toBe('read');
    const result = await gw.callTool('task_overview', { projectId: P });
    expect(result.isError).toBeUndefined();
    expect(Object.keys(result.structuredContent as object).sort()).toEqual(['complete', 'counts', 'note', 'projectId', 'tasks', 'truncated']);
  });
});

const QUALITY: Record<string, Stub> = {
  [`${BASE}/1.2/projects/${P}/testPlans`]: { body: { ...self(`/1.2/projects/${P}/testPlans`), items: [{ data: { testPlanId: 'tp1', name: 'Kontrolplan VVS', workpackageId: 'wp1' } }, { data: { testPlanId: 'tp2', name: 'Kontrolplan El', workpackageId: 'wp2' } }] } },
  [`${BASE}/1.1/projects/${P}/testPlanItems`]: {
    body: {
      ...self(`/1.1/projects/${P}/testPlanItems`),
      items: [
        { data: { testPlanItemId: 'i1', testPlanId: 'tp1', planned: 4, ongoing: 1, completed: 2, nonPlannedOngoing: 0, nonPlannedCompleted: 1 } },
        { data: { testPlanItemId: 'i2', testPlanId: 'tp1', planned: 2, ongoing: 0, completed: 2, nonPlannedOngoing: 0, nonPlannedCompleted: 0 } },
        { data: { testPlanItemId: 'i3', testPlanId: 'tp2', planned: 5, ongoing: 0, completed: 0, nonPlannedOngoing: 0, nonPlannedCompleted: 0 } },
      ],
    },
  },
  [`${BASE}/1.2/projects/${P}/testPlanRegistrations`]: {
    body: { ...self(`/1.2/projects/${P}/testPlanRegistrations`), items: [{ data: { formId: 'f1', testPlanItemId: 'i1', status: 'approved' } }, { data: { formId: 'f2', testPlanItemId: 'i2', status: 'not_planned' } }, { data: { formId: 'f3', testPlanItemId: 'i1', status: 'approved' } }] },
  },
  [`${BASE}/1.2/projects/${P}/inspectionPlans`]: { body: { items: [] } },
  [`${BASE}/1.1/projects/${P}/inspectionPlanItems`]: { body: { items: [] } },
  [`${BASE}/2.1/projects/${P}/inspectionPlanRegistrations`]: { body: { items: [] } },
};

describe('quality overview', () => {
  it('sums Dalux’s counts per plan and counts registrations by status', async () => {
    const result = await qualityOverview(client(QUALITY), { projectId: P });
    expect(result.counts).toEqual({ plans: 2, controlPoints: 3, planned: 11, ongoing: 1, completed: 4, nonPlannedOngoing: 0, nonPlannedCompleted: 1 });
    expect(result.plans[0]).toEqual({
      kind: 'test', planId: 'tp1', name: 'Kontrolplan VVS', workpackageId: 'wp1', controlPoints: 2, planned: 6, ongoing: 1, completed: 4,
      nonPlannedOngoing: 0, nonPlannedCompleted: 1, registrationsByStatus: { approved: 2, not_planned: 1 },
    });
    const filtered = await qualityOverview(client(QUALITY), { projectId: P, kind: 'test', workpackageId: 'wp2' });
    expect(filtered.plans.map(plan => plan.planId)).toEqual(['tp2']);
  });
});

const FORMS: Record<string, Stub> = {
  [`${BASE}/2.2/projects/${P}/forms`]: {
    body: {
      ...self(`/2.2/projects/${P}/forms`),
      items: [
        { data: { formId: 'f1', number: 'APV-1', type: 'regular', template: { name: 'APV' }, status: 'open', created: '2026-11-03T08:00:00Z', createdBy: { userId: 'u1' }, workpackageId: 'wp1', deleted: false } },
        { data: { formId: 'f2', number: 'APV-2', type: 'regular', template: { name: 'APV' }, status: 'closed', created: '2026-10-03T08:00:00Z', createdBy: { userId: 'u2' }, deleted: false } },
        { data: { formId: 'f3', number: 'SR-1', type: 'simple', template: { name: 'Sikkerhedsrunde' }, status: 'closed', created: '2026-11-10T08:00:00Z', createdBy: { userId: 'u1' }, deleted: false } },
        { data: { formId: 'f4', number: 'SR-2', type: 'simple', template: { name: 'Sikkerhedsrunde' }, status: 'closed', created: '2026-11-11T08:00:00Z', deleted: true } },
      ],
    },
  },
};

describe('form overview', () => {
  it('counts forms by status and template, newest first, without deleted ones', async () => {
    const result = await formOverview(client(FORMS), { projectId: P });
    expect(result.counts).toEqual({ forms: 3, openNow: 1, byStatus: { closed: 2, open: 1 }, byTemplate: { APV: { closed: 1, open: 1 }, Sikkerhedsrunde: { closed: 1 } } });
    expect(result.forms.map(form => form.formId)).toEqual(['f3', 'f1', 'f2']);
  });

  it('counts the forms created per month by template, over the filters but the period', async () => {
    const result = await formOverview(client(FORMS), { projectId: P, trend: 'month', since: '2026-10-01', until: '2026-12-01', status: 'closed' });
    expect(result.trend).toEqual([
      { period: '2026-10', from: '2026-10-01', until: '2026-11-01', forms: 1, byTemplate: { APV: 1 } },
      { period: '2026-11', from: '2026-11-01', until: '2026-12-01', forms: 1, byTemplate: { Sikkerhedsrunde: 1 } },
    ]);
    expect((await formOverview(client(FORMS), { projectId: P })).trend).toBeUndefined();
  });

  it('filters on date, template, status and creator', async () => {
    const c = client(FORMS);
    expect((await formOverview(c, { projectId: P, since: '2026-11-01' })).forms.map(f => f.formId)).toEqual(['f3', 'f1']);
    expect((await formOverview(c, { projectId: P, since: '2026-11-01', until: '2026-11-10' })).forms.map(f => f.formId)).toEqual(['f1']);
    expect((await formOverview(c, { projectId: P, until: '2026-11-01' })).forms.map(f => f.formId)).toEqual(['f2']);
    expect((await formOverview(c, { projectId: P, template: 'apv', status: 'OPEN' })).forms.map(f => f.formId)).toEqual(['f1']);
    expect((await formOverview(c, { projectId: P, createdByUserId: 'u2' })).forms.map(f => f.formId)).toEqual(['f2']);
  });
});

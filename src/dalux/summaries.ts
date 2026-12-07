import { z } from 'zod/v4';
import type { DaluxClient } from './client.js';
import { fetchPages } from './pagination.js';
import { PLAN_PATHS, type PlanKind } from './forms.js';
import { encodePathParam } from '../path-params.js';
import { allowedProjectIds, currentActAs, heldToOwnProjects } from './policy.js';
import { personProjects } from './membership.js';
import { PROJECT_LIST_PATH } from './project-ref.js';
import {
  bump,
  checkedTimeZone,
  companyKey,
  daysSince,
  inPeriod,
  itemData,
  latestById,
  limitRows,
  OVERVIEW_MAX_PAGES,
  periodBounds,
  readTaskRows,
  readToEnd,
  readUserCompanies,
  sortedCounts,
  taskState,
  text,
  type CompanyRef,
  type Json,
  type TaskOverviewRow,
} from './overviews.js';

/**
 * Two summaries that answer a question the Dalux Build API has no one request for, each in a fixed form
 * (outputSchema): what has happened on a project, or on all of the person's projects, since a date
 * (projectChangesSince), and whether a project is ready for handover (handoverReadiness). They read Dalux's own
 * lists to their end (up to OVERVIEW_MAX_PAGES pages per list), count across every page, and say `complete: false`
 * with a reason when something could not be read. Nothing is kept between calls.
 *
 * Neither answer names a person: no user id, name or email of ours. A responsible user is given as their company
 * (the project's users and companies), so a host can give the tools to a role that sees companies, not people.
 * Subjects and plan names are Dalux's own text and are passed on as they are.
 */

/** Projects one changes-since call reads at most. */
export const MAX_SUMMARY_PROJECTS = 25;
/** Projects read at the same time. */
const PROJECT_CONCURRENCY = 3;
const DEFAULT_SUMMARY_ROWS = 20;

export const INCOMPLETE_REASONS = ['list_too_long', 'unreadable', 'too_many_projects', 'membership_unreadable'] as const;
type IncompleteReason = (typeof INCOMPLETE_REASONS)[number];
interface Incomplete {
  projectId: string | null;
  reason: IncompleteReason;
}

// ---------------------------------------------------------------- reading

interface PlanData {
  kind: PlanKind;
  plans: Json[];
  items: Json[];
  zones: Json[];
  registrations: Json[];
}

const ID_FIELDS = {
  inspection: { plan: 'inspectionPlanId', item: 'inspectionPlanItemId', zone: 'inspectionPlanItemZoneId' },
  test: { plan: 'testPlanId', item: 'testPlanItemId', zone: 'testPlanItemZoneId' },
} as const;

/** The inspection and test plans of a project: plans, control points, registrations and, when asked, zones. */
async function readPlans(client: DaluxClient, project: string, withZones: boolean) {
  let complete = true;
  const read = async (path: string) => {
    const page = await fetchPages(client, path.replace('{projectId}', project), { maxPages: OVERVIEW_MAX_PAGES });
    complete &&= readToEnd(page);
    return page.items.map(itemData);
  };
  const kinds: PlanData[] = [];
  for (const kind of ['inspection', 'test'] as const) {
    const paths = PLAN_PATHS[kind];
    const ids = ID_FIELDS[kind];
    kinds.push({
      kind,
      plans: latestById(await read(paths.plans), ids.plan),
      items: latestById(await read(paths.items), ids.item),
      zones: withZones ? latestById(await read(paths.itemZones), ids.zone) : [],
      registrations: await read(paths.registrations),
    });
  }
  return { kinds, complete };
}

interface FormRow {
  formId: string;
  number: string | null;
  template: string | null;
  status: string | null;
  workpackageId: string | null;
  created: string | null;
}

async function readForms(client: DaluxClient, project: string) {
  const page = await fetchPages(client, `/2.2/projects/${project}/forms`, { maxPages: OVERVIEW_MAX_PAGES });
  const forms: FormRow[] = latestById(page.items, 'formId')
    .filter(form => form.deleted !== true)
    .map(form => ({
      formId: text(form.formId) ?? '',
      number: text(form.number) ?? null,
      template: text(itemData(form.template).name) ?? null,
      status: text(form.status) ?? null,
      workpackageId: text(form.workpackageId) ?? null,
      created: text(form.created) ?? null,
    }));
  return { forms, complete: readToEnd(page) };
}

/** Run `work` on each value, a few at a time, in order of the results. */
async function inTurn<T, R>(values: T[], work: (value: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(values.length);
  let next = 0;
  const worker = async () => {
    while (next < values.length) {
      const index = next;
      next += 1;
      results[index] = await work(values[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROJECT_CONCURRENCY, values.length) }, worker));
  return results;
}

// ---------------------------------------------------------------- the fixed forms

const counts = z.record(z.string(), z.number().int());
const companySchema = z.object({ companyId: z.string().nullable(), name: z.string().nullable() });
const incompleteSchema = z.object({ projectId: z.string().nullable(), reason: z.enum(INCOMPLETE_REASONS) });
/** Added by the server when the project was named by number or name. */
const resolvedProjectSchema = z
  .object({
    projectId: z.string(),
    number: z.string().nullable().optional(),
    projectName: z.string().nullable().optional(),
    matchedBy: z.string(),
  })
  .optional();

const changedTaskSchema = z.object({
  taskId: z.string(),
  number: z.string().nullable(),
  subject: z.string().nullable(),
  usage: z.string().nullable(),
  type: z.string().nullable(),
  status: z.string().nullable(),
  /** Opened: the company responsible now. Closed: the company responsible just before it was closed. */
  company: companySchema,
  created: z.string().nullable(),
  closedAt: z.string().nullable(),
});

const projectChangesSchema = z.object({
  projectId: z.string(),
  projectName: z.string().nullable(),
  number: z.string().nullable(),
  complete: z.boolean(),
  tasks: z.object({
    opened: z.number().int(),
    closed: z.number().int(),
    openNow: z.number().int(),
    openedByUsage: counts,
    closedByUsage: counts,
    openedByCompany: counts,
    closedByCompany: counts,
  }),
  registrations: z.object({
    total: z.number().int(),
    byPlan: z.array(z.object({ kind: z.enum(['inspection', 'test']), planId: z.string(), name: z.string().nullable(), registrations: z.number().int() })),
  }),
  forms: z.object({ created: z.number().int(), byTemplate: counts }),
  /** Only when one project was asked for. */
  openedTasks: z.array(changedTaskSchema).optional(),
  closedTasks: z.array(changedTaskSchema).optional(),
});

export const projectChangesOutputShape = {
  period: z.object({ since: z.string(), until: z.string(), timeZone: z.string() }),
  complete: z.boolean(),
  incomplete: z.array(incompleteSchema),
  totals: z.object({
    projects: z.number().int(),
    tasksOpened: z.number().int(),
    tasksClosed: z.number().int(),
    openNow: z.number().int(),
    registrations: z.number().int(),
    forms: z.number().int(),
  }),
  projects: z.array(projectChangesSchema),
  truncated: z.boolean(),
  note: z.string(),
  resolvedProject: resolvedProjectSchema,
};

type ProjectChanges = z.infer<typeof projectChangesSchema>;
type ChangedTask = z.infer<typeof changedTaskSchema>;

// ---------------------------------------------------------------- changes since

export interface ProjectChangesInput {
  projectId?: string;
  since: string;
  until?: string;
  timeZone?: string;
  limit?: number;
}

interface ProjectRef {
  projectId: string;
  projectName: string | null;
  number: string | null;
}

/** The projects a call without projectId reads: the allowlist and, for a person held to their projects, theirs. */
async function reachableProjects(client: DaluxClient): Promise<{ projects: ProjectRef[]; incomplete: Incomplete[] }> {
  const page = await fetchPages(client, PROJECT_LIST_PATH, { maxPages: OVERVIEW_MAX_PAGES });
  const incomplete: Incomplete[] = [];
  if (!readToEnd(page)) incomplete.push({ projectId: null, reason: 'list_too_long' });
  let projects: ProjectRef[] = latestById(page.items, 'projectId').map(project => ({
    projectId: text(project.projectId) ?? '',
    projectName: text(project.projectName) ?? null,
    number: text(project.number) ?? null,
  }));
  projects = projects.filter(project => project.projectId !== '');
  const allowed = allowedProjectIds();
  if (allowed) projects = projects.filter(project => allowed.has(project.projectId));
  const actAs = currentActAs();
  if (actAs && heldToOwnProjects()) {
    const mine = await personProjects(client, projects.map(project => project.projectId), actAs.email);
    projects = projects.filter(project => mine.projects.has(project.projectId));
    if (mine.unreadable > 0) incomplete.push({ projectId: null, reason: 'membership_unreadable' });
  }
  return { projects, incomplete };
}

async function changesOnProject(
  client: DaluxClient,
  ref: ProjectRef,
  bounds: { from?: number; to?: number },
  rows: { limit: number | undefined } | undefined,
  now: number,
): Promise<{ changes: ProjectChanges; incomplete: Incomplete[]; truncated: boolean }> {
  const project = encodePathParam(ref.projectId, 'projectId');
  const tasks = await readTaskRows(client, project, undefined, now);
  const companies = await readUserCompanies(client, project);
  const { forms, complete: formsComplete } = await readForms(client, project);
  const plans = await readPlans(client, project, false);

  const changedTask = (row: TaskOverviewRow, company: CompanyRef): ChangedTask => ({
    taskId: row.taskId,
    number: row.number,
    subject: row.subject,
    usage: row.usage,
    type: row.type.name ?? row.type.typeId,
    status: row.status,
    company,
    created: row.created,
    closedAt: row.closedAt,
  });
  const opened: ChangedTask[] = [];
  const closed: ChangedTask[] = [];
  const openedByUsage = new Map<string, number>();
  const closedByUsage = new Map<string, number>();
  const openedByCompany = new Map<string, number>();
  const closedByCompany = new Map<string, number>();
  let openNow = 0;
  for (const row of tasks.rows) {
    if (row.state === 'open') openNow += 1;
    if (inPeriod(row.created, bounds)) {
      const company = companies.companyOf(row.responsibleUserId);
      opened.push(changedTask(row, company));
      bump(openedByUsage, row.usage ?? '(none)');
      bump(openedByCompany, companyKey(company));
    }
    if (row.closedAt !== null && inPeriod(row.closedAt, bounds)) {
      const company = companies.companyOf(tasks.fields.get(row.taskId)?.responsibleBeforeClose);
      closed.push(changedTask(row, company));
      bump(closedByUsage, row.usage ?? '(none)');
      bump(closedByCompany, companyKey(company));
    }
  }
  opened.sort((a, b) => (a.created ?? '').localeCompare(b.created ?? '') || a.taskId.localeCompare(b.taskId));
  closed.sort((a, b) => (a.closedAt ?? '').localeCompare(b.closedAt ?? '') || a.taskId.localeCompare(b.taskId));

  // A registration is new when its form was created in the period; each form counts once per plan.
  const formCreated = new Map(forms.map(form => [form.formId, form.created]));
  const byPlan: ProjectChanges['registrations']['byPlan'] = [];
  const newForms = new Set<string>();
  for (const data of plans.kinds) {
    const ids = ID_FIELDS[data.kind];
    const planOfItem = new Map<string, string>();
    for (const item of data.items) {
      const itemId = text(item[ids.item]);
      const planId = text(item[ids.plan]);
      if (itemId !== undefined && planId !== undefined) planOfItem.set(itemId, planId);
    }
    const formsOfPlan = new Map<string, Set<string>>();
    for (const registration of data.registrations) {
      const formId = text(registration.formId);
      const planId = planOfItem.get(text(registration[ids.item]) ?? '');
      if (formId === undefined || planId === undefined || !formCreated.has(formId)) continue;
      if (!inPeriod(formCreated.get(formId) ?? null, bounds)) continue;
      const set = formsOfPlan.get(planId) ?? new Set<string>();
      set.add(formId);
      formsOfPlan.set(planId, set);
      newForms.add(formId);
    }
    for (const plan of data.plans) {
      const planId = text(plan[ids.plan]);
      const set = planId === undefined ? undefined : formsOfPlan.get(planId);
      if (planId !== undefined && set) byPlan.push({ kind: data.kind, planId, name: text(plan.name) ?? null, registrations: set.size });
    }
  }
  byPlan.sort((a, b) => b.registrations - a.registrations || (a.name ?? '').localeCompare(b.name ?? ''));

  const byTemplate = new Map<string, number>();
  let formsCreated = 0;
  for (const form of forms) {
    if (!inPeriod(form.created, bounds)) continue;
    formsCreated += 1;
    bump(byTemplate, form.template ?? '(none)');
  }

  const complete = tasks.tasksComplete && tasks.changesComplete && companies.complete && formsComplete && plans.complete;
  let truncated = false;
  const details: Pick<ProjectChanges, 'openedTasks' | 'closedTasks'> = {};
  if (rows !== undefined) {
    const o = limitRows(opened, rows.limit, DEFAULT_SUMMARY_ROWS);
    const c = limitRows(closed, rows.limit, DEFAULT_SUMMARY_ROWS);
    details.openedTasks = o.rows;
    details.closedTasks = c.rows;
    truncated = o.truncated || c.truncated;
  }
  return {
    changes: {
      ...ref,
      complete,
      tasks: {
        opened: opened.length,
        closed: closed.length,
        openNow,
        openedByUsage: sortedCounts(openedByUsage),
        closedByUsage: sortedCounts(closedByUsage),
        openedByCompany: sortedCounts(openedByCompany),
        closedByCompany: sortedCounts(closedByCompany),
      },
      registrations: { total: newForms.size, byPlan },
      forms: { created: formsCreated, byTemplate: sortedCounts(byTemplate) },
      ...details,
    },
    incomplete: complete ? [] : [{ projectId: ref.projectId, reason: 'list_too_long' }],
    truncated,
  };
}

export async function projectChangesSince(client: DaluxClient, input: ProjectChangesInput, now = Date.now()) {
  const timeZone = checkedTimeZone(input.timeZone);
  const bounds = periodBounds(input.since, input.until, timeZone);
  const to = bounds.to ?? now;
  if (bounds.from !== undefined && bounds.from >= to) throw new Error('since must be before until (or now).');
  const period = { from: bounds.from, to };
  const incomplete: Incomplete[] = [];
  const single = input.projectId !== undefined;
  let refs: ProjectRef[];
  if (single) {
    refs = [{ projectId: input.projectId!, projectName: null, number: null }];
  } else {
    const reachable = await reachableProjects(client);
    incomplete.push(...reachable.incomplete);
    refs = reachable.projects;
    if (refs.length > MAX_SUMMARY_PROJECTS) {
      incomplete.push({ projectId: null, reason: 'too_many_projects' });
      refs = refs.slice(0, MAX_SUMMARY_PROJECTS);
    }
  }

  const results = await inTurn(refs, async ref => {
    try {
      return await changesOnProject(client, ref, period, single ? { limit: input.limit } : undefined, now);
    } catch (error) {
      // One project's failure stops a call about that project, never a call about all of them.
      if (single) throw error;
      return { failed: ref };
    }
  });
  const projects: ProjectChanges[] = [];
  let truncated = false;
  for (const result of results) {
    if ('failed' in result) {
      incomplete.push({ projectId: result.failed.projectId, reason: 'unreadable' });
      continue;
    }
    projects.push(result.changes);
    incomplete.push(...result.incomplete);
    truncated ||= result.truncated;
  }
  const sum = (pick: (project: ProjectChanges) => number) => projects.reduce((total, project) => total + pick(project), 0);
  return {
    period: {
      since: new Date(period.from ?? 0).toISOString(),
      until: new Date(period.to).toISOString(),
      timeZone,
    },
    complete: incomplete.length === 0,
    incomplete,
    totals: {
      projects: projects.length,
      tasksOpened: sum(project => project.tasks.opened),
      tasksClosed: sum(project => project.tasks.closed),
      openNow: sum(project => project.tasks.openNow),
      registrations: sum(project => project.registrations.total),
      forms: sum(project => project.forms.created),
    },
    projects,
    truncated,
    note: [
      'Opened: tasks created in the period; closed: tasks that got their present closed status in the period (from the change feed). The company of a closed task is the one responsible just before it was closed.',
      'registrations: registrations in the inspection and test plans whose form was created in the period, each form once per plan. forms: every form and checklist created in the period, by template.',
      'No people: responsible users are given as their company. Subjects are Dalux’s own text.',
      single ? undefined : 'Several projects: numbers only. Ask with one projectId for the tasks themselves.',
      incomplete.length === 0
        ? undefined
        : `incomplete lists what could not be read to its end (more than ${OVERVIEW_MAX_PAGES} pages, an error, or more than ${MAX_SUMMARY_PROJECTS} projects): the numbers cover what was read.`,
      truncated ? 'Only the first rows are listed (limit); the counts cover every task.' : undefined,
    ]
      .filter(Boolean)
      .join(' '),
  };
}

// ---------------------------------------------------------------- handover readiness

/** Task usages that hold up a handover while open. Safety observations and good practice are counted apart. */
const BLOCKING_USAGES: ReadonlySet<string> = new Set(['task', 'approval', 'safetyissue']);

export const BLOCKER_KINDS = [
  'control_points_without_registration',
  'control_points_with_open_registration',
  'zones_without_registration',
  'open_forms',
  'open_tasks',
] as const;

const missingPointSchema = z.object({
  kind: z.enum(['inspection', 'test']),
  planId: z.string(),
  plan: z.string().nullable(),
  number: z.string().nullable(),
  subject: z.string().nullable(),
  heading: z.string().nullable(),
  /** no_registration, open_registration (every registration's form is still open) or zone_without_registration. */
  reason: z.enum(['no_registration', 'open_registration', 'zone_without_registration']),
  zone: z.string().nullable(),
});

const openTaskSchema = z.object({
  taskId: z.string(),
  number: z.string().nullable(),
  subject: z.string().nullable(),
  usage: z.string().nullable(),
  type: z.string().nullable(),
  status: z.string().nullable(),
  company: companySchema,
  created: z.string().nullable(),
  daysOpen: z.number().int().nullable(),
});

export const handoverOutputShape = {
  projectId: z.string(),
  status: z.enum(['ready', 'not_ready', 'unknown']),
  blockers: z.array(z.object({ kind: z.enum(BLOCKER_KINDS), count: z.number().int() })),
  controlPoints: z.object({
    total: z.number().int(),
    withoutRegistration: z.number().int(),
    withOpenRegistration: z.number().int(),
    zonesWithoutRegistration: z.number().int(),
    plans: z.array(
      z.object({
        kind: z.enum(['inspection', 'test']),
        planId: z.string(),
        name: z.string().nullable(),
        workpackageId: z.string().nullable(),
        controlPoints: z.number().int(),
        withoutRegistration: z.number().int(),
        withOpenRegistration: z.number().int(),
        zonesWithoutRegistration: z.number().int(),
      }),
    ),
    missing: z.array(missingPointSchema),
  }),
  openForms: z.object({
    count: z.number().int(),
    byTemplate: counts,
    oldest: z.array(
      z.object({
        formId: z.string(),
        number: z.string().nullable(),
        template: z.string().nullable(),
        status: z.string().nullable(),
        created: z.string().nullable(),
        daysOpen: z.number().int().nullable(),
      }),
    ),
  }),
  openTasks: z.object({
    blocking: z.number().int(),
    other: z.number().int(),
    byUsage: counts,
    blockingByCompany: counts,
    oldest: z.array(openTaskSchema),
  }),
  unknownState: z.object({ tasks: z.number().int() }),
  complete: z.boolean(),
  incomplete: z.array(incompleteSchema),
  truncated: z.boolean(),
  note: z.string(),
  resolvedProject: resolvedProjectSchema,
};

export interface HandoverInput {
  projectId: string;
  workpackageId?: string;
  limit?: number;
}

export async function handoverReadiness(client: DaluxClient, input: HandoverInput, now = Date.now()) {
  const project = encodePathParam(input.projectId, 'projectId');
  const wp = input.workpackageId;
  const plans = await readPlans(client, project, true);
  const { forms, complete: formsComplete } = await readForms(client, project);
  const tasks = await readTaskRows(client, project, undefined, now);
  const companies = await readUserCompanies(client, project);
  let truncated = false;
  const limited = <T>(rows: T[]) => {
    const result = limitRows(rows, input.limit, DEFAULT_SUMMARY_ROWS);
    truncated ||= result.truncated;
    return result.rows;
  };

  // Control points: a registration counts when its form exists (not deleted); it is done when that form is closed.
  const formById = new Map(forms.map(form => [form.formId, form]));
  const planRows: z.infer<typeof handoverOutputShape.controlPoints>['plans'] = [];
  const missing: Array<z.infer<typeof missingPointSchema>> = [];
  for (const data of plans.kinds) {
    const ids = ID_FIELDS[data.kind];
    const registrationsOf = new Map<string, Json[]>();
    for (const registration of data.registrations) {
      if (!formById.has(text(registration.formId) ?? '')) continue;
      const itemId = text(registration[ids.item]) ?? '';
      registrationsOf.set(itemId, [...(registrationsOf.get(itemId) ?? []), registration]);
    }
    const zonesOf = new Map<string, Json[]>();
    for (const zone of data.zones) {
      const itemId = text(zone[ids.item]) ?? '';
      zonesOf.set(itemId, [...(zonesOf.get(itemId) ?? []), zone]);
    }
    for (const plan of data.plans) {
      const planId = text(plan[ids.plan]);
      if (planId === undefined) continue;
      const workpackageId = text(plan.workpackageId) ?? null;
      if (wp !== undefined && workpackageId !== wp) continue;
      const row = { kind: data.kind, planId, name: text(plan.name) ?? null, workpackageId, controlPoints: 0, withoutRegistration: 0, withOpenRegistration: 0, zonesWithoutRegistration: 0 };
      for (const item of data.items.filter(entry => text(entry[ids.plan]) === planId)) {
        row.controlPoints += 1;
        const point = { kind: data.kind, planId, plan: row.name, number: text(item.number) ?? null, subject: text(item.subject) ?? null, heading: text(item.heading) ?? null };
        const registrations = registrationsOf.get(text(item[ids.item]) ?? '') ?? [];
        if (registrations.length === 0) {
          row.withoutRegistration += 1;
          missing.push({ ...point, reason: 'no_registration', zone: null });
          continue;
        }
        const closed = registrations.some(registration => taskState(formById.get(text(registration.formId) ?? '')?.status ?? null) === 'closed');
        if (!closed) {
          row.withOpenRegistration += 1;
          missing.push({ ...point, reason: 'open_registration', zone: null });
        }
        const registeredZones = new Set(registrations.map(registration => text(registration[ids.zone])).filter(Boolean));
        for (const zone of zonesOf.get(text(item[ids.item]) ?? '') ?? []) {
          if (registeredZones.has(text(zone[ids.zone]))) continue;
          row.zonesWithoutRegistration += 1;
          missing.push({ ...point, reason: 'zone_without_registration', zone: text(zone.name) ?? text(zone[ids.zone]) ?? null });
        }
      }
      planRows.push(row);
    }
  }
  planRows.sort((a, b) => b.withoutRegistration + b.withOpenRegistration - (a.withoutRegistration + a.withOpenRegistration) || (a.name ?? '').localeCompare(b.name ?? ''));
  const total = (pick: (row: (typeof planRows)[number]) => number) => planRows.reduce((sum, row) => sum + pick(row), 0);

  // Forms: open is every status that is not closed (as for tasks); a form without a status counts as open.
  const openForms = forms
    .filter(form => (wp === undefined || form.workpackageId === wp) && taskState(form.status) !== 'closed')
    .sort((a, b) => (a.created ?? '').localeCompare(b.created ?? '') || a.formId.localeCompare(b.formId));
  const formsByTemplate = new Map<string, number>();
  for (const form of openForms) bump(formsByTemplate, form.template ?? '(none)');

  // Tasks: open defects, approvals and safety issues block; observations and good practice are counted apart.
  const own = tasks.rows.filter(row => wp === undefined || row.workpackageId === wp);
  const blocks = (row: TaskOverviewRow) => row.usage === null || BLOCKING_USAGES.has(row.usage.toLowerCase());
  const open = own.filter(row => row.state === 'open');
  const blocking = open.filter(blocks).sort((a, b) => (a.created ?? '').localeCompare(b.created ?? '') || a.taskId.localeCompare(b.taskId));
  const unknownTasks = own.filter(row => row.state === 'unknown' && blocks(row)).length;
  const byUsage = new Map<string, number>();
  for (const row of open) bump(byUsage, row.usage ?? '(none)');
  const byCompany = new Map<string, number>();
  for (const row of blocking) bump(byCompany, companyKey(companies.companyOf(row.responsibleUserId)));

  const blockers = (
    [
      ['control_points_without_registration', total(row => row.withoutRegistration)],
      ['control_points_with_open_registration', total(row => row.withOpenRegistration)],
      ['zones_without_registration', total(row => row.zonesWithoutRegistration)],
      ['open_forms', openForms.length],
      ['open_tasks', blocking.length],
    ] as const
  )
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => ({ kind, count }));
  const complete = plans.complete && formsComplete && tasks.tasksComplete && tasks.changesComplete && companies.complete;
  const status = blockers.length > 0 ? 'not_ready' : !complete || unknownTasks > 0 ? 'unknown' : 'ready';

  return {
    projectId: input.projectId,
    status,
    blockers,
    controlPoints: {
      total: total(row => row.controlPoints),
      withoutRegistration: total(row => row.withoutRegistration),
      withOpenRegistration: total(row => row.withOpenRegistration),
      zonesWithoutRegistration: total(row => row.zonesWithoutRegistration),
      plans: planRows,
      missing: limited(missing),
    },
    openForms: {
      count: openForms.length,
      byTemplate: sortedCounts(formsByTemplate),
      oldest: limited(openForms).map(form => ({
        formId: form.formId,
        number: form.number,
        template: form.template,
        status: form.status,
        created: form.created,
        daysOpen: daysSince(form.created, now),
      })),
    },
    openTasks: {
      blocking: blocking.length,
      other: open.length - blocking.length,
      byUsage: sortedCounts(byUsage),
      blockingByCompany: sortedCounts(byCompany),
      oldest: limited(blocking).map(row => ({
        taskId: row.taskId,
        number: row.number,
        subject: row.subject,
        usage: row.usage,
        type: row.type.name ?? row.type.typeId,
        status: row.status,
        company: companies.companyOf(row.responsibleUserId),
        created: row.created,
        daysOpen: row.daysOpen,
      })),
    },
    unknownState: { tasks: unknownTasks },
    complete,
    incomplete: complete ? [] : [{ projectId: input.projectId, reason: 'list_too_long' as const }],
    truncated,
    note: [
      'status: not_ready when anything in blockers is above zero; unknown when nothing blocks but a list could not be read to its end or a defect, approval or safety issue has no known status (no changes in Dalux); ready otherwise.',
      'A control point is documented when one of its registrations has a closed form; with zones, every zone needs a registration. An open form that is a registration counts both under open_forms and under its control point.',
      'Open tasks that block: Task, Approval and SafetyIssue; safety observations and good practice are in openTasks.other. No people: responsible users are given as their company.',
      truncated ? 'Only the first rows of each list are given (limit); the counts cover everything read.' : undefined,
    ]
      .filter(Boolean)
      .join(' '),
  };
}

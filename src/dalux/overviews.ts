import type { DaluxClient } from './client.js';
import { fetchPages, type PageResult } from './pagination.js';
import { PLAN_PATHS } from './forms.js';
import { encodePathParam } from '../path-params.js';
import { isNoTaskChanges } from './tasks.js';

/**
 * Overviews that answer everyday questions in one call: the state of every
 * task (open, closed, who is responsible), the state of the quality plans and
 * the forms on a project. Each reads Dalux's own lists and gives an answer in
 * a fixed form. Nothing is kept between calls.
 *
 * The Dalux Build API gives a task's status, responsible user and assigned
 * role only in the change feed (GET /2.3/projects/{projectId}/tasks/changes,
 * `fields.status`, `fields.currentResponsible`, `fields.assignedTo`), not on
 * the task itself, so the task overview reads both and keeps the latest value
 * of each field per task.
 */

/** Pages read per list in one overview call (each Dalux page is about 100 items). */
export const OVERVIEW_MAX_PAGES = 25;
/** Rows returned at most; the counts always cover every task read. */
export const MAX_OVERVIEW_ROWS = 500;
const DEFAULT_OVERVIEW_ROWS = 100;

export type Json = Record<string, unknown>;

export function record(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

/** A list item: Dalux wraps most of them in `data`. */
export function itemData(item: unknown): Json {
  const value = record(item);
  return 'data' in value ? record(value.data) : value;
}

export function text(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

export function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** True when the list was read to its end (no more pages, or the end of an incremental list). */
export function readToEnd(page: PageResult): boolean {
  return page.nextPage === undefined || page.endOfIncrementalStream;
}

/** Incremental lists can repeat an item on a later page: the latest occurrence wins. */
export function latestById(items: unknown[], idField: string): Json[] {
  const byId = new Map<string, Json>();
  const withoutId: Json[] = [];
  for (const item of items) {
    const data = itemData(item);
    const id = text(data[idField]);
    if (id === undefined) withoutId.push(data);
    else {
      byId.delete(id);
      byId.set(id, data);
    }
  }
  return [...byId.values(), ...withoutId];
}

export function limitRows<T>(rows: T[], limit: number | undefined, fallback = DEFAULT_OVERVIEW_ROWS): { rows: T[]; truncated: boolean } {
  const max = Math.min(Math.max(limit ?? fallback, 0), MAX_OVERVIEW_ROWS);
  return { rows: rows.slice(0, max), truncated: rows.length > max };
}

export function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

export function sortedCounts(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

// ---------------------------------------------------------------- tasks

export type TaskState = 'open' | 'closed' | 'unknown';
export const TASK_USAGES = ['Task', 'Approval', 'SafetyIssue', 'SafetyObservation', 'GoodPractice'] as const;

export interface TaskOverviewInput {
  projectId: string;
  /** open: every status that is not closed; closed: Dalux's closed statuses; any: all. */
  state?: 'open' | 'closed' | 'any';
  usage?: (typeof TASK_USAGES)[number];
  typeId?: string;
  responsibleUserId?: string;
  createdByUserId?: string;
  workpackageId?: string;
  /** Only tasks whose `periodOf` date is at or after this time (ISO 8601). */
  since?: string;
  /** Only tasks whose `periodOf` date is before this time (ISO 8601; a date means the start of that day, UTC). */
  until?: string;
  /** Which date since/until look at: the last change (default) or when the task was created. */
  periodOf?: 'lastChange' | 'created';
  /** The IANA time zone a date (YYYY-MM-DD) in since/until is counted in; default UTC. */
  timeZone?: string;
  /** Add the responsible user's company to each row and count open tasks per company (reads the project's users and companies). */
  byCompany?: boolean;
  /** Add opened, closed and open-at-end counts per week or month (see `trend` in the answer). */
  trend?: TrendUnit;
  /** Order of the open tasks: longest since the last change first (default), or the oldest task first. */
  orderBy?: 'lastChange' | 'created';
  limit?: number;
}

/** How far `timeZone` is ahead of UTC at the instant `utc`, in milliseconds. */
function zoneOffset(utc: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utc));
  const part = (type: string) => Number(parts.find(p => p.type === type)?.value);
  return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) - utc;
}

/** A time zone the caller named (IANA, such as Europe/Copenhagen), checked; default UTC. */
export function checkedTimeZone(timeZone: string | undefined): string {
  const zone = timeZone?.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    throw new Error('timeZone must be an IANA time zone such as Europe/Copenhagen or UTC.');
  }
  return zone;
}

/**
 * One period bound as a time. A date (YYYY-MM-DD) is the start of that day in `timeZone`; a date-time carries its own
 * zone. A date that does not exist (2026-02-30) is refused, never moved to another day.
 */
function boundTime(value: string, name: string, timeZone: string): number {
  const date = /^(\d{4})-(\d{2})-(\d{2})(?=$|T)/.exec(value);
  if (date) {
    const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      throw new Error(`${name} is not a real date.`);
    }
    if (value.length === 10) {
      const midnight = Date.UTC(year, month - 1, day);
      // Twice, so a day on which the zone changes its offset (daylight saving) lands right.
      const first = midnight - zoneOffset(midnight, timeZone);
      return midnight - zoneOffset(first, timeZone);
    }
  }
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new Error(`${name} must be a date (YYYY-MM-DD) or an ISO date-time.`);
  return time;
}

/** A period's bounds as times; a malformed or impossible bound is refused. Dates count in `timeZone` (default UTC). */
export function periodBounds(
  since: string | undefined,
  until: string | undefined,
  timeZone?: string,
): { from?: number; to?: number } {
  const zone = checkedTimeZone(timeZone);
  const parse = (value: string | undefined, name: string) => (value === undefined ? undefined : boundTime(value, name, zone));
  const from = parse(since, 'since');
  const to = parse(until, 'until');
  if (from !== undefined && to !== undefined && to <= from) throw new Error('until must be after since.');
  return { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) };
}

export function inPeriod(date: string | null, bounds: { from?: number; to?: number }): boolean {
  if (bounds.from === undefined && bounds.to === undefined) return true;
  const time = date === null ? Number.NaN : Date.parse(date);
  if (Number.isNaN(time)) return false;
  return (bounds.from === undefined || time >= bounds.from) && (bounds.to === undefined || time < bounds.to);
}

// ---------------------------------------------------------------- trends

export type TrendUnit = 'week' | 'month';
/** Periods in a trend at most. */
export const MAX_TREND_PERIODS = 26;
/** Periods in a trend when no since is given: the last eight weeks or six months, the current one included. */
const DEFAULT_TREND_PERIODS: Record<TrendUnit, number> = { week: 8, month: 6 };
const DAY = 24 * 60 * 60 * 1000;

/** The start of the week (Monday) or month a time falls in, read as wall time (UTC fields; local in a trend). */
function periodStart(time: number, unit: TrendUnit): number {
  const d = new Date(time);
  if (unit === 'month') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return midnight - ((d.getUTCDay() + 6) % 7) * DAY;
}

function nextPeriod(start: number, unit: TrendUnit): number {
  if (unit === 'week') return start + 7 * DAY;
  const d = new Date(start);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/** "2026-W47" (ISO week) or "2026-11". */
function periodLabel(start: number, unit: TrendUnit): string {
  const d = new Date(start);
  if (unit === 'month') return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  const thursday = new Date(start + 3 * DAY);
  const year = thursday.getUTCFullYear();
  const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * DAY)) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);

export interface TrendPeriod {
  period: string;
  /** First day of the period, a local date in the trend's timeZone. */
  from: string;
  /** First day after the period, a local date in the trend's timeZone. */
  until: string;
}

/** Said with a trend whose since is after now: the periods from today on have nothing in them yet. */
export function futureTrendNote(bounds: { from?: number }, now = Date.now()): string | undefined {
  return bounds.from !== undefined && bounds.from > now
    ? 'since is after today: the trend starts in the future, so its periods hold nothing yet.'
    : undefined;
}

/**
 * The whole weeks or months of a trend, counted in `timeZone` (default UTC): from the period `since` falls in up to the
 * one before `until` (or the current one), at most MAX_TREND_PERIODS. Without since: the last eight weeks or six months.
 * `from` and `until` are the local first days; `start` and `end` the instants they begin.
 */
export function trendPeriods(
  unit: TrendUnit,
  bounds: { from?: number; to?: number },
  now = Date.now(),
  timeZone = 'UTC',
): Array<TrendPeriod & { start: number; end: number }> {
  const zone = checkedTimeZone(timeZone);
  // Local wall time as if it were UTC, and back: the same two steps as a date bound (boundTime).
  const toLocal = (time: number) => time + zoneOffset(time, zone);
  const toInstant = (local: number) => local - zoneOffset(local - zoneOffset(local, zone), zone);
  const last = periodStart(toLocal(bounds.to === undefined ? now : bounds.to - 1), unit);
  let first = bounds.from === undefined ? last : periodStart(toLocal(bounds.from), unit);
  if (bounds.from === undefined) for (let i = 1; i < DEFAULT_TREND_PERIODS[unit]; i += 1) first = periodStart(first - 1, unit);
  const periods: Array<TrendPeriod & { start: number; end: number }> = [];
  for (let local = first; local <= last; local = nextPeriod(local, unit)) {
    if (periods.length === MAX_TREND_PERIODS) {
      throw new Error(`A trend has at most ${MAX_TREND_PERIODS} periods: choose a later since or a longer unit.`);
    }
    const next = nextPeriod(local, unit);
    periods.push({ period: periodLabel(local, unit), from: isoDay(local), until: isoDay(next), start: toInstant(local), end: toInstant(next) });
  }
  return periods;
}

export function timeOf(value: string | null): number | undefined {
  if (value === null) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : time;
}

/** Whole days from a time to now; null for a missing or future time. */
export function daysSince(value: string | null, now = Date.now()): number | null {
  const time = timeOf(value);
  return time === undefined || time > now ? null : Math.floor((now - time) / DAY);
}

export interface TaskOverviewRow {
  taskId: string;
  number: string | null;
  subject: string | null;
  usage: string | null;
  type: { typeId: string | null; name: string | null };
  workflow: string | null;
  status: string | null;
  state: TaskState;
  responsibleUserId: string | null;
  assignedToRole: string | null;
  workpackageId: string | null;
  createdByUserId: string | null;
  created: string | null;
  lastChange: string | null;
  /** When the task got its present closed status; null while it is open or unknown. */
  closedAt: string | null;
  /** Whole days since the task was created, while it is open; null otherwise. */
  daysOpen: number | null;
  /** With byCompany: the company of the responsible user, by Dalux's project companies. */
  responsibleCompany?: { companyId: string | null; name: string | null };
  location: { building: string | null; level: string | null; drawing: string | null };
}

/** Dalux's statuses: "closed", "Approved closed", "Rejected closed" and the like are closed; none means unknown. */
export function taskState(status: string | null): TaskState {
  if (status === null || status.trim() === '') return 'unknown';
  return /closed|lukket|discontinued|archived/i.test(status) ? 'closed' : 'open';
}

interface TaskFields {
  status?: string;
  responsibleUserId?: string;
  assignedToRole?: string;
  workpackageId?: string;
  lastChange?: string;
  closedAt?: string;
  /** The responsible user just before the task got its present closed status: the one who fixed it. */
  responsibleBeforeClose?: string;
}

/** The latest value of each field per task, from the change feed (read in Dalux's order, oldest first). */
export function foldChanges(changes: unknown[]): Map<string, TaskFields> {
  const ordered = changes.map(itemData).map((change, index) => ({ change, index }));
  ordered.sort((a, b) => {
    const ta = text(a.change.timestamp) ?? '';
    const tb = text(b.change.timestamp) ?? '';
    return ta === tb ? a.index - b.index : ta < tb ? -1 : 1;
  });
  const byTask = new Map<string, TaskFields>();
  for (const { change } of ordered) {
    const taskId = text(change.taskId);
    if (taskId === undefined) continue;
    const state = byTask.get(taskId) ?? {};
    const fields = record(change.fields);
    const status = text(fields.status);
    if (status !== undefined) {
      const wasClosed = taskState(state.status ?? null) === 'closed';
      const isClosed = taskState(status) === 'closed';
      if (isClosed && !wasClosed) {
        state.closedAt = text(change.timestamp);
        // Before this change's own responsible is applied below: the closing change often hands the task back to its
        // creator for approval, so the one who fixed it is the one who held it before.
        state.responsibleBeforeClose = state.responsibleUserId;
      }
      if (!isClosed) {
        state.closedAt = undefined;
        state.responsibleBeforeClose = undefined;
      }
      state.status = status;
    }
    if ('currentResponsible' in fields) state.responsibleUserId = text(record(fields.currentResponsible).userId);
    if ('assignedTo' in fields) state.assignedToRole = text(record(fields.assignedTo).roleName);
    const workpackageId = text(fields.workpackageId);
    if (workpackageId !== undefined) state.workpackageId = workpackageId;
    state.lastChange = text(change.timestamp) ?? state.lastChange;
    byTask.set(taskId, state);
  }
  return byTask;
}

export function taskRow(task: Json, fields: TaskFields | undefined, now = Date.now()): TaskOverviewRow {
  const type = record(task.type);
  const location = record(task.location);
  const status = fields?.status ?? null;
  return {
    taskId: text(task.taskId) ?? '',
    number: text(task.number) ?? null,
    subject: text(task.subject) ?? null,
    usage: text(task.usage) ?? null,
    type: { typeId: text(type.typeId) ?? null, name: text(type.name) ?? null },
    workflow: text(record(task.workflow).name) ?? null,
    status,
    state: taskState(status),
    responsibleUserId: fields?.responsibleUserId ?? null,
    assignedToRole: fields?.assignedToRole ?? null,
    workpackageId: fields?.workpackageId ?? null,
    createdByUserId: text(record(task.createdBy).userId) ?? null,
    created: text(task.created) ?? null,
    lastChange: fields?.lastChange ?? null,
    closedAt: taskState(status) === 'closed' ? (fields?.closedAt ?? null) : null,
    daysOpen: taskState(status) === 'open' ? daysSince(text(task.created) ?? null, now) : null,
    location: {
      building: text(record(location.building).name) ?? null,
      level: text(record(location.level).name) ?? null,
      drawing: text(record(location.drawing).name) ?? null,
    },
  };
}

/** The tasks of a project with their latest status, responsible and dates (task list and change feed, every page). */
export async function readTaskRows(client: DaluxClient, project: string, typeId?: string, now = Date.now()) {
  const tasksPage = await fetchPages(client, `/5.2/projects/${project}/tasks`, {
    maxPages: OVERVIEW_MAX_PAGES,
    query: typeId ? { $filter: `data/type/typeId eq '${typeId.replace(/'/g, "''")}'` } : undefined,
  });
  let changesPage: PageResult;
  try {
    changesPage = await fetchPages(client, `/2.3/projects/${project}/tasks/changes`, { maxPages: OVERVIEW_MAX_PAGES });
  } catch (error) {
    if (!isNoTaskChanges(error)) throw error;
    changesPage = { items: [], pagesFetched: 1, endOfIncrementalStream: true };
  }
  const fields = foldChanges(changesPage.items);
  const rows = latestById(tasksPage.items, 'taskId')
    .filter(task => task.deleted !== true)
    .map(task => taskRow(task, fields.get(text(task.taskId) ?? ''), now));
  return { rows, fields, tasksComplete: readToEnd(tasksPage), changesComplete: readToEnd(changesPage) };
}

export interface CompanyRef {
  companyId: string | null;
  name: string | null;
}

/** The company of each project user, by the project's users (companyId) and companies (name). */
export async function readUserCompanies(client: DaluxClient, project: string) {
  const users = await fetchPages(client, `/1.2/projects/${project}/users`, { maxPages: OVERVIEW_MAX_PAGES });
  const companies = await fetchPages(client, `/3.1/projects/${project}/companies`, { maxPages: OVERVIEW_MAX_PAGES });
  const companyOfUser = new Map<string, string>();
  for (const user of latestById(users.items, 'userId')) {
    const userId = text(user.userId);
    const companyId = text(user.companyId);
    if (userId !== undefined && companyId !== undefined) companyOfUser.set(userId, companyId);
  }
  const companyName = new Map<string, string>();
  for (const company of latestById(companies.items, 'companyId')) {
    const companyId = text(company.companyId);
    const name = text(company.name);
    if (companyId !== undefined && name !== undefined) companyName.set(companyId, name);
  }
  const companyOf = (userId: string | null | undefined): CompanyRef => {
    const companyId = userId == null ? undefined : companyOfUser.get(userId);
    return { companyId: companyId ?? null, name: companyId === undefined ? null : (companyName.get(companyId) ?? null) };
  };
  return { companyOf, complete: readToEnd(users) && readToEnd(companies) };
}

/** A company as a count key: its name, else its id, else "(none)". */
export function companyKey(company: CompanyRef | undefined): string {
  return company?.name ?? company?.companyId ?? '(none)';
}

export async function taskOverview(client: DaluxClient, input: TaskOverviewInput) {
  const bounds = periodBounds(input.since, input.until, input.timeZone);
  const project = encodePathParam(input.projectId, 'projectId');
  const { rows: all, tasksComplete, changesComplete } = await readTaskRows(client, project, input.typeId);

  let companiesComplete = true;
  if (input.byCompany) {
    const companies = await readUserCompanies(client, project);
    companiesComplete = companies.complete;
    for (const row of all) row.responsibleCompany = companies.companyOf(row.responsibleUserId);
  }

  const state = input.state ?? 'open';
  // Every filter but state and period: the tasks a trend counts.
  const matching = all.filter(
    row =>
      (input.usage === undefined || row.usage?.toLowerCase() === input.usage.toLowerCase()) &&
      (input.responsibleUserId === undefined || row.responsibleUserId === input.responsibleUserId) &&
      (input.createdByUserId === undefined || row.createdByUserId === input.createdByUserId) &&
      (input.workpackageId === undefined || row.workpackageId === input.workpackageId),
  );
  const wanted = matching.filter(
    row =>
      (state === 'any' || row.state === state) &&
      inPeriod(input.periodOf === 'created' ? row.created : (row.lastChange ?? row.created), bounds),
  );

  const trend = input.trend
    ? trendPeriods(input.trend, bounds, Date.now(), input.timeZone).map(({ period, from, until, start, end }) => {
        const within = (time: number | undefined) => time !== undefined && time >= start && time < end;
        return {
          period,
          from,
          until,
          opened: matching.filter(row => within(timeOf(row.created))).length,
          closed: matching.filter(row => within(timeOf(row.closedAt))).length,
          openAtEnd: matching.filter(row => {
            if (row.state === 'unknown') return false;
            const created = timeOf(row.created);
            const closed = timeOf(row.closedAt);
            if (created === undefined || created >= end) return false;
            // Closed with an unknown time cannot be placed: left out.
            if (row.state === 'closed') return closed !== undefined && closed >= end;
            return true;
          }).length,
        };
      })
    : undefined;

  const byState = new Map<string, number>();
  const byStatus = new Map<string, number>();
  const byResponsible = new Map<string, number>();
  const byType = new Map<string, number>();
  const byUsage = new Map<string, number>();
  const byWorkpackage = new Map<string, number>();
  const byCompany = new Map<string, number>();
  for (const row of wanted) {
    bump(byState, row.state);
    bump(byStatus, row.status ?? '(none)');
    bump(byUsage, row.usage ?? '(none)');
    bump(byType, row.type.name ?? row.type.typeId ?? '(none)');
    if (row.state === 'open') {
      bump(byResponsible, row.responsibleUserId ?? '(none)');
      bump(byWorkpackage, row.workpackageId ?? '(none)');
      if (input.byCompany) bump(byCompany, row.responsibleCompany?.name ?? row.responsibleCompany?.companyId ?? '(none)');
    }
  }

  // Open first with the oldest change on top (what has waited longest), or with orderBy created the oldest task on
  // top; closed last with the newest on top (what was just finished).
  const order = { open: 0, unknown: 1, closed: 2 } as const;
  const when = (row: TaskOverviewRow) =>
    input.orderBy === 'created' && row.state !== 'closed' ? (row.created ?? '') : (row.lastChange ?? row.created ?? '');
  wanted.sort(
    (a, b) =>
      order[a.state] - order[b.state] ||
      (a.state === 'closed' ? when(b).localeCompare(when(a)) : when(a).localeCompare(when(b))) ||
      a.taskId.localeCompare(b.taskId),
  );
  const { rows, truncated } = limitRows(wanted, input.limit);
  const complete = tasksComplete && changesComplete;
  return {
    projectId: input.projectId,
    complete,
    counts: {
      tasks: wanted.length,
      open: byState.get('open') ?? 0,
      closed: byState.get('closed') ?? 0,
      unknown: byState.get('unknown') ?? 0,
      byStatus: sortedCounts(byStatus),
      byUsage: sortedCounts(byUsage),
      byType: sortedCounts(byType),
      openByResponsibleUserId: sortedCounts(byResponsible),
      openByWorkpackageId: sortedCounts(byWorkpackage),
      ...(input.byCompany ? { openByResponsibleCompany: sortedCounts(byCompany) } : {}),
    },
    ...(trend ? { trend } : {}),
    tasks: rows,
    truncated,
    note: [
      'Status, responsible user and assigned role come from the Dalux change feed; a task without changes has state unknown.',
      'User ids are the project users of dalux_list_project_users.',
      tasksComplete ? undefined : `The task list has more than ${OVERVIEW_MAX_PAGES} pages: the counts cover the tasks read so far.`,
      changesComplete
        ? undefined
        : `The change feed has more than ${OVERVIEW_MAX_PAGES} pages and is read from its start, so the latest changes were not read: status, responsible user and last change can be out of date. Use dalux_get_task_changes with its nextPage to read on.`,
      truncated ? 'Only the first rows are listed (limit); the counts cover every task.' : undefined,
      input.byCompany && !companiesComplete
        ? `The project's users or companies have more than ${OVERVIEW_MAX_PAGES} pages: some companies may be missing.`
        : undefined,
      trend
        ? 'trend counts every task that matches the filters other than state and period: opened by creation date, closed by when the task got its present closed status, openAtEnd open at the end of the period. openAtEnd is worked out from each task’s present status: a task that was closed and has been reopened counts as open in every period since it was created, and a closed task whose closing time is not known does not count in openAtEnd. Tasks without changes (state unknown) count only as opened. Periods are weeks (Monday) or months in timeZone (default UTC).'
        : undefined,
      trend ? futureTrendNote(bounds) : undefined,
    ]
      .filter(Boolean)
      .join(' '),
  };
}

// ---------------------------------------------------------------- quality plans

export interface QualityOverviewInput {
  projectId: string;
  kind?: 'inspection' | 'test' | 'all';
  workpackageId?: string;
}

export async function qualityOverview(client: DaluxClient, input: QualityOverviewInput) {
  const project = encodePathParam(input.projectId, 'projectId');
  const kinds = input.kind === 'inspection' || input.kind === 'test' ? [input.kind] : (['inspection', 'test'] as const);
  const plans: Array<Record<string, unknown>> = [];
  let complete = true;
  for (const kind of kinds) {
    const paths = PLAN_PATHS[kind];
    const read = async (path: string) => {
      const page = await fetchPages(client, path.replace('{projectId}', project), { maxPages: OVERVIEW_MAX_PAGES });
      complete &&= readToEnd(page);
      return page.items.map(itemData);
    };
    const planIdField = kind === 'inspection' ? 'inspectionPlanId' : 'testPlanId';
    const itemIdField = kind === 'inspection' ? 'inspectionPlanItemId' : 'testPlanItemId';
    const [planList, items, registrations] = [await read(paths.plans), await read(paths.items), await read(paths.registrations)];

    const itemPlan = new Map<string, string>();
    for (const item of items) {
      const itemId = text(item[itemIdField]);
      const planId = text(item[planIdField]);
      if (itemId !== undefined && planId !== undefined) itemPlan.set(itemId, planId);
    }
    for (const plan of planList) {
      const planId = text(plan[planIdField]);
      if (planId === undefined) continue;
      const workpackageId = text(plan.workpackageId) ?? null;
      if (input.workpackageId !== undefined && workpackageId !== input.workpackageId) continue;
      const own = items.filter(item => text(item[planIdField]) === planId);
      const byStatus = new Map<string, number>();
      for (const registration of registrations) {
        if (itemPlan.get(text(registration[itemIdField]) ?? '') === planId) bump(byStatus, text(registration.status) ?? '(none)');
      }
      const sum = (field: string) => own.reduce((total, item) => total + count(item[field]), 0);
      plans.push({
        kind,
        planId,
        name: text(plan.name) ?? null,
        workpackageId,
        controlPoints: own.length,
        planned: sum('planned'),
        ongoing: sum('ongoing'),
        completed: sum('completed'),
        nonPlannedOngoing: sum('nonPlannedOngoing'),
        nonPlannedCompleted: sum('nonPlannedCompleted'),
        registrationsByStatus: sortedCounts(byStatus),
      });
    }
  }
  const total = (field: string) => plans.reduce((sum, plan) => sum + count(plan[field]), 0);
  return {
    projectId: input.projectId,
    complete,
    counts: {
      plans: plans.length,
      controlPoints: total('controlPoints'),
      planned: total('planned'),
      ongoing: total('ongoing'),
      completed: total('completed'),
      nonPlannedOngoing: total('nonPlannedOngoing'),
      nonPlannedCompleted: total('nonPlannedCompleted'),
    },
    plans,
    note:
      'planned, ongoing and completed are Dalux’s own counts per control point, summed per plan. ' +
      'registrationsByStatus counts the registrations of each plan by their status.' +
      (complete ? '' : ` More than ${OVERVIEW_MAX_PAGES} pages in a list: the counts cover what was read.`),
  };
}

// ---------------------------------------------------------------- forms

export interface FormOverviewInput {
  projectId: string;
  /** Only forms created at or after this time (ISO 8601). */
  since?: string;
  /** Only forms created before this time (ISO 8601; a date means the start of that day, UTC). */
  until?: string;
  /** The IANA time zone a date (YYYY-MM-DD) in since/until is counted in; default UTC. */
  timeZone?: string;
  template?: string;
  status?: string;
  createdByUserId?: string;
  workpackageId?: string;
  /** Add the forms created per week or month, by template (see `trend` in the answer). */
  trend?: TrendUnit;
  limit?: number;
}

export async function formOverview(client: DaluxClient, input: FormOverviewInput) {
  const project = encodePathParam(input.projectId, 'projectId');
  const page = await fetchPages(client, `/2.2/projects/${project}/forms`, { maxPages: OVERVIEW_MAX_PAGES });
  const bounds = periodBounds(input.since, input.until, input.timeZone);
  const all = latestById(page.items, 'formId')
    .filter(form => form.deleted !== true)
    .map(form => ({
      formId: text(form.formId) ?? '',
      number: text(form.number) ?? null,
      template: text(record(form.template).name) ?? null,
      type: text(form.type) ?? null,
      status: text(form.status) ?? null,
      workpackageId: text(form.workpackageId) ?? null,
      createdByUserId: text(record(form.createdBy).userId) ?? null,
      created: text(form.created) ?? null,
      modified: text(form.modified) ?? null,
    }))
    .filter(
      form =>
        (input.template === undefined || form.template?.toLowerCase() === input.template.trim().toLowerCase()) &&
        (input.status === undefined || form.status?.toLowerCase() === input.status.trim().toLowerCase()) &&
        (input.createdByUserId === undefined || form.createdByUserId === input.createdByUserId) &&
        (input.workpackageId === undefined || form.workpackageId === input.workpackageId),
    );
  const forms = all.filter(form => inPeriod(form.created, bounds));
  const trend = input.trend
    ? trendPeriods(input.trend, bounds, Date.now(), input.timeZone).map(({ period, from, until, start, end }) => {
        const inside = all.filter(form => {
          const time = timeOf(form.created);
          return time !== undefined && time >= start && time < end;
        });
        const byTemplate = new Map<string, number>();
        for (const form of inside) bump(byTemplate, form.template ?? '(none)');
        return { period, from, until, forms: inside.length, byTemplate: sortedCounts(byTemplate) };
      })
    : undefined;

  const byTemplate = new Map<string, Map<string, number>>();
  const byStatus = new Map<string, number>();
  for (const form of forms) {
    const template = form.template ?? '(none)';
    const statuses = byTemplate.get(template) ?? new Map<string, number>();
    bump(statuses, form.status ?? '(none)');
    byTemplate.set(template, statuses);
    bump(byStatus, form.status ?? '(none)');
  }
  forms.sort((a, b) => (b.created ?? '').localeCompare(a.created ?? '') || a.formId.localeCompare(b.formId));
  const { rows, truncated } = limitRows(forms, input.limit);
  const complete = readToEnd(page);
  return {
    projectId: input.projectId,
    complete,
    counts: {
      forms: forms.length,
      // Open now, whatever the period: the filters other than since/until.
      openNow: all.filter(form => taskState(form.status) === 'open').length,
      byStatus: sortedCounts(byStatus),
      byTemplate: Object.fromEntries(
        [...byTemplate.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([template, statuses]) => [template, sortedCounts(statuses)]),
      ),
    },
    ...(trend ? { trend } : {}),
    forms: rows,
    truncated,
    note: [
      'Newest first. counts.openNow counts the forms not closed now, with the filters other than the period. dalux_get_form gives a form’s answered fields.',
      trend
        ? 'trend counts the forms created in each week (Monday) or month in timeZone (default UTC), by template, with the filters other than the period.'
        : undefined,
      trend ? futureTrendNote(bounds) : undefined,
      complete ? undefined : `More than ${OVERVIEW_MAX_PAGES} pages: the counts cover the forms read so far.`,
      truncated ? 'Only the first rows are listed (limit); the counts cover every form.' : undefined,
    ]
      .filter(Boolean)
      .join(' '),
  };
}

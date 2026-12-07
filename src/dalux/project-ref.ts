import type { DaluxClient } from './client.js';
import { fetchPages, MAX_PAGES_LIMIT } from './pagination.js';
import { allowedProjectIds, isToolDisabled } from './policy.js';

/**
 * Project references.
 *
 * Every Dalux Build API path takes the internal project id (`projectId` in
 * the project list, a long numeric id, on some tenants with a one-letter
 * prefix). People, and models working for
 * them, usually know a project by its number (`number`) or its name
 * (`projectName`) instead, and passing either one gets an HTTP 400/404 from
 * Dalux. resolveProjectRef turns such a reference into the internal id:
 *
 * - A value that looks like an internal id, or that is listed in
 *   DALUX_ALLOWED_PROJECT_IDS, is used unchanged without any extra request.
 * - Anything else is looked up in the project list (GET /5.1/projects,
 *   read fresh for every reference; nothing is kept between calls). Exact projectId, exact
 *   project number and exact name (both trimmed and case-insensitive) are
 *   matched together; matches that point at more than one project are
 *   ambiguous. No match, or an ambiguous one, is a ProjectRefError.
 * - Write tools (`exactOnly`) accept only an exact id: a number or name is
 *   refused with the projectId it would resolve to.
 * - When the project list is too long to read completely, a number or name
 *   is never resolved (a project on an unread page could match too): reads
 *   pass the value through unchanged, writes are refused.
 * - With DALUX_ALLOWED_PROJECT_IDS set, only allowlisted projects take part
 *   in the lookup, so the resolution never reveals other projects. While
 *   dalux_list_projects is disabled, errors name no candidate projects.
 * - If the project list cannot be read, the value is used unchanged and
 *   Dalux answers as it would have without the lookup.
 */

/**
 * Internal ids as the project list returns them: a long number, or (seen on
 * some tenants) one uppercase letter followed by a long number. Kept narrow
 * and case-sensitive so project numbers such as "S2024" or "S-1234" are
 * still resolved through the project list.
 */
const INTERNAL_ID_PATTERN = /^(?:\d{12,}|[A-Z]\d{15,})$/;

/** The project list the lookup reads (GET). */
export const PROJECT_LIST_PATH = '/5.1/projects';

/** Candidates listed in a ProjectRefError. */
export const MAX_CANDIDATES = 5;
/** Shortest reference that gets similar-project hints. */
export const MIN_HINT_LENGTH = 3;


export interface ProjectSummary {
  projectId: string;
  number?: string;
  projectName?: string;
}

export interface ProjectRefResolution {
  projectId: string;
  /** How the value was matched; `id` means it was used unchanged. */
  matchedBy: 'id' | 'number' | 'name';
  /** The matched project, for a number or name match. */
  project?: ProjectSummary;
}

export interface ResolveOptions {
  /** Accept only an exact project id (write tools). */
  exactOnly?: boolean;
  /**
   * Resolve only among these projects: given the projects whose id, number or name matches, returns those that may
   * be meant (for a person held to their projects, the ones they are a user on). The others are not candidates, so
   * a project of the person's is found even when a project they are not on has the same name or number.
   */
  among?: (candidates: ProjectSummary[]) => Promise<ProjectSummary[]>;
}

export class ProjectRefError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectRefError';
  }
}

/** Fixed audit text for a ProjectRefError, so no project names reach the audit log. */
export const PROJECT_REF_AUDIT_MESSAGE = 'project reference not resolved (ambiguous/unknown)';

interface ProjectList {
  /** undefined: the lookup failed; the reference is passed through unchanged. */
  projects: ProjectSummary[] | undefined;
  /** More projects exist than one lookup reads. */
  truncated: boolean;
}

export function looksLikeInternalProjectId(value: string): boolean {
  return INTERNAL_ID_PATTERN.test(value);
}

/** Used unchanged without a lookup: id-shaped or listed in DALUX_ALLOWED_PROJECT_IDS. */
export function isExactProjectId(value: string): boolean {
  const ref = value.trim();
  return looksLikeInternalProjectId(ref) || allowedProjectIds()?.has(ref) === true;
}

function text(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.trim() || undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

/** A project list item (`{ data: {...} }` or the bare object) as a summary. */
export function projectSummary(item: unknown): ProjectSummary | undefined {
  const record = item && typeof item === 'object' ? (item as Record<string, unknown>) : undefined;
  const data = (record?.data && typeof record.data === 'object' ? record.data : record) as
    | Record<string, unknown>
    | undefined;
  const projectId = text(data?.projectId);
  // Dalux's value replaces the host's reference and reaches requests and the audit: only a fixed numeric shape is
  // taken; anything else is not a project here.
  if (!projectId || !/^[A-Z]?\d{1,40}$/.test(projectId)) {
    return undefined;
  }
  return { projectId, number: text(data?.number), projectName: text(data?.projectName) };
}

/** The project list, read fresh from Dalux on every call; nothing is kept afterwards. */
async function loadProjects(client: DaluxClient): Promise<ProjectList> {
  try {
    const result = await fetchPages(client, PROJECT_LIST_PATH, { maxPages: MAX_PAGES_LIMIT });
    const projects = result.items.map(projectSummary).filter((p): p is ProjectSummary => p !== undefined);
    return { projects, truncated: result.nextPage !== undefined && !result.endOfIncrementalStream };
  } catch {
    return { projects: undefined, truncated: false };
  }
}

const normalise = (value: string) => value.trim().toLowerCase();

/**
 * A project in an error: its projectId when it is a number (Dalux ids may carry one capital-letter prefix),
 * nothing else. A
 * project's number and name are Dalux's free text and never reach an error
 * (dalux_list_projects shows them as data).
 */
function numericId(project: ProjectSummary): string | undefined {
  return /^[A-Z]?\d{1,40}$/.test(project.projectId) ? project.projectId : undefined;
}

/** The count of candidates and their numeric projectIds; no number or name. */
function candidateList(projects: ProjectSummary[]): string {
  const ids = projects.map(numericId).filter((id): id is string => id !== undefined);
  const shown = ids.slice(0, MAX_CANDIDATES).map(id => `- projectId ${id}`);
  const more = projects.length > shown.length ? [`- … and ${projects.length - shown.length} more`] : [];
  return [...shown, ...more].join('\n');
}

/** Projects whose number or name contains the reference, for the not-found hint. */
function similar(projects: ProjectSummary[], ref: string): ProjectSummary[] {
  const needle = normalise(ref);
  if (needle.length < MIN_HINT_LENGTH) {
    return [];
  }
  return projects.filter(
    p => (p.number && normalise(p.number).includes(needle)) || (p.projectName && normalise(p.projectName).includes(needle)),
  );
}

/** Candidate details are shown only where dalux_list_projects could show them anyway. */
function candidatesVisible(): boolean {
  return !isToolDisabled('dalux_list_projects');
}

type MatchField = 'id' | 'number' | 'name';

/**
 * Resolve a project reference (internal id, project number or exact name)
 * to the internal project id. See the module comment for the rules.
 */
export async function resolveProjectRef(
  client: DaluxClient,
  value: string,
  options: ResolveOptions = {},
): Promise<ProjectRefResolution> {
  const ref = value.trim();
  if (isExactProjectId(ref)) {
    return { projectId: ref, matchedBy: 'id' };
  }

  const entry = await loadProjects(client);
  if (!entry.projects) {
    return { projectId: ref, matchedBy: 'id' };
  }
  const allowed = allowedProjectIds();
  const projects = allowed ? entry.projects.filter(p => allowed.has(p.projectId)) : entry.projects;
  const visible = candidatesVisible();

  // Id, number and name matches are collected together, so a value that is
  // one project's number and another project's name is ambiguous.
  const key = normalise(ref);
  const matches = new Map<string, { project: ProjectSummary; by: Set<MatchField> }>();
  const add = (project: ProjectSummary, by: MatchField) => {
    const match = matches.get(project.projectId) ?? { project, by: new Set<MatchField>() };
    match.by.add(by);
    matches.set(project.projectId, match);
  };
  for (const project of projects) {
    if (project.projectId === ref) add(project, 'id');
    if (project.number !== undefined && normalise(project.number) === key) add(project, 'number');
    if (project.projectName !== undefined && normalise(project.projectName) === key) add(project, 'name');
  }
  if (options.among && matches.size > 0) {
    const kept = new Set((await options.among([...matches.values()].map(m => m.project))).map(p => p.projectId));
    for (const id of [...matches.keys()]) {
      if (!kept.has(id)) matches.delete(id);
    }
  }

  if (matches.size > 1) {
    const candidates = [...matches.values()].map(m => m.project);
    throw new ProjectRefError(
      `Project reference ${JSON.stringify(ref)} matches ${candidates.length} projects (by id, number or name). ` +
        (visible
          ? `Retry with one of these projectId values:\n${candidateList(candidates)}`
          : 'Retry with the internal projectId.'),
    );
  }

  const [match] = matches.values();
  if (match?.by.has('id')) {
    return { projectId: ref, matchedBy: 'id' };
  }

  if (entry.truncated) {
    // Unread pages could hold another project with this number or name, or this id.
    if (options.exactOnly) {
      throw new ProjectRefError(
        `Write tools need the internal projectId; ${JSON.stringify(ref)} could not be verified as one ` +
          '(the project list is too long to read completely). Retry with the internal projectId.',
      );
    }
    return { projectId: ref, matchedBy: 'id' };
  }

  if (match) {
    const matchedBy = match.by.has('number') ? 'number' : 'name';
    if (options.exactOnly) {
      throw new ProjectRefError(
        visible
          ? numericId(match.project)
            ? `Write tools need the internal projectId; ${JSON.stringify(ref)} is a project ${matchedBy}. ` +
              `Retry with projectId ${numericId(match.project)}.`
            : `Write tools need the internal projectId; ${JSON.stringify(ref)} is a project ${matchedBy}. ` +
              'Retry with the internal projectId.'
          : `Write tools need the internal projectId; ${JSON.stringify(ref)} is a project ${matchedBy}. ` +
              'Retry with the internal projectId.',
      );
    }
    return { projectId: match.project.projectId, matchedBy, project: match.project };
  }

  const scope = allowed ? 'projects allowed on this instance' : 'projects visible to this API identity';
  const hints = visible ? similar(projects, ref) : [];
  throw new ProjectRefError(
    `No project with id, number or name ${JSON.stringify(ref)} among the ${scope}. ` +
      (hints.length > 0
        ? `Similar projects (pass the projectId):\n${candidateList(hints)}`
        : visible
          ? 'Call dalux_list_projects and pass the projectId of the project.'
          : 'Pass the internal projectId of the project.'),
  );
}

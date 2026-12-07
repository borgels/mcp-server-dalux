import type { DaluxClient } from './client.js';
import { DaluxHttpError } from '../errors.js';
import { actingUserOn, MembershipUnreadableError, personProjects } from './membership.js';
import type { PageResult } from './pagination.js';
import { currentActAs, heldToOwnProjects, projectIdInLink } from './policy.js';
import { DaluxRefusalError } from './refusal.js';

/**
 * A call for a person (actAs in the call context, src/act-as.ts), with the
 * Dalux Build API's one identity (borgels/mcp-server-dalux#60):
 *
 * - Held to the person's projects (policy.actAsProjects `own`, the default):
 *   every call on a project, named by id, number or name or reached by a
 *   pageLink, goes only to a project where the person is an `end_user` with
 *   their email; dalux_list_projects lists only those projects. A project
 *   named by number or name is resolved among them only.
 * - "Me": `responsibleUserId`/`createdByUserId` of `me` is the person's own
 *   user id on the project, and answers on one project say it
 *   (`actingUser.userId`), so "my tasks" needs no guessing.
 * - A new project gets the person as its administrator (`adminEmail`) when
 *   none is named.
 *
 * Changes still reach Dalux as the API identity: the API cannot act as a
 * user. The email is only compared with Dalux's user lists; it is never
 * written to a result, an audit record or a text of ours.
 */

/** Tools whose answer is about people's own items: the person's user id is looked up for them in every scope. */
const MINE_TOOLS: ReadonlySet<string> = new Set([
  'dalux_list_tasks',
  'dalux_get_task',
  'dalux_get_task_changes',
  'dalux_task_overview',
  'dalux_list_forms',
  'dalux_get_form',
  'dalux_form_overview',
]);

/** Input fields that take `me`. */
const ME_FIELDS = ['responsibleUserId', 'createdByUserId'] as const;

/** Scopes that address an account-wide catalog, where projectId is not used. */
const CATALOG_SCOPES: ReadonlySet<string> = new Set(['catalog', 'companyCatalog']);

export const ME_WITHOUT_PERSON = 'The value "me" needs the person the call is for (actAs from the embedding host).';

/** The project a call is about: its projectId (outside catalog scopes), else the project of its pageLink. */
export function projectOfCall(input: Record<string, unknown>): string | undefined {
  if (typeof input.projectId === 'string' && !CATALOG_SCOPES.has(String(input.scope))) return input.projectId.trim();
  return typeof input.pageLink === 'string' ? projectIdInLink(input.pageLink) : undefined;
}

function usesMe(input: Record<string, unknown>): boolean {
  return ME_FIELDS.some(field => input[field] === 'me');
}

/** A new project's administrator: the person, when the caller named none. */
export function withDefaultAdmin(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
  const actAs = currentActAs();
  if (actAs && toolName === 'dalux_change_project' && input.action === 'create' && input.adminEmail === undefined) {
    return { ...input, adminEmail: actAs.email };
  }
  return input;
}

/**
 * Check the call against the person and fill in `me`. Returns the input to run with and the person's user id on the
 * call's project, when known. Throws DaluxRefusalError when the call may not go to Dalux.
 * `matchedByName`: the project was named by number or name (a project not the person's is then "not found").
 */
export async function actFor(
  client: DaluxClient,
  toolName: string,
  input: Record<string, unknown>,
  matchedByName: boolean,
): Promise<{ input: Record<string, unknown>; actingUserId?: string }> {
  const actAs = currentActAs();
  if (!actAs) {
    if (usesMe(input)) throw new Error(ME_WITHOUT_PERSON);
    return { input };
  }
  const own = heldToOwnProjects();
  const project = projectOfCall(input);
  // A pageLink continues one project's list: one into another project than the one named is never followed.
  const linked = typeof input.pageLink === 'string' ? projectIdInLink(input.pageLink) : undefined;
  if (own && project !== undefined && linked !== undefined && linked !== project) {
    throw new DaluxRefusalError('project_not_allowed');
  }
  let actingUserId: string | undefined;
  if (project !== undefined && (own || MINE_TOOLS.has(toolName) || usesMe(input))) {
    try {
      actingUserId = (await actingUserOn(client, project, actAs.email)) ?? undefined;
    } catch (error) {
      if (own || usesMe(input)) {
        throw new DaluxRefusalError('membership_unreadable', { cause: error instanceof MembershipUnreadableError ? error.cause : error });
      }
    }
    if (actingUserId === undefined && own) {
      throw new DaluxRefusalError(matchedByName ? 'project_not_found' : 'project_not_allowed');
    }
  }
  if (usesMe(input)) {
    if (actingUserId === undefined) throw new DaluxRefusalError('not_a_project_user');
    const filled = { ...input };
    for (const field of ME_FIELDS) if (filled[field] === 'me') filled[field] = actingUserId;
    return { input: filled, actingUserId };
  }
  return { input, ...(actingUserId === undefined ? {} : { actingUserId }) };
}

/** Of the projects a number or name matches, the ones the person is a user on (the others are not candidates). */
export async function ownAmong<T extends { projectId: string }>(client: DaluxClient, candidates: T[]): Promise<T[]> {
  const actAs = currentActAs();
  if (!actAs) return candidates;
  const mine = await personProjects(client, candidates.map(candidate => candidate.projectId), actAs.email);
  return candidates.filter(candidate => mine.projects.has(candidate.projectId));
}

/** The person's own user id on an object answer, never over a field Dalux returned. */
export function withActingUser(result: unknown, actingUserId: string | undefined): unknown {
  if (actingUserId === undefined || !result || typeof result !== 'object' || Array.isArray(result) || 'actingUser' in result) {
    return result;
  }
  return { ...result, actingUser: { userId: actingUserId } };
}

/**
 * dalux_list_projects for a person held to their projects: only the projects where they are a user. The users of
 * each listed project are read (a few at a time); a project whose users cannot be read is left out and counted.
 * When the whole list was read and none is theirs, the call is refused with not_a_project_user.
 */
export async function projectsOfPerson(client: DaluxClient, result: PageResult, wholeList: boolean): Promise<PageResult> {
  const actAs = currentActAs();
  if (!actAs || !heldToOwnProjects()) return result;
  const idOf = (item: unknown): string | undefined => {
    const value = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const data = (value.data && typeof value.data === 'object' ? value.data : value) as Record<string, unknown>;
    return typeof data.projectId === 'string' || typeof data.projectId === 'number' ? String(data.projectId) : undefined;
  };
  const ids = result.items.map(idOf).filter((id): id is string => id !== undefined);
  const mine = await personProjects(client, ids, actAs.email);
  const items = result.items.filter(item => {
    const id = idOf(item);
    return id !== undefined && mine.projects.has(id);
  });
  const complete = wholeList && (result.nextPage === undefined || result.endOfIncrementalStream);
  if (items.length === 0 && complete) {
    throw new DaluxRefusalError('not_a_project_user', { unreadableProjects: mine.unreadable });
  }
  // Dalux's totals count every project the key sees.
  const { totalItems: _total, totalRemainingItems: _remaining, ...rest } = result;
  return {
    ...rest,
    items,
    filteredByActAs: true,
    ...(mine.unreadable > 0 ? { unreadableProjects: mine.unreadable } : {}),
  } as PageResult;
}

/** Dalux refused a new project's adminEmail (a query parameter, so E40002): the administrator is not a Dalux user. */
export function adminRefusal(toolName: string, input: Record<string, unknown>, error: unknown): unknown {
  if (
    toolName === 'dalux_change_project' &&
    input.action === 'create' &&
    error instanceof DaluxHttpError &&
    error.status === 400 &&
    error.errorCode === 'E40002'
  ) {
    return new DaluxRefusalError('admin_not_a_user', { cause: error });
  }
  return error;
}

import type { DaluxClient } from './client.js';
import { fetchPages } from './pagination.js';
import { encodePathParam } from '../path-params.js';

/**
 * Which projects a person is a user on (actAs, borgels/mcp-server-dalux#60).
 *
 * The Dalux Build API has one identity, the key, and no way to act as a user.
 * It does list the users of each project with their email and type
 * (GET /1.2/projects/{projectId}/users: `email`, `userType` `end_user` or
 * `api_identity`). A person is a user on a project when an `end_user` there
 * has the person's email, compared trimmed and case-insensitively, without
 * guessing aliases. An `api_identity` with the same email does not count.
 *
 * Asked inside the call and kept for nothing after it: no answer from Dalux is
 * kept between calls. Only project ids and the person's own user id leave this
 * file; never a name or another email.
 */

/** Pages of one project's user list read at most (each page holds about 100 users). */
const USER_PAGES = 25;
/** Projects whose users are read at the same time. */
const CONCURRENCY = 4;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function idText(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

/** An email as compared: trimmed and lower-cased. */
export function comparableEmail(value: unknown): string | undefined {
  return typeof value === 'string' && value.includes('@') ? value.trim().toLowerCase() : undefined;
}

/** Thrown when a project's user list cannot be read whole. */
export class MembershipUnreadableError extends Error {
  constructor(cause?: unknown) {
    super('The users of the project could not be read.', cause === undefined ? undefined : { cause });
    this.name = 'MembershipUnreadableError';
  }
}

/**
 * The person's own user id on one project, or null when they are not a user on it. The whole user list is read; a
 * list that cannot be read whole throws MembershipUnreadableError.
 */
export async function actingUserOn(client: DaluxClient, projectId: string, email: string): Promise<string | null> {
  const wanted = comparableEmail(email);
  if (wanted === undefined) return null;
  let page;
  try {
    page = await fetchPages(client, `/1.2/projects/${encodePathParam(projectId, 'projectId')}/users`, { maxPages: USER_PAGES });
  } catch (error) {
    throw new MembershipUnreadableError(error);
  }
  if (page.nextPage !== undefined && !page.endOfIncrementalStream) {
    throw new MembershipUnreadableError();
  }
  let found: string | null = null;
  for (const item of page.items) {
    const value = record(item);
    const user = 'data' in value ? record(value.data) : value;
    if (user.userType === 'api_identity' || comparableEmail(user.email) !== wanted) continue;
    const userId = idText(user.userId);
    if (userId !== undefined) found ??= userId;
  }
  return found;
}

export interface PersonProjects {
  /** The person's projects among those asked about: project id → the person's user id on it. */
  readonly projects: ReadonlyMap<string, string>;
  /** How many of the projects asked about could not be read. */
  readonly unreadable: number;
}

/** The person's projects among `projectIds`, a few at a time. A project that cannot be read counts as unreadable. */
export async function personProjects(client: DaluxClient, projectIds: readonly string[], email: string): Promise<PersonProjects> {
  const projects = new Map<string, string>();
  let unreadable = 0;
  const queue = [...new Set(projectIds)];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        const userId = await actingUserOn(client, id, email);
        if (userId !== null) projects.set(id, userId);
      } catch {
        unreadable += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  // In the order asked.
  const ordered = new Map<string, string>();
  for (const id of projectIds) {
    const userId = projects.get(id);
    if (userId !== undefined) ordered.set(id, userId);
  }
  return { projects: ordered, unreadable };
}

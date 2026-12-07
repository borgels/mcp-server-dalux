/**
 * A call refused for a reason a host can read without reading text: the
 * `refused` field of a gateway error result. The text is our own and fixed;
 * it never names the project, the person or the email.
 *
 * - `project_not_allowed`: the project is outside the host's allowedProjectIds or outside the person's projects
 *   (also for a pageLink into such a project).
 * - `project_not_found`: no project with that number or name among the allowed ones (or the person's).
 * - `not_a_project_user`: the person is a user on none of the projects (or not on the one a "me" filter needs).
 * - `membership_unreadable`: who is on the project could not be read, so it cannot be told whether it is the person's.
 * - `license`: the project's Dalux license does not include the feature (Box Pro).
 * - `admin_not_a_user`: Dalux did not accept the administrator of a new project (it must be an existing Dalux user).
 */
export type DaluxRefusalReason =
  | 'project_not_allowed'
  | 'project_not_found'
  | 'not_a_project_user'
  | 'membership_unreadable'
  | 'license'
  | 'admin_not_a_user';

export const DALUX_REFUSAL_REASONS: readonly DaluxRefusalReason[] = Object.freeze([
  'project_not_allowed',
  'project_not_found',
  'not_a_project_user',
  'membership_unreadable',
  'license',
  'admin_not_a_user',
]);

export const REFUSAL_TEXTS: Readonly<Record<DaluxRefusalReason, string>> = Object.freeze({
  project_not_allowed:
    'Refused: the project is not among the projects allowed for this call (for a person: the projects where they are a user with their email). Nothing was asked about it.',
  project_not_found: 'Refused: no project with that number or name among the allowed projects.',
  not_a_project_user:
    'Refused: the person is not a user with their email on any of these projects in Dalux. A project administrator in Dalux can add them.',
  membership_unreadable:
    'Refused: the users of the project could not be read, so it cannot be told whether the person is one of them. Nothing else was asked.',
  license:
    'Refused: the project license in Dalux does not include this (the Box endpoints of the Dalux Build API require Box Pro).',
  admin_not_a_user:
    'Refused by Dalux: the administrator of a new project must already be a Dalux user with that email. Nothing was created.',
});

/** Thrown where a call is refused for a reason in DALUX_REFUSAL_REASONS. */
export class DaluxRefusalError extends Error {
  readonly reason: DaluxRefusalReason;
  /** With not_a_project_user: how many projects' users could not be read. */
  readonly unreadableProjects?: number;

  constructor(reason: DaluxRefusalReason, options: { message?: string; unreadableProjects?: number; cause?: unknown } = {}) {
    super(options.message ?? REFUSAL_TEXTS[reason], options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'DaluxRefusalError';
    this.reason = reason;
    if (options.unreadableProjects !== undefined && options.unreadableProjects > 0) {
      this.unreadableProjects = options.unreadableProjects;
    }
  }
}

/** The reason on a result, as it must be after redaction: one of DALUX_REFUSAL_REASONS, or nothing. */
export function refusalInForm(value: unknown): DaluxRefusalReason | undefined {
  return typeof value === 'string' && (DALUX_REFUSAL_REASONS as readonly string[]).includes(value)
    ? (value as DaluxRefusalReason)
    : undefined;
}

/** The refusal of an error, or of an error of ours that has one as its cause. */
export function refusalOf(error: unknown): DaluxRefusalError | undefined {
  for (let depth = 0; depth < 4 && error instanceof Error; depth += 1) {
    if (error instanceof DaluxRefusalError) return error;
    error = error.cause;
  }
  return undefined;
}

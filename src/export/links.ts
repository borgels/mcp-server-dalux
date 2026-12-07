import type { DaluxClient } from '../dalux/client.js';
import { leaksSecret } from '../key-admission.js';
import { encodePathParam } from '../path-params.js';
import type { ExportLimits } from './config.js';
import { parseSince, unmatchedPlanFilters, type ExportKind, type QualityPlanExportInput } from './quality-plans.js';

/**
 * Export links (dalux_export_quality_plans with an embedding host's
 * `exportLinks` hook, and the gateway's openExport).
 *
 * Nothing is built or stored when the tool is called: the call checks the
 * project and the filters and asks the host for a short-lived link that
 * carries the export's parameters only. When the person opens the link, the
 * host calls `openExport` with the same parameters, and the archive is built
 * from Dalux while it is sent (src/export/stream.ts). No file is written,
 * and each opening reads Dalux again.
 */

/** The export a host is asked to make a link for: the parameters only, checked against Dalux first. */
export interface ExportLinkRequest {
  /** What is exported; the only export today. */
  export: 'quality_plans';
  /** The project's internal id. */
  projectId: string;
  kind: ExportKind;
  /** Plan ids or exact names (case-insensitive), as the caller gave them. */
  plans?: string[];
  /** ISO date or date-time, as the caller gave it. */
  since?: string;
  includePhotos: boolean;
}

/** The host's link: an absolute https URL and when it stops working (ISO 8601). */
export interface ExportLinkResult {
  url: string;
  expiresAt: string;
}

/** Embedding-host hook: make a short-lived link that opens the export through the host (openExport). */
export type ExportLinks = (request: ExportLinkRequest) => Promise<ExportLinkResult>;

export const EXPORT_LINK_REFUSED_MESSAGE = 'The embedding host did not give a usable link for the export.';
/** The parameters of the export hold the whole API key (in any form), so the host is not asked for a link. */
export const EXPORT_LINK_KEY_REFUSED_MESSAGE = 'The export cannot be linked: its parameters match the API key.';

/** The request a host gets, built from the validated input only. */
export function exportLinkRequest(input: QualityPlanExportInput): ExportLinkRequest {
  return {
    export: 'quality_plans',
    projectId: input.projectId,
    kind: input.kind,
    ...(input.plans?.length ? { plans: [...input.plans] } : {}),
    ...(input.since === undefined ? {} : { since: input.since }),
    includePhotos: input.includePhotos,
  };
}

/**
 * dalux_export_quality_plans with exportLinks: check the project (it can be
 * read) and the filters (since is a date, every plan filter matches a plan),
 * then ask the host for a link. No archive is built and nothing is stored.
 */
export async function getExportLink(
  client: DaluxClient,
  input: QualityPlanExportInput,
  links: ExportLinks,
  config: Pick<ExportLimits, 'timeoutMs'>,
): Promise<Record<string, unknown>> {
  if (input.since !== undefined) parseSince(input.since);
  await client.get<unknown>(`/5.0/projects/${encodePathParam(input.projectId, 'projectId')}`);
  const unmatched = await unmatchedPlanFilters(client, input, config.timeoutMs);
  if (unmatched.length > 0) {
    throw new Error(`No plan with this id or name: ${unmatched.join(', ')}. List the plans with dalux_list_quality_plans.`);
  }
  const request = exportLinkRequest(input);
  // The sink check on every argument before the hook sees it: plan names and dates are the caller's text.
  if (leaksSecret(request, client.redactor)) throw new Error(EXPORT_LINK_KEY_REFUSED_MESSAGE);
  const link = await links(structuredClone(request));
  if (!link || typeof link.url !== 'string' || !/^https:\/\//.test(link.url) || typeof link.expiresAt !== 'string') {
    throw new Error(EXPORT_LINK_REFUSED_MESSAGE);
  }
  return {
    delivery: 'link',
    url: link.url,
    expiresAt: link.expiresAt,
    contentType: 'application/zip',
    ...request,
    note:
      'Give the link to the person as it is. The archive is built from Dalux when the link is opened (large projects take minutes to download); its contents are described in index.json inside it.',
  };
}

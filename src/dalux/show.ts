import type { DaluxClient } from './client.js';
import { fetchPages, MAX_PAGES_LIMIT } from './pagination.js';
import { encodePathParam } from '../path-params.js';
import { requireBoxPro } from './license.js';
import { FILE_DELETED_MESSAGE, fileMetadata, revisionOf, type FileRef } from './file-links.js';
import { DEFAULT_MAX_EDGE, sniffType, type PreparedImage } from './media.js';
import { runSandboxed } from './sandbox.js';
import { MAX_PDF_PAGES, PDF_REFUSAL_TEXTS, pdfText } from './pdf.js';

/** Time to prepare one image (a 24 MP photo takes about a second). */
const IMAGE_TIME_LIMIT_MS = 10_000;

/**
 * Showing photos, drawings and documents in the conversation: the bytes are fetched from Dalux, made ready for an AI
 * app (images scaled down as JPEG/PNG, PDFs as their text) and returned as MCP content in the same answer. Nothing is
 * kept: no cache, no disk, and each file is let go before the next one is fetched.
 *
 * Dalux Build API 4.15, as observed: task attachments (GET /1.1/projects/{projectId}/tasks/attachments) and form
 * attachments (GET /2.1/projects/{projectId}/forms/attachments) are project-wide incremental lists; each item names its
 * task or form and holds a `fileDownload` link on the API origin (attachmentData.mediaFile, or mediaFile). They need
 * only Dalux Field (Box light is enough). Box files need Box Pro.
 */

/** Where the content blocks of an answer travel next to its JSON data (a symbol: JSON never carries it). */
export const SHOWN_CONTENT = Symbol.for('mcp-server-dalux.shownContent');

export type ShownBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: 'image/jpeg' | 'image/png' };

/** The blocks to show next to an answer's data, or undefined when it has none. */
export function shownContentOf(value: unknown): ShownBlock[] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const blocks = (value as Record<symbol, unknown>)[SHOWN_CONTENT];
  return Array.isArray(blocks) ? (blocks as ShownBlock[]) : undefined;
}

function withShownContent<T extends object>(data: T, blocks: ShownBlock[]): T {
  Object.defineProperty(data, SHOWN_CONTENT, { value: blocks, enumerable: true });
  return data;
}

export const DEFAULT_MAX_IMAGES = 5;
export const MAX_IMAGES_LIMIT = 10;
/** All images of one answer together, after scaling. Keeps the answer well inside what AI apps take in one result. */
export const MAX_TOTAL_IMAGE_BYTES = 4 * 1024 * 1024;
/** Text taken from one PDF, and from all documents of one answer. */
export const DEFAULT_MAX_DOCUMENT_CHARS = 40_000;
export const MAX_DOCUMENT_CHARS_LIMIT = 100_000;
/** The whole call: well inside the time AI apps wait for a tool (Claude: 240 s). */
const CALL_DEADLINE_MS = 150_000;
const MAX_LIST_ROUNDS = 40;

const IMAGE_NAME = /\.(jpe?g|png)$/i;
const TEXT_TYPE = /^(text\/|application\/(json|xml|csv))/;

type Json = Record<string, unknown>;

function unwrap(item: unknown): Json {
  const value = (item && typeof item === 'object' ? item : {}) as Json;
  return (value.data && typeof value.data === 'object' ? value.data : value) as Json;
}

function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** A whole incremental list, latest occurrence per id, deleted ones dropped. */
async function wholeList(client: DaluxClient, path: string, idField: string, deadline: number): Promise<Json[]> {
  const byId = new Map<string, Json>();
  let pageLink: string | undefined;
  for (let round = 0; round < MAX_LIST_ROUNDS; round += 1) {
    if (Date.now() > deadline) throw new Error('Reading the attachment list took too long. Try again later.');
    const page = await fetchPages(client, path, { maxPages: MAX_PAGES_LIMIT, pageLink });
    for (const raw of page.items) {
      const item = unwrap(raw);
      const id = text(item[idField]);
      if (!id) continue;
      byId.delete(id);
      if (item.deleted !== true) byId.set(id, item);
    }
    if (!page.nextPage || page.endOfIncrementalStream) return [...byId.values()];
    pageLink = page.nextPage;
  }
  throw new Error('The attachment list is too long to read in one call.');
}

function mediaFileOf(attachment: Json): Json | undefined {
  const data = attachment.attachmentData as Json | undefined;
  const media = (data?.mediaFile ?? attachment.mediaFile) as Json | undefined;
  return media && typeof media === 'object' ? media : undefined;
}

/** One entry in the answer's list: what the attachment is and whether it is shown. */
export interface ShownEntry {
  attachmentId: string;
  kind: 'attachment' | 'location';
  fileName: string | null;
  created: string | null;
  fieldName?: string | null;
  shown: 'image' | 'text' | false;
  width?: number;
  height?: number;
  sizeBytes?: number;
  pages?: number;
  textTruncated?: boolean;
  reason?: string;
}

interface Candidate {
  entry: ShownEntry;
  href?: string;
}

export interface ShowAttachmentsInput {
  projectId: string;
  taskId?: string;
  formId?: string;
  attachmentIds?: string[];
  maxImages?: number;
  maxEdge?: number;
  includeDocuments?: boolean;
  maxDocumentChars?: number;
}

/**
 * dalux_show_attachments: the photos (and PDF text) on one task or form, in the conversation. For a form this is also
 * how the photos of an inspection or test plan registration are shown (the registration names its form).
 */
export async function showAttachments(client: DaluxClient, input: ShowAttachmentsInput): Promise<Json> {
  if ((input.taskId === undefined) === (input.formId === undefined)) {
    throw new Error('Give either taskId or formId.');
  }
  const deadline = Date.now() + CALL_DEADLINE_MS;
  const project = encodePathParam(input.projectId, 'projectId');
  const onTask = input.taskId !== undefined;
  const ownerId = (onTask ? input.taskId : input.formId)!;
  const ownerField = onTask ? 'taskId' : 'formId';

  // The task or form itself first: a wrong id fails here, and its location snapshots and field names come from it.
  const owner = unwrap(
    await client.get(
      onTask
        ? `/3.4/projects/${project}/tasks/${encodePathParam(ownerId, 'taskId')}`
        : `/1.3/projects/${project}/forms/${encodePathParam(ownerId, 'formId')}`,
    ),
  );
  const fieldNames = new Map<string, string>();
  const fields = (owner.userDefinedFields as Json | undefined)?.items;
  for (const field of Array.isArray(fields) ? (fields as Json[]) : []) {
    if (typeof field.key === 'string' && typeof field.name === 'string') fieldNames.set(field.key, field.name);
  }

  const list = await wholeList(
    client,
    onTask ? `/1.1/projects/${project}/tasks/attachments` : `/2.1/projects/${project}/forms/attachments`,
    'attachmentId',
    deadline,
  );
  const candidates: Candidate[] = list
    .filter(item => text(item[ownerField]) === ownerId)
    .sort((a, b) => String(a.created ?? '').localeCompare(String(b.created ?? '')))
    .map(item => {
      const media = mediaFileOf(item);
      const fieldKey = text((item.userDefinedField as Json | undefined)?.key);
      return {
        entry: {
          attachmentId: text(item.attachmentId)!,
          kind: 'attachment' as const,
          fileName: text(media?.name) ?? null,
          created: text(item.created) ?? null,
          ...(onTask ? {} : { fieldName: fieldKey ? (fieldNames.get(fieldKey) ?? null) : null }),
          shown: false as const,
        },
        href: text(media?.fileDownload),
      };
    });
  const images = (owner.location as Json | undefined)?.locationImages;
  for (const [index, image] of (Array.isArray(images) ? (images as Json[]) : []).entries()) {
    candidates.push({
      entry: {
        attachmentId: `location-${index + 1}`,
        kind: 'location',
        fileName: text(image?.name) ?? null,
        created: null,
        shown: false,
      },
      href: text(image?.fileDownload),
    });
  }

  const wanted = input.attachmentIds ? new Set(input.attachmentIds) : undefined;
  const chosen = wanted ? candidates.filter(c => wanted.has(c.entry.attachmentId)) : candidates;
  const missing = wanted ? [...wanted].filter(id => !candidates.some(c => c.entry.attachmentId === id)) : [];

  const blocks: ShownBlock[] = [];
  const budget: Budget = {
    images: Math.min(input.maxImages ?? DEFAULT_MAX_IMAGES, MAX_IMAGES_LIMIT),
    imageBytes: MAX_TOTAL_IMAGE_BYTES,
    chars: Math.min(input.maxDocumentChars ?? DEFAULT_MAX_DOCUMENT_CHARS, MAX_DOCUMENT_CHARS_LIMIT),
    pages: MAX_PDF_PAGES,
    deadline,
  };
  let position = 0;
  for (const candidate of chosen) {
    position += 1;
    const { entry } = candidate;
    const label = `${entry.kind === 'location' ? 'Location on drawing' : 'Attachment'} ${position} of ${chosen.length}`;
    if (Date.now() > deadline) {
      entry.reason = 'time limit reached';
      continue;
    }
    if (!candidate.href) {
      entry.reason = 'Dalux gave no download link';
      continue;
    }
    const looksLikeImage = entry.kind === 'location' || IMAGE_NAME.test(entry.fileName ?? '');
    if (looksLikeImage && budget.images === 0) {
      entry.reason = 'image limit reached';
      continue;
    }
    if (!looksLikeImage && /\.pdf$/i.test(entry.fileName ?? '') && (input.includeDocuments === false || budget.chars === 0)) {
      entry.reason = input.includeDocuments === false ? 'documents not asked for' : 'text limit reached';
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = (await client.getBinaryLink(candidate.href, client.maxDownloadBytes)).bytes;
    } catch (error) {
      entry.reason = error instanceof Error ? error.message : 'Download failed.';
      continue;
    }
    entry.sizeBytes = bytes.byteLength;
    await showBytes(client, bytes, entry, label, blocks, budget, input);
  }

  const shownImages = chosen.filter(c => c.entry.shown === 'image').length;
  const shownDocuments = chosen.filter(c => c.entry.shown === 'text').length;
  const notShown = chosen.length - shownImages - shownDocuments;
  const notes: string[] = [];
  if (chosen.length === 0) notes.push(wanted ? 'None of the given attachmentIds is on this ' + (onTask ? 'task.' : 'form.') : `The ${onTask ? 'task' : 'form'} has no attachments.`);
  if (notShown > 0) {
    notes.push(
      `${notShown} attachment(s) are not shown (see reason). Pass their attachmentId in attachmentIds to show them in another call; other formats can only be opened in Dalux.`,
    );
  }
  if (missing.length > 0) notes.push(`${missing.length} of the given attachmentIds were not found on this ${onTask ? 'task' : 'form'}.`);
  return withShownContent(
    {
      projectId: input.projectId,
      [ownerField]: ownerId,
      attachments: chosen.map(c => c.entry),
      shownImages,
      shownDocuments,
      notShown,
      ...(notes.length ? { note: notes.join(' ') } : {}),
    },
    blocks,
  );
}

interface Budget {
  images: number;
  imageBytes: number;
  chars: number;
  /** PDF pages left for this answer. */
  pages: number;
  /** When the whole answer must be done (Date.now() ms). */
  deadline: number;
}

/** Turn one downloaded file into blocks: an image, a PDF's text, or a reason it is not shown. */
async function showBytes(
  client: DaluxClient,
  bytes: Uint8Array,
  entry: ShownEntry,
  label: string,
  blocks: ShownBlock[],
  budget: Budget,
  options: { maxEdge?: number; includeDocuments?: boolean },
): Promise<void> {
  // The whole key in the file's bytes: nothing of the file is passed on.
  if (client.redactor.matchesBytes(bytes)) {
    entry.reason = 'withheld: the file contains text that matches the API key';
    return;
  }
  const kind = sniffType(bytes);
  if (kind === 'jpeg' || kind === 'png') {
    if (budget.images === 0) {
      entry.reason = 'image limit reached';
      return;
    }
    // Decoded and scaled in the worker (src/dalux/sandbox.ts): a large or crafted image never holds up the process.
    const outcome = await runSandboxed(
      { kind: 'image', bytes, maxEdge: options.maxEdge ?? DEFAULT_MAX_EDGE },
      { deadline: Math.min(budget.deadline, Date.now() + IMAGE_TIME_LIMIT_MS) },
    );
    if (!outcome.ok) {
      entry.reason =
        outcome.reason === 'time_limit'
          ? 'preparing the image took too long'
          : outcome.reason === 'memory'
            ? 'the image needs more memory than allowed'
            : (outcome.message ?? 'The image could not be read.');
      return;
    }
    const image = outcome.value as PreparedImage;
    if (image.bytes.byteLength > budget.imageBytes) {
      entry.reason = 'size limit of this answer reached';
      return;
    }
    if (client.redactor.matchesBytes(image.bytes)) {
      entry.reason = 'withheld: the file contains text that matches the API key';
      return;
    }
    budget.images -= 1;
    budget.imageBytes -= image.bytes.byteLength;
    entry.shown = 'image';
    entry.width = image.width;
    entry.height = image.height;
    blocks.push({ type: 'text', text: captionOf(label, entry) });
    blocks.push({ type: 'image', data: Buffer.from(image.bytes).toString('base64'), mimeType: image.mimeType });
    return;
  }
  if (kind === 'pdf') {
    if (options.includeDocuments === false) {
      entry.reason = 'documents not asked for';
      return;
    }
    if (budget.chars === 0) {
      entry.reason = 'text limit reached';
      return;
    }
    if (budget.pages === 0) {
      entry.reason = 'page limit of this answer reached';
      return;
    }
    const pdf = await pdfText(bytes, { chars: budget.chars, pages: budget.pages, deadline: budget.deadline });
    if (!pdf) {
      entry.reason = 'the PDF could not be read';
      return;
    }
    if ('refused' in pdf) {
      entry.reason = PDF_REFUSAL_TEXTS[pdf.refused];
      return;
    }
    entry.pages = pdf.pages;
    budget.pages = Math.max(0, budget.pages - pdf.pagesRead);
    if (pdf.text.trim() === '') {
      entry.reason = 'the PDF has no text layer (a scan or a drawing)';
      return;
    }
    budget.chars -= pdf.text.length;
    entry.shown = 'text';
    if (pdf.truncated) entry.textTruncated = true;
    blocks.push({ type: 'text', text: `${captionOf(label, entry)}\n${pdf.text}` });
    return;
  }
  entry.reason = `format not shown here (${kind === 'unknown' ? 'not an image or PDF' : kind})`;
}

function captionOf(label: string, entry: ShownEntry): string {
  const parts = [label];
  if (entry.fileName) parts.push(entry.fileName);
  if (entry.fieldName) parts.push(`field: ${entry.fieldName}`);
  if (entry.created) parts.push(`added ${entry.created}`);
  parts.push(`attachmentId ${entry.attachmentId}`);
  return parts.join(' · ');
}

export interface ShowFileInput extends FileRef {
  maxEdge?: number;
  maxDocumentChars?: number;
}

/**
 * dalux_show_file: one Box file revision in the conversation: an image as an image, a PDF or text file as its text.
 * Other formats (models, DWG, Office files) are refused with a pointer to dalux_get_file_link.
 */
export async function showFile(client: DaluxClient, input: ShowFileInput): Promise<Json> {
  await requireBoxPro(client, input.projectId);
  const metadata = await fileMetadata(client, input);
  if (metadata.deleted === true) throw new Error(FILE_DELETED_MESSAGE);
  const fileRevisionId = revisionOf(input, metadata);
  const path = `/2.0/projects/${encodePathParam(input.projectId, 'projectId')}/file_areas/${encodePathParam(input.fileAreaId, 'fileAreaId')}/files/${encodePathParam(input.fileId, 'fileId')}/revisions/${encodePathParam(fileRevisionId, 'fileRevisionId')}/content`;
  const { bytes, contentType } = await client.getBinary(path, client.maxDownloadBytes);
  const entry: ShownEntry = {
    attachmentId: input.fileId,
    kind: 'attachment',
    fileName: typeof metadata.fileName === 'string' ? metadata.fileName : null,
    created: null,
    shown: false,
    sizeBytes: bytes.byteLength,
  };
  const blocks: ShownBlock[] = [];
  const budget: Budget = {
    images: 1,
    imageBytes: MAX_TOTAL_IMAGE_BYTES,
    chars: Math.min(input.maxDocumentChars ?? DEFAULT_MAX_DOCUMENT_CHARS, MAX_DOCUMENT_CHARS_LIMIT),
    pages: MAX_PDF_PAGES,
    deadline: Date.now() + CALL_DEADLINE_MS,
  };
  const kind = sniffType(bytes);
  if (kind === 'unknown' && TEXT_TYPE.test(contentType) && !client.redactor.matchesBytes(bytes)) {
    const all = new TextDecoder().decode(bytes);
    const shown = all.slice(0, budget.chars);
    entry.shown = 'text';
    if (shown.length < all.length) entry.textTruncated = true;
    blocks.push({ type: 'text', text: `${entry.fileName ?? 'File'}\n${shown}` });
  } else {
    await showBytes(client, bytes, entry, 'File', blocks, budget, { maxEdge: input.maxEdge });
  }
  const { attachmentId: _id, kind: _kind, created: _created, ...file } = entry;
  return withShownContent(
    {
      projectId: input.projectId,
      fileAreaId: input.fileAreaId,
      fileId: input.fileId,
      fileRevisionId,
      ...file,
      ...(entry.shown
        ? {}
        : { note: 'The file is not shown in the conversation. Use dalux_get_file_link to give the person a link to the file itself.' }),
    },
    blocks,
  );
}

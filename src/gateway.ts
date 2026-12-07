import { resolve } from 'node:path';
import { z } from 'zod/v4';
import { DaluxClient, type DaluxClientOptions } from './dalux/client.js';
import { ConfigError, readEnvString } from './config-env.js';
import { failureMetadata, formatUnknownError, redactDeep, SecretRedactor, vendorRequestId, type FailureMetadata, type Redactor } from './errors.js';
import { fixedOutputs, withheldResult } from './fallbacks.js';
import { admitsKey, keyRefusedText, leaksSecret, sealedError } from './key-admission.js';
import { UNTRUSTED_CONTENT_NOTE } from './dalux/capabilities.js';
import {
  isToolDisabled,
  resolveInstancePolicy,
  runInCallScope,
  validatePolicyConfig,
  type DaluxInstancePolicy,
} from './dalux/policy.js';
import { fileTarget, hostTarget, type ExportDelivery } from './export/delivery.js';
import { ACT_AS_TEXTS, ActAsRefusedError, actAsRefusalInForm, normaliseActAs, type ActAs, type ActAsRefusal } from './act-as.js';
import { refusalInForm, refusalOf, type DaluxRefusalReason } from './dalux/refusal.js';
import { LicenseError } from './dalux/license.js';
import { DaluxHttpError, documentedErrorCode } from './errors.js';
import { FALLBACK_FILE_NAME, openFile as openDaluxFile, type FileLinks, type OpenedFile } from './dalux/file-links.js';
import { isExactProjectId } from './dalux/project-ref.js';
import { shownContentOf } from './dalux/show.js';
import { defaultExportDir, getExportConfig } from './export/config.js';
import type { ExportLinkRequest, ExportLinks } from './export/links.js';
import { openQualityPlanExport, type OpenedExport } from './export/stream.js';
import {
  DALUX_TOOLS,
  auditRejectedCall,
  defaultToolRuntime,
  executeDaluxTool,
  findDaluxTool,
  type DaluxCallContext,
  type DaluxToolDefinition,
  type DaluxUpstreamOperation,
} from './tools/dalux.js';

/**
 * Embeddable entry point: an embedding host (for example an MCP gateway
 * that does its own per-user authorization) lists `tools` and invokes
 * `callTool`. Tool definitions, input validation, instance policy and audit
 * are shared with the MCP server in src/tools/dalux.ts.
 *
 * Several gateway instances (for example one per tenant) can run in one
 * process. Each instance uses only the credentials passed to
 * createDaluxGateway (never DALUX_API_KEY or DALUX_BASE_URL from the
 * environment) and redacts errors with its own secrets only.
 *
 * Instance policy comes from the host when it passes `policy`: that instance
 * then reads none of the policy or audit variables (DALUX_ENABLE_WRITES,
 * DALUX_DISABLED_TOOLS, DALUX_ALLOWED_PROJECT_IDS, DALUX_ALLOW_PROJECT_CREATE,
 * DALUX_ALLOWED_ADMIN_EMAIL_DOMAINS, DALUX_LICENSE_PRECHECK, DALUX_AUDIT_LOG,
 * DALUX_ALLOW_CUSTOM_BASE_URL, DALUX_EXPORT_DELIVERY), so tenants in one
 * process can have different settings. Without `policy` the instance uses the
 * environment, as the MCP server does. Limits (timeouts, retries, export
 * caps) are still read from the environment and apply to every instance.
 */

export type { DaluxAuditSink, DaluxInstancePolicy } from './dalux/policy.js';

export type GatewayRiskLevel = 'read' | 'write' | 'destructive';
export type GatewayJsonValue = string | number | boolean | null | GatewayJsonValue[] | { [key: string]: GatewayJsonValue };
export type GatewayJsonObject = { [key: string]: GatewayJsonValue };

export interface GatewayToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: GatewayRiskLevel;
  enabledByDefault: boolean;
  inputSchema: GatewayJsonObject;
  /**
   * The fixed form of the tool's answer, as JSON Schema with an object root, when the tool has one. A successful call
   * then returns its data as `structuredContent` in this form.
   */
  outputSchema?: GatewayJsonObject;
}

/**
 * Metadata about a failed call, on an error result whose cause is known: the HTTP status the upstream API answered
 * with, and the vendor's own request id when a response header gives one as a UUID or hex id. For a host that counts
 * failures without reading their text. Dalux's documented error code (a fixed vocabulary) when it gave one. Never the response body, the vendor's message, or the input.
 */
export type GatewayFailure = FailureMetadata;

/** An image in an answer (show_attachments, show_file): base64 JPEG or PNG, passed on as it is. */
export interface GatewayImageContent {
  type: 'image';
  data: string;
  mimeType: 'image/jpeg' | 'image/png';
}

export interface GatewayToolResult {
  content: Array<{ type: 'text'; text: string }>;
  /**
   * What show_attachments and show_file show, in MCP content form, for the host to put after `content` in the answer
   * it passes on: each photo as an image behind a text caption, and document text as text. Absent on other tools and
   * on errors. Text is redacted like the rest of the result; image data is never redacted or changed (the bytes are
   * checked for the whole API key before they are encoded, and an image that holds it is not shown).
   */
  shown?: Array<{ type: 'text'; text: string } | GatewayImageContent>;
  structuredContent?: GatewayJsonValue;
  isError?: boolean;
  /** On an error result from the upstream API only: its HTTP status, request id and documented error code (see GatewayFailure). */
  failure?: GatewayFailure;
  /** On an error result only: the call was refused for this reason (src/dalux/refusal.ts). */
  refused?: GatewayRefusal;
  /** With refused `not_a_project_user`: how many projects' users could not be read. */
  unreadableProjects?: number;
  /** On an error result only: the call was not made, because the host's actAs was not usable (src/act-as.ts). */
  actAsRefused?: ActAsRefusal;
}

export type GatewayRefusal = DaluxRefusalReason;
export type { ActAs, ActAsRefusal } from './act-as.js';
export { ACT_AS_REFUSALS } from './act-as.js';
export { DALUX_REFUSAL_REASONS } from './dalux/refusal.js';

export type GatewayCallContext = DaluxCallContext;

/** Deeply read-only JSON, as found in the frozen tool catalog. */
export type GatewayReadonlyJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly GatewayReadonlyJsonValue[]
  | { readonly [key: string]: GatewayReadonlyJsonValue };

/** One Dalux API request a tool may make (method and versioned path template relative to the base URL). */
export type GatewayUpstreamOperation = Readonly<DaluxUpstreamOperation>;

/** A tool catalog entry: the gateway definition plus the Dalux API requests the tool may make. */
export interface GatewayToolCatalogEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly riskLevel: GatewayRiskLevel;
  readonly enabledByDefault: boolean;
  readonly inputSchema: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** The fixed form of the tool's answer, when it has one (see GatewayToolDefinition.outputSchema). */
  readonly outputSchema?: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** True when the answer names no person (companies instead), so a host can give it to a role that sees no people. */
  readonly withoutPeople: boolean;
  readonly upstream: readonly GatewayUpstreamOperation[];
  /**
   * True when the tool can read more than its name says (anything in the
   * system, chosen by the input). A host that grants tools per role gives a
   * broad tool only to roles that may read everything. No Dalux tool is
   * broad: each reads only the requests in `upstream`, for the object kind
   * its name gives.
   */
  readonly broad: boolean;
}

export interface DaluxGatewayOptions extends Omit<DaluxClientOptions, 'apiKey' | 'baseUrl' | 'credentialEnv'> {
  /** Dalux API key of this instance. Required; never read from the environment. */
  apiKey: string;
  /** Customer-specific Dalux API base URL of this instance. Required; never read from the environment. */
  baseUrl: string;
  /**
   * Hand-over of a finished export archive (export_quality_plans). Called
   * with the archive's local path, download name and size; whatever it
   * returns is merged into the tool result (for example a download URL of
   * the host's own). The hook then owns the file and must move or delete
   * it; if it throws, the archive is deleted. Without a hook the export tool
   * is refused, unless DALUX_EXPORT_DELIVERY=file keeps archives in
   * DALUX_EXPORT_DIR and returns their path (`delivery: 'file'`).
   */
  exportDelivery?: ExportDelivery;
  /**
   * Export without storage (export_quality_plans). When given, the tool
   * builds no archive: it checks the project and the filters and calls this
   * hook with the export's parameters only (ExportLinkRequest); the hook
   * returns the host's own short-lived https link and when it expires. When
   * the link is opened, the host calls `openExport` with the same
   * parameters, and the archive is built from Dalux as a stream while it is
   * sent: nothing is written to disk. Goes before `exportDelivery`.
   */
  exportLinks?: ExportLinks;
  /**
   * Short-lived file links (get_file_link). Called with the ids of a file
   * revision that Dalux has just confirmed (it exists, it is not deleted,
   * the project has Box Pro); returns the host's own https link and when it
   * expires. When the link is opened, the host streams the file with
   * `openFile`. Without a hook get_file_link is refused.
   */
  fileLinks?: FileLinks;
  /**
   * Instance policy from the host. When given, the instance reads no policy
   * or audit variables from the environment (see DaluxInstancePolicy), and an
   * export needs `exportLinks` or `exportDelivery`. A host serving several tenants should
   * always pass it.
   */
  policy?: DaluxInstancePolicy;
}

export type { ExportDelivery, ExportDeliveryResult, ExportFile } from './export/delivery.js';
export type { FileLinkRequest, FileLinkResult, FileLinks } from './dalux/file-links.js';
export type { ExportLinkRequest, ExportLinkResult, ExportLinks } from './export/links.js';

/** The export to open: the parameters a host got in its exportLinks hook, as they were given. */
export type GatewayExportRequest = ExportLinkRequest;

/**
 * An opened export, or the error result that stopped it before the first byte. `body` is the ZIP archive, built while
 * it is read (no Content-Length is known); it errors with a fixed text of ours when the export fails after its first
 * byte, so the person sees a failed download rather than an archive that looks complete. Cancelling `body` stops the
 * export. `fileName` is built from ids only.
 */
export type GatewayOpenedExport =
  | { ok: true; body: ReadableStream<Uint8Array>; fileName: string; contentType: 'application/zip' }
  | { ok: false; result: GatewayToolResult };

/** The file to open: the ids a host got in its fileLinks hook. projectId must be the internal id. */
export interface GatewayFileRequest {
  projectId: string;
  fileAreaId: string;
  fileId: string;
  fileRevisionId: string;
}

/**
 * An opened file, or the error result that stopped it. `body` streams the
 * bytes from Dalux as they arrive (nothing is buffered); it errors with a
 * fixed text of ours when Dalux stops sending or the bytes hold the API key.
 * `fileName` is Dalux's current name of the file, made safe for a download
 * (no path, no control characters).
 */
export type GatewayOpenedFile =
  | { ok: true; body: ReadableStream<Uint8Array>; fileName: string; contentType: string; sizeBytes?: number }
  | { ok: false; result: GatewayToolResult };

const GATEWAY_PREFIX = /^dalux_/;

/**
 * JSON Schema for a gateway tool, derived from the tool's zod schema.
 * `format` is dropped: validators such as Ajv reject unknown formats in
 * strict mode unless format plugins are installed, and zod already checks
 * these values when the call runs.
 */
function toGatewayJsonSchema(schemaOf: z.ZodObject, io: 'input' | 'output' = 'input'): GatewayJsonObject {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(schemaOf, {
    io,
    override: ctx => {
      delete (ctx.jsonSchema as Record<string, unknown>).format;
    },
  }) as Record<string, unknown>;
  return schema as GatewayJsonObject;
}

/**
 * All tools, as gateway definitions. riskLevel stays 'write' for write tools
 * (all three are update-capable and annotated destructive on MCP) so that
 * existing host authorization rules keep matching.
 */
export const daluxGatewayTools: GatewayToolDefinition[] = DALUX_TOOLS.map(toGatewayDefinition);

function toGatewayDefinition(tool: DaluxToolDefinition): GatewayToolDefinition {
  return {
    name: tool.name.replace(GATEWAY_PREFIX, ''),
    title: tool.title,
    description: tool.description,
    riskLevel: tool.annotations.readOnlyHint ? 'read' : 'write',
    enabledByDefault: tool.annotations.readOnlyHint,
    inputSchema: toGatewayJsonSchema(tool.inputSchema),
    ...(tool.outputSchema ? { outputSchema: toGatewayJsonSchema(tool.outputSchema, 'output') } : {}),
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * The tool catalog: every tool with its gateway definition and the Dalux API
 * requests it may make. Generated from the same tool table as the MCP server
 * and `daluxGatewayTools`, and deeply frozen. Hosts can use it to build their
 * own permission model without creating a gateway instance.
 */
export const daluxToolCatalog: readonly GatewayToolCatalogEntry[] = deepFreeze(
  DALUX_TOOLS.map(tool => ({
    ...toGatewayDefinition(tool),
    upstream: tool.upstream.map(operation => ({ ...operation })),
    broad: false,
    withoutPeople: tool.withoutPeople === true,
  })),
);

function requiredCredential(options: DaluxGatewayOptions, name: 'apiKey' | 'baseUrl'): string {
  const value: unknown = (options as Partial<DaluxGatewayOptions> | undefined)?.[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(
      `createDaluxGateway requires options.${name}. Embedded instances do not read credentials from the environment.`,
    );
  }
  // Key admission (src/key-admission.ts): a key that is short or shares a piece of 6 characters with any text of
  // our own is refused with a fixed text that never repeats it.
  if (name === 'apiKey' && !admitsKey(value.trim())) {
    throw new ConfigError(keyRefusedText(value.trim()));
  }
  return value.trim();
}

/**
 * Create one gateway instance. `apiKey` and `baseUrl` are required and are
 * the only credentials the instance uses; a missing value fails here.
 */
export function createDaluxGateway(options: DaluxGatewayOptions) {
  let apiKey: string | undefined;
  let guard: Redactor | undefined;
  // What the host gave, admitted or not: every error is masked against it.
  const given: unknown = (options as Partial<DaluxGatewayOptions> | undefined)?.apiKey;
  const secrets = typeof given === 'string' ? [given, given.trim()] : [];
  try {
    // Admission first, before a redactor is built from the key.
    apiKey = requiredCredential(options, 'apiKey');
    // Our own fixed texts, the configured paths, the tool list and a construction error are checked by piece
    // (forRecords): none of them holds text from a caller or from the system.
    guard = new SecretRedactor().addSecret(apiKey).forRecords;
    // The fixed outputs of the sink check (src/fallbacks.ts) must hold no piece of the key.
    if (leaksSecret(fixedOutputs(), guard)) {
      throw new ConfigError(keyRefusedText(apiKey));
    }
    // Every path this instance can create, checked before anything is created: the audit log (read from the
    // environment only without a host policy) and the export directory, as given and resolved.
    const paths: string[] = [];
    const auditLog = (options as Partial<DaluxGatewayOptions>).policy === undefined ? process.env.DALUX_AUDIT_LOG?.trim() : undefined;
    if (auditLog) paths.push(auditLog, resolve(auditLog));
    // Only the directory is read here (the delivery settings stay unread under a host policy).
    const exportDir = readEnvString('DALUX_EXPORT_DIR') ?? defaultExportDir();
    paths.push(exportDir, resolve(exportDir));
    if (paths.some(path => leaksSecret(path, guard as Redactor))) {
      throw new ConfigError(keyRefusedText(apiKey));
    }
    const gateway = buildDaluxGateway(options, apiKey);
    // The tool list leaves the gateway as it is: a key that shares a piece with it is refused.
    if (leaksSecret(gateway.tools, guard)) {
      throw new ConfigError(keyRefusedText(apiKey));
    }
    return gateway;
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    if (guard && apiKey !== undefined) {
      // Redacted, then checked whole as the very last step: a message that still holds a piece of the key becomes
      // the fixed refusal.
      message = guard.redact(message);
      if (leaksSecret(message, guard)) message = keyRefusedText(apiKey);
    }
    // A fresh error in final form (src/key-admission.ts, sealedError): no cause, a stack without frames, and name,
    // message and stack masked against the key. Then the sink check on the finished object.
    const final = sealedError(error instanceof ConfigError ? new ConfigError(message) : new Error(message), ...secrets);
    if (guard && apiKey !== undefined && leaksSecret(final, guard)) {
      throw sealedError(new ConfigError(keyRefusedText(apiKey)), ...secrets);
    }
    throw final;
  }
}

function buildDaluxGateway(options: DaluxGatewayOptions, apiKey: string) {
  const baseUrl = requiredCredential(options, 'baseUrl');
  const { exportDelivery, exportLinks, fileLinks, policy: hostPolicy, ...clientOptions } = options;
  const policy = hostPolicy === undefined ? undefined : resolveInstancePolicy(hostPolicy);
  if (policy === undefined) {
    validatePolicyConfig();
  }
  const client = new DaluxClient({
    ...clientOptions,
    apiKey,
    baseUrl,
    credentialEnv: {},
    // Under a host's policy nothing is read from the environment, this switch included, and a loopback address (a
    // local mock) is refused unless the host allows it, or allows a custom address.
    ...(policy
      ? {
          allowCustomBaseUrl: clientOptions.allowCustomBaseUrl ?? false,
          allowLoopbackBaseUrl: clientOptions.allowLoopbackBaseUrl ?? clientOptions.allowCustomBaseUrl ?? false,
        }
      : {}),
  });
  const { redactor } = client;
  const runtime = defaultToolRuntime();
  if (exportDelivery) {
    runtime.exportTarget = hostTarget(exportDelivery);
  } else if (policy === undefined && getExportConfig().delivery === 'file') {
    runtime.exportTarget = fileTarget();
  }
  if (fileLinks) {
    runtime.fileLinks = fileLinks;
  }
  if (exportLinks) {
    runtime.exportLinks = exportLinks;
  }
  // Every call in a scope of its own, with or without a host policy: a call made from inside another
  // instance's call (its audit sink, its fetch or its export hook) never runs under that instance's
  // policy, sink or redactor.
  // The person in the call's context (actAs) goes into the same scope, so every check in the call sees it.
  const underPolicy = <T>(work: () => T, actAs?: Readonly<ActAs>): T =>
    runInCallScope({ ...(policy ? { policy } : {}), redactor, ...(actAs ? { actAs } : {}) }, work);
  /** The host's actAs, checked; a malformed one refuses the call (never dropped, which would act as the key). */
  const personOf = (context: GatewayCallContext | undefined): { actAs?: Readonly<ActAs>; invalid: boolean } => {
    try {
      const actAs = normaliseActAs((context as { actAs?: unknown } | undefined)?.actAs);
      return { ...(actAs ? { actAs } : {}), invalid: false };
    } catch {
      return { invalid: true };
    }
  };

  return {
    /** Tools enabled on this instance (the policy's or DALUX_DISABLED_TOOLS' disabled tools are left out). */
    tools: underPolicy(() => daluxGatewayTools.filter(tool => !isToolDisabled(tool.name))),
    callTool(toolName: string, input: GatewayJsonObject = {}, context?: GatewayCallContext): Promise<GatewayToolResult> {
      // The whole result, text and data (keys included, numbers by their string form), with this instance's secrets
      // redacted: Dalux's data can echo the key, and so can an error. Redacted first, as data and depth-limited, and
      // only then copied as JSON, so no key is serialised and no deep value can exhaust the stack. The outer pass is
      // the final one, over the assembled result with its depth placeholders.
      // Only a whole secret (as it is, URL-encoded or JSON-escaped) is matched here, never a piece of one: the
      // system's data is passed on as it came, and a text that only shares some characters with the key is ordinary
      // data. Pieces are redacted in audit records only (SecretRedactor.forRecords).
      const person = personOf(context);
      return underPolicy(() =>
        (person.invalid ? Promise.resolve(actAsRefusedResult('invalid')) : runCall(toolName, input, context)).then(
          result => {
            // The whole finalisation inside the error boundary: anything that throws here (a value whose toJSON
            // throws, a value that cannot be copied) ends in the fixed withheld result.
            try {
              // Image data is set aside before redaction and put back unchanged afterwards (its bytes were checked
              // for the key before they were encoded); everything else is redacted and checked as before.
              const { result: textOnly, images } = setImagesAside(result);
              const final = withDataInText(
                withFailureInForm(
                  JSON.parse(JSON.stringify(redactDeep(redactDeep(textOnly, redactor), redactor))) as GatewayToolResult,
                ),
              );
              // The sink check, as the very last step: a result that still holds the whole key anywhere, outer
              // fields included, is withheld whole. It covers the JSON in the text as well.
              return leaksSecret(final, redactor) ? withheldResult() : putImagesBack(final, images);
            } catch {
              return withheldResult();
            }
          },
          () => withheldResult(),
        ),
      person.actAs);
    },
    /**
     * Open one file revision as a stream, for a link made through fileLinks.
     * Checked and audited as a call of get_file_link: the tool must be
     * enabled and the project allowed by the instance policy. The metadata is
     * read again (a file deleted since is refused). An error result is
     * redacted and in the same form as callTool's.
     */
    openFile(file: GatewayFileRequest, context?: GatewayCallContext): Promise<GatewayOpenedFile> {
      const person = personOf(context);
      if (person.invalid) return Promise.resolve({ ok: false, result: actAsRefusedResult('invalid') });
      return underPolicy(() => openFileCall(file, context), person.actAs);
    },
    /**
     * Open an export as a stream, for a link made through exportLinks.
     * Checked and audited as a call of export_quality_plans: the tool must be
     * enabled, the project allowed by the instance policy and, with actAs,
     * one of the person's projects. The lists are read and the index is
     * built before this resolves (an error then is an error result, redacted
     * and in the same form as callTool's); the photos are fetched one at a
     * time while `body` is read. Nothing is written to disk.
     */
    openExport(request: GatewayExportRequest, context?: GatewayCallContext): Promise<GatewayOpenedExport> {
      const person = personOf(context);
      if (person.invalid) return Promise.resolve({ ok: false, result: actAsRefusedResult('invalid') });
      return underPolicy(() => openExportCall(request, context), person.actAs);
    },
  };

  /** An error result in final form: redacted, its metadata in form, and the sink check last. */
  function refusedResult(result: GatewayToolResult): { ok: false; result: GatewayToolResult } {
    try {
      const final = withFailureInForm(
        JSON.parse(JSON.stringify(redactDeep(redactDeep(result, redactor), redactor))) as GatewayToolResult,
      );
      return { ok: false, result: leaksSecret(final, redactor) ? withheldResult() : final };
    } catch {
      return { ok: false, result: withheldResult() };
    }
  }

  async function openExportCall(request: GatewayExportRequest, context: GatewayCallContext | undefined): Promise<GatewayOpenedExport> {
    try {
      const tool = findDaluxTool('dalux_export_quality_plans');
      if (!tool) return refusedResult(errorResult('export_quality_plans is not available.'));
      const { export: what, ...input } = (request && typeof request === 'object' ? request : {}) as Partial<GatewayExportRequest>;
      const parsed = what === 'quality_plans' ? tool.inputSchema.safeParse(input) : undefined;
      const data = parsed?.success ? (parsed.data as Record<string, unknown>) : undefined;
      if (!data || typeof data.projectId !== 'string' || !isExactProjectId(data.projectId)) {
        await auditRejectedCall(tool.name, input, 'invalid input', context);
        return refusedResult(
          errorResult('Invalid input for openExport: the parameters given to exportLinks are required, with projectId as the internal id.'),
        );
      }
      const opened = (await executeDaluxTool(tool, client, data, context ?? undefined, runtime, (c, i) =>
        openQualityPlanExport(c, i as never),
      )) as OpenedExport;
      return { ok: true, body: opened.body, fileName: opened.fileName, contentType: 'application/zip' };
    } catch (error) {
      return refusedResult(errorFor(error, redactor));
    }
  }

  async function openFileCall(file: GatewayFileRequest, context: GatewayCallContext | undefined): Promise<GatewayOpenedFile> {
    const refused = refusedResult;
    try {
      const tool = findDaluxTool('dalux_get_file_link');
      if (!tool) return refused(errorResult('get_file_link is not available.'));
      const input = file && typeof file === 'object' ? { ...file } : {};
      const parsed = tool.inputSchema.safeParse(input);
      const data = parsed.success ? (parsed.data as Record<string, unknown>) : undefined;
      if (
        !data ||
        typeof data.projectId !== 'string' ||
        !isExactProjectId(data.projectId) ||
        typeof data.fileRevisionId !== 'string'
      ) {
        await auditRejectedCall(tool.name, input, 'invalid input', context);
        return refused(errorResult('Invalid input for openFile: projectId (internal id), fileAreaId, fileId and fileRevisionId are required.'));
      }
      const opened = (await executeDaluxTool(tool, client, data, context ?? undefined, runtime, (c, i) =>
        openDaluxFile(c, i as unknown as GatewayFileRequest),
      )) as OpenedFile;
      // Everything that leaves besides the checked bytes, checked: the name and type go to the person's browser as
      // headers, and one that holds the whole key is replaced by a fixed value built from nothing. A name or type that
      // only shares some characters with the key is Dalux's data and is passed on as it came.
      const fileName = leaksSecret(opened.fileName, redactor) ? FALLBACK_FILE_NAME : opened.fileName;
      const contentType = leaksSecret(opened.contentType, redactor) ? 'application/octet-stream' : opened.contentType;
      return {
        ok: true,
        body: opened.body,
        fileName,
        contentType,
        ...(opened.sizeBytes === undefined || leaksSecret(opened.sizeBytes, redactor) ? {} : { sizeBytes: opened.sizeBytes }),
      };
    } catch (error) {
      return refused(errorFor(error, redactor));
    }
  }

  async function runCall(
    toolName: string,
    input: GatewayJsonObject,
    context: GatewayCallContext | undefined,
  ): Promise<GatewayToolResult> {
    try {
      const name = typeof toolName === 'string' ? toolName.trim() : '';
      const tool = name ? findDaluxTool(`dalux_${name.replace(GATEWAY_PREFIX, '')}`) : undefined;
      if (!tool) {
        // Redacted before it is cut short: a cut key would no longer match the redactor.
        const reason = `Unsupported Dalux gateway tool: ${redactor.redact(String(toolName)).slice(0, 100)}`;
        await auditRejectedCall(String(toolName), input, reason, context);
        return errorResult(redactor.redact(reason));
      }

      const parsed = tool.inputSchema.safeParse(input ?? {});
      if (!parsed.success) {
        const reason = `Invalid input for ${name}: ${z.prettifyError(parsed.error)}`;
        await auditRejectedCall(tool.name, input, 'invalid input', context);
        return errorResult(redactor.redact(reason));
      }

      const data = await executeDaluxTool(
        tool,
        client,
        parsed.data as Record<string, unknown>,
        context ?? undefined,
        runtime,
      );
      const text = tool.returnsDaluxContent ? `${tool.summary} ${UNTRUSTED_CONTENT_NOTE}` : tool.summary;
      const result = jsonResult(text, data);
      const shown = shownContentOf(data);
      return shown ? { ...result, shown: [...shown] } : result;
    } catch (error) {
      return errorFor(error, redactor);
    }
  }
}

/** One gateway instance, as returned by createDaluxGateway. */
export type DaluxGateway = ReturnType<typeof createDaluxGateway>;

/** Placeholder text an image stands as while the rest of the result is redacted. */
const IMAGE_SLOT = '\u0000image\u0000';

/** The result with each shown image replaced by a placeholder text, and the images in order. */
function setImagesAside(result: GatewayToolResult): { result: GatewayToolResult; images: GatewayImageContent[] } {
  const images: GatewayImageContent[] = [];
  if (!Array.isArray(result.shown)) return { result, images };
  const shown = result.shown.map(block => {
    if (block && block.type === 'image' && typeof block.data === 'string' && /^image\/(jpeg|png)$/.test(block.mimeType)) {
      images.push({ type: 'image', data: block.data, mimeType: block.mimeType });
      return { type: 'text' as const, text: IMAGE_SLOT };
    }
    return block;
  });
  return { result: { ...result, shown }, images };
}

function putImagesBack(result: GatewayToolResult, images: GatewayImageContent[]): GatewayToolResult {
  if (!Array.isArray(result.shown)) return result;
  let next = 0;
  return {
    ...result,
    shown: result.shown.flatMap(block => {
      if (block.type === 'text' && block.text === IMAGE_SLOT) {
        return next < images.length ? [images[next++]!] : [];
      }
      return [block];
    }),
  };
}

/** The data as it came; callTool redacts it and only then copies it as JSON. */
function jsonResult(text: string, structuredContent: unknown): GatewayToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: (structuredContent ?? null) as GatewayJsonValue,
  };
}

/**
 * The redacted data, also as compact JSON in the text block after the summary, as the MCP spec asks of a tool
 * that returns structured content: many clients read only the text. Built from the final, redacted copy, so the
 * text holds exactly `structuredContent` and nothing more. Error results have no data and are left as they are.
 */
function withDataInText(result: GatewayToolResult): GatewayToolResult {
  if (result.isError || result.structuredContent === undefined) return result;
  const [first, ...rest] = result.content;
  const summary = first?.text ?? '';
  return {
    ...result,
    content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(result.structuredContent)}` }, ...rest],
  };
}

/**
 * The error result of a call that failed: our text, the failure metadata and, when the call was refused for a reason a
 * host can read, that reason (`refused`). A refused license is `license` whether the server's pre-check or Dalux
 * (E40301) refused it.
 */
function errorFor(error: unknown, redactor: Redactor): GatewayToolResult {
  const result = errorResult(formatUnknownError(error, redactor), failureMetadata(error));
  const refusal = refusalOf(error);
  if (refusal) {
    return { ...result, refused: refusal.reason, ...(refusal.unreadableProjects ? { unreadableProjects: refusal.unreadableProjects } : {}) };
  }
  if (licenseRefused(error)) return { ...result, refused: 'license' };
  if (error instanceof ActAsRefusedError) return { ...result, actAsRefused: error.refusal };
  return result;
}

function licenseRefused(error: unknown): boolean {
  for (let depth = 0; depth < 4 && error instanceof Error; depth += 1) {
    if (error instanceof LicenseError) return true;
    if (error instanceof DaluxHttpError) return error.errorCode === 'E40301';
    error = error.cause;
  }
  return false;
}

function actAsRefusedResult(refusal: ActAsRefusal): GatewayToolResult {
  return { ...errorResult(ACT_AS_TEXTS[refusal]), actAsRefused: refusal };
}

function errorResult(text: string, failure?: GatewayFailure): GatewayToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    ...(failure ? { failure } : {}),
  };
}

/**
 * The failure metadata as it must be after redaction: on an error result only, a status of 100-599 and a request id
 * still in the form of one (redaction can have changed it). Anything else is dropped, never passed on.
 */
function withFailureInForm(result: GatewayToolResult): GatewayToolResult {
  const { failure, refused, unreadableProjects, actAsRefused, ...others } = result;
  const rest: GatewayToolResult = others;
  // The refusal fields only on an error result, and only with a value from their fixed vocabulary.
  if (result.isError) {
    const reason = refusalInForm(refused);
    if (reason) {
      rest.refused = reason;
      if (reason === 'not_a_project_user' && Number.isSafeInteger(unreadableProjects) && (unreadableProjects as number) > 0) {
        rest.unreadableProjects = unreadableProjects;
      }
    }
    const personRefusal = actAsRefusalInForm(actAsRefused);
    if (personRefusal) rest.actAsRefused = personRefusal;
  }
  if (!result.isError || failure === undefined || failure === null || typeof failure !== 'object') return rest;
  const status = failure.httpStatus;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return rest;
  const requestId = vendorRequestId(failure.requestId);
  const errorCode = documentedErrorCode(failure.errorCode);
  return {
    ...rest,
    failure: { httpStatus: status, ...(requestId === undefined ? {} : { requestId }), ...(errorCode === undefined ? {} : { errorCode }) },
  };
}

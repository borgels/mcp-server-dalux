/**
 * Errors and redaction.
 *
 * The rule: no text Dalux controls ever reaches a host, a result or an audit
 * record through an error. A DaluxHttpError carries the status, an error code
 * only when it is one of Dalux's documented codes (ERROR_CODE_HINTS), our own
 * hint, and a parsed Retry-After; never the response body, Dalux's message,
 * field errors or developer hints, or a redirect's Location. Dalux text can
 * quote the request, names, or part of the key, and no redactor recognises
 * every fragment.
 *
 * Redaction is the second line: every instance redacts its key (the exact
 * value and its URL- and JSON-encoded forms) from everything it returns,
 * always on structured values before they are serialised, and before
 * anything is cut short.
 *
 * What goes back to the caller (a result, its data, an error text, a file, a
 * file name or content type) is matched against whole secrets only: the
 * system's data is passed on as it came, and a text that only shares some
 * characters with a secret is ordinary data. Pieces of FRAGMENT_LENGTH
 * characters are redacted only in what never goes back to the caller: audit
 * records, log lines and construction errors (SecretRedactor.forRecords).
 */

/** Dalux error response (ErrorModel in the published API spec), read only to recognise documented codes. */
export interface DaluxErrorPayload {
  httpStatusCode?: number;
  message?: string;
  errorCode?: string;
  code?: string | number;
}

/** Configured secrets shorter than this are not redacted by value (too likely to hit normal text). */
export const MIN_SECRET_LENGTH = 8;
/**
 * In audit records, log lines and construction errors (SecretRedactor.forRecords), any piece of a secret this long or
 * longer is redacted. Never in what goes back to the caller.
 */
export const FRAGMENT_LENGTH = 6;
/** Values nested deeper than this are replaced by redactDeep, never passed on. */
export const MAX_REDACT_DEPTH = 64;
/**
 * What a redacted value is replaced by. Its brackets are not ASCII, so it cannot be a piece of a key issued as
 * ASCII; a gateway refuses a key that contains it or shares a FRAGMENT_LENGTH piece with it (overlapsMarker).
 */
export const REDACTION_MARKER = '‹redacted›';

/** Whether a secret could survive its own redaction: it contains the marker, or shares a piece with it. */
export function overlapsMarker(value: string): boolean {
  if (value.includes(REDACTION_MARKER)) {
    return true;
  }
  for (let i = 0; i + FRAGMENT_LENGTH <= REDACTION_MARKER.length; i += 1) {
    if (value.includes(REDACTION_MARKER.slice(i, i + FRAGMENT_LENGTH))) {
      return true;
    }
  }
  return false;
}

/** Matches `<name>: <value>`, `<name>=<value>` and `"<name>": "<value>"` for one header (case-insensitive). */
function headerPattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(String.raw`["']?${escaped}["']?\s*[:=]\s*["']?[^"',\s}]+`, 'gi');
}

/** Patterns that are always applied: credential-shaped key/value pairs. They hold no secret values. */
const BASE_PATTERNS: readonly RegExp[] = [
  /x-api-key:\s*[^,\s}]+/gi,
  /(apiKey|DALUX_API_KEY|api_key)["']?\s*[:=]\s*["']?[^"',\s}]+/gi,
];

/** What redaction and the sink check need of a redactor: a SecretRedactor, or its `forRecords` view. */
export interface Redactor {
  redact(value: string): string;
  matches(text: string): boolean;
}

/**
 * Redacts the secrets of one client, and so of one gateway or server
 * instance: the exact values (raw, URL-encoded and JSON-escaped) and the
 * values of named credential headers. Each instance owns its redactor, so a
 * host that runs several tenants in one process never mixes their keys, and a
 * tenant's key is released with its instance. There is no process-wide
 * registry.
 *
 * `redact`, `matches`, `matchesBytes` and `byteScanner` look for whole
 * secrets only, and are what every result, error text, file and file name
 * passes through. `forRecords` also redacts every piece of FRAGMENT_LENGTH
 * characters of a secret; it is only for what never goes back to the caller
 * (audit records, log lines, construction errors).
 */
export class SecretRedactor implements Redactor {
  private readonly secrets = new Set<string>();
  /** The secrets, longest first, so that a secret that contains another is replaced whole. */
  private ordered: string[] = [];
  private readonly fragments = new Set<string>();
  private readonly patterns: RegExp[] = [...BASE_PATTERNS];

  /**
   * For audit records, log lines and construction errors only: whole secrets and every piece of FRAGMENT_LENGTH
   * characters of one. Never for anything that goes back to the caller.
   */
  readonly forRecords: Redactor = {
    redact: value => applyPatterns(this.redactFragments(this.redactWhole(value)), this.patterns),
    matches: text => this.matches(text) || this.matchesFragment(text),
  };

  /** Redact this value. Values shorter than MIN_SECRET_LENGTH are ignored. */
  addSecret(value: string | undefined): this {
    return this.add(value, true);
  }

  /**
   * Redact a value derived from a secret and something that is not secret (base64 of `id:secret`, say). Its
   * beginning is known to others, so it is only ever matched whole: no piece of it is redacted, in records either.
   */
  addDerived(value: string | undefined): this {
    return this.add(value, false);
  }

  private add(value: string | undefined, pieces: boolean): this {
    if (!value || value.length < MIN_SECRET_LENGTH) {
      return this;
    }
    for (const form of new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])) {
      this.secrets.add(form);
      if (!pieces) continue;
      for (let i = 0; i + FRAGMENT_LENGTH <= form.length; i += 1) {
        this.fragments.add(form.slice(i, i + FRAGMENT_LENGTH));
      }
    }
    this.ordered = [...this.secrets].sort((a, b) => b.length - a.length);
    return this;
  }

  /** Redact the value of this header wherever it appears as `<name>: <value>` or `<name>=<value>`. */
  addHeader(name: string): this {
    const pattern = headerPattern(name);
    if (!this.patterns.some(existing => existing.source === pattern.source)) {
      this.patterns.push(pattern);
    }
    return this;
  }

  /**
   * A scanner for raw bytes passed on as they are (a streamed file): whether they hold a whole secret, in any of its
   * forms, as Latin-1 or as UTF-8 bytes. A file that only shares some bytes with a secret is passed on as it came.
   * `keep` is how many bytes a caller must hold back between chunks (the longest whole form, less one) so that a
   * secret split across two chunks is seen before any of it is passed on.
   */
  byteScanner(): { readonly keep: number; matches(bytes: Uint8Array): boolean } {
    const byFirst: Array<Buffer[] | undefined> = new Array(256);
    const seen = new Set<string>();
    let longest = 0;
    const add = (piece: Buffer) => {
      const id = piece.toString('hex');
      if (piece.byteLength === 0 || seen.has(id)) return;
      seen.add(id);
      longest = Math.max(longest, piece.byteLength);
      (byFirst[piece[0]!] ??= []).push(piece);
    };
    for (const secret of this.secrets) {
      add(Buffer.from(secret, 'utf8'));
      if (!/[^\u0000-ÿ]/.test(secret)) add(Buffer.from(secret, 'latin1'));
    }
    return {
      keep: Math.max(0, longest - 1),
      matches(bytes: Uint8Array): boolean {
        const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let i = 0; i < buffer.byteLength; i += 1) {
          const pieces = byFirst[buffer[i]!];
          if (pieces === undefined) continue;
          for (const piece of pieces) {
            if (i + piece.byteLength <= buffer.byteLength && buffer.compare(piece, 0, piece.byteLength, i, i + piece.byteLength) === 0) {
              return true;
            }
          }
        }
        return false;
      },
    };
  }

  /** Whether this exact value is one of this instance's secrets. */
  hasSecret(value: string): boolean {
    return this.secrets.has(value);
  }

  /** Whether the text contains one of the secrets whole, in any of its forms. */
  matches(text: string): boolean {
    for (const secret of this.ordered) {
      if (text.includes(secret)) return true;
    }
    return false;
  }

  /** Whether raw bytes contain a whole secret, read as Latin-1 (byte for byte) and as UTF-8. */
  matchesBytes(bytes: Uint8Array): boolean {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return this.matches(buffer.toString('latin1')) || this.matches(buffer.toString('utf8'));
  }

  /** Every whole secret, in any of its forms, and every credential header value becomes ‹redacted›. */
  redact(value: string): string {
    return applyPatterns(this.redactWhole(value), this.patterns);
  }

  private redactWhole(value: string): string {
    let result = value;
    for (const secret of this.ordered) {
      result = result.split(secret).join('‹redacted›');
    }
    return result;
  }

  private matchesFragment(text: string): boolean {
    if (this.fragments.size === 0) return false;
    for (let i = 0; i + FRAGMENT_LENGTH <= text.length; i += 1) {
      if (this.fragments.has(text.slice(i, i + FRAGMENT_LENGTH))) return true;
    }
    return false;
  }

  /** Every run of text covered by a FRAGMENT_LENGTH-character piece of a secret becomes one ‹redacted›. */
  private redactFragments(text: string): string {
    if (this.fragments.size === 0 || text.length < FRAGMENT_LENGTH) {
      return text;
    }
    let covered: Uint8Array | undefined;
    for (let i = 0; i + FRAGMENT_LENGTH <= text.length; i += 1) {
      if (this.fragments.has(text.slice(i, i + FRAGMENT_LENGTH))) {
        covered ??= new Uint8Array(text.length);
        covered.fill(1, i, i + FRAGMENT_LENGTH);
      }
    }
    if (!covered) {
      return text;
    }
    let out = '';
    let i = 0;
    while (i < text.length) {
      if (covered[i]) {
        out += '‹redacted›';
        while (i < text.length && covered[i]) i += 1;
      } else {
        out += text[i];
        i += 1;
      }
    }
    return out;
  }
}

function applyPatterns(value: string, patterns: readonly RegExp[]): string {
  return patterns.reduce(
    (current, pattern) =>
      current.replace(pattern, match => {
        // Split at the first separator only: the value may itself contain `:` or `=`.
        const [, key = 'secret', separator = ':'] = /^(.*?)\s*([:=])/.exec(match) ?? [];
        return `${key.trim()}${separator} ‹redacted›`;
      }),
    value,
  );
}

/**
 * A refused key: Dalux keys are given a validity period when they are created (API identities), and the API has no
 * way to read when a key ends, so an expired key shows up only as this refusal.
 */
const KEY_REJECTED_HINT =
  'The API key was rejected: it is wrong, has been removed, or its validity period set in Dalux has ended. A new key must be added to the API identity in Dalux (company profile, settings, API identities) and given to this server.';

/** Actionable guidance for the documented Dalux error codes. Only these codes are ever shown or logged. */
const ERROR_CODE_HINTS: Record<string, string> = {
  E40001: 'The request body was rejected; check the values sent.',
  E40002: 'A query parameter was rejected; check the values sent. For list links, restart from the first page.',
  E40003: 'A user-defined field value was rejected; check the field ids and values.',
  E40004: 'A required request header was missing or invalid.',
  E40005:
    'The object is still being processed or uploaded by Dalux. Wait a little and retry the same call later. When finalizing an upload this means not all parts were received; retrying the finalize call will not help.',
  E40101: KEY_REJECTED_HINT,
  E40301:
    'The feature is not available for this project or API identity: the project license or module does not include it (the Box endpoints of the Dalux Build API require Box Pro). dalux_get_project shows the project modules. Retrying will not help.',
  E40401:
    'The object was not found, or the API identity has no access to it. Check the ids. If every call on a listed project fails this way, check that DALUX_BASE_URL is the customer-specific base URL shown in Dalux (company settings, API identities) and that the API identity has access to the project.',
  E40402:
    'No items are available: the list is empty, or the user groups of the API identity do not grant access to these items on this project.',
  E50001: 'Internal error at Dalux. Retry later.',
};

/** Conditions recognised in a Dalux error body by a fixed match, so callers never read the body themselves. */
export type DaluxErrorCondition = 'no_task_changes';

/**
 * An HTTP error from Dalux. It keeps the vendor's request id only in the form
 * such ids have (see requestIdFrom). The body is read once, at construction, to
 * recognise a documented error code and the known conditions; nothing of it
 * is kept. The message is our own.
 */
export class DaluxHttpError extends Error {
  readonly status: number;
  readonly url: string;
  /** Seconds to wait, parsed from Retry-After; undefined when absent or malformed. */
  readonly retryAfter?: string;
  /** The vendor's own id for the request, when a response header gives one as a UUID or hex id. */
  readonly requestId?: string;
  /** One of Dalux's documented error codes, or undefined. Never any other text from the response. */
  readonly errorCode?: string;
  readonly condition?: DaluxErrorCondition;

  constructor(input: { status: number; url: string; payload?: DaluxErrorPayload | unknown; retryAfter?: string; requestId?: string }) {
    const payload = asErrorPayload(input.payload);
    const code = payload?.errorCode ?? payload?.code;
    const errorCode = typeof code === 'string' && Object.hasOwn(ERROR_CODE_HINTS, code) ? code : undefined;
    super(httpErrorMessage(input.status, errorCode, input.retryAfter));
    this.name = 'DaluxHttpError';
    this.status = input.status;
    this.url = describeUrl(input.url);
    const retryMs = parseRetryAfterMs(input.retryAfter);
    this.retryAfter = retryMs === undefined ? undefined : String(Math.ceil(retryMs / 1000));
    this.requestId = vendorRequestId(input.requestId);
    this.errorCode = errorCode;
    if (
      input.status === 404 &&
      typeof payload?.message === 'string' &&
      /^no task changes on project\.?$/i.test(payload.message.trim())
    ) {
      this.condition = 'no_task_changes';
    }
  }
}

/**
 * Response headers that carry the vendor's own id for a request, most specific first. Add the vendor's documented
 * header in front when it has one.
 */
export const REQUEST_ID_HEADERS: readonly string[] = [
  'x-request-id',
  'request-id',
  'x-correlation-id',
  'correlation-id',
  'x-ms-request-id',
  'x-amzn-requestid',
];

/**
 * A hex id: one run of hex digits, or groups of at least four hex digits joined by single hyphens (a UUID is one),
 * 8 to 64 characters in all. A name, a sentence or an e-mail address never fits.
 */
const REQUEST_ID_FORM = /^[0-9A-Fa-f]{4,}(?:-[0-9A-Fa-f]{4,})*$/;
/** Six digits and four more: the shape of a Danish personal number. An id that holds it is dropped. */
const PERSONAL_NUMBER_SHAPE = /\d{6}-?\d{4}/;

/**
 * The vendor's request id, only in the form such ids have (a UUID or a hex id of 8 to 64 characters), or
 * undefined. Anything else, and an id that holds the shape of a personal number, is dropped: the value comes from
 * the vendor and is kept only when it cannot be text.
 */
export function vendorRequestId(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return id.length >= 8 && id.length <= 64 && REQUEST_ID_FORM.test(id) && !PERSONAL_NUMBER_SHAPE.test(id) ? id : undefined;
}

/** The vendor's request id from the first of REQUEST_ID_HEADERS a response has in the right form, or undefined. */
export function requestIdFrom(headers: Headers, names: readonly string[] = REQUEST_ID_HEADERS): string | undefined {
  for (const name of names) {
    const id = vendorRequestId(headers.get(name));
    if (id !== undefined) return id;
  }
  return undefined;
}

/**
 * Metadata about a failed call, for a host that counts failures: the HTTP status the upstream API answered with
 * and its request id. Dalux's documented error code (a fixed vocabulary) when it gave one. Never the response body, the vendor's message, or the input.
 */
export interface FailureMetadata {
  /** The HTTP status of the upstream API's answer (100-599). */
  httpStatus: number;
  /** The vendor's own id for the request, as a UUID or hex id only. */
  requestId?: string;
  /**
   * One of Dalux's documented error codes (Getting Started 2.0: E40001-E40005, E40101, E40301, E40401, E40402,
   * E50001), when Dalux gave one. A fixed vocabulary: never any other text from the answer.
   */
  errorCode?: string;
}

/** A documented Dalux error code, or undefined. */
export function documentedErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && Object.hasOwn(ERROR_CODE_HINTS, value) ? value : undefined;
}

/**
 * A redirect from the upstream API that the client refused to follow. The API answered with this 3xx status, so it
 * is an HTTP failure of the vendor's and carries the status and request id like an HTTP error. The message is our own
 * (never the Location, which is the vendor's text).
 */
export class UpstreamRedirectError extends Error {
  readonly status: number;
  /** The vendor's own id for the request, when a response header gives one as a UUID or hex id. */
  readonly requestId?: string;

  constructor(message: string, input: { status: number; requestId?: string }) {
    super(message);
    this.name = 'UpstreamRedirectError';
    this.status = input.status;
    this.requestId = vendorRequestId(input.requestId);
  }
}

/**
 * The failure metadata of an error: an HTTP error from the upstream API, or a redirect it answered with that was
 * refused, gives its status and request id; so does an error of ours that has one of those as its cause.
 */
export function failureMetadata(error: unknown): FailureMetadata | undefined {
  // An error of our own that wraps one from Dalux (as its cause) gives the metadata of that one.
  for (let depth = 0; depth < 4 && error instanceof Error; depth += 1) {
    if (error instanceof DaluxHttpError || error instanceof UpstreamRedirectError) return metadataOf(error);
    error = error.cause;
  }
  return undefined;
}

function metadataOf(error: DaluxHttpError | UpstreamRedirectError): FailureMetadata | undefined {
  const status = error.status;
  if (!Number.isInteger(status) || status < 100 || status > 599) return undefined;
  const requestId = vendorRequestId(error.requestId);
  const errorCode = error instanceof DaluxHttpError ? documentedErrorCode(error.errorCode) : undefined;
  return {
    httpStatus: status,
    ...(requestId === undefined ? {} : { requestId }),
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

/** The whole text of an HTTP error: status, a documented code with our hint, and a parsed Retry-After. */
function httpErrorMessage(status: number, errorCode: string | undefined, retryAfter: string | undefined): string {
  const retryMs = parseRetryAfterMs(retryAfter);
  return [
    `Dalux API request failed with HTTP ${status}`,
    errorCode ? `${errorCode}: ${ERROR_CODE_HINTS[errorCode]}` : status === 401 ? KEY_REJECTED_HINT : undefined,
    retryMs === undefined ? undefined : `retry-after=${Math.ceil(retryMs / 1000)}s`,
  ]
    .filter(Boolean)
    .join(' | ');
}

export function formatUnknownError(error: unknown, redactor?: Redactor): string {
  if (error instanceof Error) {
    return redactSecrets(error.message, redactor);
  }

  return redactSecrets(String(error), redactor);
}

/**
 * Redact with an instance's redactor. Without one, only the credential-shaped
 * patterns are applied: no secret values are known outside an instance.
 */
export function redactSecrets(value: string, redactor?: Redactor): string {
  return redactor ? redactor.redact(value) : applyPatterns(value, BASE_PATTERNS);
}

/** Origin and path of a URL, without query string or fragment (which may carry signatures). */
export function describeUrl(url: string | URL): string {
  try {
    const parsed = typeof url === 'string' ? new URL(url) : url;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[invalid URL]';
  }
}

/**
 * Copy of a JSON-like value with every string, object keys included, passed
 * through redactSecrets. Redact a value with this before it is serialised:
 * a serialised secret is escaped, and the escaped form is easy to miss.
 * Anything nested deeper than MAX_REDACT_DEPTH is replaced, never passed on.
 */
export function redactDeep(value: unknown, redactor?: Redactor, depth = 0): unknown {
  if (depth > MAX_REDACT_DEPTH) {
    return '[nested too deep]';
  }
  if (typeof value === 'string') {
    return redactSecrets(value, redactor);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    // The string form of a primitive is checked too; a match becomes the string "‹redacted›", so JSON stays valid.
    const text = String(value);
    if (redactSecrets(text, redactor) !== text) return '‹redacted›';
    return typeof value === 'bigint' ? text : value;
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const json = (value as { toJSON?: unknown }).toJSON;
  if (typeof json === 'function') {
    // A Date and the like: redact what JSON.stringify would write.
    return redactDeep(json.call(value), redactor, depth + 1);
  }
  if (Array.isArray(value)) {
    return value.map(entry => redactDeep(entry, redactor, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      redactSecrets(key, redactor),
      redactDeep(entry, redactor, depth + 1),
    ]),
  );
}

/** Keys whose value is a failure context: anything inside that carries an error or a message is a failure. */
const FAILURE_CONTEXTS = new Set(['failures', 'failure', 'errors', 'error', 'metadata', 'warnings', 'amount']);
/** Fields that make an object in a failure context a failure. */
const FAILURE_FIELDS = ['error', 'errors', 'failures', 'warnings', 'message', 'detail', 'description'];
/** Failure lists: every element in one is a failure, whatever its fields. */
const FAILURE_LISTS = new Set(['failures', 'failure', 'errors', 'error', 'warnings']);

/** One element of a failure list, reduced to a numeric status (when it has one) and our own text. */
function failureEntry(value: unknown): { status?: number; message: string } {
  const status =
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>).status : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? { status, message: `Dalux reported a failure with HTTP ${status}.` }
    : { message: 'Dalux reported a failure.' };
}

/** A failure list: every element (an object with any fields, a text, a list) becomes a failureEntry. */
function failureList(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  return Array.isArray(value) ? value.map(failureEntry) : failureEntry(value);
}

/**
 * Copy of a successful body with every failure reported inside it reduced to
 * its HTTP status and our own text.
 *
 * - Every element of a failure list (`failures`, `failure`, `errors`,
 *   `error`, `warnings`), at any depth, becomes `{ status?, message }`: a
 *   numeric status is kept, and every other field, whatever its name, is
 *   dropped. Nothing below a failure list is kept.
 * - Elsewhere a failure is an object with a numeric `status` of 400 or
 *   more, an object with an `error` field, or an object in a failure
 *   context (`metadata`, `amount` and the like, also through wrappers such
 *   as `data` below them) with any of `error`, `errors`, `failures`,
 *   `warnings`, `message`, `detail` or `description`. It becomes
 *   `{ status?, error }` with our own text.
 *
 * A text outside a failure list, an amount among them, is kept.
 * Depth-limited.
 */
export function nestedFailuresAsStatus(value: unknown, depth = 0, context = false): unknown {
  if (depth > 64) {
    return '[nested too deep]';
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(entry => nestedFailuresAsStatus(entry, depth + 1, context));
  }
  const record = value as Record<string, unknown>;
  const status = record.status;
  const failedStatus = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;
  const present = (field: string) => Object.hasOwn(record, field) && record[field] !== null && record[field] !== undefined;
  if (failedStatus || present('error') || (context && FAILURE_FIELDS.some(present))) {
    return failedStatus
      ? { status, error: `Dalux reported a failure with HTTP ${status}.` }
      : { error: 'Dalux reported a failure.' };
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, entry]) => [
      key,
      FAILURE_LISTS.has(key)
        ? failureList(entry)
        : // A failure context holds through wrappers such as `data` below it.
          nestedFailuresAsStatus(entry, depth + 1, context || FAILURE_CONTEXTS.has(key)),
    ]),
  );
}

/**
 * Text for a failure kept inside a result that is otherwise returned (a part
 * that could not be read, an export file that failed): the HTTP status, a
 * timeout, or this server's own message, redacted. This server's error
 * messages carry no Dalux text (see the top of this file).
 */
export function nestedFailureText(error: unknown, redactor?: Redactor): string {
  if (error instanceof DaluxHttpError) {
    return `Dalux API request failed with HTTP ${error.status}`;
  }
  return formatUnknownError(error, redactor);
}

/** IMF-fixdate, the HTTP date format used by Retry-After. */
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Parse a Retry-After header (delay in seconds or an HTTP date) into
 * milliseconds from `now`. Returns undefined when absent, malformed, zero or
 * in the past, so callers fall back to their own backoff.
 */
export function parseRetryAfterMs(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1000;
    return ms > 0 && Number.isSafeInteger(ms) ? ms : undefined;
  }
  if (!HTTP_DATE.test(trimmed)) {
    return undefined;
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date) || date <= now) {
    return undefined;
  }
  return date - now;
}

function asErrorPayload(value: unknown): DaluxErrorPayload | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as DaluxErrorPayload) : undefined;
}

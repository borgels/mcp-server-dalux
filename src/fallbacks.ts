/**
 * The fixed outputs of the sink check (src/key-admission.ts): what leaves a
 * gateway instead of a result or file that holds the key, or a record that
 * holds a piece of it. A small closed set; a key that shares a piece with any
 * of them is refused when the gateway is created, so a fallback never holds a
 * piece of the key.
 */

/** The text of a result that was withheld. */
export const RESULT_WITHHELD = 'Withheld: the answer held text that matches the key of this instance.';

/** The result a host gets instead of one that held the key. */
export function withheldResult(): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return { isError: true, content: [{ type: 'text', text: RESULT_WITHHELD }] };
}

/** The audit record written instead of one that held a piece of the key. */
export function withheldAuditRecord(): Record<string, unknown> {
  return { auditRecord: 'withheld' };
}

/** The stderr line written instead of one that held a piece of the key. */
export const STDERR_WITHHELD = '[dalux-mcp] audit log write failed.';

/** Names a host may log with a refusal: the error classes a gateway throws. */
const ERROR_NAMES = ['ConfigError', 'Error'];

/** Every fixed output, as a host or a log sees it. */
export function fixedOutputs(): unknown[] {
  return [
    withheldResult(),
    withheldAuditRecord(),
    `${JSON.stringify(withheldAuditRecord())}\n`,
    `${STDERR_WITHHELD}\n`,
    ...ERROR_NAMES,
    WITHHELD_FILE_NAME,
    WITHHELD_FILE_NOTE,
    EXPORT_PATH_REFUSED,
    EXPORT_FILE_REFUSED,
    EXPORT_STREAM_INTERRUPTED,
    ARCHIVE_TOO_LARGE,
  ];
}

/** The file an export archive holds in place of index files that held the key. */
export const WITHHELD_FILE_NAME = 'withheld.txt';
/** The error of an export whose local file path would hold the key. */
/** The error of an export whose finished archive, as handed to the host, would hold the key. */
export const EXPORT_FILE_REFUSED = 'The export was refused: the finished archive matches the API key.';
export const EXPORT_PATH_REFUSED = 'The export was refused: its local file path matches the API key. Choose another export directory.';
export const WITHHELD_FILE_NOTE = 'Left out: one or more index files held text that matches the API key.\n';
/** The error that ends a streamed export after its first byte, for any failure but the key (the person sees a failed download). */
export const EXPORT_STREAM_INTERRUPTED = 'The export was interrupted, so the archive is incomplete. Open the link again to retry.';
/** The error of an export whose archive would exceed DALUX_EXPORT_MAX_TOTAL_BYTES. */
export const ARCHIVE_TOO_LARGE = 'The export archive would exceed the archive size limit (DALUX_EXPORT_MAX_TOTAL_BYTES).';

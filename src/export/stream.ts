import type { DaluxClient } from '../dalux/client.js';
import { ARCHIVE_TOO_LARGE, EXPORT_FILE_REFUSED, EXPORT_STREAM_INTERRUPTED } from '../fallbacks.js';
import { sealedError } from '../key-admission.js';
import { acquireExportSlot } from './concurrency.js';
import { getExportLimits, type ExportLimits } from './config.js';
import { parseSince, prepareQualityPlanExport, type QualityPlanExportInput } from './quality-plans.js';
import { ZipWriter } from './zip.js';

/**
 * Export as a stream (the gateway's openExport): the archive is built while
 * the person downloads it, and nothing is written to disk.
 *
 * When the export is opened, the lists are read and the index is built (an
 * error here is an error result, before any byte is sent). Then the photos
 * are downloaded one at a time and each is written into the ZIP stream as
 * soon as it has arrived; the index files follow, and the central directory
 * ends the archive. The writer waits for the reader (backpressure), so what
 * is held in memory is the index, the file being written and a few chunks.
 *
 * The same limits apply as to an archive on disk: number of files, size of
 * each file and of the whole archive, and time. Every byte is checked for the
 * whole API key before it is passed on, the bytes held back from the
 * previous chunk included, so a key across two entries is seen too: the
 * stream then fails with EXPORT_FILE_REFUSED and the key never leaves.
 * Any other failure after the first byte (Dalux stops answering, a limit
 * that cannot be kept) ends the stream with EXPORT_STREAM_INTERRUPTED, so
 * the person sees a failed download, never an archive that looks complete.
 * When the reader cancels, the download in flight is aborted and no further
 * file is fetched.
 */

/** Largest piece passed on at once: a photo is checked and sent in pieces of this size. */
const PIECE_BYTES = 256 * 1024;

export interface OpenedExport {
  body: ReadableStream<Uint8Array>;
  /** Built from ids only (`[A-Za-z0-9._-]`, ends in `.zip`). */
  fileName: string;
  contentType: 'application/zip';
  delivery: 'stream';
}

interface ByteScanner {
  readonly keep: number;
  matches(bytes: Uint8Array): boolean;
}

class KeyInArchive extends Error {}
class ArchiveTooLarge extends Error {}

/**
 * Open a quality plan export as a stream. Takes one of the process's export
 * slots (DALUX_EXPORT_MAX_CONCURRENT) until the stream has ended, failed or
 * been cancelled.
 */
export async function openQualityPlanExport(
  client: DaluxClient,
  input: QualityPlanExportInput,
  options: { limits?: ExportLimits; now?: () => Date } = {},
): Promise<OpenedExport> {
  const config = options.limits ?? getExportLimits();
  if (input.since !== undefined) parseSince(input.since);
  const release = acquireExportSlot(config.maxConcurrent);
  try {
    const prepared = await prepareQualityPlanExport(client, input, config, options.now);
    const body = archiveStream(
      client.redactor.byteScanner(),
      prepared.startedAt,
      // The time limit skips the remaining photos and ends with the index; a stream still open after twice that
      // time (a reader that stopped reading) is stopped.
      { maxTotalBytes: config.maxTotalBytes, hardLimitMs: 2 * config.timeoutMs },
      async (zip, abort) => {
        await prepared.writeInto(zip, { abort, oneAtATime: true });
      },
      release,
    );
    return { body, fileName: prepared.fileName, contentType: 'application/zip', delivery: 'stream' };
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * A ZIP archive as a stream: `write` adds the entries to a ZipWriter whose
 * bytes go to the reader, and the archive is finished when it returns.
 * `onSettled` is called once, when the writing has stopped for any reason.
 */
export function archiveStream(
  scanner: ByteScanner,
  modified: Date,
  limits: { maxTotalBytes: number; hardLimitMs: number },
  write: (zip: ZipWriter, abort: AbortSignal) => Promise<void>,
  onSettled: () => void,
): ReadableStream<Uint8Array> {
  const abort = new AbortController();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let held: Buffer = Buffer.alloc(0);
  let sent = 0;
  let ended = false;
  let wake: (() => void) | undefined;
  const wakeWriter = () => {
    const resume = wake;
    wake = undefined;
    resume?.();
  };
  const stopped = () => new Error('The export stream was stopped.');

  /** End the stream with a fixed text of ours, and stop the writer. */
  const fail = (message: string) => {
    abort.abort();
    held = Buffer.alloc(0);
    if (!ended) {
      ended = true;
      // The stream's error leaves the gateway as it is, so it is in final form: a fixed text, no cause, no frames.
      try {
        controller.error(sealedError(new Error(message)));
      } catch {
        // Already closed or cancelled.
      }
    }
    wakeWriter();
  };

  const push = async (bytes: Uint8Array) => {
    if (abort.signal.aborted) throw stopped();
    controller.enqueue(bytes);
    // Backpressure: the writer goes on once the reader has taken what is queued.
    while (!abort.signal.aborted && (controller.desiredSize ?? 0) <= 0) {
      await new Promise<void>(resolve => {
        wake = resolve;
      });
    }
    if (abort.signal.aborted) throw stopped();
  };

  const sink = async (data: Uint8Array) => {
    if (sent + held.byteLength + data.byteLength > limits.maxTotalBytes) throw new ArchiveTooLarge();
    for (let at = 0; at < data.byteLength; at += PIECE_BYTES) {
      if (abort.signal.aborted) throw stopped();
      const piece = Buffer.from(data.buffer, data.byteOffset + at, Math.min(PIECE_BYTES, data.byteLength - at));
      const window = held.byteLength > 0 ? Buffer.concat([held, piece]) : piece;
      // The whole key, in any of its forms, as Latin-1 or UTF-8 bytes, also across the bytes held back from before.
      if (scanner.matches(window)) throw new KeyInArchive();
      const cut = Math.max(0, window.byteLength - scanner.keep);
      held = Buffer.from(window.subarray(cut));
      if (cut > 0) {
        sent += cut;
        await push(new Uint8Array(window.subarray(0, cut)));
      }
    }
  };

  const body = new ReadableStream<Uint8Array>(
    {
      start(streamController) {
        controller = streamController;
      },
      pull() {
        wakeWriter();
      },
      cancel() {
        ended = true;
        abort.abort();
        held = Buffer.alloc(0);
        wakeWriter();
      },
    },
    new CountQueuingStrategy({ highWaterMark: 1 }),
  );

  const timer = setTimeout(() => fail(EXPORT_STREAM_INTERRUPTED), limits.hardLimitMs);
  timer.unref?.();
  // Started here, inside the call's scope (policy, redactor, person), so every request it makes runs under it.
  void (async () => {
    const zip = ZipWriter.toSink(modified, sink);
    try {
      await write(zip, abort.signal);
      if (abort.signal.aborted) throw stopped();
      await zip.finish();
      if (abort.signal.aborted) throw stopped();
      if (held.byteLength > 0) controller.enqueue(new Uint8Array(held));
      held = Buffer.alloc(0);
      ended = true;
      controller.close();
    } catch (error) {
      fail(
        error instanceof KeyInArchive ? EXPORT_FILE_REFUSED : error instanceof ArchiveTooLarge ? ARCHIVE_TOO_LARGE : EXPORT_STREAM_INTERRUPTED,
      );
    } finally {
      clearTimeout(timer);
      onSettled();
    }
  })();
  return body;
}

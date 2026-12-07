import { Worker } from 'node:worker_threads';
import { WORKER_SOURCE } from './worker-source.js';

/**
 * Work on a file the caller cannot trust (a photo to scale, a PDF to read) runs in a worker thread, one at a time per
 * process, so a crafted file can neither hold up the event loop of the process nor take its memory:
 *
 * - `resourceLimits` caps the worker's own heap and stack; running out ends the worker (ERR_WORKER_OUT_OF_MEMORY).
 * - Memory outside the heap (the buffers of image and PDF decoders) is watched from here every WATCH_INTERVAL_MS:
 *   when the process's resident memory has grown by more than `memoryLimitBytes` since the job started, the worker is
 *   terminated.
 * - At the deadline the worker is terminated, whatever it is doing.
 *
 * The bytes go in as a copy and only the result comes out; the worker writes nothing anywhere, and its console output is
 * discarded (it never reaches stdout, which is the protocol channel of the stdio transport).
 */

export type SandboxJob =
  | { kind: 'image'; bytes: Uint8Array; maxEdge: number }
  | { kind: 'pdf'; bytes: Uint8Array; chars: number; pages: number; skipFirstFilter?: boolean };

export type SandboxOutcome =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'time_limit' | 'memory' | 'failed'; message?: string };

export interface SandboxOptions {
  /** When the job must be done (Date.now() ms); waiting in the queue counts. */
  deadline: number;
  /** Growth of the process's resident memory allowed while the job runs. */
  memoryLimitBytes?: number;
}

/** Off-heap memory one job may add (decoded pixels of a 24 MP photo, a PDF's unpacked streams). */
export const DEFAULT_SANDBOX_MEMORY_BYTES = 640 * 1024 * 1024;
const WATCH_INTERVAL_MS = 10;
const RESOURCE_LIMITS = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4, codeRangeSizeMb: 64 };

let inlineWorker: URL | undefined;

/**
 * The worker's code. Built: the bundled worker from src/dalux/worker-source.ts as a data: URL, so no file of its own has
 * to be found at run time (a host may bundle this package). From source (tsx, vitest): src/dalux/media-worker.ts through
 * tsx's loader, which needs only the temp directory.
 */
function workerFile(): { url: URL; execArgv: string[]; env: Record<string, string> } {
  if (WORKER_SOURCE) {
    inlineWorker ??= new URL(`data:text/javascript;base64,${Buffer.from(WORKER_SOURCE).toString('base64')}`);
    return { url: inlineWorker, execArgv: [], env: {} };
  }
  const env: Record<string, string> = {};
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return { url: new URL('./media-worker.ts', import.meta.url), execArgv: ['--import', 'tsx'], env };
}

let queue: Promise<unknown> = Promise.resolve();

/** Run one job in a fresh worker, after any job already queued in this process. */
export function runSandboxed(job: SandboxJob, options: SandboxOptions): Promise<SandboxOutcome> {
  // A copy of only these bytes: a view into a larger buffer would send all of it.
  const own = { ...job, bytes: new Uint8Array(job.bytes) } as SandboxJob;
  const run = queue.then(() => runNow(own, options));
  queue = run.catch(() => undefined);
  return run;
}

function runNow(job: SandboxJob, options: SandboxOptions): Promise<SandboxOutcome> {
  if (Date.now() >= options.deadline) return Promise.resolve({ ok: false, reason: 'time_limit' });
  const limit = options.memoryLimitBytes ?? DEFAULT_SANDBOX_MEMORY_BYTES;
  return new Promise(resolve => {
    const { url, execArgv, env } = workerFile();
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(url, {
        workerData: job,
        resourceLimits: RESOURCE_LIMITS,
        execArgv,
        stdout: true,
        stderr: true,
        env,
      });
    } catch {
      resolve({ ok: false, reason: 'failed' });
      return;
    }
    worker.stdout.resume();
    worker.stderr.resume();
    // The whole process's resident memory: the worker's buffers outside its heap are not counted per thread anywhere else.
    const baseline = process.memoryUsage.rss();
    const finish = (outcome: SandboxOutcome) => {
      if (settled) return;
      settled = true;
      clearInterval(watch);
      clearTimeout(timer);
      void worker.terminate().catch(() => undefined);
      resolve(outcome);
    };
    const watch = setInterval(() => {
      if (process.memoryUsage.rss() - baseline > limit) finish({ ok: false, reason: 'memory' });
    }, WATCH_INTERVAL_MS);
    const timer = setTimeout(() => finish({ ok: false, reason: 'time_limit' }), Math.max(0, options.deadline - Date.now()));
    worker.once('message', (message: { ok: boolean; value?: unknown; message?: string }) => {
      finish(message.ok ? { ok: true, value: message.value } : { ok: false, reason: 'failed', ...(message.message ? { message: message.message } : {}) });
    });
    worker.once('error', (error: Error & { code?: string }) => {
      finish({ ok: false, reason: error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'memory' : 'failed' });
    });
    worker.once('exit', () => finish({ ok: false, reason: 'failed' }));
  });
}

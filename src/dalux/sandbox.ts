import { Worker } from 'node:worker_threads';
import { WORKER_SOURCE } from './worker-source.js';

/**
 * Work on a file the caller cannot trust (a photo to decode and scale) runs in a worker thread, one at a time per
 * process, so a crafted file can neither hold up the event loop of the process nor take its memory:
 *
 * - `resourceLimits` caps the worker's own heap and stack; running out ends the worker (ERR_WORKER_OUT_OF_MEMORY).
 * - Memory outside the heap (the decoders' buffers) is held by an absolute ceiling on the process's resident memory:
 *   the resident memory when the queue was last empty, plus the headroom (and never above a ceiling a host sets). A job
 *   is refused while the process is above it (`busy`), and a running job is terminated as soon as the process passes it
 *   (watched every WATCH_INTERVAL_MS). Jobs that follow each other closely share that one ceiling, so memory that is
 *   freed slowly after one job never raises the next one's.
 * - At the deadline the worker is terminated, whatever it is doing.
 * - The next job starts only once the previous worker has exited (terminate() is awaited), so their memory never adds
 *   up. At most MAX_QUEUED jobs wait; more are refused as `busy`.
 *
 * The bytes go in as a copy and only the result comes out; the worker gets an empty environment, writes nothing
 * anywhere, and its console output is discarded (it never reaches stdout, which is the protocol channel of the stdio
 * transport).
 */

export type SandboxJob = { kind: 'image'; bytes: Uint8Array; maxEdge: number };

export type SandboxOutcome =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'time_limit' | 'memory' | 'busy' | 'failed'; message?: string };

export interface SandboxOptions {
  /** When the job must be done (Date.now() ms); waiting in the queue counts. */
  deadline: number;
}

/** Memory a decoding may add to the process: a 24 MP photo needs about 500 MB while it is decoded. */
export const DEFAULT_SANDBOX_HEADROOM_BYTES = 640 * 1024 * 1024;
const WATCH_INTERVAL_MS = 10;
/** How long a job waits for the process's memory to fall below the ceiling before it is refused as busy. */
const SETTLE_MS = 2_000;
const RESOURCE_LIMITS = { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4, codeRangeSizeMb: 64 };
/** Jobs that may wait for the worker; one call shows at most 10 images, so this leaves room for several callers. */
export const MAX_QUEUED = 24;

let hostCeiling: number | undefined;
let headroom = DEFAULT_SANDBOX_HEADROOM_BYTES;
/** The process's resident memory when the queue was last empty: the base of the ceiling for the jobs since. */
let idleBase: number | undefined;

/**
 * A fixed ceiling on the process's resident memory (a host that knows its container's limit), and the headroom one
 * burst of jobs may add to the memory the process had when the queue was empty. Also for tests.
 */
export function setSandboxLimits(options: { ceilingBytes?: number; headroomBytes?: number }): void {
  hostCeiling = options.ceilingBytes;
  headroom = options.headroomBytes ?? DEFAULT_SANDBOX_HEADROOM_BYTES;
}

function currentCeiling(): number {
  const base = (idleBase ?? process.memoryUsage.rss()) + headroom;
  return hostCeiling === undefined ? base : Math.min(base, hostCeiling);
}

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
let waiting = 0;

/** Run one job in a fresh worker, after the jobs already queued in this process have finished and their worker exited. */
export function runSandboxed(job: SandboxJob, options: SandboxOptions): Promise<SandboxOutcome> {
  if (waiting >= MAX_QUEUED) return Promise.resolve({ ok: false, reason: 'busy' });
  if (waiting === 0) idleBase = process.memoryUsage.rss();
  waiting += 1;
  // A copy of only these bytes: a view into a larger buffer would send all of it.
  const own: SandboxJob = { ...job, bytes: new Uint8Array(job.bytes) };
  const run = queue.then(() => runNow(own, options)).finally(() => {
    waiting -= 1;
  });
  queue = run.catch(() => undefined);
  return run;
}

async function runNow(job: SandboxJob, options: SandboxOptions): Promise<SandboxOutcome> {
  if (Date.now() >= options.deadline) return { ok: false, reason: 'time_limit' };
  const limit = currentCeiling();
  // Memory freed by the previous worker goes back to the system with some delay: wait a little for it before refusing.
  const settleUntil = Math.min(options.deadline, Date.now() + SETTLE_MS);
  while (process.memoryUsage.rss() > limit && Date.now() < settleUntil) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  if (process.memoryUsage.rss() > limit) return { ok: false, reason: 'busy' };
  const { url, execArgv, env } = workerFile();
  let worker: Worker;
  try {
    worker = new Worker(url, { workerData: job, resourceLimits: RESOURCE_LIMITS, execArgv, stdout: true, stderr: true, env });
  } catch {
    return { ok: false, reason: 'failed' };
  }
  worker.stdout.resume();
  worker.stderr.resume();
  const outcome = await new Promise<SandboxOutcome>(resolve => {
    let settled = false;
    const finish = (result: SandboxOutcome) => {
      if (settled) return;
      settled = true;
      clearInterval(watch);
      clearTimeout(timer);
      resolve(result);
    };
    const watch = setInterval(() => {
      const rss = process.memoryUsage.rss();
      if (rss > limit) finish({ ok: false, reason: 'memory' });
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
  // The worker is gone before the next job starts, so two jobs' memory never adds up.
  await worker.terminate().catch(() => undefined);
  return outcome;
}

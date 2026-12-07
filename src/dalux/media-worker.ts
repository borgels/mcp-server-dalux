// The worker of src/dalux/sandbox.ts: one photo to decode and scale per worker, then it ends. It gets the bytes as a
// copy and posts back only the result: no network, no disk.
import { parentPort, workerData } from 'node:worker_threads';
import { ImageNotReadableError, prepareImage } from './media.js';
import type { SandboxJob } from './sandbox.js';

function run(job: SandboxJob): { ok: boolean; value?: unknown; message?: string } {
  try {
    return { ok: true, value: prepareImage(job.bytes, job.maxEdge) };
  } catch (error) {
    // Only our own fixed texts leave the worker.
    return { ok: false, ...(error instanceof ImageNotReadableError ? { message: error.message } : {}) };
  }
}

parentPort?.postMessage(run(workerData as SandboxJob));

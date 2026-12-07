// The worker of src/dalux/sandbox.ts: one job (a photo to prepare, a PDF to read) per worker, then it ends. It gets the
// bytes as a copy and posts back only the result: no network, no disk.
import { parentPort, workerData } from 'node:worker_threads';
import { ImageNotReadableError, prepareImage } from './media.js';
import { readPdf } from './pdf.js';
import type { SandboxJob } from './sandbox.js';

async function run(job: SandboxJob): Promise<{ ok: boolean; value?: unknown; message?: string }> {
  try {
    if (job.kind === 'image') return { ok: true, value: prepareImage(job.bytes, job.maxEdge) };
    return { ok: true, value: await readPdf(job.bytes, job) };
  } catch (error) {
    // Only our own fixed texts leave the worker.
    return { ok: false, ...(error instanceof ImageNotReadableError ? { message: error.message } : {}) };
  }
}

void run(workerData as SandboxJob).then(result => parentPort?.postMessage(result));

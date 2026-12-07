// Photos are decoded and scaled in a worker thread (src/dalux/sandbox.ts), one at a time per process, under an absolute
// ceiling on the process's resident memory: many heavy photos in a row, or from several calls at once, never take the
// process above it, and the event loop is never held up. All images are made here.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import jpeg from 'jpeg-js';
import { DEFAULT_SANDBOX_HEADROOM_BYTES, MAX_QUEUED, runSandboxed, setSandboxLimits } from '../src/dalux/sandbox.js';

const MB = 1024 * 1024;

function photo(width: number, height: number): Buffer {
  return jpeg.encode({ width, height, data: Buffer.alloc(width * height * 4, 120) }, 80).data;
}

/** The highest resident memory of the process while `work` runs, sampled every 2 ms. */
async function peakRss<T>(work: () => Promise<T>): Promise<{ result: T; peak: number }> {
  let peak = process.memoryUsage.rss();
  const sampler = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
  }, 2);
  try {
    const result = await work();
    return { result, peak: Math.max(peak, process.memoryUsage.rss()) };
  } finally {
    clearInterval(sampler);
  }
}

const deadline = () => Date.now() + 60_000;

afterEach(() => setSandboxLimits({}));

describe('the sandbox for photos', () => {
  it('keeps the process under its ceiling with heavy photos in a row and from several calls at once', async () => {
    // A 24 MP photo needs several hundred MB to decode; the headroom here is lower, so some are stopped.
    const heavy = photo(6000, 4000);
    const light = photo(3000, 2000);
    const headroom = 400 * MB;
    setSandboxLimits({ headroomBytes: headroom });
    const base = process.memoryUsage.rss();
    const { result, peak } = await peakRss(() =>
      Promise.all(
        // Three calls at once, each with heavy and light photos.
        [0, 1, 2].map(() =>
          Promise.all([heavy, light, heavy, light].map(bytes => runSandboxed({ kind: 'image', bytes, maxEdge: 1568 }, { deadline: deadline() }))),
        ),
      ),
    );
    const outcomes = result.flat();
    // A photo is shown, stopped for memory, or (while memory freed by the one before has not yet gone back to the
    // system) refused as busy; never anything else. Light photos are shown at least sometimes.
    outcomes.forEach((outcome, index) => {
      expect(outcome.ok || outcome.reason === 'memory' || outcome.reason === 'busy', `${index}: ${JSON.stringify(outcome)}`).toBe(true);
    });
    expect(outcomes.filter((outcome, index) => index % 2 === 1 && outcome.ok).length).toBeGreaterThan(0);
    // The ceiling holds across all twelve, also while jobs follow each other: the process never grew by more than the
    // headroom, give or take one decoder allocation between two checks of the watch (every 10 ms).
    expect((peak - base) / MB).toBeLessThan((headroom + 64 * MB) / MB);
  }, 180_000);

  it('refuses a new photo while the process is above its ceiling', async () => {
    setSandboxLimits({ ceilingBytes: 1 });
    expect(await runSandboxed({ kind: 'image', bytes: photo(40, 30), maxEdge: 1568 }, { deadline: deadline() })).toEqual({ ok: false, reason: 'busy' });
  });

  it('lets only so many photos wait; more are refused as busy', async () => {
    const small = photo(40, 30);
    const outcomes = await Promise.all(Array.from({ length: MAX_QUEUED + 6 }, () => runSandboxed({ kind: 'image', bytes: small, maxEdge: 1568 }, { deadline: deadline() })));
    expect(outcomes.filter(outcome => !outcome.ok && outcome.reason === 'busy')).toHaveLength(6);
    expect(outcomes.filter(outcome => outcome.ok)).toHaveLength(MAX_QUEUED);
  }, 120_000);

  it('prepares a large photo without holding up the event loop', async () => {
    const bytes = photo(4000, 3000);
    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    const outcome = await runSandboxed({ kind: 'image', bytes, maxEdge: 1568 }, { deadline: deadline() });
    delay.disable();
    expect(outcome.ok && (outcome.value as { width: number }).width).toBe(1568);
    expect(delay.max / 1e6).toBeLessThan(250);
  }, 60_000);

  it('passes our own refusal text out of the worker, and only that, and keeps the deadline', async () => {
    expect(await runSandboxed({ kind: 'image', bytes: Buffer.from('GIF89a......'), maxEdge: 1568 }, { deadline: deadline() })).toEqual({
      ok: false,
      reason: 'failed',
      message: 'Not a JPEG or PNG image.',
    });
    expect(await runSandboxed({ kind: 'image', bytes: Buffer.from('x'), maxEdge: 1568 }, { deadline: Date.now() - 1 })).toEqual({ ok: false, reason: 'time_limit' });
    expect(DEFAULT_SANDBOX_HEADROOM_BYTES).toBe(640 * MB);
  });
});

/**
 * The worker of src/dalux/sandbox.ts as one self-contained ES module, when the package is built: tsup.config.ts
 * replaces this file with the bundled source of src/dalux/media-worker.ts (its libraries included), so the worker
 * needs no file of its own at run time, also when a host bundles this package into its own build. Undefined when
 * running from source (tests, tsx): the sandbox then starts src/dalux/media-worker.ts.
 */
export const WORKER_SOURCE: string | undefined = undefined;

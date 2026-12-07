/** Exports running in this process, across all server and gateway instances (DALUX_EXPORT_MAX_CONCURRENT). */
let activeExports = 0;

/**
 * Take one of the process's export slots, or throw when `max` exports are
 * already running. The returned function gives the slot back; calling it
 * more than once has no further effect. A streamed export keeps its slot
 * until its stream has ended, failed or been cancelled.
 */
export function acquireExportSlot(max: number): () => void {
  if (activeExports >= max) {
    throw new Error(
      `${activeExports} export(s) are already running in this server process (limit ${max}, DALUX_EXPORT_MAX_CONCURRENT). Try again when they have finished.`,
    );
  }
  activeExports += 1;
  let held = true;
  return () => {
    if (held) {
      held = false;
      activeExports -= 1;
    }
  };
}

/** Exports running now (tests). */
export function runningExports(): number {
  return activeExports;
}

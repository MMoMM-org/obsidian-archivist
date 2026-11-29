// historyProgress — the calm progress line of the File versions view
// (spec 003, PRD F3.4).
//
// Why it exists: HistoryLoader reports progress after every slice, which can
// be dozens of times a second. The line is a `role=status` live region, and a
// region that changes that often floods screen readers and repaints for
// nothing. Shaped like the BackupProgress notify throttle: the first update is
// written at once, then at most one per interval, and a trailing timer writes
// the latest value so the line never lags behind a burst. `stop()` cancels
// that timer, so nothing writes after the load finished or the view closed.

/** Clock and timers; injected so tests choose every timing. */
export interface ProgressClock {
  now(): number;
  schedule(fn: () => void, ms: number): number;
  clear(handle: number): void;
}

export interface HistoryProgress {
  update(checked: number, total: number): void;
  /** Cancel the trailing write; later updates are ignored. */
  stop(): void;
}

export const PROGRESS_INTERVAL_MS = 1_000;

const windowClock: ProgressClock = {
  now: () => Date.now(),
  schedule: (fn, ms) => window.setTimeout(fn, ms),
  clear: (handle) => window.clearTimeout(handle),
};

export function createHistoryProgress(
  write: (checked: number, total: number) => void,
  clock: ProgressClock = windowClock,
): HistoryProgress {
  let lastWriteMs: number | null = null;
  let pending: { checked: number; total: number } | null = null;
  let timer: number | null = null;
  let stopped = false;

  const flush = (): void => {
    timer = null;
    if (stopped || pending === null) return;
    const { checked, total } = pending;
    pending = null;
    lastWriteMs = clock.now();
    write(checked, total);
  };

  return {
    update(checked, total) {
      if (stopped) return;
      pending = { checked, total };
      if (timer !== null) return;
      const wait = lastWriteMs === null ? 0 : lastWriteMs + PROGRESS_INTERVAL_MS - clock.now();
      if (wait <= 0) flush();
      else timer = clock.schedule(flush, wait);
    },
    stop() {
      stopped = true;
      pending = null;
      if (timer !== null) clock.clear(timer);
      timer = null;
    },
  };
}

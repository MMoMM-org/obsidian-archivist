// Human-readable byte sizes and measurement ages, shared by every view that
// shows them (file history, backup browser, diagnostics, settings) so there is
// one formatter per unit (spec 007, ADR-6). Pure: callers pass the elapsed
// time instead of this module reading the clock.

const KIB = 1_024;
const MIB = KIB * 1_024;
const GIB = MIB * 1_024;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Binary-unit size: "512 B", "1.5 KB", "3.2 MB", "4.2 GB". */
export function formatBytes(bytes: number): string {
  if (bytes < KIB) return `${bytes} B`;
  if (bytes < MIB) return `${(bytes / KIB).toFixed(1)} KB`;
  if (bytes < GIB) return `${(bytes / MIB).toFixed(1)} MB`;
  return `${(bytes / GIB).toFixed(1)} GB`;
}

/**
 * Relative age of a measurement, given the milliseconds elapsed since it was
 * taken: "just now", "5 minutes ago", "1 hour ago", "2 days ago". Negative
 * values (clock skew) read as "just now".
 */
export function formatAge(elapsedMs: number): string {
  if (elapsedMs < MINUTE_MS) return 'just now';
  if (elapsedMs < HOUR_MS) return countAgo(Math.floor(elapsedMs / MINUTE_MS), 'minute');
  if (elapsedMs < DAY_MS) return countAgo(Math.floor(elapsedMs / HOUR_MS), 'hour');
  return countAgo(Math.floor(elapsedMs / DAY_MS), 'day');
}

function countAgo(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

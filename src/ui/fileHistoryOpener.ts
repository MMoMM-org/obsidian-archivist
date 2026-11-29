// fileHistoryOpener — the "Show history" command flow (spec 003, PRD F4, ADR-7).
//
// Why it exists: the command used to collect every manifest with no feedback
// and then open the modal, so a cold cache looked like a dead command. This
// moves the flow out of main.ts so its timing is testable: a persistent
// "collecting" notice appears only if collection takes longer than 500 ms,
// the modal opens with the HistoryLoader result (the modal itself stays
// non-progressive, ADR-7), and a failure replaces the notice with the generic
// error toast instead of an empty modal. Plugin unload and a 60 s total
// deadline abort the load; both hide the notice and open nothing.
//
// Logs carry no path and no error message: a ManifestFetch PathError quotes
// the parse error, which can contain vault paths, so failures log errCode only.

import type { Logger } from '../infra/Logger';
import type { SnapshotIndexEntry, SnapshotTier } from '../model/SnapshotIndex';
import type { HistoryLoader } from '../services/HistoryLoader';
import type { VersionEntry } from '../services/RestoreService';
import type { TierLookup } from '../services/retention/evaluator';
import { errCode } from '../util/errCode';
import type { ProgressClock } from './historyProgress';
import type { NoticeHandle, NotifyFn } from './NoticeCenter';
import { S } from './strings';

export const NOTICE_DELAY_MS = 500;
export const TOTAL_DEADLINE_MS = 60_000;

export type GetTier = (snapshotId: string) => SnapshotTier | null;

export interface FileHistoryOpenerDeps {
  historyLoader: Pick<HistoryLoader, 'load'>;
  tiersFor: TierLookup;
  /** Builds and opens FileHistoryModal; main.ts owns the modal's other deps. */
  openModal(path: string, entries: VersionEntry[], getTier: GetTier): void | Promise<void>;
  notify: NotifyFn;
  logger: Logger;
  /** `Plugin.register`: the callback runs on plugin unload. */
  register(fn: () => void): void;
  /** Injected so tests choose every timing; defaults to Date.now / window timers. */
  clock?: ProgressClock;
}

/** Opens the history modal for `path`; resolves once the run ended (opened, failed or aborted). */
export type OpenFileHistory = (path: string) => Promise<void>;

const windowClock: ProgressClock = {
  now: () => Date.now(),
  schedule: (fn, ms) => window.setTimeout(fn, ms),
  clear: (handle) => window.clearTimeout(handle),
};

export function createFileHistoryOpener(deps: FileHistoryOpenerDeps): OpenFileHistory {
  const clock = deps.clock ?? windowClock;
  const active = new Set<AbortController>();
  let unloaded = false;
  deps.register(() => {
    unloaded = true;
    for (const controller of [...active]) controller.abort();
  });
  return async (path) => {
    if (unloaded) return;
    const controller = new AbortController();
    active.add(controller);
    try {
      await runOpen(deps, clock, path, controller);
    } finally {
      active.delete(controller);
    }
  };
}

/** One run: delayed notice, deadline, load, then modal or error toast. */
async function runOpen(
  deps: FileHistoryOpenerDeps,
  clock: ProgressClock,
  path: string,
  controller: AbortController,
): Promise<void> {
  deps.logger.info('show_history_command', {});
  const t0 = clock.now();
  const notice = scheduleNotice(deps.notify, clock);
  const deadline = clock.schedule(() => controller.abort(), TOTAL_DEADLINE_MS);
  const { signal } = controller;
  const end = (): void => {
    clock.clear(deadline);
    notice.hide();
  };
  signal.addEventListener('abort', end, { once: true });
  try {
    const result = await deps.historyLoader.load(path, {}, signal);
    end();
    if (result.aborted || signal.aborted) return;
    await deps.openModal(path, result.versions, tierGetter(deps.tiersFor, result.snapshots));
  } catch (err) {
    end();
    if (signal.aborted) return;
    deps.logger.warn('show_history_command_failed', { code: errCode(err), ms: clock.now() - t0 });
    deps.notify(S.TOAST_ERROR_GENERIC);
  } finally {
    signal.removeEventListener('abort', end);
  }
}

/** Shows the persistent notice after NOTICE_DELAY_MS; `hide()` cancels or hides it (idempotent). */
function scheduleNotice(notify: NotifyFn, clock: ProgressClock): NoticeHandle {
  let shown: NoticeHandle | null = null;
  let done = false;
  const timer = clock.schedule(() => {
    shown = notify(S.HISTORY_COLLECTING, { timeout: 0 });
  }, NOTICE_DELAY_MS);
  return {
    hide: (): void => {
      if (done) return;
      done = true;
      clock.clear(timer);
      shown?.hide();
    },
  };
}

function tierGetter(tiersFor: TierLookup, snapshots: SnapshotIndexEntry[]): GetTier {
  const tiers = tiersFor(snapshots);
  return (id) => tiers.get(id) ?? null;
}

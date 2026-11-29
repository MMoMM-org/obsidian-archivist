// historyProgress — the throttled progress line of the File versions view
// (spec 003 T3.2, PRD F3.4). Driven by an injected clock so every timing is
// chosen by the test.

import { describe, expect, it } from 'vitest';
import {
  createHistoryProgress,
  PROGRESS_INTERVAL_MS,
  type ProgressClock,
} from '../../src/ui/historyProgress';

interface FakeClock extends ProgressClock {
  t: number;
  timers: Map<number, { fn: () => void; at: number }>;
  cleared: number[];
  advance(ms: number): void;
}

function fakeClock(): FakeClock {
  let nextHandle = 1;
  const clock: FakeClock = {
    t: 0,
    timers: new Map(),
    cleared: [],
    now: () => clock.t,
    schedule: (fn, ms) => {
      const handle = nextHandle++;
      clock.timers.set(handle, { fn, at: clock.t + ms });
      return handle;
    },
    clear: (handle) => {
      clock.cleared.push(handle);
      clock.timers.delete(handle);
    },
    advance: (ms) => {
      clock.t += ms;
      for (const [handle, timer] of [...clock.timers]) {
        if (timer.at > clock.t) continue;
        clock.timers.delete(handle);
        timer.fn();
      }
    },
  };
  return clock;
}

function setup(): { clock: FakeClock; writes: Array<[number, number]>; progress: ReturnType<typeof createHistoryProgress> } {
  const clock = fakeClock();
  const writes: Array<[number, number]> = [];
  const progress = createHistoryProgress((checked, total) => writes.push([checked, total]), clock);
  return { clock, writes, progress };
}

describe('createHistoryProgress', () => {
  it('writes the first update immediately', () => {
    const { writes, progress } = setup();

    progress.update(1, 10);

    expect(writes).toEqual([[1, 10]]);
  });

  it('writes at most once per interval and flushes the latest value with a trailing timer', () => {
    const { clock, writes, progress } = setup();

    progress.update(1, 10);
    clock.advance(300);
    progress.update(2, 10);
    clock.advance(300);
    progress.update(3, 10);
    expect(writes).toEqual([[1, 10]]);

    clock.advance(PROGRESS_INTERVAL_MS - 600);

    expect(writes).toEqual([[1, 10], [3, 10]]);
  });

  it('writes an update at once when the interval has already passed', () => {
    const { clock, writes, progress } = setup();

    progress.update(1, 10);
    clock.advance(PROGRESS_INTERVAL_MS);
    progress.update(2, 10);

    expect(writes).toEqual([[1, 10], [2, 10]]);
    expect(clock.timers.size).toBe(0);
  });

  it('collapses a burst of 100 updates within one second into at most 2 writes', () => {
    const { clock, writes, progress } = setup();

    for (let i = 1; i <= 100; i++) {
      progress.update(i, 100);
      clock.advance(9);
    }
    clock.advance(PROGRESS_INTERVAL_MS);

    expect(writes.length).toBeLessThanOrEqual(2);
    expect(writes[writes.length - 1]).toEqual([100, 100]);
  });

  it('stop() clears the trailing timer and nothing is written afterwards', () => {
    const { clock, writes, progress } = setup();
    progress.update(1, 10);
    progress.update(2, 10);
    expect(clock.timers.size).toBe(1);

    progress.stop();
    clock.advance(PROGRESS_INTERVAL_MS * 2);
    progress.update(3, 10);

    expect(clock.cleared).toHaveLength(1);
    expect(writes).toEqual([[1, 10]]);
  });

  it('stop() without a pending timer clears nothing', () => {
    const { clock, progress } = setup();
    progress.update(1, 10);

    progress.stop();

    expect(clock.cleared).toEqual([]);
  });
});

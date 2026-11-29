import { describe, expect, it } from 'vitest';
import { mapWithConcurrency } from '../../src/util/concurrency';

/** A promise plus the function that resolves it, for driving completion order. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Let pending microtasks (worker hand-offs) run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('mapWithConcurrency', () => {
  it('returns results in input order regardless of completion order', async () => {
    const gates = [deferred(), deferred(), deferred()];
    const run = mapWithConcurrency([0, 1, 2], 3, async (i) => {
      await gates[i]!.promise;
      return i * 10;
    });
    gates[2]!.resolve();
    gates[0]!.resolve();
    gates[1]!.resolve();
    expect(await run).toEqual([0, 10, 20]);
  });

  it('never runs more than `limit` tasks at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const gates = Array.from({ length: 10 }, () => deferred());
    const run = mapWithConcurrency(gates, 4, async (gate) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await gate.promise;
      inFlight--;
    });
    await flush();
    expect(inFlight).toBe(4);
    for (const gate of gates) {
      gate.resolve();
      await flush();
    }
    await run;
    expect(peak).toBe(4);
  });

  it('starts the next item as soon as one slot frees up', async () => {
    const started: number[] = [];
    const gates = Array.from({ length: 3 }, () => deferred());
    const run = mapWithConcurrency([0, 1, 2], 2, async (i) => {
      started.push(i);
      await gates[i]!.promise;
    });
    await flush();
    expect(started).toEqual([0, 1]);
    gates[1]!.resolve();
    await flush();
    expect(started).toEqual([0, 1, 2]);
    gates[0]!.resolve();
    gates[2]!.resolve();
    await run;
  });

  it('passes the item index to the callback', async () => {
    const result = await mapWithConcurrency(['a', 'b'], 2, async (item, index) => `${item}${index}`);
    expect(result).toEqual(['a0', 'b1']);
  });

  it('returns an empty array for no items', async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
  });

  it('rejects with the first error', async () => {
    await expect(
      mapWithConcurrency([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error('boom');
        return n;
      }),
    ).rejects.toThrow('boom');
  });

  it('rejects a limit below 1', async () => {
    await expect(mapWithConcurrency([1], 0, async (n) => n)).rejects.toThrow(RangeError);
  });
});

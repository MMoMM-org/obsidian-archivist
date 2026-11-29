// Bounded-concurrency map for async work.
//
// Why it exists: a directory restore downloads and writes many files. One at
// a time is slow, all at once floods Dropbox and the disk. This runs a fixed
// number of workers over the items so at most `limit` are in flight (#136).

/**
 * Run `fn` over `items` with at most `limit` calls in flight. A worker picks
 * the next item as soon as its current one settles. Results come back in
 * input order, whatever order the calls finish in. Rejects with the first
 * error; callers that want to collect per-item failures catch inside `fn`.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`Concurrency limit must be a positive integer, got ${limit}`);
  }
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

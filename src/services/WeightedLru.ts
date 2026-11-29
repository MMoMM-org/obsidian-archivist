// WeightedLru — the eviction policy of ManifestCache's memory tier (spec 003, ADR-6).
//
// Why it exists: a full manifest is thousands of times heavier than a typical
// inc, so a cap on the entry count bounds nothing. Each entry carries a
// caller-given weight (1 + file count for manifests); once the total exceeds
// the budget, the least recently used entries go. The newest entry is always
// kept, even when it alone exceeds the budget, so a huge full manifest still
// gets one memory slot. Pure and synchronous: no I/O, no logging.

interface Slot<V> {
  value: V;
  weight: number;
}

function assertPositive(n: number, what: string): void {
  if (!Number.isFinite(n) || n <= 0) throw new RangeError(`${what} must be a positive finite number`);
}

export class WeightedLru<V> {
  /** Map iteration order is insertion order: the head is the least recently used key. */
  private readonly slots = new Map<string, Slot<V>>();
  private total = 0;

  constructor(private readonly budget: number) {
    assertPositive(budget, 'budget');
  }

  get size(): number {
    return this.slots.size;
  }

  get weight(): number {
    return this.total;
  }

  /** A snapshot of the keys, least recently used first; safe to delete while iterating. */
  keys(): string[] {
    return [...this.slots.keys()];
  }

  /** Returns the value and marks it most recently used. */
  get(key: string): V | undefined {
    const slot = this.slots.get(key);
    if (!slot) return undefined;
    this.slots.delete(key);
    this.slots.set(key, slot);
    return slot.value;
  }

  /** Inserts or replaces `key` as most recently used, then evicts down to the budget. */
  set(key: string, value: V, weight: number): void {
    assertPositive(weight, 'weight');
    this.delete(key);
    this.slots.set(key, { value, weight });
    this.total += weight;
    this.evictOverBudget();
  }

  delete(key: string): boolean {
    const slot = this.slots.get(key);
    if (!slot) return false;
    this.slots.delete(key);
    this.total -= slot.weight;
    return true;
  }

  clear(): void {
    this.slots.clear();
    this.total = 0;
  }

  private evictOverBudget(): void {
    for (const key of this.slots.keys()) {
      if (this.total <= this.budget || this.slots.size <= 1) return;
      this.delete(key);
    }
  }
}

// WeightedLru (spec 003, ADR-6): the memory tier's eviction policy, tested
// without a cache around it. Weight is whatever the caller passes; the
// ManifestCache passes 1 + file count.

import { describe, expect, it } from 'vitest';
import { WeightedLru } from '../../src/services/WeightedLru';

function keys(lru: WeightedLru<string>): string[] {
  return ['a', 'b', 'c', 'd'].filter((k) => lru.get(k) !== undefined);
}

describe('WeightedLru', () => {
  it('keeps entries whose total weight equals the budget', () => {
    const lru = new WeightedLru<string>(10);
    lru.set('a', 'A', 4);
    lru.set('b', 'B', 6);

    expect(lru.size).toBe(2);
    expect(lru.weight).toBe(10);
  });

  it('evicts the least recently used entry once the budget is exceeded', () => {
    const lru = new WeightedLru<string>(10);
    lru.set('a', 'A', 4);
    lru.set('b', 'B', 6);
    lru.set('c', 'C', 1);

    expect(lru.get('a')).toBeUndefined();
    expect(lru.get('b')).toBe('B');
    expect(lru.get('c')).toBe('C');
    expect(lru.weight).toBe(7);
  });

  it('evicts as many entries as needed for a heavy newcomer', () => {
    const lru = new WeightedLru<string>(10);
    lru.set('a', 'A', 3);
    lru.set('b', 'B', 3);
    lru.set('c', 'C', 3);
    lru.set('d', 'D', 8);

    expect(keys(lru)).toEqual(['d']);
    expect(lru.weight).toBe(8);
  });

  it('keeps a single entry heavier than the budget', () => {
    const lru = new WeightedLru<string>(10);
    lru.set('a', 'A', 1);
    lru.set('b', 'B', 25);

    expect(keys(lru)).toEqual(['b']);
    expect(lru.weight).toBe(25);
  });

  it('a get touches the entry and changes the eviction order', () => {
    const lru = new WeightedLru<string>(3);
    lru.set('a', 'A', 1);
    lru.set('b', 'B', 1);
    lru.set('c', 'C', 1);
    lru.get('a');
    lru.set('d', 'D', 1);

    expect(lru.get('b')).toBeUndefined();
    expect(lru.get('a')).toBe('A');
  });

  it('replacing a key swaps its weight instead of adding to it', () => {
    const lru = new WeightedLru<string>(10);
    lru.set('a', 'A', 6);
    lru.set('a', 'A2', 2);

    expect(lru.size).toBe(1);
    expect(lru.weight).toBe(2);
    expect(lru.get('a')).toBe('A2');
  });

  it('delete and clear release the weight', () => {
    const lru = new WeightedLru<string>(10);
    lru.set('a', 'A', 4);
    lru.set('b', 'B', 5);

    expect(lru.delete('a')).toBe(true);
    expect(lru.delete('a')).toBe(false);
    expect(lru.weight).toBe(5);
    lru.clear();
    expect(lru.size).toBe(0);
    expect(lru.weight).toBe(0);
  });

  it('keys() lists least recently used first and allows deleting while iterating', () => {
    const lru = new WeightedLru<string>(10);
    lru.set('a', 'A', 1);
    lru.set('b', 'B', 1);
    lru.set('c', 'C', 1);
    lru.get('a');

    expect(lru.keys()).toEqual(['b', 'c', 'a']);
    for (const key of lru.keys()) lru.delete(key);
    expect(lru.size).toBe(0);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('rejects budget %s', (budget) => {
    expect(() => new WeightedLru<string>(budget)).toThrow(RangeError);
  });

  it.each([0, -2, Number.NaN])('rejects entry weight %s', (weight) => {
    const lru = new WeightedLru<string>(10);
    expect(() => lru.set('a', 'A', weight)).toThrow(RangeError);
  });
});

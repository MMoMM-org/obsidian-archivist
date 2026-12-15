// Shared byte and age formatting (spec 007, ADR-6).

import { describe, expect, it } from 'vitest';
import { formatAge, formatBytes } from '../../src/util/format';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const GIB = 1_024 * 1_024 * 1_024;

describe('formatBytes', () => {
  it('formats bytes under 1 KB as "N B"', () => {
    expect(formatBytes(512)).toBe('512 B');
  });

  it('formats bytes in KB range', () => {
    expect(formatBytes(1_024)).toBe('1.0 KB');
  });

  it('formats bytes in MB range', () => {
    expect(formatBytes(1_048_576)).toBe('1.0 MB');
  });

  it('stays in MB just below 1 GiB', () => {
    expect(formatBytes(GIB - 1)).toBe('1024.0 MB');
  });

  it('switches to GB from 1 GiB', () => {
    expect(formatBytes(GIB)).toBe('1.0 GB');
    expect(formatBytes(4.2 * GIB)).toBe('4.2 GB');
  });
});

describe('formatAge', () => {
  it('says "just now" under one minute', () => {
    expect(formatAge(0)).toBe('just now');
    expect(formatAge(MINUTE - 1)).toBe('just now');
  });

  it('treats a negative elapsed time (clock skew) as "just now"', () => {
    expect(formatAge(-5 * MINUTE)).toBe('just now');
  });

  it('counts minutes with singular and plural', () => {
    expect(formatAge(MINUTE)).toBe('1 minute ago');
    expect(formatAge(5 * MINUTE)).toBe('5 minutes ago');
    expect(formatAge(HOUR - 1)).toBe('59 minutes ago');
  });

  it('counts hours with singular and plural', () => {
    expect(formatAge(HOUR)).toBe('1 hour ago');
    expect(formatAge(3 * HOUR + 30 * MINUTE)).toBe('3 hours ago');
    expect(formatAge(DAY - 1)).toBe('23 hours ago');
  });

  it('counts days with singular and plural', () => {
    expect(formatAge(DAY)).toBe('1 day ago');
    expect(formatAge(2 * DAY + 5 * HOUR)).toBe('2 days ago');
  });
});

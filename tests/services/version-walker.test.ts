// Spec 003 T1.3 — VersionWalker equivalence. The walker, fed one manifest at
// a time (newest → oldest), must reproduce today's rename attribution exactly.
// Truth comes from three sources: the frozen legacy algorithm (oracle), the
// delegating RestoreService.listVersionsForPath, and pinned literal outputs.

import { describe, expect, it, vi } from 'vitest';
import { VersionWalker } from '../../src/services/VersionWalker';
import { RestoreService, type VersionEntry } from '../../src/services/RestoreService';
import type { FileEntry, RenameEntry, SnapshotManifest } from '../../src/model/Manifest';
import type { Logger } from '../../src/infra/Logger';
import { legacyListVersionsForPath } from './_legacy-list-versions';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

function makeService(): RestoreService {
  return new RestoreService({
    loader: { loadManifest: () => Promise.reject(new Error('not used')) },
    logger: makeLogger(),
  });
}

function fe(hash: string, size = 100): FileEntry {
  return { hash, size, mtime: 1000 };
}

function m(
  id: string,
  created_at: string,
  files: Record<string, FileEntry>,
  renames: RenameEntry[] = [],
): SnapshotManifest {
  return {
    schema_version: '1.0',
    id,
    type: 'inc',
    parent_id: null,
    device_id: 'dev',
    created_at,
    vault_name: 'v',
    vault_prefix: 'v',
    files,
    deleted: [],
    renames,
    exclusions_applied: null,
  };
}

function walkAll(currentPath: string, manifests: SnapshotManifest[]): VersionEntry[] {
  const walker = new VersionWalker(currentPath);
  return manifests.flatMap((manifest) => walker.add(manifest));
}

function brief(v: VersionEntry): string {
  return `${v.snapshot_id}:${v.path}:${v.hash}:${v.priorPath ?? '-'}:${v.renamedAt ?? '-'}`;
}

// ---------------------------------------------------------------------------
// Seeded generator
// ---------------------------------------------------------------------------

/** mulberry32 — tiny deterministic PRNG so every run sees the same cases. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const POOL = ['A.md', 'B.md', 'C.md', 'D.md'];
const CHAIN_LENGTHS = [0, 1, 2, 3, 4, 5, 6, 8, 10, 50];

interface Case {
  currentPath: string;
  manifests: SnapshotManifest[];
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

function genRenames(rng: () => number): RenameEntry[] {
  const roll = rng();
  if (roll < 0.35) return [];
  const a = pick(rng, POOL);
  const b = pick(rng, POOL);
  if (roll < 0.45) return [{ from: a, to: b }, { from: b, to: a }]; // swap (self-rename if a === b)
  if (roll < 0.5) return [{ from: a, to: a }]; // self-rename
  const count = 1 + Math.floor(rng() * 3);
  return Array.from({ length: count }, () => ({ from: pick(rng, POOL), to: pick(rng, POOL) }));
}

function genFiles(rng: () => number, idx: number): Record<string, FileEntry> {
  const files: Record<string, FileEntry> = {};
  if (rng() < 0.1) return files; // empty files (renames may still be present)
  for (const path of POOL) {
    if (rng() < 0.5) files[path] = fe(`h${idx}-${path}`, idx);
  }
  return files;
}

/** created_at is non-increasing along the feed; ties are common (all- and partly-equal). */
function genTimestamps(rng: () => number, length: number): string[] {
  const allEqual = rng() < 0.15;
  let t = Date.UTC(2026, 0, 1) + length * 60_000;
  return Array.from({ length }, () => {
    if (!allEqual && rng() < 0.6) t -= 60_000;
    return new Date(t).toISOString();
  });
}

function genCase(rng: () => number, n: number): Case {
  const length = pick(rng, CHAIN_LENGTHS);
  const stamps = genTimestamps(rng, length);
  const manifests = stamps.map((ts, i) => m(`S${n}-${i}`, ts, genFiles(rng, i), genRenames(rng)));
  return { currentPath: pick(rng, POOL), manifests };
}

// ---------------------------------------------------------------------------
// Equivalence
// ---------------------------------------------------------------------------

describe('VersionWalker — equivalence with the frozen algorithm', () => {
  const service = makeService();

  function expectEquivalent({ currentPath, manifests }: Case): void {
    const oracle = legacyListVersionsForPath(currentPath, manifests);
    expect(walkAll(currentPath, manifests)).toEqual(oracle);
    expect(service.listVersionsForPath(currentPath, manifests)).toEqual(oracle);
  }

  it('matches the oracle and listVersionsForPath on 600 seeded cases', () => {
    const rng = makeRng(0x13400003);
    let withRenameAttribution = 0;
    for (let n = 0; n < 600; n++) {
      const c = genCase(rng, n);
      expectEquivalent(c);
      if (legacyListVersionsForPath(c.currentPath, c.manifests).some((v) => v.priorPath)) {
        withRenameAttribution++;
      }
    }
    // Guard against a degenerate generator that never exercises renames.
    expect(withRenameAttribution).toBeGreaterThan(50);
  });

  it.each([
    ['empty chain', 'A.md', [] as SnapshotManifest[]],
    ['chain of one', 'A.md', [m('S0', 't0', { 'A.md': fe('h0') })]],
    [
      'three renames in order',
      'D.md',
      [
        m('S0', 't2', { 'D.md': fe('h0') }),
        m('S1', 't1', { 'D.md': fe('h1') }, [
          { from: 'A.md', to: 'B.md' },
          { from: 'B.md', to: 'C.md' },
          { from: 'C.md', to: 'D.md' },
        ]),
        m('S2', 't0', { 'A.md': fe('h2'), 'B.md': fe('h3'), 'C.md': fe('h4') }),
      ],
    ],
    [
      'three renames reversed',
      'D.md',
      [
        m('S0', 't2', { 'D.md': fe('h0') }),
        m('S1', 't1', { 'D.md': fe('h1') }, [
          { from: 'C.md', to: 'D.md' },
          { from: 'B.md', to: 'C.md' },
          { from: 'A.md', to: 'B.md' },
        ]),
        m('S2', 't0', { 'A.md': fe('h2'), 'B.md': fe('h3'), 'C.md': fe('h4') }),
      ],
    ],
    [
      'swap A↔B',
      'A.md',
      [
        m('S0', 't1', { 'A.md': fe('h0'), 'B.md': fe('h1') }, [
          { from: 'A.md', to: 'B.md' },
          { from: 'B.md', to: 'A.md' },
        ]),
        m('S1', 't0', { 'A.md': fe('h2'), 'B.md': fe('h3') }),
      ],
    ],
    [
      'self-rename',
      'A.md',
      [m('S0', 't1', { 'A.md': fe('h0') }, [{ from: 'A.md', to: 'A.md' }]), m('S1', 't0', { 'A.md': fe('h1') })],
    ],
    [
      'both aliases present (skip)',
      'B.md',
      [
        m('S0', 't2', { 'B.md': fe('h0') }, [{ from: 'A.md', to: 'B.md' }]),
        m('S1', 't1', { 'A.md': fe('h1') }, [{ from: 'A.md', to: 'B.md' }]),
        m('S2', 't0', { 'A.md': fe('h2'), 'B.md': fe('h3') }),
      ],
    ],
    [
      'empty files with renames, all-equal created_at',
      'B.md',
      [
        m('S0', 't', {}, [{ from: 'A.md', to: 'B.md' }]),
        m('S1', 't', {}, [{ from: 'C.md', to: 'A.md' }]),
        m('S2', 't', { 'C.md': fe('h0') }),
      ],
    ],
  ])('%s', (_label, currentPath, manifests) => {
    expectEquivalent({ currentPath, manifests });
  });

  it('handles a ~50-manifest chain with repeated path reuse', () => {
    const manifests = Array.from({ length: 50 }, (_, i) => {
      const ts = `2026-01-01T00:${String(59 - i).padStart(2, '0')}:00.000Z`;
      const renames = i % 7 === 3 ? [{ from: 'A.md', to: 'B.md' }] : i % 7 === 5 ? [{ from: 'A.md', to: 'C.md' }] : [];
      return m(`S${i}`, ts, { 'A.md': fe(`a${i}`), 'B.md': fe(`b${i}`) }, renames);
    });
    for (const path of POOL) expectEquivalent({ currentPath: path, manifests });
  });
});

// ---------------------------------------------------------------------------
// Pinned outputs — independent of the oracle
// ---------------------------------------------------------------------------

describe('VersionWalker — pinned outputs', () => {
  it('traced SDD example: B.md renamed from A.md in m1', () => {
    const manifests = [
      m('m0', '2026-01-03T00:00:00.000Z', { 'B.md': fe('b0') }),
      m('m1', '2026-01-02T00:00:00.000Z', { 'B.md': fe('b1') }, [{ from: 'A.md', to: 'B.md' }]),
      m('m2', '2026-01-01T00:00:00.000Z', { 'A.md': fe('a2'), 'B.md': fe('old') }),
    ];
    expect(walkAll('B.md', manifests).map(brief)).toEqual([
      'm0:B.md:b0:-:-',
      'm1:B.md:b1:-:-',
      'm2:A.md:a2:A.md:2026-01-02T00:00:00.000Z',
    ]);
  });

  it('ROB-004 path reuse: B.md history excludes the later, unrelated A.md', () => {
    const manifests = [
      m('S3', '2026-01-03T00:00:00.000Z', { 'A.md': fe('h3') }),
      m('S2', '2026-01-02T00:00:00.000Z', { 'B.md': fe('h2') }, [{ from: 'A.md', to: 'B.md' }]),
      m('S1', '2026-01-01T00:00:00.000Z', { 'A.md': fe('h1') }),
    ];
    expect(walkAll('B.md', manifests).map(brief)).toEqual([
      'S2:B.md:h2:-:-',
      'S1:A.md:h1:A.md:2026-01-02T00:00:00.000Z',
    ]);
    expect(walkAll('A.md', manifests).map(brief)).toEqual(['S3:A.md:h3:-:-']);
  });

  it('path reuse behind a rename: the inherited alias A.md is cut at its own rename-out', () => {
    const manifests = [
      m('M0', '2026-01-05T00:00:00.000Z', { 'B.md': fe('h6') }),
      m('M1', '2026-01-04T00:00:00.000Z', { 'B.md': fe('h5') }, [{ from: 'A.md', to: 'B.md' }]),
      m('M2', '2026-01-03T00:00:00.000Z', { 'A.md': fe('h4'), 'B.md': fe('hx') }),
      m('M3', '2026-01-02T00:00:00.000Z', { 'C.md': fe('h3') }, [{ from: 'A.md', to: 'C.md' }]),
      m('M4', '2026-01-01T00:00:00.000Z', { 'A.md': fe('h2') }),
    ];
    expect(walkAll('B.md', manifests).map(brief)).toEqual([
      'M0:B.md:h6:-:-',
      'M1:B.md:h5:-:-',
      'M2:A.md:h4:A.md:2026-01-04T00:00:00.000Z',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Incremental contract
// ---------------------------------------------------------------------------

describe('VersionWalker — incremental feed', () => {
  it('keeps alias-map insertion order within one manifest (no secondary sort)', () => {
    // Both aliases are live in the renaming manifest itself; Z.md was inserted
    // first, so it comes first even though 'A.md' sorts before it.
    const walker = new VersionWalker('Z.md');
    const out = walker.add(m('S0', 't1', { 'A.md': fe('a0'), 'Z.md': fe('z0') }, [{ from: 'A.md', to: 'Z.md' }]));
    expect(out.map((v) => v.path)).toEqual(['Z.md', 'A.md']);
  });

  it('returns only the versions contributed by the manifest just fed', () => {
    const walker = new VersionWalker('A.md');
    expect(walker.add(m('S0', 't2', { 'A.md': fe('h0') })).map(brief)).toEqual(['S0:A.md:h0:-:-']);
    expect(walker.add(m('S1', 't1', { 'B.md': fe('h1') }))).toEqual([]);
    expect(walker.add(m('S2', 't0', { 'A.md': fe('h2') })).map(brief)).toEqual(['S2:A.md:h2:-:-']);
  });
});

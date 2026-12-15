// Settings live-value fakes (spec 007) — shared by every settings test that
// builds a SettingsContext by hand. A static `live` surface answers fetch()
// and current() with one fixed snapshot and performs no I/O, so tests that do
// not care about storage usage get a context whose async-field fetch sees no
// change.

import type { LiveValues, RetentionProfile, SettingsContext } from '../../src/ui/settings/context';

export const UNMEASURED: LiveValues = { usage: { state: 'unmeasured' }, profile: null };

/** A measured reading of `bytes` (measured_at defaults to 0) with an optional profile. */
export function measuredLive(bytes: number, profile: RetentionProfile | null = null, measuredAt = 0): LiveValues {
  return { usage: { state: 'measured', bytes, measured_at: measuredAt }, profile };
}

/** `liveValues` plus a `live` surface whose fetch() and current() both return `values`. */
export function staticLive(values: LiveValues = UNMEASURED): Pick<SettingsContext, 'liveValues' | 'live'> {
  return {
    liveValues: values,
    live: { fetch: () => Promise.resolve(values), current: () => values },
  };
}

// SettingsContext — snapshot of dependencies each section renderer needs.
//
// Kept deliberately thin: only the behavioural surfaces a section touches
// (read settings, persist changes, call through to OAuth / device services,
// read the session's live storage values). Tests assemble a minimal context
// with fakes.

import type { PluginSettings } from '../../model/Settings';

export interface DeviceSurface {
  isDesignated(): Promise<boolean>;
  takeOwnership(label?: string): Promise<void>;
  releaseOwnership(): Promise<void>;
}

export interface DropboxSurface {
  /** Null when disconnected. */
  getAccountEmail(): Promise<string | null>;
  disconnect(): Promise<void>;
}

/** The settings tab's view of SettingsLiveValues (spec 007). */
export interface LiveValuesSurface {
  /** Header-render fetch while the tab is shown; may measure. Never rejects in production. */
  fetch(): Promise<LiveValues>;
  /** Forced refresh while the tab is hidden; no I/O, no measurement. */
  current(): LiveValues;
}

export interface OAuthSurface {
  isConnected(): Promise<boolean>;
  beginAuth(): Promise<void>;
}

export interface ManifestCacheSurface {
  clear(): Promise<void>;
}

/**
 * Storage used by this vault's backup folder (spec 007 ADR-4). Never 0 for
 * "unknown": without a successful measurement the state is `unmeasured`.
 * Staleness is internal to SettingsLiveValues and not shown.
 */
export type UsageReading =
  | { state: 'disconnected' }
  | { state: 'unmeasured' }
  | { state: 'measured'; bytes: number; measured_at: number };

/** Session snapshot the settings rows render from (spec 007). */
export interface LiveValues {
  usage: UsageReading;
  /** `null` without a readable local index or ≥ 1 day of backup history. */
  profile: RetentionProfile | null;
}

/** Measured backup history the retention estimate runs on (spec 007; built by historyProfile). */
export interface RetentionProfile {
  /** Vault content size in bytes, summed over unique hashes in the local index. */
  vault_bytes: number;
  /** Snapshots created per day in the history window (measured backups, not edits). */
  snapshots_per_day: number;
  /** New content uploaded per day in the history window. */
  churn_bytes_per_day: number;
  /** Mean size of FULL manifests on Dropbox (fallback: file_count × 160 B). */
  full_manifest_bytes: number;
  /** Mean size of INC manifests on Dropbox (fallback: 4 KiB). */
  inc_manifest_bytes: number;
  /** Bytes of files outside snapshots/ and content/ (index, HEAD, meta). */
  fixed_bytes: number;
  /** Length of the history window actually used, 1..7 days. */
  history_days: number;
}

export interface RetentionEstimate {
  snapshots: number;
  gb: number;
}

export interface SettingsContext {
  getSettings: () => PluginSettings;
  updateSettings: (patch: Partial<PluginSettings>) => Promise<void>;
  /**
   * Pre-fetched designation state, refreshed by ArchivistSettingTab.refresh()
   * before rendering. Section renderers are sync; async device lookups would
   * race with the render pass.
   */
  deviceDesignated: boolean;
  /** Pre-fetched account email. Null when disconnected. */
  dropboxAccountEmail: string | null;
  /** Pre-fetched storage usage and retention profile; renderers read only this. */
  liveValues: LiveValues;
  live: LiveValuesSurface;
  device: DeviceSurface;
  dropbox: DropboxSurface;
  oauth: OAuthSurface;
  estimateRetention: (profile: RetentionProfile, settings: PluginSettings) => RetentionEstimate;
  /** Injectable clock for measurement ages — returns epoch ms. Defaults to Date.now() when omitted. */
  now?: () => number;
  /** Clears the local manifest copies and shows the outcome notice (spec 003, PRD F6). */
  manifestCache: ManifestCacheSurface;
  /** Opens a confirmation dialog; resolves with the user's choice. */
  confirm: (opts: { title: string; body: string; okLabel: string; cancelLabel: string }) => Promise<boolean>;
}

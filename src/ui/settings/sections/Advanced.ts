// Advanced section (T7.9 — PRD S1 + Advanced settings).
//
// Fields:
//   - Exclusion globs (textarea, per-line validation via validateGlob)
//   - Reconcile-scan toggle (ON default)
//   - Dry-run toggle (OFF default)
//   - Vault-prefix text (regex /^[a-z0-9][a-z0-9_-]{1,63}$/; change opens
//     confirm modal — migration warning)
//   - Diagnostic-logging toggle (OFF default — path redaction gate)
//   - Upload-parallelism slider (1–8, default 2)
//   - Chunk-size slider (4–64 MB, default 8)
//   - Clear local manifest cache (destructive action + confirm; spec 003 F6)

import type { SectionHost } from '../SectionHost';
import type { SettingsContext } from '../context';
import { S } from '../../strings';
import type { AdvancedSettings } from '../../../model/Settings';
import { validateGlob } from '../../../util/glob';

const VAULT_PREFIX_REGEX = /^[a-z0-9][a-z0-9_-]{1,63}$/;

export function renderAdvanced(host: SectionHost, ctx: SettingsContext): void {
  host.heading(S.SETTINGS_SECTION_ADVANCED);

  // Render-time snapshot: initial `value`s only. onChange handlers read
  // ctx.getSettings() fresh — updateSettings replaces the whole group, so
  // merging into this snapshot would revert earlier edits (#110).
  const settings = ctx.getSettings();
  const a = settings.advanced;

  // ---- Exclusion globs (textarea) -----------------------------------------
  host.field({
    kind: 'textarea',
    key: 'advanced.exclusion_globs',
    label: S.SETTINGS_EXCLUSION_GLOBS,
    description: S.SETTINGS_EXCLUSION_GLOBS_HELP,
    aliases: S.ALIASES_EXCLUSION_GLOBS,
    value: a.exclusion_globs.join('\n'),
    onChange: (raw) => {
      const lines = raw
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      return ctx.updateSettings({
        advanced: merge(ctx.getSettings().advanced, { exclusion_globs: lines }),
      });
    },
    validate: (raw) => {
      // Validate each non-empty line; first error wins.
      const lines = raw.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
      for (const line of lines) {
        const err = validateGlob(line);
        if (err) return `"${line}": ${err}`;
      }
      return null;
    },
  });

  // ---- Reconcile scan toggle ----------------------------------------------
  host.field({
    kind: 'toggle',
    key: 'advanced.reconcile_scan_enabled',
    label: S.SETTINGS_RECONCILE_SCAN,
    value: a.reconcile_scan_enabled,
    onChange: (v) => {
      return ctx.updateSettings({ advanced: merge(ctx.getSettings().advanced, { reconcile_scan_enabled: v }) });
    },
  });

  // ---- Dry-run toggle -----------------------------------------------------
  host.field({
    kind: 'toggle',
    key: 'advanced.dry_run_mode',
    label: S.SETTINGS_DRY_RUN,
    aliases: S.ALIASES_DRY_RUN,
    value: a.dry_run_mode,
    onChange: (v) => {
      return ctx.updateSettings({ advanced: merge(ctx.getSettings().advanced, { dry_run_mode: v }) });
    },
  });

  // ---- Diagnostic logging toggle ------------------------------------------
  host.field({
    kind: 'toggle',
    key: 'advanced.diagnostic_logging',
    label: S.SETTINGS_DIAGNOSTIC_LOGGING,
    description: 'Off by default. Only enable when capturing logs for a bug report — paths become visible.',
    aliases: S.ALIASES_DIAGNOSTIC_LOGGING,
    value: a.diagnostic_logging,
    onChange: (v) => {
      return ctx.updateSettings({ advanced: merge(ctx.getSettings().advanced, { diagnostic_logging: v }) });
    },
  });

  // ---- Vault prefix --------------------------------------------------------
  // Reads the current advanced settings via ctx.getSettings() at change-time
  // rather than the closure-captured `a` from render-time. With per-keystroke
  // onChange firing on the same input, a stale closure caused two real bugs:
  //   1. `merge(ctx.getSettings().advanced, { vault_prefix: v })` carried RENDER-TIME values for every
  //      other advanced field, so any concurrent save from a different
  //      section could be overwritten.
  //   2. The `if (v === a.vault_prefix) return` early-return compared against
  //      a frozen value, so duplicate-save suppression silently broke after
  //      the first save landed.
  // The previous implementation also wrapped the save in an async IIFE that
  // awaited ctx.confirm — at the time a stub (`async () => true`) in main.ts
  // wiring, so the ceremony added latency without prompting the user. Since
  // #109 ctx.confirm opens a real dialog; a vault-prefix confirmation would
  // belong to a separate explicit Save action, never to per-keystroke
  // onChange.
  host.field({
    kind: 'text',
    key: 'advanced.vault_prefix',
    label: S.SETTINGS_VAULT_PREFIX,
    description: S.SETTINGS_VAULT_PREFIX_HELP,
    value: a.vault_prefix,
    onChange: (v) => {
      if (!VAULT_PREFIX_REGEX.test(v)) return;
      const currentAdvanced = ctx.getSettings().advanced;
      if (v === currentAdvanced.vault_prefix) return;
      return ctx.updateSettings({
        advanced: merge(currentAdvanced, { vault_prefix: v }),
      });
    },
    validate: (v) =>
      VAULT_PREFIX_REGEX.test(v)
        ? null
        : 'Lowercase letters, numbers, hyphens, underscores; 2–64 characters; must start with a letter or digit.',
  });

  // ---- Upload parallelism slider -----------------------------------------
  host.field({
    kind: 'slider',
    key: 'advanced.upload_parallelism',
    label: S.SETTINGS_UPLOAD_PARALLELISM,
    description: S.SETTINGS_UPLOAD_PARALLELISM_HELP,
    value: a.upload_parallelism,
    min: 1,
    max: 8,
    step: 1,
    onChange: (v) => {
      return ctx.updateSettings({ advanced: merge(ctx.getSettings().advanced, { upload_parallelism: v }) });
    },
  });

  // ---- Chunk size slider --------------------------------------------------
  host.field({
    kind: 'slider',
    key: 'advanced.chunk_size_mb',
    label: S.SETTINGS_CHUNK_SIZE,
    description: S.SETTINGS_CHUNK_SIZE_HELP,
    value: a.chunk_size_mb,
    min: 4,
    max: 64,
    step: 1,
    onChange: (v) => {
      return ctx.updateSettings({ advanced: merge(ctx.getSettings().advanced, { chunk_size_mb: v }) });
    },
  });

  renderClearManifestCache(host, ctx);
}

// Shown in every connection state (PRD F6.1): the local copies outlive a
// disconnect if its clear partly failed. Confirm pattern as Dropbox Disconnect.
function renderClearManifestCache(host: SectionHost, ctx: SettingsContext): void {
  host.field({
    kind: 'actionRow',
    label: S.MANIFEST_CACHE_CLEAR_LABEL,
    description: S.MANIFEST_CACHE_CLEAR_DESC,
    aliases: S.ALIASES_MANIFEST_CACHE,
    actions: [
      {
        label: S.MANIFEST_CACHE_CLEAR_BUTTON,
        destructive: true,
        onClick: () => {
          void (async (): Promise<void> => {
            const ok = await ctx.confirm({
              title: S.MANIFEST_CACHE_CLEAR_CONFIRM_TITLE,
              body: S.MANIFEST_CACHE_CLEAR_CONFIRM_BODY,
              okLabel: S.MANIFEST_CACHE_CLEAR_CONFIRM_OK,
              cancelLabel: S.MANIFEST_CACHE_CLEAR_CONFIRM_CANCEL,
            });
            if (!ok) return;
            await ctx.manifestCache.clear();
          })();
        },
      },
    ],
  });
}

function merge(current: AdvancedSettings, patch: Partial<AdvancedSettings>): AdvancedSettings {
  return { ...current, ...patch };
}

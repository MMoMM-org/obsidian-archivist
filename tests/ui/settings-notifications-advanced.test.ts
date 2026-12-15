// T7.9 — Notifications + Advanced sections.

import { describe, expect, it } from 'vitest';
import { renderNotifications } from '../../src/ui/settings/sections/Notifications';
import { renderAdvanced } from '../../src/ui/settings/sections/Advanced';
import { RecordingSectionHost } from '../fixtures/recording-section-host';
import type { SettingsContext } from '../../src/ui/settings/context';
import { DEFAULT_SETTINGS, type PluginSettings } from '../../src/model/Settings';
import { S } from '../../src/ui/strings';

interface StubOpts {
  settings?: PluginSettings;
  confirmResult?: boolean;
  email?: string | null;
}

type ConfirmOpts = Parameters<SettingsContext['confirm']>[0];

function makeCtx(opts: StubOpts = {}): {
  ctx: SettingsContext;
  updates: Array<Partial<PluginSettings>>;
  confirmCalls: number;
  confirmOpts: ConfirmOpts[];
  clearCalls: number;
  settingsRef: { settings: PluginSettings };
} {
  const settingsRef: { settings: PluginSettings } = {
    settings: opts.settings ?? DEFAULT_SETTINGS,
  };
  const updates: Array<Partial<PluginSettings>> = [];
  let confirmCalls = 0;
  let clearCalls = 0;
  const confirmOpts: ConfirmOpts[] = [];

  const ctx: SettingsContext = {
    getSettings: () => settingsRef.settings,
    updateSettings: async (patch) => {
      updates.push(patch);
    },
    deviceDesignated: true,
    dropboxAccountEmail: opts.email ?? null,
    dropboxUsedBytes: 0,
    device: {
      isDesignated: async () => true,
      takeOwnership: async () => {},
      releaseOwnership: async () => {},
    },
    dropbox: {
      getAccountEmail: async () => null,
      disconnect: async () => {},
      getUsedBytes: async () => 0,
    },
    oauth: {
      isConnected: async () => false,
      beginAuth: async () => {},
    },
    getRetentionProfile: () => ({ vault_bytes: 0, snapshots_per_day: 0, churn_bytes_per_day: 0, full_manifest_bytes: 0, inc_manifest_bytes: 0, fixed_bytes: 0, history_days: 0 }),
    estimateRetention: () => ({ snapshots: 0, gb: 0 }),
    confirm: async (o) => {
      confirmCalls += 1;
      confirmOpts.push(o);
      return opts.confirmResult ?? true;
    },
    manifestCache: {
      clear: async () => {
        clearCalls += 1;
      },
    },
  };

  return {
    ctx,
    updates,
    settingsRef,
    confirmOpts,
    get confirmCalls() {
      return confirmCalls;
    },
    get clearCalls() {
      return clearCalls;
    },
  } as {
    ctx: SettingsContext;
    updates: Array<Partial<PluginSettings>>;
    confirmCalls: number;
    confirmOpts: ConfirmOpts[];
    clearCalls: number;
    settingsRef: { settings: PluginSettings };
  };
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

describe('renderNotifications', () => {
  it('registers heading + 4 toggles in the documented order', () => {
    const host = new RecordingSectionHost();
    renderNotifications(host, makeCtx().ctx);

    expect(host.headings()).toEqual([S.SETTINGS_SECTION_NOTIFICATIONS]);
    const labels = host.fields().map((f) => 'label' in f ? f.label : '');
    expect(labels).toEqual([
      S.SETTINGS_PREFLIGHT_NOTICE,
      S.SETTINGS_TOAST_AFTER_INC,
      S.SETTINGS_TOAST_AFTER_FULL,
      S.SETTINGS_TOAST_ON_ERROR,
    ]);
  });

  it('reflects default toggle values from DEFAULT_SETTINGS', () => {
    const host = new RecordingSectionHost();
    renderNotifications(host, makeCtx().ctx);
    expect(host.findField('toggle', S.SETTINGS_PREFLIGHT_NOTICE)?.value).toBe(true);
    expect(host.findField('toggle', S.SETTINGS_TOAST_AFTER_INC)?.value).toBe(false);
    expect(host.findField('toggle', S.SETTINGS_TOAST_AFTER_FULL)?.value).toBe(true);
    expect(host.findField('toggle', S.SETTINGS_TOAST_ON_ERROR)?.value).toBe(true);
  });

  it('persists notifications.toast_after_inc on toggle change', () => {
    const host = new RecordingSectionHost();
    const harness = makeCtx();
    renderNotifications(host, harness.ctx);
    host.findField('toggle', S.SETTINGS_TOAST_AFTER_INC)!.onChange(true);
    expect(harness.updates[0].notifications?.toast_after_inc).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Advanced — field presence
// ---------------------------------------------------------------------------

describe('renderAdvanced — fields present', () => {
  it('registers heading + all documented fields', () => {
    const host = new RecordingSectionHost();
    renderAdvanced(host, makeCtx().ctx);

    expect(host.headings()).toEqual([S.SETTINGS_SECTION_ADVANCED]);
    const labels = host.fields().map((f) => 'label' in f ? f.label : '');
    expect(labels).toEqual([
      S.SETTINGS_EXCLUSION_GLOBS,
      S.SETTINGS_RECONCILE_SCAN,
      S.SETTINGS_DIAGNOSTIC_LOGGING,
      S.SETTINGS_VAULT_PREFIX,
      S.SETTINGS_UPLOAD_PARALLELISM,
      S.SETTINGS_CHUNK_SIZE,
      S.MANIFEST_CACHE_CLEAR_LABEL,
    ]);
  });

  it('upload-parallelism slider bounds 1–8, chunk-size slider bounds 4–64', () => {
    const host = new RecordingSectionHost();
    renderAdvanced(host, makeCtx().ctx);
    const par = host.findField('slider', S.SETTINGS_UPLOAD_PARALLELISM);
    expect(par).toMatchObject({ min: 1, max: 8, step: 1 });
    const chunk = host.findField('slider', S.SETTINGS_CHUNK_SIZE);
    expect(chunk).toMatchObject({ min: 4, max: 64, step: 1 });
  });
});

// ---------------------------------------------------------------------------
// Advanced — exclusion-glob validation
// ---------------------------------------------------------------------------

describe('renderAdvanced — exclusion globs', () => {
  it('onChange splits by line, trims, drops empties, persists array', () => {
    const host = new RecordingSectionHost();
    const harness = makeCtx();
    renderAdvanced(host, harness.ctx);
    const field = host.findField('textarea', S.SETTINGS_EXCLUSION_GLOBS);
    field!.onChange('.trash/**\n\n  *.tmp  \n');
    expect(harness.updates[0].advanced?.exclusion_globs).toEqual(['.trash/**', '*.tmp']);
  });

  it('validate accepts valid lines', () => {
    const host = new RecordingSectionHost();
    renderAdvanced(host, makeCtx().ctx);
    const field = host.findField('textarea', S.SETTINGS_EXCLUSION_GLOBS);
    expect(field?.validate?.('.trash/**\n*.tmp')).toBeNull();
  });

  it('validate rejects patterns starting with a leading slash', () => {
    const host = new RecordingSectionHost();
    renderAdvanced(host, makeCtx().ctx);
    const field = host.findField('textarea', S.SETTINGS_EXCLUSION_GLOBS);
    const result = field?.validate?.('/abs/path/**');
    expect(result).not.toBeNull();
    expect(result).toContain('relative');
  });
});

// ---------------------------------------------------------------------------
// Advanced — vault-prefix confirm flow
// ---------------------------------------------------------------------------

describe('renderAdvanced — vault prefix', () => {
  it('validate accepts patterns matching /^[a-z0-9][a-z0-9_-]{1,63}$/', () => {
    const host = new RecordingSectionHost();
    renderAdvanced(host, makeCtx().ctx);
    const field = host.findField('text', S.SETTINGS_VAULT_PREFIX);
    expect(field?.validate?.('my-vault')).toBeNull();
    expect(field?.validate?.('1_vault_2026')).toBeNull();
  });

  it('validate rejects uppercase / leading-hyphen / single-char', () => {
    const host = new RecordingSectionHost();
    renderAdvanced(host, makeCtx().ctx);
    const field = host.findField('text', S.SETTINGS_VAULT_PREFIX);
    expect(field?.validate?.('MyVault')).not.toBeNull();
    expect(field?.validate?.('-vault')).not.toBeNull();
    expect(field?.validate?.('a')).not.toBeNull();
  });

  it('onChange to a NEW valid prefix persists immediately (no confirm)', async () => {
    // The previous implementation wrapped the save in an async confirm chain;
    // ctx.confirm in production is a stub (async () => true) so the modal
    // never actually appeared, the latency just added a stale-closure race
    // that caused the field to revert to '' after typing. Save now runs
    // synchronously (no confirm step in this section).
    const host = new RecordingSectionHost();
    const settings = {
      ...DEFAULT_SETTINGS,
      advanced: { ...DEFAULT_SETTINGS.advanced, vault_prefix: 'old-prefix' },
    };
    const harness = makeCtx({ settings });
    renderAdvanced(host, harness.ctx);

    host.findField('text', S.SETTINGS_VAULT_PREFIX)!.onChange('new-prefix');
    await new Promise((r) => setTimeout(r, 0));

    expect(harness.confirmCalls).toBe(0);
    expect(harness.updates[0].advanced?.vault_prefix).toBe('new-prefix');
  });

  it('onChange uses the CURRENT advanced state (fresh ctx.getSettings), not the render-time closure', async () => {
    // Regression: previously the patch carried render-time values for every
    // OTHER advanced field, so a concurrent save from a different section
    // could be silently overwritten. The new implementation reads
    // ctx.getSettings() at change-time so concurrent edits compose correctly.
    const host = new RecordingSectionHost();
    const initial = {
      ...DEFAULT_SETTINGS,
      advanced: {
        ...DEFAULT_SETTINGS.advanced,
        vault_prefix: '',
        diagnostic_logging: false,
      },
    };
    const harness = makeCtx({ settings: initial });
    renderAdvanced(host, harness.ctx);

    // Simulate another section flipping diagnostic_logging on AFTER renderAdvanced
    // captured its closure but BEFORE the user types into the prefix field.
    harness.settingsRef.settings = {
      ...initial,
      advanced: { ...initial.advanced, diagnostic_logging: true },
    };

    host.findField('text', S.SETTINGS_VAULT_PREFIX)!.onChange('new-prefix');
    await new Promise((r) => setTimeout(r, 0));

    // The save merged the FRESH advanced state (with diagnostic_logging=true)
    // and overlaid only vault_prefix.
    expect(harness.updates[0].advanced).toEqual(
      expect.objectContaining({
        vault_prefix: 'new-prefix',
        diagnostic_logging: true,
      }),
    );
  });

  it('onChange to the SAME value is a no-op (no update)', async () => {
    const host = new RecordingSectionHost();
    const settings = {
      ...DEFAULT_SETTINGS,
      advanced: { ...DEFAULT_SETTINGS.advanced, vault_prefix: 'same' },
    };
    const harness = makeCtx({ settings });
    renderAdvanced(host, harness.ctx);
    host.findField('text', S.SETTINGS_VAULT_PREFIX)!.onChange('same');
    await new Promise((r) => setTimeout(r, 0));
    expect(harness.confirmCalls).toBe(0);
    expect(harness.updates).toHaveLength(0);
  });

  it('onChange to an INVALID value is a no-op (no confirm, no update)', async () => {
    const host = new RecordingSectionHost();
    const harness = makeCtx();
    renderAdvanced(host, harness.ctx);
    host.findField('text', S.SETTINGS_VAULT_PREFIX)!.onChange('UPPERCASE-bad');
    await new Promise((r) => setTimeout(r, 0));
    expect(harness.confirmCalls).toBe(0);
    expect(harness.updates).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Control keys (spec 002 T2.1) — dotted PluginSettings paths
// ---------------------------------------------------------------------------

describe('renderNotifications — control keys', () => {
  it('every toggle carries its dotted settings key, in order, unique', () => {
    const host = new RecordingSectionHost();
    renderNotifications(host, makeCtx().ctx);
    const keys = host.fieldEntries().map((e) => e.key);
    expect(keys).toEqual([
      'notifications.preflight_notice_enabled',
      'notifications.toast_after_inc',
      'notifications.toast_after_full',
      'notifications.toast_on_error',
    ]);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('renderAdvanced — control keys', () => {
  it('every input carries its dotted settings key, in order, unique', () => {
    const host = new RecordingSectionHost();
    renderAdvanced(host, makeCtx().ctx);
    const keys = host
      .fieldEntries()
      .filter((e) => e.spec.kind !== 'actionRow')
      .map((e) => e.key);
    expect(keys).toEqual([
      'advanced.exclusion_globs',
      'advanced.reconcile_scan_enabled',
      'advanced.diagnostic_logging',
      'advanced.vault_prefix',
      'advanced.upload_parallelism',
      'advanced.chunk_size_mb',
    ]);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

// ---------------------------------------------------------------------------
// Advanced — clear local manifest cache (spec 003, PRD F6)
// ---------------------------------------------------------------------------

describe('renderAdvanced — clear local manifest cache', () => {
  function clearAction(harness: ReturnType<typeof makeCtx>) {
    const host = new RecordingSectionHost();
    renderAdvanced(host, harness.ctx);
    const row = host.findField('actionRow', S.MANIFEST_CACHE_CLEAR_LABEL);
    return { row, action: row?.actions[0] };
  }

  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it.each([
    ['disconnected', null],
    ['connected', 'user@example.org'],
  ])('renders a destructive clear action with a description when %s (F6.1)', (_state, email) => {
    const { row, action } = clearAction(makeCtx({ email }));
    expect(row?.description).toBe(S.MANIFEST_CACHE_CLEAR_DESC);
    expect(row?.actions).toHaveLength(1);
    expect(action?.label).toBe(S.MANIFEST_CACHE_CLEAR_BUTTON);
    expect(action?.destructive).toBe(true);
  });

  it('the description says only a local copy is removed, no backups', () => {
    expect(S.MANIFEST_CACHE_CLEAR_DESC).toContain('removes no backups');
  });

  it('a click asks for confirmation with the clear wording (F6.2)', async () => {
    const harness = makeCtx();
    clearAction(harness).action?.onClick();
    await flush();
    expect(harness.confirmOpts).toEqual([
      {
        title: S.MANIFEST_CACHE_CLEAR_CONFIRM_TITLE,
        body: S.MANIFEST_CACHE_CLEAR_CONFIRM_BODY,
        okLabel: S.MANIFEST_CACHE_CLEAR_CONFIRM_OK,
        cancelLabel: S.MANIFEST_CACHE_CLEAR_CONFIRM_CANCEL,
      },
    ]);
  });

  it('cancel leaves the cache alone (F6.4)', async () => {
    const harness = makeCtx({ confirmResult: false });
    clearAction(harness).action?.onClick();
    await flush();
    expect(harness.confirmCalls).toBe(1);
    expect(harness.clearCalls).toBe(0);
  });

  it('confirm clears the cache (F6.3)', async () => {
    const harness = makeCtx({ confirmResult: true });
    clearAction(harness).action?.onClick();
    await flush();
    expect(harness.clearCalls).toBe(1);
  });

  it('does not touch the settings', async () => {
    const harness = makeCtx({ confirmResult: true });
    clearAction(harness).action?.onClick();
    await flush();
    expect(harness.updates).toEqual([]);
  });
});

// T3.1 — DropboxClient error-matrix, retry orchestration, and contract tests.
//
// Goals:
//   - Exhaustively exercise the error matrix from SDD/Runtime View/Error Handling.
//   - Confirm 401 expired_access_token triggers one-shot refresh + retry.
//   - Confirm 429 honors Retry-After; 507 does not retry.
//   - Confirm manifest endpoints parse-isolate malformed JSON as CorruptionError.
//   - Prove the SDK/Archivist boundary: public methods never surface an SDK type.
//
// Tests inject fake sleep/now via `retry.RetryOptions` to keep the suite fast.

import { describe, expect, it, vi } from 'vitest';

import {
  DropboxClient,
  type DropboxClientOptions,
  type ListFolderEntry,
} from '../../src/infra/DropboxClient';
import { TokenStore, type Tokens } from '../../src/infra/TokenStore';
import type { Logger } from '../../src/infra/Logger';
import {
  AuthError,
  CorruptionError,
  NetworkError,
  PathError,
  QuotaExceededError,
} from '../../src/model/Errors';
import {
  makeFakeSdk,
  sdkError,
  sdkResponse,
  type FakeDropbox,
  type FakeSdkConfig,
} from '../fixtures/dropbox-sdk-mock';

// ---------------------------------------------------------------------------
// Test scaffolding
// ---------------------------------------------------------------------------

function makeLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

// Build a TokenStore-compatible double. We avoid standing up the real plugin
// stack because TokenStore depends on Obsidian runtime; DropboxClient only
// needs `save` / `load` / `isAccessTokenNearExpiry`. Cast via `as unknown as
// TokenStore` so the production code sees the real class in its signature.
interface FakeTokenStoreShape {
  load: (typeof TokenStore.prototype)['load'];
  save: (typeof TokenStore.prototype)['save'];
  clear: (typeof TokenStore.prototype)['clear'];
  isAccessTokenNearExpiry: (typeof TokenStore.prototype)['isAccessTokenNearExpiry'];
  _saved: Tokens[];
}

function makeFakeTokenStore(initial?: Tokens, opts?: { nearExpiry?: boolean }): FakeTokenStoreShape {
  const saved: Tokens[] = [];
  let current: Tokens | null = initial ?? null;
  const near = opts?.nearExpiry ?? false;
  return {
    load: (async () => current) as FakeTokenStoreShape['load'],
    save: (async (t: Tokens) => {
      saved.push(t);
      current = t;
    }) as FakeTokenStoreShape['save'],
    clear: (async () => {
      current = null;
    }) as FakeTokenStoreShape['clear'],
    isAccessTokenNearExpiry: ((_t: Tokens, _s: number, _n?: () => Date) => near) as FakeTokenStoreShape['isAccessTokenNearExpiry'],
    _saved: saved,
  };
}

const SAMPLE_TOKENS: Tokens = {
  access_token: 'sl.u.OLD',
  refresh_token: 'rt_static',
  access_token_expires_at: '2026-04-23T12:00:00.000Z',
  dropbox_account_email: 'user@example.com',
  dropbox_account_id: 'dbid:user',
};

// Retry options that keep tests deterministic and fast. `sleep` records
// every requested delay so assertions can inspect 429 Retry-After handling,
// exponential backoff, etc.
function fastRetry(): DropboxClientOptions['retry'] & { delays: number[] } {
  const delays: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    delays.push(ms);
  };
  const r: DropboxClientOptions['retry'] & { delays: number[] } = {
    maxAttempts: 5,
    baseMs: 1000,
    capMs: 60_000,
    jitter: false,
    sleep,
    delays,
  };
  return r;
}

function buildClient(
  cfg: FakeSdkConfig,
  tokenOpts?: { nearExpiry?: boolean; initial?: Tokens },
): {
  client: DropboxClient;
  sdk: FakeDropbox;
  tokenStore: FakeTokenStoreShape;
  retry: ReturnType<typeof fastRetry>;
} {
  const sdk = makeFakeSdk(cfg);
  const tokenStore = makeFakeTokenStore(tokenOpts?.initial ?? SAMPLE_TOKENS, {
    nearExpiry: tokenOpts?.nearExpiry,
  });
  const retry = fastRetry();
  const client = new DropboxClient(
    sdk as never,
    tokenStore as unknown as TokenStore,
    makeLogger(),
    { retry },
  );
  return { client, sdk, tokenStore, retry };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DropboxClient', () => {
  it('401_expired_access_token_triggers_auto_refresh_then_retry', async () => {
    let calls = 0;
    const { client, sdk, tokenStore } = buildClient({
      filesDeleteV2: () => {
        calls += 1;
        if (calls === 1) {
          throw sdkError(401, { error: { '.tag': 'expired_access_token' } });
        }
        return sdkResponse({ metadata: {} });
      },
      getAccessToken: () => 'sl.u.NEW_FROM_SDK',
    });

    await expect(client.deleteV2('/foo.bin')).resolves.toBeUndefined();

    expect(sdk.auth.refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);
    // Persisted new token via TokenStore.save — defense-in-depth beyond SDK's
    // own auto-refresh.
    expect(tokenStore._saved.length).toBeGreaterThanOrEqual(1);
    expect(tokenStore._saved[tokenStore._saved.length - 1]!.access_token).toBe('sl.u.NEW_FROM_SDK');
    // The account id survives a refresh (#209): the switch check depends on it.
    expect(tokenStore._saved[tokenStore._saved.length - 1]!.dropbox_account_id).toBe('dbid:user');
  });

  it('429_with_retry_after_waits_then_retries', async () => {
    let calls = 0;
    const { client, retry } = buildClient({
      filesDeleteV2: () => {
        calls += 1;
        if (calls === 1) {
          throw sdkError(429, { error: { '.tag': 'too_many_requests' } }, { 'retry-after': '3' });
        }
        return sdkResponse({ metadata: {} });
      },
    });

    await client.deleteV2('/foo.bin');

    expect(calls).toBe(2);
    // retry.ts converts RateLimitError.retryAfterSeconds → ms; honoring
    // Retry-After means we waited ≥ 3000 ms.
    const waited = retry.delays[0] ?? 0;
    expect(waited).toBeGreaterThanOrEqual(3000);
  });

  it('507_insufficient_space_throws_quota_error_no_retry', async () => {
    let calls = 0;
    const { client } = buildClient({
      filesUpload: () => {
        calls += 1;
        throw sdkError(507, { error: { '.tag': 'insufficient_space' } });
      },
    });

    await expect(client.uploadBlob('/foo.bin', new Uint8Array([1, 2, 3]))).rejects.toBeInstanceOf(
      QuotaExceededError,
    );
    expect(calls).toBe(1);
  });

  it('network_error_no_status_retries_exponential_backoff_up_to_5', async () => {
    let calls = 0;
    const { client, retry } = buildClient({
      filesDeleteV2: () => {
        calls += 1;
        throw new TypeError('fetch failed');
      },
    });

    await expect(client.deleteV2('/foo.bin')).rejects.toBeInstanceOf(NetworkError);
    // 5 total attempts → 4 sleeps between them.
    expect(calls).toBe(5);
    expect(retry.delays.length).toBe(4);
  });

  it('409_path_conflict_throws_path_error_no_retry', async () => {
    let calls = 0;
    const { client } = buildClient({
      filesDeleteV2: () => {
        calls += 1;
        throw sdkError(409, { error: { '.tag': 'path_lookup', path_lookup: { '.tag': 'not_found' } } });
      },
    });

    await expect(client.deleteV2('/missing')).rejects.toBeInstanceOf(PathError);
    await expect(client.deleteV2('/missing')).rejects.toMatchObject({
      // nested `.tag: not_found` must classify as PATH_NOT_FOUND so callers
      // like DeviceCoordinator.verifyNoConflict can distinguish "fresh folder"
      // from other path conflicts that must propagate.
      code: 'PATH_NOT_FOUND',
    });
    expect(calls).toBe(2);
  });

  it('400_malformed_request_throws_path_or_config_error', async () => {
    let calls = 0;
    const { client } = buildClient({
      filesDeleteV2: () => {
        calls += 1;
        throw sdkError(400, { error_summary: 'bad_request' });
      },
    });

    // PathError is the approved mapping for now — see design contract table.
    await expect(client.deleteV2('/foo')).rejects.toBeInstanceOf(PathError);
    expect(calls).toBe(1);
  });

  it('500_server_error_retries_up_to_5', async () => {
    let calls = 0;
    const { client, retry } = buildClient({
      filesDeleteV2: () => {
        calls += 1;
        throw sdkError(500, { error_summary: 'internal_server_error' });
      },
    });

    await expect(client.deleteV2('/foo')).rejects.toBeInstanceOf(NetworkError);
    expect(calls).toBe(5);
    expect(retry.delays.length).toBe(4);
  });

  it('manifest_endpoint_malformed_json_throws_corruption_error', async () => {
    // JSON download that returns a string the client tries to JSON.parse.
    // SyntaxError + context.isManifestEndpoint=true → CorruptionError.
    const { client } = buildClient({
      filesDownload: () =>
        sdkResponse({
          fileBinary: new TextEncoder().encode('{"broken":'),
        }),
    });

    await expect(
      client.downloadJson('/Archivist/Manifests/xyz.json', { isManifestEndpoint: true }),
    ).rejects.toBeInstanceOf(CorruptionError);
  });

  it('non_manifest_endpoint_malformed_json_throws_network_error', async () => {
    const { client } = buildClient({
      filesDownload: () =>
        sdkResponse({
          fileBinary: new TextEncoder().encode('{"broken":'),
        }),
    });

    await expect(
      client.downloadJson('/Archivist/scratch.json'),
    ).rejects.toBeInstanceOf(NetworkError);
  });

  it('corruption_code_malformed_json_throws_corruption_error_without_retry', async () => {
    // SyntaxError + context.corruptionCode → CorruptionError with that code,
    // non-retryable. The snapshot index uses this so a truncated body becomes a
    // repair signal instead of an endlessly-retried NetworkError.
    let calls = 0;
    const { client, retry } = buildClient({
      filesDownload: () => {
        calls += 1;
        return sdkResponse({ fileBinary: new TextEncoder().encode('{"broken":') });
      },
    });

    const err = await client
      .downloadJson('/Archivist/snapshot_index.json', {
        corruptionCode: 'SNAPSHOT_INDEX_INVALID',
      })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CorruptionError);
    expect((err as CorruptionError).code).toBe('SNAPSHOT_INDEX_INVALID');
    // Deterministic bad bytes — retrying is pointless, so it must not loop.
    expect(calls).toBe(1);
    expect(retry.delays.length).toBe(0);
  });

  it('upload_retries_on_truncated_write_then_succeeds', async () => {
    // requestUrl intermittently truncates a large body → Dropbox stores fewer
    // bytes than sent. uploadBlob compares the echoed size and re-uploads; the
    // second attempt lands whole.
    let calls = 0;
    const { client, sdk } = buildClient({
      filesUpload: (arg: unknown) => {
        const { contents } = arg as { contents: Uint8Array };
        calls += 1;
        const size = calls === 1 ? contents.length - 5 : contents.length;
        return sdkResponse({ id: 'id', rev: 'r', size, server_modified: 'x' });
      },
    });

    await expect(
      client.uploadJson('/idx.json', { a: 'x'.repeat(50) }),
    ).resolves.toBeUndefined();
    expect(sdk.filesUpload).toHaveBeenCalledTimes(2);
  });

  it('upload_throws_UPLOAD_TRUNCATED_after_persistent_short_writes', async () => {
    const { client } = buildClient({
      filesUpload: (arg: unknown) => {
        const { contents } = arg as { contents: Uint8Array };
        // Always one byte short — never lands whole.
        return sdkResponse({ id: 'id', rev: 'r', size: contents.length - 1, server_modified: 'x' });
      },
    });

    const err = await client.uploadBlob('/big.bin', new Uint8Array(100)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as NetworkError).code).toBe('UPLOAD_TRUNCATED');
  });

  it('too_many_write_operations_throws_rate_limit_error', async () => {
    let calls = 0;
    const { client, retry } = buildClient({
      filesDeleteV2: () => {
        calls += 1;
        if (calls === 1) {
          // 409 with too_many_write_operations is Dropbox's rate-limit idiom
          // for mutation endpoints. Classify as RateLimitError with the
          // retry_after from the body.
          throw sdkError(409, {
            error: { '.tag': 'too_many_write_operations' },
            retry_after: 2,
          });
        }
        return sdkResponse({ metadata: {} });
      },
    });

    await client.deleteV2('/foo');
    // Classified as RateLimitError → retry waits ≥ 2000 ms.
    expect(calls).toBe(2);
    expect(retry.delays[0] ?? 0).toBeGreaterThanOrEqual(2000);
  });

  it('chunked_upload_above_150mb_uses_upload_session_with_8mb_chunks', async () => {
    // We don't need to allocate the real 150 MB threshold to exercise the
    // chunked path — we shrink singleShotMaxBytes + uploadChunkBytes so the
    // math is deterministic and fast, then assert on the cursor progression
    // and total bytes to prove we neither drop nor duplicate a byte.
    const startBodies: Uint8Array[] = [];
    const appendBodies: Uint8Array[] = [];
    const finishBodies: Uint8Array[] = [];
    const appendOffsets: number[] = [];
    let finishOffset = -1;

    const sdk = makeFakeSdk({
      filesUploadSessionStart: (arg) => {
        const a = arg as { contents: Uint8Array };
        startBodies.push(a.contents);
        return sdkResponse({ session_id: 's1' });
      },
      filesUploadSessionAppendV2: (arg) => {
        const a = arg as { contents: Uint8Array; cursor: { offset: number } };
        appendBodies.push(a.contents);
        appendOffsets.push(a.cursor.offset);
        return sdkResponse(undefined);
      },
      filesUploadSessionFinish: (arg) => {
        const a = arg as { contents: Uint8Array; cursor: { offset: number } };
        finishBodies.push(a.contents);
        finishOffset = a.cursor.offset;
        return sdkResponse({ id: 'id:1', rev: 'r1', size: 0, server_modified: '2026-04-23T00:00:00Z' });
      },
    });
    const tokenStore = makeFakeTokenStore(SAMPLE_TOKENS);
    const retry = fastRetry();
    const client = new DropboxClient(
      sdk as never,
      tokenStore as unknown as TokenStore,
      makeLogger(),
      { retry, singleShotMaxBytes: 16, uploadChunkBytes: 8 },
    );

    // 20 bytes, chunk=8 → start(8) + append(8) + finish(4).
    // Use a distinctive payload so we can prove byte-exact reassembly.
    const payload = new Uint8Array(20);
    for (let i = 0; i < payload.length; i++) payload[i] = i + 1;

    await client.uploadLarge('/big.bin', payload);

    // Call counts first so failures point at the structural problem.
    expect(sdk.filesUploadSessionStart).toHaveBeenCalledTimes(1);
    expect(sdk.filesUploadSessionAppendV2).toHaveBeenCalledTimes(1);
    expect(sdk.filesUploadSessionFinish).toHaveBeenCalledTimes(1);

    // Start call receives the first chunk; finish call receives the last.
    expect(startBodies[0]).toEqual(payload.subarray(0, 8));
    expect(finishBodies[0]).toEqual(payload.subarray(16, 20));

    // Cursor offsets are monotonic and equal cumulative bytes so far:
    // append[0] at offset 8 (after start=8 bytes); finish at offset 16 (after
    // start + append = 16 bytes).
    expect(appendOffsets).toEqual([8]);
    expect(finishOffset).toBe(16);

    // Total bytes across start + append + finish equals the payload length —
    // no dropped or duplicated bytes.
    const totalBytes =
      startBodies.reduce((sum, b) => sum + b.byteLength, 0) +
      appendBodies.reduce((sum, b) => sum + b.byteLength, 0) +
      finishBodies.reduce((sum, b) => sum + b.byteLength, 0);
    expect(totalBytes).toBe(payload.length);

    // Reassembled payload matches exactly.
    const reassembled = new Uint8Array(totalBytes);
    let pos = 0;
    for (const b of [...startBodies, ...appendBodies, ...finishBodies]) {
      reassembled.set(b, pos);
      pos += b.byteLength;
    }
    expect(reassembled).toEqual(payload);
  });

  it('list_folder_auto_paginates_via_continue', async () => {
    let continueCalls = 0;
    const { client, sdk } = buildClient({
      filesListFolder: () =>
        sdkResponse({
          entries: [
            { '.tag': 'file', path_lower: '/a.md', path_display: '/a.md', name: 'a.md', rev: 'r1', size: 1, server_modified: '2026-04-23T00:00:00Z' },
          ],
          cursor: 'c1',
          has_more: true,
        }),
      filesListFolderContinue: () => {
        continueCalls += 1;
        if (continueCalls === 1) {
          return sdkResponse({
            entries: [
              { '.tag': 'file', path_lower: '/b.md', path_display: '/b.md', name: 'b.md', rev: 'r2', size: 1, server_modified: '2026-04-23T00:00:01Z' },
            ],
            cursor: 'c2',
            has_more: true,
          });
        }
        return sdkResponse({
          entries: [
            { '.tag': 'folder', path_lower: '/sub', path_display: '/sub', name: 'sub' },
            { '.tag': 'deleted', path_lower: '/gone.md', path_display: '/gone.md', name: 'gone.md' },
          ],
          cursor: 'c3',
          has_more: false,
        });
      },
    });

    const entries = await client.listFolder('/');

    expect(sdk.filesListFolder).toHaveBeenCalledTimes(1);
    expect(sdk.filesListFolderContinue).toHaveBeenCalledTimes(2);
    expect(entries).toHaveLength(4);
    expect(entries.map((e: ListFolderEntry) => e.tag)).toEqual([
      'file',
      'file',
      'folder',
      'deleted',
    ]);
    // Archivist-owned shape — only our canonical keys should appear. This is
    // strictly stronger than a prototype check: the SDK can't slip extra
    // fields (path_lower, id, .tag, etc.) past us even by accident.
    const ALLOWED = ['path', 'tag', 'rev', 'size', 'server_modified', 'content_hash'];
    for (const entry of entries) {
      for (const k of Object.keys(entry)) {
        expect(ALLOWED).toContain(k);
      }
    }
  });

  it('contract_test_no_public_method_returns_sdk_type', async () => {
    // Every public method must return an Archivist-owned value — never an
    // SDK DropboxResponse, FileMetadata, etc. We dispatch each method against
    // a happy-path fake and check the returned shape.
    const { client } = buildClient({
      // Echo the uploaded byte count as the committed size so uploadBlob's
      // truncation guard sees a full write (Dropbox returns the stored size).
      filesUpload: (arg: unknown) => {
        const { contents } = arg as { contents: Uint8Array };
        return sdkResponse({
          id: 'id:1',
          rev: 'r1',
          size: contents.length,
          server_modified: '2026-04-23T00:00:00Z',
        });
      },
      filesDownload: (arg: unknown) => {
        const { path } = arg as { path: string };
        const body =
          path.endsWith('.json')
            ? new TextEncoder().encode('{"a":1}')
            : new Uint8Array([1, 2, 3]);
        return sdkResponse({ fileBinary: body });
      },
      filesListFolder: () => sdkResponse({ entries: [], cursor: 'c0', has_more: false }),
      filesDeleteV2: () => sdkResponse({ metadata: { '.tag': 'file' } }),
      filesUploadSessionStart: () => sdkResponse({ session_id: 'sess' }),
      filesUploadSessionAppendV2: () => sdkResponse(undefined),
      filesUploadSessionFinish: () => sdkResponse({ id: 'id:x', rev: 'rx', size: 0, server_modified: '2026-04-23T00:00:00Z' }),
    });

    // uploadBlob → void
    await expect(
      client.uploadBlob('/a.bin', new Uint8Array([1, 2, 3])),
    ).resolves.toBeUndefined();

    // uploadJson → void
    await expect(client.uploadJson('/a.json', { hello: 'world' })).resolves.toBeUndefined();

    // downloadBytes → Uint8Array
    const bytes = await client.downloadBytes('/a.bin');
    expect(bytes).toBeInstanceOf(Uint8Array);

    // downloadJson → plain object (Object.prototype, no SDK prototype chain)
    const obj = await client.downloadJson<{ a: number }>('/a.json');
    expect(Object.getPrototypeOf(obj)).toBe(Object.prototype);
    expect(obj.a).toBe(1);

    // listFolder → plain array of ListFolderEntry (plain-object shape)
    const entries = await client.listFolder('/');
    expect(Array.isArray(entries)).toBe(true);

    // deleteV2 → void
    await expect(client.deleteV2('/a.bin')).resolves.toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // Bonus guard — proactive refresh via TokenStore.isAccessTokenNearExpiry.
  // -------------------------------------------------------------------------

  it('proactive_refresh_when_token_near_expiry', async () => {
    const { client, sdk, tokenStore } = buildClient(
      {
        filesDeleteV2: () => sdkResponse({ metadata: {} }),
        getAccessToken: () => 'sl.u.NEW_PROACTIVE',
      },
      { nearExpiry: true },
    );

    await client.deleteV2('/foo.bin');

    // Refresh fired BEFORE the first op attempt.
    expect(sdk.auth.refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore._saved.length).toBeGreaterThanOrEqual(1);
    // And the op itself ran exactly once (no error needed to prompt refresh).
    expect(sdk.filesDeleteV2).toHaveBeenCalledTimes(1);
  });

  it('401_twice_surfaces_as_auth_error_not_retryable', async () => {
    // Second 401 after a refresh → TOKEN_REVOKED, not retryable.
    const { client } = buildClient({
      filesDeleteV2: () => {
        throw sdkError(401, { error: { '.tag': 'expired_access_token' } });
      },
    });

    await expect(client.deleteV2('/foo.bin')).rejects.toSatisfy(
      (err: unknown) => err instanceof AuthError && (err as AuthError).retryable === false,
    );
  });

  it('concurrent_401_coalesces_to_single_refresh_and_single_save', async () => {
    // Two operations both hit 401 in parallel. Without single-flight we would
    // fire `refreshAccessToken` twice and `tokenStore.save` twice — a race
    // that can clobber a good persisted token with a stale one. We use a
    // latch so both ops genuinely observe the 401 before either refresh can
    // run, then assert refresh + save fire exactly once.
    const deleteCalls: number[] = [];
    let deleteIx = 0;
    // Latches: the first and second operations both throw 401, but the
    // second op waits on `bothThrew` before running so the two 401s are
    // truly concurrent relative to the refresh path.
    let releaseBothThrew!: () => void;
    const bothThrew = new Promise<void>((resolve) => {
      releaseBothThrew = resolve;
    });
    let thrown = 0;

    const { client, sdk, tokenStore } = buildClient({
      filesDeleteV2: async () => {
        const ix = deleteIx++;
        deleteCalls.push(ix);
        // Attempts 0 and 1 are the initial concurrent ops — both return 401.
        if (ix < 2) {
          thrown++;
          if (thrown === 2) releaseBothThrew();
          // op #1 waits for op #0 to also throw before its 401 propagates
          if (ix === 1) await bothThrew;
          throw sdkError(401, { error: { '.tag': 'expired_access_token' } });
        }
        // Retries (ix 2, 3) succeed.
        return sdkResponse({ metadata: {} });
      },
      getAccessToken: () => 'sl.u.NEW_CONCURRENT',
      refreshAccessToken: async () => {
        // Synchronous refresh in tests — but await a microtask so concurrent
        // callers have a chance to attach to the in-flight promise.
        await Promise.resolve();
      },
    });

    const [a, b] = await Promise.all([
      client.deleteV2('/a.bin'),
      client.deleteV2('/b.bin'),
    ]);

    expect(a).toBeUndefined();
    expect(b).toBeUndefined();

    // Both ops succeeded → 2 initial 401s + 2 successful retries = 4 calls.
    expect(deleteCalls.length).toBe(4);
    // Single-flight invariant: the SDK saw exactly one refresh call, and the
    // token store saw exactly one save.
    expect(sdk.auth.refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(tokenStore._saved.length).toBe(1);
    expect(tokenStore._saved[0]!.access_token).toBe('sl.u.NEW_CONCURRENT');
  });

  it('uploadLarge_uses_per_call_chunkBytes_overriding_instance_default', async () => {
    // Moved from backup-service.test.ts (ROB-008): DropboxClient chunk-size behaviour
    // belongs here, not in the BackupService integration suite.
    const appendOffsets: number[] = [];
    const { client, sdk } = buildClient({
      filesUploadSessionStart: () => sdkResponse({ session_id: 'sx' }),
      filesUploadSessionAppendV2: (arg) => {
        const a = arg as { cursor: { offset: number } };
        appendOffsets.push(a.cursor.offset);
        return sdkResponse(undefined);
      },
      filesUploadSessionFinish: () => sdkResponse({
        id: 'id:1', rev: 'r1', size: 0, server_modified: '2026-04-23T00:00:00Z',
      }),
    });

    // Override singleShotMaxBytes and chunkBytes via a new client so the chunk
    // math is tiny and deterministic (the buildClient helper uses default sizes).
    const { DropboxClient } = await import('../../src/infra/DropboxClient');
    const { TokenStore } = await import('../../src/infra/TokenStore');
    const { makeFakeSdk: mkSdk, sdkResponse: sdkR } = await import('../fixtures/dropbox-sdk-mock');

    const appendOffsets2: number[] = [];
    const sdk2 = mkSdk({
      filesUploadSessionStart: () => sdkR({ session_id: 'sx2' }),
      filesUploadSessionAppendV2: (arg) => {
        const a = arg as { cursor: { offset: number } };
        appendOffsets2.push(a.cursor.offset);
        return sdkR(undefined);
      },
      filesUploadSessionFinish: () => sdkR({
        id: 'id:2', rev: 'r2', size: 0, server_modified: '2026-04-23T00:00:00Z',
      }),
    });

    const fakeTokenStore = {
      load: async () => null,
      save: async () => undefined,
      clear: async () => undefined,
      isAccessTokenNearExpiry: () => false,
    } as unknown as InstanceType<typeof TokenStore>;

    const client2 = new DropboxClient(
      sdk2 as never,
      fakeTokenStore,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      {
        singleShotMaxBytes: 1,  // force upload_session path
        uploadChunkBytes: 4,    // instance default = 4 bytes
        retry: { maxAttempts: 1, sleep: async () => undefined },
      },
    );

    // 6 bytes, call-level chunkBytes=2 → start(2), append at offset 2, finish at offset 4
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6]);
    await client2.uploadLarge('/test.bin', payload, { chunkBytes: 2 });

    expect(sdk2.filesUploadSessionAppendV2).toHaveBeenCalledTimes(1);
    expect(appendOffsets2[0]).toBe(2);
  });

  it('uploadLarge_falls_back_to_instance_uploadChunkBytes_when_no_per_call_override', async () => {
    // Moved from backup-service.test.ts (ROB-008).
    const { DropboxClient } = await import('../../src/infra/DropboxClient');
    const { TokenStore } = await import('../../src/infra/TokenStore');
    const { makeFakeSdk, sdkResponse } = await import('../fixtures/dropbox-sdk-mock');

    const appendOffsets: number[] = [];
    const sdk = makeFakeSdk({
      filesUploadSessionStart: () => sdkResponse({ session_id: 'sx' }),
      filesUploadSessionAppendV2: (arg) => {
        const a = arg as { cursor: { offset: number } };
        appendOffsets.push(a.cursor.offset);
        return sdkResponse(undefined);
      },
      filesUploadSessionFinish: () => sdkResponse({
        id: 'id:1', rev: 'r1', size: 0, server_modified: '2026-04-23T00:00:00Z',
      }),
    });

    const fakeTokenStore = {
      load: async () => null,
      save: async () => undefined,
      clear: async () => undefined,
      isAccessTokenNearExpiry: () => false,
    } as unknown as InstanceType<typeof TokenStore>;

    const client = new DropboxClient(
      sdk as never,
      fakeTokenStore,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      {
        singleShotMaxBytes: 1,
        uploadChunkBytes: 3,  // instance default = 3 bytes
        retry: { maxAttempts: 1, sleep: async () => undefined },
      },
    );

    // 7 bytes, instance chunk=3 → start(3) + append(3) at offset 3, finish(1) at offset 6
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
    await client.uploadLarge('/test.bin', payload);

    expect(sdk.filesUploadSessionAppendV2).toHaveBeenCalledTimes(1);
    expect(appendOffsets[0]).toBe(3);
  });

  it('thrown_error_contract_no_sdk_field_leakage', async () => {
    // Raw SDK-shaped error with `headers` (with .get) and `error` object —
    // classifyError must wrap it in a NetworkError subclass of ArchivistError
    // without any SDK-shaped fields leaking onto the public error.
    const { client } = buildClient({
      filesDeleteV2: () => {
        const sdkShaped = {
          status: 500,
          headers: { get: (_k: string) => null },
          error: { foo: 'bar' },
        };
        throw sdkShaped;
      },
    });

    let caught: unknown = null;
    try {
      await client.deleteV2('/foo');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(NetworkError);
    const errAny = caught as unknown as Record<string, unknown>;
    // SDK fields must NOT bleed through onto the ArchivistError. The original
    // SDK error object is preserved on `.cause` (for diagnostic logs), but
    // the error surface itself exposes only our own fields.
    expect(errAny.headers).toBeUndefined();
    expect(errAny.error).toBeUndefined();
    expect(typeof (caught as NetworkError).code).toBe('string');
    expect(typeof (caught as NetworkError).message).toBe('string');
  });

  // -------------------------------------------------------------------------
  // Path normalisation — every files/* SDK call must receive a leading slash.
  //
  // Regression for the live-Dropbox 400 we hit on 2026-04-25: src/util/paths
  // produces `Apps/Archivist/<prefix>/...` (no leading slash); Dropbox API
  // rejects that with HTTP 400 "Malformed request". Our prior tests did not
  // catch it because the SDK mocks never validated the path argument.
  // -------------------------------------------------------------------------

  it('files_download_call_receives_path_with_leading_slash', async () => {
    let observed = '';
    const { client } = buildClient({
      filesDownload: (arg: unknown) => {
        observed = (arg as { path: string }).path;
        return sdkResponse({ fileBinary: new TextEncoder().encode('{"x":1}') });
      },
    });
    await client.downloadJson('Apps/Archivist/test-vault/HEAD.json');
    expect(observed).toBe('/Apps/Archivist/test-vault/HEAD.json');
  });

  it('files_upload_call_receives_path_with_leading_slash', async () => {
    let observed = '';
    const { client } = buildClient({
      filesUpload: (arg: unknown) => {
        observed = (arg as { path: string }).path;
        return sdkResponse({});
      },
    });
    await client.uploadBlob('Apps/Archivist/test-vault/HEAD.json', new Uint8Array([1, 2, 3]));
    expect(observed).toBe('/Apps/Archivist/test-vault/HEAD.json');
  });

  it('files_delete_v2_call_receives_path_with_leading_slash', async () => {
    let observed = '';
    const { client } = buildClient({
      filesDeleteV2: (arg: unknown) => {
        observed = (arg as { path: string }).path;
        return sdkResponse({ metadata: {} });
      },
    });
    await client.deleteV2('Apps/Archivist/test-vault/old.bin');
    expect(observed).toBe('/Apps/Archivist/test-vault/old.bin');
  });

  it('files_list_folder_call_receives_path_with_leading_slash', async () => {
    let observed = '';
    const { client } = buildClient({
      filesListFolder: (arg: unknown) => {
        observed = (arg as { path: string }).path;
        return sdkResponse({ entries: [], cursor: '', has_more: false });
      },
    });
    await client.listFolder('Apps/Archivist/test-vault/content/00');
    expect(observed).toBe('/Apps/Archivist/test-vault/content/00');
  });

  it('paths_already_starting_with_slash_pass_through_unchanged', async () => {
    let observed = '';
    const { client } = buildClient({
      filesDownload: (arg: unknown) => {
        observed = (arg as { path: string }).path;
        return sdkResponse({ fileBinary: new TextEncoder().encode('{}') });
      },
    });
    await client.downloadJson('/Apps/Archivist/test-vault/HEAD.json');
    expect(observed).toBe('/Apps/Archivist/test-vault/HEAD.json');
  });

  it('token_bucket_throttles_after_burst_capacity_is_drained', async () => {
    // Bucket sized to 3 req/s, burst 5. Six rapid sequential calls drain the
    // burst; the sixth must wait for one token to refill (~334 ms at 3/sec).
    // This is the proactive layer that keeps a 4-way parallel uploader from
    // crossing Dropbox's `files/upload` budget — even before any 429 fires.
    const sdk = makeFakeSdk({
      filesDeleteV2: () => sdkResponse({ metadata: {} }),
    });
    const tokenStore = makeFakeTokenStore(SAMPLE_TOKENS);
    const retry = fastRetry();
    const client = new DropboxClient(
      sdk as never,
      tokenStore as unknown as TokenStore,
      makeLogger(),
      { retry, rateLimit: { requestsPerSecond: 3, burst: 5 } },
    );

    for (let i = 0; i < 6; i++) {
      await client.deleteV2(`/file-${i}.bin`);
    }

    expect(sdk.filesDeleteV2).toHaveBeenCalledTimes(6);
    // First 5 ops drain the burst with no wait; the 6th asks the bucket to
    // refill, which records a single sleep. ceil(1000/3) = 334 ms.
    expect(retry.delays.length).toBeGreaterThanOrEqual(1);
    expect(retry.delays[retry.delays.length - 1]).toBeGreaterThanOrEqual(334);
  });

  it('rateLimit_enabled_false_disables_token_bucket_entirely', async () => {
    // Escape hatch for callers that need to fire fast (tests, or future
    // batch-import flows that already self-throttle). Verifies a tiny bucket
    // (1 req/s) becomes a no-op when explicitly disabled — 10 sequential
    // calls without a single recorded sleep.
    const sdk = makeFakeSdk({
      filesDeleteV2: () => sdkResponse({ metadata: {} }),
    });
    const tokenStore = makeFakeTokenStore(SAMPLE_TOKENS);
    const retry = fastRetry();
    const client = new DropboxClient(
      sdk as never,
      tokenStore as unknown as TokenStore,
      makeLogger(),
      { retry, rateLimit: { enabled: false, requestsPerSecond: 1, burst: 1 } },
    );

    for (let i = 0; i < 10; i++) {
      await client.deleteV2(`/file-${i}.bin`);
    }

    expect(sdk.filesDeleteV2).toHaveBeenCalledTimes(10);
    expect(retry.delays.length).toBe(0);
  });

  it('429_arms_shared_gate_so_subsequent_ops_back_off_without_a_second_429', async () => {
    // Without the gate, large-vault backups hammered Dropbox: each parallel
    // op retried independently and re-tripped the rate limit. After the fix,
    // the FIRST 429 arms a shared resume-at; every later op (same client)
    // waits past that timestamp before issuing its own SDK call, so we don't
    // need a second 429 to discover that we're still throttled.
    let deleteCalls = 0;
    const { client, retry, sdk } = buildClient({
      filesDeleteV2: () => {
        deleteCalls += 1;
        // Only the very first call returns 429. Everything after succeeds —
        // proving the back-off comes from the gate, not from a fresh 429.
        if (deleteCalls === 1) {
          throw sdkError(429, { error: { '.tag': 'too_many_requests' } }, { 'retry-after': '3' });
        }
        return sdkResponse({ metadata: {} });
      },
    });

    // Op A — hits 429, bumps the gate, retry succeeds on attempt 2.
    await client.deleteV2('/a.bin');
    // Op B — SDK would succeed instantly. The fake sleep doesn't advance
    // real time, so the gate is still in its window when B fires.
    await client.deleteV2('/b.bin');

    // 1 SDK call from A's first attempt (429), 1 from A's retry (200), 1
    // from B's first attempt (200). B never produced a second 429.
    expect(deleteCalls).toBe(3);
    expect(sdk.filesDeleteV2).toHaveBeenCalledTimes(3);

    // Final recorded sleep MUST be the gate wait — B did not classify as
    // RateLimitError, so retry.ts never sleeps for it. The only path that
    // sleeps on B's behalf is the shared gate.
    const lastDelay = retry.delays[retry.delays.length - 1] ?? 0;
    expect(lastDelay).toBeGreaterThan(0);
    expect(lastDelay).toBeLessThanOrEqual(3_000);
  });
});

// ---------------------------------------------------------------------------
// downloadJsonMeasured (spec 004 T1.3, #141) — size and a transfer/parse split
// for the snapshot_index_loaded diagnostic line.
// ---------------------------------------------------------------------------

describe('DropboxClient.downloadJsonMeasured', () => {
  /** A client whose clock replays `ticks` in order (start, after transfer, after parse). */
  function buildMeasuredClient(cfg: FakeSdkConfig, ticks: number[] = []): {
    client: DropboxClient;
    retry: ReturnType<typeof fastRetry>;
  } {
    const clock = [...ticks];
    const retry = fastRetry();
    const client = new DropboxClient(
      makeFakeSdk(cfg) as never,
      makeFakeTokenStore(SAMPLE_TOKENS) as unknown as TokenStore,
      makeLogger(),
      { retry, now: () => clock.shift() ?? 0 },
    );
    return { client, retry };
  }

  const BODY = '{"a":"ä"}'; // 9 chars, 10 UTF-8 bytes

  it('returns the parsed value, the body size in bytes and the download/parse split', async () => {
    const { client } = buildMeasuredClient(
      { filesDownload: () => sdkResponse({ fileBinary: new TextEncoder().encode(BODY) }) },
      [100, 140, 147],
    );

    const out = await client.downloadJsonMeasured<{ a: string }>('/Archivist/snapshot_index.json');

    expect(out).toEqual({ value: { a: 'ä' }, bytes: 10, downloadMs: 40, parseMs: 7 });
    expect(Object.getPrototypeOf(out.value)).toBe(Object.prototype);
  });

  it('classifies malformed JSON on a manifest endpoint as CorruptionError, like downloadJson', async () => {
    const { client } = buildMeasuredClient({
      filesDownload: () => sdkResponse({ fileBinary: new TextEncoder().encode('{"broken":') }),
    });

    await expect(
      client.downloadJsonMeasured('/Archivist/Manifests/xyz.json', { isManifestEndpoint: true }),
    ).rejects.toBeInstanceOf(CorruptionError);
  });

  it('classifies malformed JSON on a plain endpoint as NetworkError, like downloadJson', async () => {
    const { client } = buildMeasuredClient({
      filesDownload: () => sdkResponse({ fileBinary: new TextEncoder().encode('{"broken":') }),
    });

    await expect(client.downloadJsonMeasured('/Archivist/scratch.json')).rejects.toBeInstanceOf(NetworkError);
  });

  it('maps malformed JSON to the corruptionCode without retrying, like downloadJson', async () => {
    let calls = 0;
    const { client, retry } = buildMeasuredClient({
      filesDownload: () => {
        calls += 1;
        return sdkResponse({ fileBinary: new TextEncoder().encode('{"broken":') });
      },
    });

    const err = await client
      .downloadJsonMeasured('/Archivist/snapshot_index.json', { corruptionCode: 'SNAPSHOT_INDEX_INVALID' })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CorruptionError);
    expect((err as CorruptionError).code).toBe('SNAPSHOT_INDEX_INVALID');
    expect(calls).toBe(1);
    expect(retry.delays.length).toBe(0);
  });

  it('leaves downloadJson returning the bare parsed value', async () => {
    const { client } = buildMeasuredClient({
      filesDownload: () => sdkResponse({ fileBinary: new TextEncoder().encode(BODY) }),
    });

    await expect(client.downloadJson('/Archivist/snapshot_index.json')).resolves.toEqual({ a: 'ä' });
  });
});

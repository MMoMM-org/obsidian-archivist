// Spec 005 T1.1 — JobQueue: device-local FIFO that keeps backup, retention,
// GC and repair from overlapping (SDD ADR-3).
//
// Test coverage:
//   - strict one-after-the-other execution, FIFO across all six job kinds
//   - run() passes the job's value / error through; a failure never blocks the next job
//   - close(): aborts the running job's signal, drops queued jobs with
//     JobQueueClosedError, rejects run() afterwards
//   - job_waited logging: debug below 10 min, info from 10 min, nothing without a wait
//   - log payloads are metadata only (no paths, no error messages)

import { describe, expect, it, vi } from 'vitest';
import {
  JobQueue,
  JobQueueClosedError,
  WAIT_INFO_THRESHOLD_MS,
} from '../../src/services/JobQueue';
import type { JobKind } from '../../src/services/JobQueue';
import { ArchivistError } from '../../src/model/Errors';
import type { Logger, LogPayload } from '../../src/infra/Logger';

// ---------------------------------------------------------------------------
// Fakes and helpers
// ---------------------------------------------------------------------------

type LogLevel = 'info' | 'warn' | 'error' | 'debug';

interface LogCall {
  level: LogLevel;
  message: string;
  payload?: LogPayload;
}

function makeRecordingLogger(): { logger: Logger; calls: LogCall[] } {
  const calls: LogCall[] = [];
  const record =
    (level: LogLevel) =>
    (message: string, payload?: LogPayload): void => {
      calls.push({ level, message, payload });
    };
  return {
    logger: {
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      debug: record('debug'),
    },
    calls,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets every already-settled promise continuation run. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeQueue(now?: () => number): { queue: JobQueue; calls: LogCall[] } {
  const { logger, calls } = makeRecordingLogger();
  return { queue: new JobQueue({ logger, now }), calls };
}

const ALL_KINDS: JobKind[] = [
  'backup',
  'retention',
  'retention_manual',
  'gc',
  'gc_manual',
  'repair',
];

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

describe('JobQueue ordering', () => {
  it('runs two jobs enqueued back to back strictly one after the other', async () => {
    const { queue } = makeQueue();
    const events: string[] = [];
    const first = deferred();

    const p1 = queue.run('backup', async () => {
      events.push('start:1');
      await first.promise;
      events.push('end:1');
    });
    const p2 = queue.run('retention', async () => {
      events.push('start:2');
      await flush();
      events.push('end:2');
    });

    await flush();
    expect(events).toEqual(['start:1']);

    first.resolve();
    await Promise.all([p1, p2]);
    expect(events).toEqual(['start:1', 'end:1', 'start:2', 'end:2']);
  });

  it('keeps FIFO order across all six job kinds without overlap', async () => {
    const { queue } = makeQueue();
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;

    const promises = ALL_KINDS.map((kind) =>
      queue.run(kind, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push(`start:${kind}`);
        await flush();
        events.push(`end:${kind}`);
        active -= 1;
      }),
    );
    await Promise.all(promises);

    expect(maxActive).toBe(1);
    expect(events).toEqual(ALL_KINDS.flatMap((kind) => [`start:${kind}`, `end:${kind}`]));
  });

  it('starts a job enqueued after the queue went idle', async () => {
    const { queue } = makeQueue();
    await queue.run('gc', async () => undefined);
    await expect(queue.run('repair', async () => 'late')).resolves.toBe('late');
  });
});

// ---------------------------------------------------------------------------
// Results and failures
// ---------------------------------------------------------------------------

describe('JobQueue results', () => {
  it("resolves with the job's value", async () => {
    const { queue } = makeQueue();
    await expect(queue.run('backup', async () => 42)).resolves.toBe(42);
  });

  it("rejects with the job's error", async () => {
    const { queue } = makeQueue();
    const boom = new Error('boom');
    await expect(
      queue.run('gc', async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
  });

  it('rejects when the job throws synchronously and keeps the queue usable', async () => {
    const { queue } = makeQueue();
    const boom = new Error('sync boom');
    const throwing = (): Promise<number> => {
      throw boom;
    };
    await expect(queue.run('repair', throwing)).rejects.toBe(boom);
    await expect(queue.run('repair', async () => 'ok')).resolves.toBe('ok');
  });

  it('runs the next job after a rejected one', async () => {
    const { queue } = makeQueue();
    const failed = queue.run('retention', async () => {
      throw new Error('retention failed');
    });
    const next = queue.run('gc', async () => 'gc ran');

    await expect(failed).rejects.toThrow('retention failed');
    await expect(next).resolves.toBe('gc ran');
  });
});

// ---------------------------------------------------------------------------
// close()
// ---------------------------------------------------------------------------

describe('JobQueue close', () => {
  it('hands every job an AbortSignal that is not aborted while the queue is open', async () => {
    const { queue } = makeQueue();
    const signal = await queue.run('backup', async (s) => s);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
  });

  it("aborts the running job's signal", async () => {
    const { queue } = makeQueue();
    const gate = deferred();
    let seen: AbortSignal | undefined;

    const running = queue.run('gc', async (signal) => {
      seen = signal;
      await gate.promise;
      return 'stopped early';
    });
    await flush();
    expect(seen?.aborted).toBe(false);

    queue.close();
    expect(seen?.aborted).toBe(true);

    // The running job is not rejected by the queue — it settles on its own terms.
    gate.resolve();
    await expect(running).resolves.toBe('stopped early');
  });

  it('settles jobs not yet started with JobQueueClosedError and never runs them', async () => {
    const { queue } = makeQueue();
    const gate = deferred();
    const queuedJob = vi.fn(async () => 'never');

    const running = queue.run('retention', () => gate.promise);
    const queuedA = queue.run('gc', queuedJob);
    const queuedB = queue.run('backup', queuedJob);
    await flush();

    queue.close();

    // Dropped jobs settle right away, without waiting for the running job.
    await expect(queuedA).rejects.toBeInstanceOf(JobQueueClosedError);
    await expect(queuedB).rejects.toMatchObject({ code: 'JOB_QUEUE_CLOSED' });

    gate.resolve();
    await running;
    await flush();
    expect(queuedJob).not.toHaveBeenCalled();
  });

  it('rejects run() after close without running the job', async () => {
    const { queue } = makeQueue();
    queue.close();
    const job = vi.fn(async () => 'never');

    await expect(queue.run('repair', job)).rejects.toBeInstanceOf(JobQueueClosedError);
    expect(job).not.toHaveBeenCalled();
  });

  it('is safe to call twice and on an idle queue', () => {
    const { queue } = makeQueue();
    queue.close();
    expect(() => queue.close()).not.toThrow();
  });

  it('exposes JobQueueClosedError as a non-retryable ArchivistError', () => {
    const err = new JobQueueClosedError();
    expect(err).toBeInstanceOf(ArchivistError);
    expect(err.code).toBe('JOB_QUEUE_CLOSED');
    expect(err.retryable).toBe(false);
    expect(err.name).toBe('JobQueueClosedError');
  });
});

// ---------------------------------------------------------------------------
// Wait logging
// ---------------------------------------------------------------------------

describe('JobQueue wait logging', () => {
  /** Enqueues a blocker and a waiting job, advances the clock by `waitMs`, then lets both finish. */
  async function waitFor(waitMs: number): Promise<LogCall[]> {
    let clock = 1_000_000;
    const { queue, calls } = makeQueue(() => clock);
    const gate = deferred();

    const blocker = queue.run('retention', () => gate.promise);
    const waiting = queue.run('backup', async () => undefined);
    await flush();

    clock += waitMs;
    gate.resolve();
    await Promise.all([blocker, waiting]);
    return calls;
  }

  it('exports the 10 minute threshold', () => {
    expect(WAIT_INFO_THRESHOLD_MS).toBe(600_000);
  });

  it('logs nothing for a job that started immediately', async () => {
    const { queue, calls } = makeQueue();
    await queue.run('backup', async () => undefined);
    await queue.run('gc', async () => undefined);
    expect(calls).toEqual([]);
  });

  it('logs job_waited at debug for a wait below 10 minutes', async () => {
    const calls = await waitFor(WAIT_INFO_THRESHOLD_MS - 1);
    expect(calls).toEqual([
      {
        level: 'debug',
        message: 'job_waited',
        payload: { job: 'backup', behind: 'retention', ms: WAIT_INFO_THRESHOLD_MS - 1 },
      },
    ]);
  });

  it('logs job_waited at info from 10 minutes', async () => {
    const calls = await waitFor(WAIT_INFO_THRESHOLD_MS);
    expect(calls).toEqual([
      {
        level: 'info',
        message: 'job_waited',
        payload: { job: 'backup', behind: 'retention', ms: WAIT_INFO_THRESHOLD_MS },
      },
    ]);
  });

  it('reports the job directly ahead as `behind` and the full wait per job', async () => {
    let clock = 0;
    const { queue, calls } = makeQueue(() => clock);
    const gateA = deferred();
    const gateB = deferred();

    const a = queue.run('backup', () => gateA.promise);
    const b = queue.run('retention', () => gateB.promise);
    const c = queue.run('gc', async () => undefined);
    await flush();

    clock = 100;
    gateA.resolve();
    await a;
    await flush();
    clock = 250;
    gateB.resolve();
    await Promise.all([b, c]);

    expect(calls.map((call) => call.payload)).toEqual([
      { job: 'retention', behind: 'backup', ms: 100 },
      { job: 'gc', behind: 'retention', ms: 250 },
    ]);
  });

  it('logs nothing for a waiting job dropped by close()', async () => {
    const { queue, calls } = makeQueue();
    const gate = deferred();
    const running = queue.run('gc', () => gate.promise);
    const dropped = queue.run('backup', async () => undefined);
    await flush();

    queue.close();
    await expect(dropped).rejects.toBeInstanceOf(JobQueueClosedError);
    gate.resolve();
    await running;
    expect(calls).toEqual([]);
  });

  it('never puts paths or error messages into a log payload', async () => {
    const secret = 'Private/Health/diagnosis.md';
    const { queue, calls } = makeQueue();
    const gate = deferred();

    const failing = queue.run('retention', async () => {
      await gate.promise;
      throw new Error(`cannot delete ${secret}`);
    });
    const waiting = queue.run('gc', async () => {
      throw new Error(`cannot list ${secret}`);
    });
    const last = queue.run('backup', async () => secret);
    await flush();
    gate.resolve();

    await expect(failing).rejects.toThrow();
    await expect(waiting).rejects.toThrow();
    await last;

    expect(calls.length).toBe(2);
    for (const call of calls) {
      expect(call.message).toBe('job_waited');
      expect(Object.keys(call.payload ?? {}).sort()).toEqual(['behind', 'job', 'ms']);
      expect(ALL_KINDS).toContain(call.payload?.job);
      expect(ALL_KINDS).toContain(call.payload?.behind);
      expect(typeof call.payload?.ms).toBe('number');
    }
    expect(JSON.stringify(calls)).not.toContain(secret);
    expect(JSON.stringify(calls)).not.toContain('cannot');
  });
});

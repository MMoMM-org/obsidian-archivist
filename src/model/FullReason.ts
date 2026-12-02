// FullReason — the single vocabulary for "why did this FULL run" (spec 004,
// ADR-7). Each reason is set where the decision is taken: the SchedulerFSM
// owns the schedule-driven and user-driven reasons, BackupService owns the
// chain-driven ones. Defined once here so diagnostics (`full_decision`,
// `full_started`, `backup_failed`) speak the same language across both.

export type FullReason = 'scheduled' | 'catchup' | 'manual' | 'chain_limit' | 'chain_repair';

/** The subset the SchedulerFSM can book as a pending FULL. */
export type FsmFullReason = Extract<FullReason, 'scheduled' | 'catchup' | 'manual'>;

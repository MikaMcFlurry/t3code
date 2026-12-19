import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";

// Error messages round to minutes and duration-based resets drift between readings.
const RESET_TOLERANCE_MS = 3 * 60 * 1000;

interface AccountFailure {
  failedAtMs: number;
  untilMs: number;
  resetAtMs: number | null;
}

interface AccountLimit extends AccountFailure {
  blockingWindow?: { id: string; checkedAtMs: number };
  recoveredAtMs?: number;
}

interface SuccessfulRun {
  startedAtMs: number;
  completedAtMs: number;
}

// A sweep can replay a failure after recovery. Keep each window's result until its hold expires.
const limits = new Map<ProviderInstanceId, Map<number | null, AccountLimit>>();
const successfulRuns = new Map<ProviderInstanceId, SuccessfulRun>();

// Retain the last cleared failure too. A scheduler replay must not recreate it.
interface CreditHold {
  readonly failedAtMs: number;
  readonly cleared: boolean;
}
const creditHolds = new Map<ProviderInstanceId, CreditHold>();
const dirtyCredits = new Set<ProviderInstanceId>();

export function recordCreditFailure(id: ProviderInstanceId, failedAtMs: number) {
  if ((creditHolds.get(id)?.failedAtMs ?? 0) >= failedAtMs) return;
  const cleared = (successfulRuns.get(id)?.startedAtMs ?? 0) > failedAtMs;
  creditHolds.set(id, { failedAtMs, cleared });
  dirtyCredits.add(id);
}

function clearCredits(id: ProviderInstanceId, atMs: number) {
  const hold = creditHolds.get(id);
  if (!hold || hold.cleared || !(atMs > hold.failedAtMs)) return;
  creditHolds.set(id, { ...hold, cleared: true });
  dirtyCredits.add(id);
}

// Private to this fork. No changes to upstream's projection schema or migration numbering.
export const openCreditLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS mika_workspace_credit_holds (
    instance_id TEXT PRIMARY KEY, failed_at_ms INTEGER NOT NULL, cleared INTEGER NOT NULL
  )`;
  const rows = yield* sql<{ instance_id: string; failed_at_ms: number; cleared: number }>`
    SELECT instance_id, failed_at_ms, cleared FROM mika_workspace_credit_holds`;
  for (const row of rows) {
    creditHolds.set(ProviderInstanceId.make(row.instance_id), {
      failedAtMs: row.failed_at_ms,
      cleared: row.cleared === 1,
    });
  }
  return Effect.gen(function* () {
    for (const id of dirtyCredits) {
      const hold = creditHolds.get(id);
      if (!hold) continue;
      yield* sql`INSERT INTO mika_workspace_credit_holds VALUES (${id}, ${hold.failedAtMs}, ${hold.cleared ? 1 : 0})
        ON CONFLICT(instance_id) DO UPDATE SET failed_at_ms = excluded.failed_at_ms, cleared = excluded.cleared
        WHERE excluded.failed_at_ms > failed_at_ms OR (excluded.failed_at_ms = failed_at_ms AND excluded.cleared = 1)`;
      if (creditHolds.get(id) === hold) dirtyCredits.delete(id);
    }
  });
});

export function resetForTests(): void {
  creditHolds.clear();
  dirtyCredits.clear();
  limits.clear();
  successfulRuns.clear();
}

export function expireAccountLimits(nowMs: number): void {
  for (const [id, holds] of limits) {
    for (const [reset, hold] of holds) {
      if (hold.untilMs <= nowMs) holds.delete(reset);
    }
    if (holds.size === 0) limits.delete(id);
  }
}

export function recordAccountLimit(
  instanceId: ProviderInstanceId,
  failure: AccountFailure,
  usage?: ServerProviderUsageLimits,
): void {
  const success = successfulRuns.get(instanceId);
  if (success && success.startedAtMs > failure.failedAtMs) return;
  let holds = limits.get(instanceId);
  if (!holds) {
    holds = new Map();
    limits.set(instanceId, holds);
  }
  let hold = holds.get(failure.resetAtMs);
  if (!hold || failure.failedAtMs > hold.failedAtMs) {
    hold = { ...failure };
    holds.set(failure.resetAtMs, hold);
  }
  if (usage) observeWindow(hold, usage);
}

export function recordAccountRecovery(instanceId: ProviderInstanceId, run: SuccessfulRun): void {
  // A parallel turn can finish after a failure even though the provider accepted it earlier.
  const previous = successfulRuns.get(instanceId);
  if (previous && previous.startedAtMs >= run.startedAtMs) return;
  successfulRuns.set(instanceId, run);
  clearCredits(instanceId, run.startedAtMs);
  for (const hold of limits.get(instanceId)?.values() ?? []) {
    if (run.startedAtMs > hold.failedAtMs) hold.recoveredAtMs = run.completedAtMs;
  }
}

function observeWindow(hold: AccountLimit, usage: ServerProviderUsageLimits): void {
  if (hold.recoveredAtMs !== undefined || hold.resetAtMs === null || usage.unavailable) return;
  const checkedAtMs = Date.parse(usage.checkedAt);
  if (!Number.isFinite(checkedAtMs)) return;
  const blocking = hold.blockingWindow;
  if (!blocking) {
    // Free bars alone prove nothing. First identify the closest exhausted window.
    if (usage.workspaceCreditsDepleted) return;
    let closest = RESET_TOLERANCE_MS;
    for (const window of usage.windows) {
      const distance = Math.abs(Date.parse(window.resetsAt ?? "") - hold.resetAtMs);
      if (window.usedPercent >= 100 && distance <= closest) {
        closest = distance;
        hold.blockingWindow = { id: window.id, checkedAtMs };
      }
    }
    return;
  }
  if (checkedAtMs <= blocking.checkedAtMs) return;
  const current = usage.windows.find((window) => window.id === blocking.id);
  if (!current) return;
  blocking.checkedAtMs = checkedAtMs;
  if (
    checkedAtMs > hold.failedAtMs &&
    !usage.workspaceCreditsDepleted &&
    current.usedPercent < 100
  ) {
    hold.recoveredAtMs = checkedAtMs;
  }
}

export function accountLimits(
  providers: readonly ServerProvider[],
): ReadonlyMap<ProviderInstanceId, number> {
  const limitedUntil = new Map<ProviderInstanceId, number>();
  for (const { instanceId, usageLimits } of providers) {
    if (
      usageLimits?.workspaceCreditsAvailableAt &&
      !usageLimits.unavailable &&
      !usageLimits.workspaceCreditsDepleted
    ) {
      clearCredits(instanceId, Date.parse(usageLimits.workspaceCreditsAvailableAt));
    }
    if (creditHolds.get(instanceId)?.cleared === false) limitedUntil.set(instanceId, Infinity);
    const holds = limits.get(instanceId);
    if (!holds) continue;
    for (const hold of holds.values()) {
      if (usageLimits) observeWindow(hold, usageLimits);
      if (hold.recoveredAtMs === undefined) {
        limitedUntil.set(instanceId, Math.max(limitedUntil.get(instanceId) ?? 0, hold.untilMs));
      }
    }
  }
  return limitedUntil;
}

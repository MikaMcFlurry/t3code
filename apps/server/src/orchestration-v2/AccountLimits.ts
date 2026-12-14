import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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

export function resetForTests(): void {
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

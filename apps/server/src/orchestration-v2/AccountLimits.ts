import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";

/**
 * Accounts a turn on this server found out of usage, until when (epoch ms). Usage bars can
 * lag a limit by minutes, so new turns, launches and account switches also check this.
 */
interface AccountFailure {
  failedAtMs: number;
  untilMs: number;
  resetAtMs: number | null;
}

interface AccountLimit extends AccountFailure {
  blockingWindow?: { id: string; checkedAtMs: number };
}

const limits = new Map<ProviderInstanceId, AccountLimit>();
// A sweep can read the same failed run again, even after another thread succeeded.
const recoveredAt = new Map<ProviderInstanceId, number>();

export function recordAccountLimit(instanceId: ProviderInstanceId, failure: AccountFailure): void {
  if ((recoveredAt.get(instanceId) ?? 0) > failure.failedAtMs) return;
  const previous = limits.get(instanceId);
  if (!previous || failure.untilMs > previous.untilMs) {
    limits.set(instanceId, {
      ...failure,
      failedAtMs: Math.max(previous?.failedAtMs ?? 0, failure.failedAtMs),
    });
  } else {
    previous.failedAtMs = Math.max(previous.failedAtMs, failure.failedAtMs);
  }
}

export function recordAccountRecovery(instanceId: ProviderInstanceId, atMs: number): void {
  if ((recoveredAt.get(instanceId) ?? 0) >= atMs) return;
  recoveredAt.set(instanceId, atMs);
  const limit = limits.get(instanceId);
  if (limit && atMs > limit.failedAtMs) limits.delete(instanceId);
}

function windowRecoveredAt(limit: AccountLimit, usage: ServerProviderUsageLimits) {
  // Free bars alone prove nothing. Track the exhausted window whose reset the failure named.
  if (limit.resetAtMs === null || usage.unavailable || usage.workspaceCreditsDepleted) return;
  const checkedAtMs = Date.parse(usage.checkedAt);
  const blocking = limit.blockingWindow;
  if (!Number.isFinite(checkedAtMs) || (blocking && checkedAtMs <= blocking.checkedAtMs)) return;
  const exhausted = usage.windows.find(
    (window) => window.usedPercent >= 100 && Date.parse(window.resetsAt ?? "") === limit.resetAtMs,
  );
  if (exhausted) {
    limit.blockingWindow = { id: exhausted.id, checkedAtMs };
    return;
  }
  if (!blocking || checkedAtMs <= limit.failedAtMs) return;
  const current = usage.windows.find((window) => window.id === blocking.id);
  if (!current) return;
  const resetMs = Date.parse(current.resetsAt ?? "");
  if (current.usedPercent < 100 || (Number.isFinite(resetMs) && resetMs !== limit.resetAtMs))
    return checkedAtMs;
}

export function accountLimits(
  providers: readonly ServerProvider[],
): ReadonlyMap<ProviderInstanceId, number> {
  const limitedUntil = new Map<ProviderInstanceId, number>();
  for (const { instanceId, usageLimits } of providers) {
    const limit = limits.get(instanceId);
    if (!limit) continue;
    const recovery = usageLimits && windowRecoveredAt(limit, usageLimits);
    if (recovery !== undefined) recordAccountRecovery(instanceId, recovery);
    else limitedUntil.set(instanceId, limit.untilMs);
  }
  return limitedUntil;
}

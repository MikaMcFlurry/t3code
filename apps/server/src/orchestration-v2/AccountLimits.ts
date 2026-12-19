// oxlint-disable-next-line effecttsgo/node-builtin-import -- keep login details out of the SQLite ledger.
import * as NodeCrypto from "node:crypto";
import { usageReports } from "@t3tools/provider-core/server/usageLimits";
import { exhaustedUsageWindow, planUsageWindows } from "@t3tools/shared/usageLimits";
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

const CREDIT_HOLD_MS = 24 * 60 * 60 * 1000;

// Missing auth fields on a failed health check do not prove a change of login.
function creditKey(provider: ServerProvider, probe?: ServerProviderUsageLimits) {
  const { email, profileId, workspaceId } = provider.auth;
  const fingerprint = provider.usageLimits?.credentialFingerprint ?? probe?.credentialFingerprint;
  return [provider.driver, email?.trim().toLowerCase(), profileId, workspaceId, fingerprint]
    .map((value) => (value ? NodeCrypto.hash("sha256", value) : ""))
    .join(":");
}

function changedLogin(previous: string, current: string) {
  const fields = current.split(":");
  return previous.split(":").some((value, i) => value && fields[i] && value !== fields[i]);
}

interface CreditHold {
  readonly accountKey: string;
  readonly failedAtMs: number;
  readonly cleared: boolean;
}
// Retain the last cleared failure too. A scheduler replay must not recreate it.
const creditHolds = new Map<ProviderInstanceId, CreditHold>();
const dirtyCredits = new Set<ProviderInstanceId>();

export function recordCreditFailure(
  id: ProviderInstanceId,
  failedAtMs: number,
  provider: ServerProvider,
) {
  if ((creditHolds.get(id)?.failedAtMs ?? 0) >= failedAtMs) return;
  const cleared = (successfulRuns.get(id)?.startedAtMs ?? 0) > failedAtMs;
  const accountKey = creditKey(
    provider,
    usageReports(provider).find((report) => !report.partial)?.usageLimits,
  );
  creditHolds.set(id, { accountKey, failedAtMs, cleared });
  dirtyCredits.add(id);
}

function clearCredits(id: ProviderInstanceId, atMs?: number) {
  const hold = creditHolds.get(id);
  if (!hold || hold.cleared || (atMs !== undefined && !(atMs > hold.failedAtMs))) return;
  creditHolds.set(id, { ...hold, cleared: true });
  dirtyCredits.add(id);
}

// Private to this fork. No changes to upstream's projection schema or migration numbering.
export const openCreditLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Legacy instance-only rows cannot be attributed to the current login.
  yield* sql`CREATE TABLE IF NOT EXISTS mika_account_credit_holds (
    instance_id TEXT NOT NULL, account_key TEXT NOT NULL, failed_at_ms INTEGER NOT NULL,
    cleared INTEGER NOT NULL, PRIMARY KEY (instance_id, account_key)
  )`;
  // The latest failure per slot also prevents replay against a replacement login.
  const rows = yield* sql<{
    instance_id: string;
    account_key: string;
    failed_at_ms: number;
    cleared: number;
  }>`
    SELECT instance_id, account_key, failed_at_ms, cleared FROM mika_account_credit_holds ORDER BY failed_at_ms`;
  for (const row of rows) {
    creditHolds.set(ProviderInstanceId.make(row.instance_id), {
      accountKey: row.account_key,
      failedAtMs: row.failed_at_ms,
      cleared: row.cleared === 1,
    });
  }
  return Effect.gen(function* () {
    for (const id of dirtyCredits) {
      const hold = creditHolds.get(id);
      if (!hold) continue;
      yield* sql`INSERT INTO mika_account_credit_holds VALUES (${id}, ${hold.accountKey}, ${hold.failedAtMs}, ${hold.cleared ? 1 : 0})
        ON CONFLICT(instance_id, account_key) DO UPDATE SET failed_at_ms = excluded.failed_at_ms, cleared = excluded.cleared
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
  for (const [id, hold] of creditHolds) {
    if (hold.failedAtMs + CREDIT_HOLD_MS <= nowMs) clearCredits(id);
  }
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
  for (const provider of providers) {
    const { instanceId, usageLimits } = provider;
    const credit = creditHolds.get(instanceId);
    if (credit && !credit.cleared) {
      // Token ticks can re-stamp cached windows. Only a newer full probe proves recovery.
      const report = usageReports(provider).find((entry) => !entry.partial);
      const probe = report?.usageLimits;
      if (changedLogin(credit.accountKey, creditKey(provider, probe))) {
        clearCredits(instanceId);
      } else if (
        report &&
        probe &&
        !probe.unavailable &&
        !probe.workspaceCreditsDepleted &&
        !usageLimits?.workspaceCreditsDepleted
      ) {
        const checkedAt = Date.parse(probe.checkedAt);
        if (probe.workspaceCreditsAvailableAt)
          clearCredits(instanceId, Date.parse(probe.workspaceCreditsAvailableAt));
        if (
          planUsageWindows(report.driver, probe.windows).length &&
          !exhaustedUsageWindow(report, checkedAt)
        ) {
          clearCredits(instanceId, checkedAt);
        }
      }
      if (!creditHolds.get(instanceId)?.cleared)
        limitedUntil.set(instanceId, credit.failedAtMs + CREDIT_HOLD_MS);
    }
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

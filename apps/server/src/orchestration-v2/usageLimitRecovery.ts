import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type ServerProvider,
} from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

type RecoveryThread = Pick<
  ProjectionStore.ProjectionLimitRecoveryCandidate,
  "providerInstanceId" | "modelSelection"
>;

function recoveryProvider(
  thread: RecoveryThread,
  providers: readonly ServerProvider[],
  phase: "capture" | "refill",
) {
  const provider = providers.find((entry) => entry.instanceId === thread.providerInstanceId);
  const limits = provider?.usageLimits;
  if (!provider || !limits || limits.unavailable || limits.needsUsageAccess) return undefined;
  const windows = limits.windows.filter(
    (window) =>
      windowLimitsModel(window, thread.modelSelection.model) &&
      // Claude spends extra usage only after exhausting the included plan.
      !(phase === "refill" && provider.driver === "claudeAgent" && window.id === "monthly_spend"),
  );
  return { ...provider, usageLimits: { ...limits, windows } };
}

export function blockingUsageWindow(
  thread: RecoveryThread,
  resetMs: number,
  nowMs: number,
  providers: readonly ServerProvider[],
) {
  const provider = recoveryProvider(thread, providers, "capture");
  if (!provider) return undefined;
  const limits = provider.usageLimits;
  // Codex text rounds up to the next minute. Allow another 30s for relative
  // reset delays and clock skew (Claude also rounds to whole seconds).
  const distance = (window: (typeof limits.windows)[number]) => {
    const reset = Date.parse(window.resetsAt ?? "");
    return Number.isFinite(reset) ? Math.abs(reset - resetMs) : Infinity;
  };
  const windows = limits.windows.toSorted((a, b) => distance(a) - distance(b));
  const window = exhaustedUsageWindow(
    { ...provider, usageLimits: { ...limits, windows } },
    nowMs,
    thread.modelSelection.model,
  );
  if (!window || distance(window) > 90_000) return undefined;
  // Don't guess between equally plausible session and weekly limits.
  if (
    windows.some(
      (other) =>
        other.id !== window.id && other.usedPercent >= 100 && distance(other) === distance(window),
    )
  )
    return undefined;
  return { id: window.id, checkedAt: limits.checkedAt };
}

export function limitRecoveryDue(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  nowMs: number,
  providers: readonly ServerProvider[],
) {
  const recovery = thread.limitRecovery;
  if (!recovery) return false;
  const resetMs = Date.parse(recovery.resetAt);
  const snoozeMs = thread.snoozedUntil == null ? 0 : DateTime.toEpochMillis(thread.snoozedUntil);
  const limitSnooze = recovery.snooze && snoozeMs === resetMs;
  if (!limitSnooze && (!recovery.autoResume || snoozeMs > nowMs)) return false;
  if (resetMs <= nowMs) return recovery.autoResume;

  // Free windows alone say nothing about a depleted workspace or extra-usage balance.
  const blocked = recovery.blockingWindow;
  if (!blocked || !thread.latestRunCompletedAt) return false;
  const provider = recoveryProvider(thread, providers, "refill");
  if (!provider) return false;
  const limits = provider.usageLimits;
  return (
    Date.parse(limits.checkedAt) >
      Math.max(
        DateTime.toEpochMillis(thread.latestRunCompletedAt),
        Date.parse(blocked.checkedAt),
      ) &&
    limits.windows.some((window) => window.id === blocked.id && window.usedPercent < 100) &&
    !exhaustedUsageWindow(provider, nowMs, thread.modelSelection.model)
  );
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  providers: readonly ServerProvider[] = [],
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  if (
    !recovery.blockingWindow &&
    resetMs > nowMs &&
    thread.latestRunCompletedAt &&
    (recovery.autoResume || recovery.snooze)
  ) {
    const blocked = blockingUsageWindow(thread, resetMs, nowMs, providers);
    if (
      blocked &&
      Date.parse(blocked.checkedAt) > DateTime.toEpochMillis(thread.latestRunCompletedAt)
    ) {
      return {
        type: "thread.metadata.update",
        commandId: CommandId.make(`limit-capture:${deliveryIdentity}`),
        threadId: thread.id,
        limitRecovery: {
          runId: recovery.runId,
          resetAt: recovery.resetAt,
          autoResume: recovery.autoResume,
        },
      };
    }
  }
  if (!limitRecoveryDue(thread, nowMs, providers)) return null;
  if (!recovery.autoResume) {
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-wake:${deliveryIdentity}`),
      threadId: thread.id,
      limitRecovery: { runId: recovery.runId, resetAt: recovery.resetAt, snooze: false },
    };
  }
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

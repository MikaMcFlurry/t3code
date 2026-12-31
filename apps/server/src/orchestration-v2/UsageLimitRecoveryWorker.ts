import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import { availableAccountSelection } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AccountLimits from "./AccountLimits.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

// Only limits hit this recently move accounts, so turning the setting on never wakes old threads.
const ACCOUNT_SWITCH_WINDOW_MS = 10 * 60 * 1000;
// Workspace credit failures have their own bounded, persistent hold.
const UNKNOWN_RESET_HOLD_MS = 60 * 60 * 1000;

// The turn stopped at the limit, maybe mid-command; the new account must not blindly repeat it.
export const LIMIT_SWITCH_PROMPT =
  "Continue where you left off. Your last turn stopped at a usage limit, so this turn continues on another account with usage left. A command or other action the last turn started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

function reserveLogin(
  target: ProviderInstanceId,
  providers: readonly ServerProvider[],
  reserved: Set<ProviderInstanceId>,
) {
  reserved.add(target);
  const fingerprint = providers.find((entry) => entry.instanceId === target)?.usageLimits
    ?.credentialFingerprint;
  if (!fingerprint) return;
  for (const entry of providers) {
    if (entry.usageLimits?.credentialFingerprint === fingerprint) reserved.add(entry.instanceId);
  }
}

/** Continues a thread that just hit a usage limit on another account with usage left. */
export function limitSwitchCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: ServerSettingsValue;
    readonly nowMs: number;
    /** Accounts that hit a limit here until the given reset, whatever their stale bars say. */
    readonly limitedUntil: ReadonlyMap<ProviderInstanceId, number>;
    readonly reserved?: Set<ProviderInstanceId>;
    readonly attempted?: ReadonlySet<string>;
  },
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    input.nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) >
      ACCOUNT_SWITCH_WINDOW_MS ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > input.nowMs)
  )
    return null;
  const selection = thread.modelSelection;
  const next = availableAccountSelection({
    selection,
    providers: input.providers,
    limitedUntil: input.limitedUntil,
    reserved: input.reserved,
    now: input.nowMs,
    settings: input.settings,
    projectId: thread.projectId,
    exhausted: true,
    // An agent's thread runs the model it asked for; it would not know why another one answers.
    sameModelOnly: thread.createdBy === "agent",
  });
  const identity = `${thread.id}:${thread.latestRunId}`;
  if (next === null || input.attempted?.has(`limit-switch:${identity}`)) return null;
  if (input.reserved) reserveLogin(next.instanceId, input.providers, input.reserved);
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-switch:${identity}`),
    messageId: MessageId.make(`limit-switch:${identity}`),
    threadId: thread.id,
    manualContinuationOfRunId: thread.latestRunId,
    modelSelection: next,
    text: LIMIT_SWITCH_PROMPT,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    // Shown as a T3 Code notice, not as something the user typed.
    createdBy: "agent",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const flush = yield* AccountLimits.openCreditLedger;
  // A transient SQL error leaves the dirty entries queued for the next event or sweep.
  const flushCredits = flush.pipe(
    Effect.catch((error) =>
      Effect.logWarning("orchestration-v2.limit-recovery.credit-write-failed", { error }),
    ),
  );
  // A rejected switch falls back to waiting for the reset.
  const attemptedSwitches = new Set<string>();
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) => {
      if (
        event.type === "run-attempt.updated" &&
        event.payload.status === "completed" &&
        // Local commands also complete with timestamps. Only a provider start sets startedModes.
        event.payload.startedModes &&
        event.payload.startedAt &&
        event.payload.completedAt
      ) {
        AccountLimits.recordAccountRecovery(event.payload.providerInstanceId, {
          startedAtMs: DateTime.toEpochMillis(event.payload.startedAt),
          completedAtMs: DateTime.toEpochMillis(event.payload.completedAt),
        });
      }
      return event.type === "run-attempt.updated" && event.payload.status === "completed"
        ? due.invalidate.pipe(Effect.andThen(flushCredits))
        : affectsLimitRecovery(event)
          ? due.invalidate
          : Effect.void;
    }),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  yield* forkParked(
    Stream.runForEach(registry.streamChanges, (providers) =>
      Effect.sync(() => {
        AccountLimits.accountLimits(providers);
      }).pipe(Effect.andThen(due.invalidate), Effect.andThen(flushCredits)),
    ),
  );
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      switchAccountsSince: DateTime.makeUnsafe(nowMs - ACCOUNT_SWITCH_WINDOW_MS),
    });
    AccountLimits.expireAccountLimits(nowMs);
    const providers = candidates.length > 0 ? yield* registry.getProviders : [];
    for (const thread of candidates) {
      if (thread.lastErrorClass !== "usage_limit") continue;
      const instanceId = thread.latestRunProviderInstanceId;
      const failedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
      const provider = providers.find((entry) => entry.instanceId === instanceId);
      if (thread.workspaceOutOfCredits && provider) {
        AccountLimits.recordCreditFailure(instanceId, failedAtMs, provider);
        continue;
      }
      const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
      const resetAtMs = Number.isFinite(resetMs) ? resetMs : null;
      const untilMs = resetAtMs ?? failedAtMs + UNKNOWN_RESET_HOLD_MS;
      if (untilMs <= nowMs) continue;
      AccountLimits.recordAccountLimit(
        instanceId,
        { failedAtMs, resetAtMs, untilMs },
        provider?.usageLimits,
      );
    }
    const limitedUntil = AccountLimits.accountLimits(providers);
    yield* flushCredits;
    const reserved = new Set<ProviderInstanceId>();
    let acted = false;
    for (const thread of candidates) {
      // The failure still counts against its account after a picker change, but leave the new choice alone.
      if (thread.latestRunProviderInstanceId !== thread.modelSelection.instanceId) continue;
      const choice = {
        providers,
        settings: preferences,
        nowMs,
        limitedUntil,
        attempted: attemptedSwitches,
      };
      const switchCommand = preferences.fallbackToAvailableAccounts
        ? limitSwitchCommand(thread, { ...choice, reserved })
        : null;
      if (switchCommand !== null) {
        attemptedSwitches.add(switchCommand.commandId);
        acted = true;
        yield* threads.dispatch(switchCommand).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.account-switch-failed", {
              threadId: thread.id,
              cause,
            }),
          ),
        );
        continue;
      }
      // A reservation expires next tick. Do not arm a long snooze for that short wait.
      if (
        preferences.fallbackToAvailableAccounts &&
        reserved.size &&
        limitSwitchCommand(thread, choice)
      )
        continue;
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      if (command.type === "message.dispatch") {
        const target = thread.modelSelection.instanceId;
        if (reserved.has(target) || (limitedUntil.get(target) ?? 0) > nowMs) continue;
        reserveLogin(target, providers, reserved);
      }
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);

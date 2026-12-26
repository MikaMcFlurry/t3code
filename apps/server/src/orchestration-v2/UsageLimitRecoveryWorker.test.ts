import { assert, beforeEach, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import * as AccountLimits from "./AccountLimits.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import { LIMIT_SWITCH_PROMPT, limitSwitchCommand } from "./UsageLimitRecoveryWorker.ts";

beforeEach(AccountLimits.resetForTests);

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      databaseLayer,
      observedProjectionStore,
      ProviderRegistry.layerEmpty,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    projectId: ProjectId.make("project:limited"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claude_work"),
      model: "claude-opus-5-5",
    },
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunProviderInstanceId: ProviderInstanceId.make("claude_work"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(base), Layer.provide(SqlitePersistence.layerMemory));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          const delegation = {
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("59 seconds");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

const weeklyReset = Date.parse("2026-12-19T11:58:39Z");
const businessFailure = {
  failedAtMs: Date.parse("2026-12-14T06:17:00Z"),
  resetAtMs: weeklyReset,
  untilMs: weeklyReset,
};
const codexAccount = (
  id: string,
  checkedAt: string,
  usedPercent: number,
  resetAtMs = weeklyReset,
  rateLimitReachedType?: string,
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [{ slug: "gpt-6.1-sol", name: "Sol", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  usageLimits: codexRateLimitsToLimits({
    checkedAt,
    snapshot: {
      rateLimitReachedType: rateLimitReachedType ?? null,
      primary: { usedPercent: 0 },
      secondary: { usedPercent, resetsAt: resetAtMs / 1000 },
    },
  }),
});

const withSweeps = (
  initialUsage: number,
  test: (input: {
    readonly account: ServerProvider;
    readonly complete: (startedAtMs: number, provider: boolean) => Effect.Effect<void>;
    readonly publish: (usedPercent: number) => Effect.Effect<void>;
    readonly sweep: () => Effect.Effect<void>;
    readonly queries: () => number;
    readonly sql: SqlClient.SqlClient;
    readonly actions: string[];
  }) => Effect.Effect<void>,
  pickerChanged = false,
  contention = false,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const readings = yield* Queue.unbounded<readonly ServerProvider[]>();
    const read = (used: number, ms: number) =>
      codexAccount("codex", DateTime.formatIso(DateTime.makeUnsafe(ms)), used, nowMs + HOUR_MS);
    const account = read(initialUsage, nowMs);
    const candidate = {
      ...failedThread(1000, -HOUR_MS),
      latestRunProviderInstanceId: account.instanceId,
      modelSelection: {
        instanceId: pickerChanged ? ProviderInstanceId.make("another") : account.instanceId,
        model: "gpt-6.1-sol",
      },
    };
    let queries = 0;
    const actions: string[] = [];
    const other = { ...read(0, nowMs), instanceId: ProviderInstanceId.make("other") };
    const settings = {
      fallbackToAvailableAccounts: contention,
      autoResumeLimitedThreads: false,
      snoozeLimitedThreads: contention,
      providerInstances: { [other.instanceId]: { driver: other.driver, enabled: true } },
    };
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "limit-ledger-recovery" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { runEffectWorker: false, settings },
    );
    const layer = Layer.mergeAll(
      runtime,
      SqlitePersistence.layerMemory,
      Scheduler.layer,
      ProviderRegistry.layerEmpty,
      ServerSettings.layerTest(settings),
    );
    const sweep = () =>
      Effect.gen(function* () {
        const before = queries;
        yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
        yield* TestClock.adjust("5 seconds");
        assert.equal(queries, before + 1);
      });
    const complete = (startedAtMs: number, provider: boolean) =>
      Effect.gen(function* () {
        const payload = {
          status: "completed",
          providerInstanceId: account.instanceId,
          startedAt: DateTime.makeUnsafe(startedAtMs),
          completedAt: yield* DateTime.now,
        };
        yield* Queue.offer(events, {
          type: "run-attempt.updated",
          payload: {
            ...payload,
            providerTurnId: null,
            ...(provider
              ? { startedModes: { runtimeMode: "full-access", interactionMode: "default" } }
              : {}),
          },
        } as never);
        yield* Queue.offer(events, { type: "run.updated", payload } as never);
        yield* TestClock.adjust("5 seconds");
      });
    const publish = (usedPercent: number) =>
      Effect.gen(function* () {
        yield* Queue.offer(readings, [read(usedPercent, yield* Clock.currentTimeMillis)]);
        yield* TestClock.adjust("5 seconds");
      });
    yield* Effect.gen(function* () {
      yield* Layer.build(UsageLimitRecoveryWorker.layer).pipe(
        Effect.updateService(ProjectionStore.ProjectionStoreV2, (store) => ({
          ...store,
          getLimitRecoveryCandidates: ({ switchAccountsSince }) =>
            Effect.sync(() => {
              queries++;
              const row = { ...candidate, latestRunModel: candidate.modelSelection.model };
              if (!switchAccountsSince) return [];
              if (!contention) return [row];
              const second = { ...row, id: ThreadId.make("thread:second") };
              return queries === 1 ? [row, second] : [second];
            }),
          getLimitRecoveryWakeAt: () => Effect.succeed(null),
        })),
        Effect.updateService(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          getProviders: Effect.succeed(contention ? [account, other] : [account]),
          streamChanges: Stream.fromQueue(readings),
        })),
        Effect.updateService(Orchestrator.OrchestratorV2, (orchestrator) => ({
          ...orchestrator,
          streamReactorEvents: () => Stream.fromQueue(events),
          autoArmLimitRecovery: ({ threadId }) =>
            Effect.sync(() => {
              actions.push("arm:" + threadId);
            }),
        })),
        Effect.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
          ...threads,
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "message.dispatch") actions.push(command.threadId);
              return { sequence: 1, storedEvents: [] };
            }),
        })),
      );
      yield* TestClock.adjust(contention ? "1 second" : "5 seconds");
      assert.equal(queries, 1);
      yield* test({
        account,
        complete,
        publish,
        sweep,
        queries: () => queries,
        sql: yield* SqlClient.SqlClient,
        actions,
      });
    }).pipe(Effect.provide(layer));
  });

describe("limit recovery sweeps", () => {
  it.effect("wakes an idle sweep on a registry refill alone", () =>
    withSweeps(100, ({ publish, queries }) =>
      Effect.gen(function* () {
        yield* publish(0);
        assert.equal(queries(), 2);
      }),
    ),
  );

  it.effect("keeps observing refills after a failed ledger write", () =>
    withSweeps(100, ({ account, sql, publish }) =>
      Effect.gen(function* () {
        AccountLimits.recordCreditFailure(account.instanceId, nowMs, account);
        yield* sql`PRAGMA query_only = ON`.pipe(Effect.orDie);
        yield* publish(100);
        yield* sql`PRAGMA query_only = OFF`.pipe(Effect.orDie);
        yield* publish(0);
        assert.isFalse(AccountLimits.accountLimits([account]).has(account.instanceId));
      }),
    ),
  );

  it.effect("defers contention one tick without snoozing the second thread", () =>
    withSweeps(
      100,
      ({ actions }) =>
        Effect.gen(function* () {
          assert.deepEqual(actions, ["thread:limited"]);
          yield* TestClock.adjust("5 seconds");
          assert.deepEqual(actions, ["thread:limited", "thread:second"]);
        }),
      false,
      true,
    ),
  );

  it.effect("records the failed run's provider even when the picker changed", () =>
    withSweeps(
      0,
      ({ account }) =>
        Effect.sync(() => {
          const picker = { ...account, instanceId: ProviderInstanceId.make("another") };
          const limits = AccountLimits.accountLimits([account, picker]);
          assert.equal(limits.get(account.instanceId), nowMs + HOUR_MS);
          assert.isFalse(limits.has(picker.instanceId));
        }),
      true,
    ),
  );

  it.effect("ignores an overlapping run and does not resurrect a limit after a later success", () =>
    withSweeps(0, ({ account, complete, sweep }) =>
      Effect.gen(function* () {
        const limited = () => AccountLimits.accountLimits([account]).has(account.instanceId);
        assert.isTrue(limited());
        yield* complete(nowMs - 2000, true);
        assert.isTrue(limited());
        yield* complete(nowMs - 1000, true);
        assert.isTrue(limited());
        yield* complete(nowMs, true);
        assert.isFalse(limited());
        yield* sweep();
        assert.isFalse(limited());
      }),
    ),
  );

  it.effect("ignores a local command that completed without reaching the provider", () =>
    withSweeps(0, ({ account, complete }) =>
      Effect.gen(function* () {
        yield* complete(nowMs, false);
        assert.isTrue(AccountLimits.accountLimits([account]).has(account.instanceId));
      }),
    ),
  );

  it.effect.each([0, 100])(
    "observes the blocking window without sends (initial usage %i%%) and remembers the reset",
    (initial) =>
      withSweeps(initial, ({ account, publish, sweep }) =>
        Effect.gen(function* () {
          if (initial === 0) yield* publish(100);
          yield* publish(0);
          yield* sweep();
          assert.isFalse(AccountLimits.accountLimits([account]).has(account.instanceId));
        }),
      ),
  );
});

describe("AccountLimits", () => {
  it("ignores partial, unavailable and explicitly depleted reports despite free bars", () => {
    const at = "2026-12-14T06:18:00Z";
    const source = codexAccount("slot", "2026-12-14T06:16:00Z", 5);
    const fresh = codexAccount("slot", at, 6);
    AccountLimits.recordCreditFailure(source.instanceId, businessFailure.failedAtMs, source);
    const partial = applyUsageLimitsUpdate({
      previous: source.usageLimits,
      update: { windows: fresh.usageLimits!.windows },
      checkedAt: at,
    })!;
    for (const usageLimits of [
      partial,
      { ...fresh.usageLimits!, unavailable: { reason: "probeFailed" as const } },
      { ...fresh.usageLimits!, workspaceCreditsDepleted: true },
    ]) {
      assert.equal(
        AccountLimits.accountLimits([{ ...source, usageLimits }]).get(source.instanceId),
        businessFailure.failedAtMs + 24 * HOUR_MS,
      );
    }
  });

  it("expires even an unprobeable credit hold after 24 hours despite replay", () => {
    const account = codexAccount("proxy", "2026-12-14T06:16:00Z", 5);
    const { instanceId } = account;
    const { failedAtMs } = businessFailure;
    AccountLimits.recordCreditFailure(instanceId, failedAtMs, account);
    AccountLimits.expireAccountLimits(failedAtMs + 24 * HOUR_MS);
    AccountLimits.recordCreditFailure(instanceId, failedAtMs, account);
    assert.isFalse(AccountLimits.accountLimits([account]).has(instanceId));
  });

  it.each([
    ["codex", 20],
    ["claudeAgent", 5],
    ["codex", 100],
  ] as const)(
    "releases on fresh usable %s windows at %i percent without add-on credits",
    (driver, used) => {
      const account = {
        ...codexAccount("owner", "2026-12-14T06:18:00Z", used, businessFailure.failedAtMs + 1000),
        driver: ProviderDriverKind.make(driver),
      };
      AccountLimits.recordCreditFailure(account.instanceId, businessFailure.failedAtMs, account);
      assert.isFalse(AccountLimits.accountLimits([account]).has(account.instanceId));
    },
  );

  it.effect.each(["email", "fingerprint"])(
    "does not transfer a hold on %s change after restart or replay",
    (field) =>
      Effect.gen(function* () {
        const provider = codexAccount("slot", "2026-12-14T06:16:00Z", 5);
        const login = (email: string, credentialFingerprint: string) => ({
          ...provider,
          auth: { ...provider.auth, email },
          usageLimits: { ...provider.usageLimits!, credentialFingerprint },
        });
        const first = login("first@example.com", "first");
        const next =
          field === "email"
            ? login("next@example.com", "first")
            : login("first@example.com", "next");
        const flush = yield* AccountLimits.openCreditLedger;
        AccountLimits.recordCreditFailure(first.instanceId, businessFailure.failedAtMs, first);
        yield* flush;
        AccountLimits.resetForTests();
        const save = yield* AccountLimits.openCreditLedger;
        assert.isTrue(AccountLimits.accountLimits([first]).has(first.instanceId));
        AccountLimits.recordCreditFailure(next.instanceId, businessFailure.failedAtMs, next);
        assert.isFalse(AccountLimits.accountLimits([next]).has(next.instanceId));
        yield* save;
        AccountLimits.resetForTests();
        yield* AccountLimits.openCreditLedger.pipe(Effect.asVoid);
        assert.isFalse(AccountLimits.accountLimits([first]).has(first.instanceId));
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("retains a workspace credit failure across restarts until a confirmed refill", () =>
    Effect.gen(function* () {
      const account = codexAccount("workspace", "2026-12-14T06:16:00Z", 5);
      const { instanceId } = account;
      const flush = yield* AccountLimits.openCreditLedger;
      AccountLimits.recordCreditFailure(instanceId, businessFailure.failedAtMs, account);
      yield* flush;
      AccountLimits.resetForTests();
      const save = yield* AccountLimits.openCreditLedger;
      AccountLimits.expireAccountLimits(businessFailure.failedAtMs + 23 * HOUR_MS);
      assert.isTrue(AccountLimits.accountLimits([account]).has(instanceId));
      const funded = (checkedAt: string) => ({
        ...account,
        usageLimits: codexRateLimitsToLimits({
          checkedAt,
          snapshot: { credits: { hasCredits: true, unlimited: false } },
        }),
      });
      assert.isTrue(AccountLimits.accountLimits([funded("2026-12-14T06:16:00Z")]).has(instanceId));
      assert.isFalse(AccountLimits.accountLimits([funded("2026-12-15T05:30:00Z")]).has(instanceId));
      yield* save;
      AccountLimits.resetForTests();
      const saveAfterRestart = yield* AccountLimits.openCreditLedger;
      AccountLimits.recordCreditFailure(instanceId, businessFailure.failedAtMs, account);
      assert.isFalse(AccountLimits.accountLimits([account]).has(instanceId));
      const failedAt = businessFailure.failedAtMs + 48 * HOUR_MS;
      AccountLimits.recordCreditFailure(instanceId, failedAt, account);
      assert.isTrue(AccountLimits.accountLimits([account]).has(instanceId));
      yield* saveAfterRestart;
      AccountLimits.recordAccountRecovery(instanceId, {
        startedAtMs: failedAt + 1,
        completedAtMs: failedAt + 2,
      });
      assert.isFalse(AccountLimits.accountLimits([account]).has(instanceId));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it("does not recover while the same window is still full with a different reset", () => {
    const account = codexAccount("full", "2026-12-14T06:17:00Z", 100);
    AccountLimits.recordAccountLimit(account.instanceId, businessFailure);
    AccountLimits.accountLimits([account]);
    const moved = codexAccount("full", "2026-12-14T06:20:00Z", 100, weeklyReset + HOUR_MS);
    assert.equal(AccountLimits.accountLimits([moved]).get(account.instanceId), weeklyReset);
    const stale = codexAccount("full", "2026-12-14T06:19:00Z", 0);
    assert.equal(AccountLimits.accountLimits([stale]).get(account.instanceId), weeklyReset);
  });

  it.each([
    [-60_000, false],
    [120_000, false],
    [180_001, true],
  ] as const)(
    "matches exhausted windows with a reset offset of %i ms only within tolerance",
    (offset, stillLimited) => {
      const id = "codex";
      const account = codexAccount(id, "2026-12-14T06:17:00Z", 100, weeklyReset + offset);
      AccountLimits.recordAccountLimit(account.instanceId, businessFailure);
      AccountLimits.accountLimits([account]);
      const reset = codexAccount(id, "2026-12-14T06:18:00Z", 0);
      assert.equal(AccountLimits.accountLimits([reset]).has(account.instanceId), stillLimited);
    },
  );

  it.each([null, businessFailure.failedAtMs + HOUR_MS])(
    "keeps a newer failure with reset %s when an older window recovers",
    (resetAtMs) => {
      const id = "codex";
      const account = codexAccount(id, "2026-12-14T06:17:00Z", 100);
      AccountLimits.recordAccountLimit(account.instanceId, businessFailure);
      AccountLimits.accountLimits([account]);
      const newer = {
        failedAtMs: businessFailure.failedAtMs + 1000,
        resetAtMs,
        untilMs: businessFailure.failedAtMs + HOUR_MS,
      };
      AccountLimits.recordAccountLimit(account.instanceId, newer);
      const reset = codexAccount(id, "2026-12-14T06:18:00Z", 0);
      assert.equal(AccountLimits.accountLimits([reset]).get(account.instanceId), newer.untilMs);
      AccountLimits.recordAccountLimit(account.instanceId, businessFailure);
      assert.equal(AccountLimits.accountLimits([account]).get(account.instanceId), newer.untilMs);
    },
  );

  it("uses the provider start for failures recorded before and after a completion", () => {
    const account = codexAccount("limit-run", "2026-12-14T06:00:00Z", 50);
    const id = account.instanceId;
    const until = () => AccountLimits.accountLimits([account]).get(id);
    const earlier = {
      failedAtMs: businessFailure.failedAtMs - 1000,
      resetAtMs: null,
      untilMs: businessFailure.failedAtMs + HOUR_MS,
    };
    AccountLimits.recordAccountLimit(id, earlier);
    assert.equal(until(), earlier.untilMs);
    AccountLimits.recordAccountLimit(id, businessFailure);
    AccountLimits.recordAccountLimit(id, earlier);
    AccountLimits.recordAccountRecovery(id, {
      startedAtMs: businessFailure.failedAtMs - 1,
      completedAtMs: businessFailure.failedAtMs + 10,
    });
    assert.equal(until(), weeklyReset);
    AccountLimits.recordAccountRecovery(id, {
      startedAtMs: businessFailure.failedAtMs + 1,
      completedAtMs: businessFailure.failedAtMs + 5,
    });
    AccountLimits.recordAccountLimit(id, businessFailure);
    assert.isUndefined(until());
    AccountLimits.recordAccountLimit(id, {
      ...businessFailure,
      failedAtMs: businessFailure.failedAtMs + 2,
    });
    assert.equal(until(), weeklyReset);
  });

  it("requires a newer reading of the exhausted window and keeps a depleted workspace blocked", () => {
    const read = (at: string, used: number, reason?: string) =>
      codexAccount("limit-credits", at, used, weeklyReset, reason);
    const id = ProviderInstanceId.make("limit-credits");
    const until = (account: ServerProvider) => AccountLimits.accountLimits([account]).get(id);
    AccountLimits.recordAccountLimit(id, businessFailure);
    assert.equal(until(read("2026-12-14T06:18:00Z", 10)), weeklyReset);
    assert.equal(until(read("2026-12-14T06:19:00Z", 100)), weeklyReset);
    assert.equal(until(read("2026-12-14T06:18:00Z", 10)), weeklyReset);
    assert.equal(
      until(read("2026-12-14T06:20:00Z", 0, "workspace_member_credits_depleted")),
      weeklyReset,
    );
    assert.isUndefined(until(read("2026-12-14T06:21:00Z", 0)));
  });
});

describe("limitSwitchCommand", () => {
  const claude = (id: string, usedPercent: number): ServerProvider => ({
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-19T11:00:00.000Z",
    models: [{ slug: "claude-opus-5-5", name: "Opus 5.5", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-10-19T11:00:00.000Z",
      windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent }],
    },
  });
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    fallbackToAvailableAccounts: true,
    providerInstances: {
      [ProviderInstanceId.make("claude_work")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
      },
      [ProviderInstanceId.make("claude_personal")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
      },
    },
  };
  // The work account's bars are stale: the turn that just failed is the proof it is spent.
  const providers = [claude("claude_work", 40), claude("claude_personal", 20)];
  const input = { providers, settings, nowMs, limitedUntil: new Map<ProviderInstanceId, number>() };
  const justLimited = failedThread(60_000, -HOUR_MS);

  it("skips a reservation to switch to the next free account", () => {
    const spare = claude("spare", 30);
    const reserved = new Set([providers[1]!.instanceId]);
    const command = limitSwitchCommand(justLimited, {
      ...input,
      reserved,
      providers: [...providers, spare],
      settings: {
        ...settings,
        providerInstances: {
          ...settings.providerInstances,
          [spare.instanceId]: { driver: spare.driver, enabled: true },
        },
      },
    });
    assert.deepInclude(command, {
      modelSelection: { ...justLimited.modelSelection, instanceId: spare.instanceId },
    });
  });

  it("reserves aliases of the same credential together", () => {
    const alias = (id: string) => {
      const account = claude(id, 20);
      return {
        ...account,
        usageLimits: { ...account.usageLimits!, credentialFingerprint: "shared" },
      };
    };
    const options = {
      ...input,
      providers: [providers[0]!, alias("claude_personal"), alias("alias")],
      reserved: new Set<ProviderInstanceId>(),
    };
    assert.isNotNull(limitSwitchCommand(justLimited, options));
    assert.isNull(
      limitSwitchCommand({ ...justLimited, id: ThreadId.make("thread:second") }, options),
    );
  });

  it("reserves each target login once per sweep across different chats", () => {
    const reserved = new Set<ProviderInstanceId>();
    const another = { ...justLimited, id: ThreadId.make("thread:second") };
    assert.isNotNull(limitSwitchCommand(justLimited, { ...input, reserved }));
    assert.isNull(limitSwitchCommand(another, { ...input, reserved }));
    assert.isNotNull(limitSwitchCommand(another, { ...input, reserved: new Set() }));
  });

  it("preserves the failed run's options on a same-model account switch", () => {
    const selection = {
      ...justLimited.modelSelection,
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
    };
    assert.deepInclude(limitSwitchCommand({ ...justLimited, modelSelection: selection }, input), {
      modelSelection: { ...selection, instanceId: ProviderInstanceId.make("claude_personal") },
    });
  });

  it.each([
    "workspace_owner_credits_depleted",
    "workspace_member_credits_depleted",
    "workspace_owner_usage_limit_reached",
    "workspace_member_usage_limit_reached",
  ])("skips a workspace reporting %s despite free windows", (reason) => {
    const at = "2026-12-14T14:53:00Z";
    const source = codexAccount("codex-business-2", at, 100);
    const personal = codexAccount("codex", at, 0, weeklyReset, reason);
    const blocked = codexAccount("codex-business-3", "2026-12-14T06:17:00Z", 100);
    const recovered = codexAccount(
      "codex-business-3",
      "2026-12-14T06:32:00Z",
      0,
      Date.parse("2026-12-21T06:32:00Z"),
    );
    const selection = {
      instanceId: source.instanceId,
      model: "gpt-6.1-sol",
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    const thread = {
      ...justLimited,
      createdBy: "agent" as const,
      modelSelection: selection,
      latestRunCompletedAt: DateTime.makeUnsafe(at),
    };
    const accounts = [source, personal, recovered];
    const options = {
      providers: accounts,
      nowMs: Date.parse(at),
      settings: {
        ...settings,
        providerInstances: Object.fromEntries(
          accounts.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
        ),
      },
    };
    AccountLimits.recordAccountLimit(blocked.instanceId, businessFailure);
    const stale = AccountLimits.accountLimits([blocked]);
    assert.isNull(limitSwitchCommand(thread, { ...options, limitedUntil: stale }));
    const limitedUntil = AccountLimits.accountLimits(accounts);
    assert.deepInclude(limitSwitchCommand(thread, { ...options, limitedUntil }), {
      type: "message.dispatch",
      modelSelection: { ...selection, instanceId: recovered.instanceId },
    });
    AccountLimits.recordAccountLimit(blocked.instanceId, businessFailure);
    assert.isFalse(AccountLimits.accountLimits([blocked]).has(blocked.instanceId));
  });

  it("continues the same model on another account with usage left", () => {
    assert.deepInclude(limitSwitchCommand(justLimited, input), {
      type: "message.dispatch",
      manualContinuationOfRunId: RunId.make("run:limited"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claude_personal"),
        model: "claude-opus-5-5",
      },
      // A T3 Code notice, and a prompt that keeps the new account from repeating cut-off work.
      createdBy: "agent",
      creationSource: "server",
      text: LIMIT_SWITCH_PROMPT,
    });
  });

  it.each([
    ["the setting is off", justLimited, { ...input, settings: DEFAULT_SERVER_SETTINGS }],
    ["the limit was hit long ago", failedThread(HOUR_MS, -HOUR_MS), input],
    [
      "the other account hit its own limit here and has not reset",
      justLimited,
      {
        ...input,
        limitedUntil: new Map([[ProviderInstanceId.make("claude_personal"), nowMs + HOUR_MS]]),
      },
    ],
  ])("waits when %s", (_name, thread, options) => {
    assert.isNull(limitSwitchCommand(thread, options));
  });

  it("keeps an agent's thread on its model rather than another provider's", () => {
    const codex = codexAccount("codex", "2026-10-19T11:00:00Z", 0);
    const options = {
      ...input,
      providers: [claude("claude_work", 40), codex],
      settings: {
        ...settings,
        providerInstances: {
          ...settings.providerInstances,
          [codex.instanceId]: { driver: codex.driver, enabled: true },
        },
      },
    };
    assert.deepInclude(limitSwitchCommand(justLimited, options), {
      modelSelection: { instanceId: codex.instanceId, model: "gpt-6.1-sol" },
    });
    assert.isNull(limitSwitchCommand({ ...justLimited, createdBy: "agent" }, options));
  });
});

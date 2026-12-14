import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { blockingUsageWindow, limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const changes = yield* Queue.unbounded<readonly ServerProvider[]>();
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
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
      ProviderRegistry.layerEmpty,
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

      yield* Layer.build(UsageLimitRecoveryWorker.layer).pipe(
        Effect.updateService(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          streamChanges: Stream.fromQueue(changes),
        })),
      );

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
      yield* Queue.offer(changes, []);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.size(queries), 0);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    modelSelection: TEST_MODEL_SELECTION,
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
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
});

describe("early usage-limit recovery", () => {
  const thread = failedThread(HOUR_MS, -5 * 24 * HOUR_MS);
  const resetAt = thread.usageLimitResetAt!;
  const failedAt = DateTime.formatIso(thread.latestRunCompletedAt!);
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const weekly = {
    id: "secondary",
    label: "Weekly",
    kind: "weekly",
    usedPercent: 100,
    resetsAt: resetAt,
  } as const;
  const session = {
    id: "primary",
    label: "Session",
    kind: "session",
    usedPercent: 100,
    resetsAt: iso(nowMs + HOUR_MS),
  } as const;
  const provider: ServerProvider = {
    instanceId: TEST_PROVIDER_INSTANCE_ID,
    driver: TEST_PROVIDER_DRIVER,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: failedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: failedAt, windows: [session, weekly] },
  };
  it("matches the nearest full window despite provider rounding, within 90 seconds", () => {
    const target = Date.parse(resetAt);
    const match = (offset: number) =>
      blockingUsageWindow(thread, target, nowMs, [
        {
          ...provider,
          usageLimits: {
            checkedAt: failedAt,
            windows: [
              { ...session, resetsAt: iso(target + 89_000) },
              { ...weekly, resetsAt: iso(target + offset) },
            ],
          },
        },
      ]);
    assert.equal(match(-60_000)?.id, weekly.id);
    assert.equal(match(500)?.id, weekly.id);
    assert.equal(match(-91_000)?.id, session.id);
    assert.isDefined(match(-89_000));
    assert.isUndefined(blockingUsageWindow(thread, target + 91_000, nowMs, [provider]));
  });

  it.effect.each(["resume", "lag", "credits", "snooze", "manual", "manual-first"] as const)(
    "rechecks an armed recovery on provider changes (%s)",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const changes = yield* Queue.unbounded<readonly ServerProvider[]>();
        const lagging = scenario === "credits" || scenario === "lag";
        let reading: ServerProvider = {
          ...provider,
          usageLimits: lagging
            ? free
            : {
                checkedAt: failedAt,
                windows: [
                  session,
                  {
                    ...weekly,
                    resetsAt: iso(Date.parse(resetAt) - (scenario === "resume" ? 60_000 : 0)),
                  },
                ],
              },
        };
        let reads = 0;
        const registry = Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (empty) => ({
            ...empty,
            getProviders: Effect.sync(() => {
              reads++;
              return [reading];
            }),
            streamChanges: Stream.fromQueue(changes),
          })),
        ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
        const settings = {
          autoResumeLimitedThreads: scenario !== "snooze",
          snoozeLimitedThreads: true,
        };
        const runtime = ProviderReplayHarness.layerWithRegistry(
          { name: "limit-recovery-" + scenario },
          ProviderAdapterRegistry.layerSingle(
            makeCapturingCodexAdapter(yield* Ref.make<readonly CapturedTurn[]>([]), {
              response: "done",
              modelSelection: TEST_MODEL_SELECTION,
            }),
          ),
          { runEffectWorker: false, settings, providerRegistry: registry },
        );
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const at = thread.latestRunCompletedAt!;
          const run = makeRun(thread.id, thread.latestRunId!, at, {
            status: "failed",
            completedAt: at,
          });
          yield* sink.write({
            events: [
              threadCreatedEvent("recovery:thread", makeThread(thread.id, at), at),
              runEvent("recovery:run", "run.created", run, at),
              turnItemUpdatedEvent(
                "recovery:error",
                {
                  id: TurnItemId.make("recovery:error"),
                  threadId: thread.id,
                  runId: run.id,
                  type: "error",
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "failed",
                  title: null,
                  startedAt: at,
                  completedAt: at,
                  updatedAt: at,
                  failure: {
                    class: "usage_limit",
                    message: "Limit reached.",
                    code: null,
                    retryable: null,
                    resetAt,
                  },
                },
                at,
              ),
            ],
          });
          const manualUntil = iso(nowMs + HOUR_MS);
          const manualSnooze = orchestrator.dispatch({
            type: "thread.snooze",
            threadId: thread.id,
            commandId: CommandId.make("manual"),
            snoozedUntil: manualUntil,
          });
          if (scenario === "manual-first") yield* manualSnooze;
          yield* Layer.build(UsageLimitRecoveryWorker.layer);
          const projection = orchestrator.getThreadProjection(thread.id);
          yield* TestClock.adjust("10 seconds");
          const armed = (yield* projection).thread;
          assert.equal(armed.limitRecovery?.autoResume, settings.autoResumeLimitedThreads);
          assert.equal(armed.limitRecovery?.blockingWindow?.id, lagging ? undefined : weekly.id);
          if (scenario === "credits") {
            const before = reads;
            yield* Queue.offer(changes, [{ ...reading, version: "new", usageLimits: { ...free } }]);
            yield* TestClock.adjust("5 seconds");
            assert.equal(reads, before);
          }
          if (scenario === "lag") {
            yield* orchestrator.dispatch({
              type: "thread.unsnooze",
              reason: "user",
              threadId: thread.id,
              commandId: CommandId.make("wake"),
            });
            yield* TestClock.adjust("5 seconds");
            reading = {
              ...provider,
              usageLimits: { checkedAt: iso(nowMs + 10_000), windows: [weekly] },
            };
            yield* Queue.offer(changes, [reading]);
            yield* TestClock.adjust("10 seconds");
            const backfilled = (yield* projection).thread;
            assert.isNull(backfilled.snoozedUntil);
            const captured = backfilled.limitRecovery;
            assert.deepEqual(captured?.blockingWindow, {
              id: weekly.id,
              checkedAt: iso(nowMs + 10_000),
            });
            yield* TestClock.adjust("5 seconds");
            assert.equal((yield* projection).thread.limitRecovery?.requestId, captured?.requestId);
          }
          if (scenario === "manual") yield* manualSnooze;
          reading = {
            ...provider,
            usageLimits: { ...free, checkedAt: iso(yield* Clock.currentTimeMillis) },
          };
          yield* Queue.offer(changes, [reading]);
          yield* TestClock.adjust("10 seconds");
          const after = yield* projection;
          const resumes = scenario === "resume" || scenario === "lag";
          assert.lengthOf(after.runs, resumes ? 2 : 1);
          if (resumes) assert.equal(after.runs.at(-1)?.status, "starting");
          if (scenario === "manual" || scenario === "manual-first" || scenario === "credits") {
            assert.equal(
              DateTime.formatIso(after.thread.snoozedUntil!),
              scenario === "credits" ? resetAt : manualUntil,
            );
          } else {
            assert.isNull(after.thread.snoozedUntil);
          }
        }).pipe(
          Effect.provide(
            Layer.mergeAll(runtime, registry, Scheduler.layer, ServerSettings.layerTest(settings)),
          ),
        );
      }),
  );

  const recovery = {
    runId: thread.latestRunId!,
    resetAt,
    autoResume: true,
    snooze: true,
    blockingWindow: blockingUsageWindow(thread, Date.parse(resetAt), nowMs, [provider]),
  };
  const armed = { ...thread, limitRecovery: recovery, snoozedUntil: DateTime.makeUnsafe(resetAt) };
  const reset = { ...weekly, usedPercent: 0, resetsAt: iso(nowMs + 7 * 24 * HOUR_MS) };
  const free = { checkedAt: iso(nowMs), windows: [{ ...session, usedPercent: 20 }, reset] };
  const refreshed = { ...provider, usageLimits: free };
  const check = (
    reading: ServerProvider,
    candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = armed,
    at = nowMs,
  ) => limitRecoveryCommand(candidate, true, at, true, [reading]);

  it("resumes through its own snooze once and cannot reuse the reset after another failure", () => {
    const resume = check(refreshed);
    assert.equal(resume?.type, "message.dispatch");
    const later = { ...provider, usageLimits: { ...free, checkedAt: iso(nowMs + 1) } };
    assert.equal(check(later, armed, nowMs + 1)?.commandId, resume?.commandId);
    const retry = { ...failedThread(0, -5 * 24 * HOUR_MS), latestRunId: RunId.make("run:retry") };
    const next = {
      ...retry,
      limitRecovery: {
        ...recovery,
        runId: retry.latestRunId,
        blockingWindow: blockingUsageWindow(retry, Date.parse(resetAt), nowMs, [refreshed]),
      },
    };
    assert.isNull(check(later, next, nowMs + 1));
  });

  it("does not mistake free windows for a credit refill or a different window for the blocker", () => {
    const creditFailure = { ...armed, limitRecovery: { ...recovery, blockingWindow: undefined } };
    assert.isNull(check(refreshed, creditFailure));
    assert.isNull(check(provider, creditFailure));
    assert.isNull(check({ ...provider, usageLimits: { ...free, windows: [session, reset] } }));
    assert.isNull(
      check({ ...provider, usageLimits: { ...free, windows: [{ ...session, usedPercent: 0 }] } }),
    );
    assert.isNull(check({ ...refreshed, instanceId: ProviderInstanceId.make("other") }));
  });

  it("captures one of two full windows sharing a reset and resumes only once both refill", () => {
    const model = { ...weekly, id: "weekly_pool", label: "Weekly pool" };
    const shared = {
      ...provider,
      usageLimits: { ...provider.usageLimits!, windows: [weekly, model] },
    };
    const blockingWindow = blockingUsageWindow(thread, Date.parse(resetAt), nowMs, [shared]);
    assert.isDefined(blockingWindow);
    const candidate = { ...armed, limitRecovery: { ...recovery, blockingWindow } };
    const reading = (modelPercent: number) => ({
      ...provider,
      usageLimits: {
        ...free,
        windows: [reset, { ...model, ...reset, id: model.id, usedPercent: modelPercent }],
      },
    });
    assert.isNull(check(reading(100), candidate));
    assert.equal(check(reading(0), candidate)?.type, "message.dispatch");
  });

  it("allows a refilled Claude plan even when the extra usage budget is spent", () => {
    const claude = {
      ...refreshed,
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        ...free,
        windows: [
          { ...reset, id: "seven_day" },
          { id: "monthly_spend", kind: "monthly", label: "Monthly spend", usedPercent: 100 },
        ],
      },
    } as const;
    assert.equal(
      check(claude, {
        ...armed,
        limitRecovery: {
          ...recovery,
          blockingWindow: { id: "seven_day", checkedAt: failedAt },
        },
      })?.type,
      "message.dispatch",
    );
  });

  it("rejects stale readings and respects a later manual snooze even at the same time", () => {
    const stale = { ...free, checkedAt: iso(nowMs - 2 * HOUR_MS) };
    assert.isNull(check({ ...provider, usageLimits: stale }));
    const manual = { ...armed, limitRecovery: { ...recovery, snooze: false } };
    assert.isNull(check(refreshed, manual));
  });
});

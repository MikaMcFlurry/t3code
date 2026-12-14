import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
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
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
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
      assert.equal(yield* Queue.take(queries), 100_000);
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
    assert.isNull(check({ ...provider, usageLimits: { ...free, windows: [session, reset] } }));
    assert.isNull(
      check({ ...provider, usageLimits: { ...free, windows: [{ ...session, usedPercent: 0 }] } }),
    );
    assert.isNull(check({ ...refreshed, instanceId: ProviderInstanceId.make("other") }));
  });

  it("rejects stale readings and respects a later manual snooze even at the same time", () => {
    const stale = { ...free, checkedAt: iso(nowMs - 2 * HOUR_MS) };
    assert.isNull(check({ ...provider, usageLimits: stale }));
    const manual = { ...armed, limitRecovery: { ...recovery, snooze: false } };
    assert.isNull(check(refreshed, manual));
  });
});

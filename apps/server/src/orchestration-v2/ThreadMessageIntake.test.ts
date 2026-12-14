// oxlint-disable effecttsgo/node-builtin-import -- seeds and reads attachment files synchronously to assert what intake stored
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ProviderRegistry.layerEmpty),
);

/** Like ThreadManagement.dispatch, applies the account choice before the command is decided. */
const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) =>
  (
    command: OrchestrationV2ServerCommand,
    options?: ThreadManagementService.ThreadManagementDispatchOptions,
  ) =>
    Effect.gen(function* () {
      const modelSelection =
        command.type === "message.dispatch" && options?.resolveModelSelection !== undefined
          ? yield* options.resolveModelSelection(command)
          : undefined;
      captured.push(
        modelSelection === undefined || command.type !== "message.dispatch"
          ? command
          : { ...command, modelSelection },
      );
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      });
    });

const makeIntakeBase = () =>
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-message-intake" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  );
const layerAccountThreads = (
  handlers: Pick<
    ThreadManagementService.ThreadManagementServiceShape,
    "dispatch" | "getThreadSnapshotWindow" | "getLatestLimitSwitch"
  >,
) =>
  Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
      ThreadManagementService.ThreadManagementService.of({ ...threads, ...handlers }),
    ),
  ).pipe(Layer.provide(makeIntakeBase()));

const layerAccounts = (providers: ReadonlyArray<ServerProvider>) =>
  Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (registry) =>
      ProviderRegistry.ProviderRegistry.of({
        ...registry,
        getProviders: Effect.succeed(providers),
      }),
    ),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty));

function makeIntakeRuntime(captured: Array<OrchestrationV2ServerCommand>) {
  const baseRuntime = makeIntakeBase();
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of({
        ...threads,
        dispatch: (command) => {
          captured.push(command);
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Stop after intake",
            }),
          );
        },
      });
    }),
  ).pipe(Layer.provide(baseRuntime));
  return Layer.merge(baseRuntime, decoratedThreads);
}

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-answer");
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:answer:thread", makeThread(threadId, now), now)],
      });
      yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-1"),
        threadId,
        requestId: RuntimeRequestId.make("request-1"),
        answers: { q: ["Selected option"] },
        attachmentsByQuestionId: {
          q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));

    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-ambiguous");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const result = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:ambiguous:thread", makeThread(threadId, now), now)],
      });
      return yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-ambiguous"),
        threadId,
        requestId: RuntimeRequestId.make("request-ambiguous"),
        answers: { q: ["one"] },
        attachmentsByQuestionId: {
          q: [
            {
              type: "image",
              id: pendingId,
              name: "screen.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
          ],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));

    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const threadId = ThreadId.make("thread-guest");
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const guestThread = makeThread(threadId, now, {
      guestShare: {
        id: GuestShareId.make("share:guest-files"),
        host: "guest.example.test",
        createdAt: nowIso,
        expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 24 })),
        guestName: "Guest",
        messages: [
          {
            id: guestMessageId,
            text: "",
            status: "pending",
            submittedAt: nowIso,
            attachments: [guestFile],
          },
        ],
      },
    });

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:guest:thread", guestThread, now)],
      });
      const send = dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("send-guest-message"),
        threadId,
        messageId: MessageId.make("message-guest"),
        guestMessageId,
        text: "",
        attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.flip);

      yield* send;
      expect(captured).toMatchObject([{ type: "message.dispatch", attachments: [guestFile] }]);

      yield* sink.write({
        events: [
          {
            id: EventId.make("intake:guest:deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: { ...guestThread, deletedAt: now },
          },
        ],
      });
      expect((yield* send)._tag).toBe("AttachmentClaimError");
      expect(captured).toHaveLength(1);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-sign-out-edit");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const config = yield* ServerConfig.ServerConfig;
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const attachedRunId = RunId.make("attached");
      const bareRunId = RunId.make("bare");
      const attachedMessageId = MessageId.make("attached");
      const bareMessageId = MessageId.make("bare");
      const thread = makeThread(threadId, now);
      yield* sink.write({
        events: [
          threadCreatedEvent("intake:logout:thread", thread, now),
          messageUpdatedEvent(
            "intake:logout:msg:attached",
            makeMessage(threadId, attachedMessageId, now, {
              runId: attachedRunId,
              role: "user",
              text: "first",
              attachments: [image],
            }),
            now,
          ),
          messageUpdatedEvent(
            "intake:logout:msg:bare",
            makeMessage(threadId, bareMessageId, now, {
              runId: bareRunId,
              role: "user",
              text: "second",
              attachments: [],
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:attached",
            "run.created",
            makeRun(threadId, attachedRunId, now, {
              ordinal: 1,
              userMessageId: attachedMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:bare",
            "run.created",
            makeRun(threadId, bareRunId, now, {
              ordinal: 2,
              userMessageId: bareMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
        ],
      });
      // Record an accepted command receipt for a run that already left the queue.
      yield* sink.commitCommand({
        commandId: CommandId.make("edit-replayed-false"),
        commandType: "queued-run.edit",
        threadId,
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("intake:logout:replayed-receipt"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
      });

      // The edit omits `attachments`, as an older client's does, so the queued ones stay.
      const edit = (run: string, managesProviders: boolean) =>
        dispatchCommand(
          {
            type: "queued-run.edit",
            commandId: CommandId.make(`edit-${run}-${managesProviders}`),
            threadId,
            runId: RunId.make(run),
            text: " /LOGOUT ",
          },
          { managesProviders },
        ).pipe(Effect.flip);

      expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
      expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
      expect(captured).toEqual([]);
      yield* edit("attached", false);
      yield* edit("bare", true);
      // A retry of an accepted edit reaches its receipt after its run left the queue.
      yield* edit("replayed", false);
      // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
      expect(captured).toMatchObject([
        { runId: "attached", attachments: [image] },
        { runId: "bare" },
        { runId: "replayed" },
      ]);
      expect(captured[1]).not.toHaveProperty("attachments");
      expect(captured[2]).not.toHaveProperty("attachments");
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "a retried attachment send reports the original rejection, not a request id conflict",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread-rejected-send"), now);
      const commandId = CommandId.make("send-rejected");
      const result = yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("intake:rejected-send:thread", thread, now)],
        });
        // The first attempt was refused by dispatch: a rejected receipt, no message and no run.
        yield* sink.commitRejectedCommand({
          commandId,
          threadId: thread.id,
          commandType: "message.dispatch",
          rejectedAt: now,
          error: "The original reason.",
        });
        const send = yield* ThreadMessageIntake.makeAttachmentSender;
        return yield* send({
          retryable: true,
          projectId: thread.projectId,
          threadId: thread.id,
          commandId,
          messageId: MessageId.make("message-rejected-send"),
          text: "",
          attachments: [],
          mode: "auto",
          createdBy: "agent",
          creationSource: "mcp",
        }).pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-message-intake-rejected-send" },
            ProviderAdapterRegistry.layerFromAdapters([]),
            { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
          ),
        ),
      );

      expect(result._tag).not.toBe("AttachmentSendConflictError");
      expect(result.message).toContain("The original reason.");
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("replays an accepted queued-run.edit receipt even after its pending upload expires", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread-edit-replay"), now);
    const commandId = CommandId.make("edit-replay-pending");
    const pendingUpload = {
      type: "image" as const,
      id: ChatAttachmentId.make(createPendingAttachmentId()!),
      name: "expired.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const { replayed, missing } = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:edit-replay:thread", thread, now)],
      });
      yield* sink.commitCommand({
        commandId,
        commandType: "queued-run.edit",
        threadId: thread.id,
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("intake:edit-replay:event"),
            type: "thread.metadata-updated",
            threadId: thread.id,
            occurredAt: now,
            payload: thread,
          },
        ],
      });
      const edit = (id: CommandId) =>
        dispatchCommand({
          type: "queued-run.edit",
          commandId: id,
          threadId: thread.id,
          runId: RunId.make("queued-edit-replay"),
          text: "edited",
          attachments: [pendingUpload],
        });
      return {
        replayed: yield* edit(commandId),
        missing: yield* edit(CommandId.make("edit-missing-pending")).pipe(Effect.flip),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-message-intake-edit-replay" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
      ),
    );

    expect(replayed.replayed).toBe(true);
    expect(replayed.storedEvents.map((entry) => entry.event.id)).toEqual([
      EventId.make("intake:edit-replay:event"),
    ]);
    expect(missing._tag).toBe("AttachmentClaimError");
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends on another account of the same provider when the chosen one is out of usage", () =>
  Effect.gen(function* () {
    const claude = (id: string, usedPercent: number): ServerProvider => ({
      instanceId: ProviderInstanceId.make(id),
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-09-13T00:00:00.000Z",
      models: [{ slug: "claude-opus-5-5", name: "Opus 5.5", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-09-13T00:00:00.000Z",
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent,
            resetsAt: "2099-01-01T00:00:00.000Z",
          },
        ],
      },
    });
    const captured: OrchestrationV2ServerCommand[] = [];
    const selection = {
      instanceId: ProviderInstanceId.make("claude_work"),
      model: "claude-opus-5-5",
    };
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-limited"),
      threadId: ThreadId.make("thread-limited"),
      messageId: MessageId.make("message-limited"),
      text: "go",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerAccountThreads({
            dispatch: layerFailingDispatchHandler(captured),
            getThreadSnapshotWindow: () =>
              Effect.succeed({
                projection: {
                  thread: {
                    projectId: ProjectId.make("project-limited"),
                    modelSelection: selection,
                  },
                },
              } as never),
            getLatestLimitSwitch: () => Effect.succeed(null),
          }),
          layerAccounts([claude("claude_work", 100), claude("claude_personal", 30)]),
          ServerSettings.layerTest({
            fallbackToAvailableAccounts: true,
            providerInstances: Object.fromEntries(
              ["claude_work", "claude_personal"].map((id) => [
                ProviderInstanceId.make(id),
                { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
              ]),
            ),
          }),
        ),
      ),
      Effect.result,
    );
    expect(captured[0]).toMatchObject({
      modelSelection: { instanceId: "claude_personal", model: "claude-opus-5-5" },
    });
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("goes back to the account a usage-limit switch left once it has usage again", () =>
  Effect.gen(function* () {
    const claude = (id: string, usedPercent: number, resetsAt: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make(id),
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-09-13T00:00:00.000Z",
      models: [{ slug: "claude-opus-5-5", name: "Opus 5.5", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-09-13T00:00:00.000Z",
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent, resetsAt }],
      },
    });
    const at = (id: string) => ({
      instanceId: ProviderInstanceId.make(id),
      model: "claude-opus-5-5",
    });
    const send = Effect.fnUntraced(function* (input: {
      readonly current: ReturnType<typeof at>;
      readonly webResetsAt: string;
      readonly dispatchMode?: "start_immediately" | "steer_active";
      readonly deliveryIntent?: "auto" | "steer" | "restart";
      readonly busy?: boolean;
    }) {
      const captured: OrchestrationV2ServerCommand[] = [];
      yield* dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("send-after-switch"),
        threadId: ThreadId.make("thread-switched"),
        messageId: MessageId.make("message-after-switch"),
        text: "next",
        attachments: [],
        dispatchMode: { type: input.dispatchMode ?? "start_immediately" },
        ...(input.deliveryIntent === undefined ? {} : { deliveryIntent: input.deliveryIntent }),
        createdBy: "user",
        creationSource: "web",
      } as OrchestrationV2Command).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerAccountThreads({
              dispatch: layerFailingDispatchHandler(captured),
              getThreadSnapshotWindow: () =>
                Effect.succeed({
                  projection: {
                    thread: {
                      projectId: ProjectId.make("project-switched"),
                      modelSelection: input.current,
                    },
                  },
                } as never),
              getLatestLimitSwitch: () =>
                Effect.succeed({
                  origin: at("claude_web"),
                  originResetAt: "1969-12-31T00:00:00.000Z",
                  originLimitedAt: "1969-12-30T23:00:00.000Z",
                  switchedTo: at("claude_support"),
                  busy: input.busy ?? false,
                }),
            }),
            layerAccounts([
              claude("claude_web", 100, input.webResetsAt),
              claude("claude_support", 40, "2099-01-01T00:00:00.000Z"),
              claude("claude_gmail", 10, "2099-01-01T00:00:00.000Z"),
            ]),
            ServerSettings.layerTest({
              fallbackToAvailableAccounts: true,
              providerInstances: Object.fromEntries(
                ["claude_web", "claude_support", "claude_gmail"].map((id) => [
                  ProviderInstanceId.make(id),
                  { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                ]),
              ),
            }),
          ),
        ),
        Effect.result,
      );
      return captured[0] as { readonly modelSelection?: { readonly instanceId: string } };
    });
    // The test clock starts at the epoch.
    const reset = "1969-12-31T00:00:00.000Z";
    const notYet = "2099-01-01T00:00:00.000Z";

    // The 5-hour window of the account the thread left has reset: the next turn goes back.
    expect(
      (yield* send({ current: at("claude_support"), webResetsAt: reset })).modelSelection,
    ).toMatchObject({ instanceId: "claude_web" });
    // Still out of usage there: stay.
    expect(
      (yield* send({ current: at("claude_support"), webResetsAt: notYet })).modelSelection,
    ).toBeUndefined();
    // The user picked another account since the switch: their choice wins.
    expect(
      (yield* send({ current: at("claude_gmail"), webResetsAt: reset })).modelSelection,
    ).toBeUndefined();
    // A running or queued turn is never moved, whatever the send resolves to.
    expect(
      (yield* send({ current: at("claude_support"), webResetsAt: reset, busy: true }))
        .modelSelection,
    ).toBeUndefined();
    expect(
      (yield* send({ current: at("claude_support"), webResetsAt: reset, deliveryIntent: "steer" }))
        .modelSelection,
    ).toBeUndefined();
    // Steering the running turn never moves it.
    expect(
      (yield* send({
        current: at("claude_support"),
        webResetsAt: reset,
        dispatchMode: "steer_active",
      })).modelSelection,
    ).toBeUndefined();
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "decides a send's account under the dispatch lock, after a send that got there first",
  () =>
    Effect.gen(function* () {
      const claude = (id: string, usedPercent: number, resetsAt: string): ServerProvider => ({
        instanceId: ProviderInstanceId.make(id),
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-09-13T00:00:00.000Z",
        models: [
          { slug: "claude-opus-5-5", name: "Opus 5.5", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: "2026-09-13T00:00:00.000Z",
          windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent, resetsAt }],
        },
      });
      const at = (id: string) => ({
        instanceId: ProviderInstanceId.make(id),
        model: "claude-opus-5-5",
      });
      const threadId = ThreadId.make("thread-concurrent");
      // The thread was moved to claude_support by a usage-limit switch; claude_web has reset.
      const state = { selection: at("claude_support"), busy: false };
      const lock = yield* KeyedLock.make<ThreadId>();
      const firstHoldsLock = yield* Deferred.make<void>();
      const secondWaiting = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const decided = new Map<string, string>();
      // Mirrors the orchestrator: the account is chosen and the run committed under the lock.
      const dispatch = (
        command: OrchestrationV2ServerCommand,
        options?: ThreadManagementService.ThreadManagementDispatchOptions,
      ) =>
        Effect.gen(function* () {
          if (command.type !== "message.dispatch") return yield* Effect.die("unexpected command");
          if (command.messageId === "message-second")
            yield* Deferred.succeed(secondWaiting, undefined);
          return yield* lock.withLock(
            command.threadId,
            Effect.gen(function* () {
              const chosen =
                (yield* options?.resolveModelSelection?.(command) ?? Effect.undefined) ??
                command.modelSelection ??
                state.selection;
              decided.set(command.messageId, chosen.instanceId);
              if (command.messageId === "message-first") {
                yield* Deferred.succeed(firstHoldsLock, undefined);
                yield* Deferred.await(releaseFirst);
              }
              // The run starts on the chosen account and keeps the thread busy.
              state.selection = chosen;
              state.busy = true;
              return { sequence: 1, storedEvents: [] };
            }),
          );
        });
      const send = (messageId: string, modelSelection?: ReturnType<typeof at>) =>
        dispatchCommand({
          type: "message.dispatch",
          commandId: CommandId.make(`command-${messageId}`),
          threadId,
          messageId: MessageId.make(messageId),
          text: "go",
          attachments: [],
          ...(modelSelection === undefined ? {} : { modelSelection }),
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
      const layer = Layer.mergeAll(
        layerAccountThreads({
          dispatch,
          getThreadSnapshotWindow: () =>
            Effect.sync(
              () =>
                ({
                  projection: {
                    thread: {
                      projectId: ProjectId.make("project-concurrent"),
                      modelSelection: state.selection,
                    },
                  },
                }) as never,
            ),
          getLatestLimitSwitch: () =>
            Effect.sync(() => ({
              origin: at("claude_web"),
              originResetAt: "1969-12-31T00:00:00.000Z",
              originLimitedAt: "1969-12-30T23:00:00.000Z",
              switchedTo: at("claude_support"),
              busy: state.busy,
            })),
        }),
        layerAccounts([
          claude("claude_web", 100, "1969-12-31T00:00:00.000Z"),
          claude("claude_support", 40, "2099-01-01T00:00:00.000Z"),
          claude("claude_gmail", 10, "2099-01-01T00:00:00.000Z"),
        ]),
        ServerSettings.layerTest({
          fallbackToAvailableAccounts: true,
          providerInstances: Object.fromEntries(
            ["claude_web", "claude_support", "claude_gmail"].map((id) => [
              ProviderInstanceId.make(id),
              { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
            ]),
          ),
        }),
      );
      yield* Effect.gen(function* () {
        // The user picks claude_gmail; while that send holds the lock, a second send arrives.
        const first = yield* Effect.forkChild(send("message-first", at("claude_gmail")));
        yield* Deferred.await(firstHoldsLock);
        const second = yield* Effect.forkChild(send("message-second"));
        yield* Deferred.await(secondWaiting);
        yield* Deferred.succeed(releaseFirst, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
      }).pipe(Effect.provide(layer));
      expect(decided.get("message-first")).toBe("claude_gmail");
      // Read before the lock, the second send saw the stale switch and went back to claude_web
      // behind the user's choice. Under the lock it sees the first send's run and stays.
      expect(decided.get("message-second")).toBe("claude_gmail");
    }).pipe(Effect.provide(layerIntakeTest)),
);

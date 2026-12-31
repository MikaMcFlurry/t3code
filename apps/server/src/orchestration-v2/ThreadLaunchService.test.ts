import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly providers?: readonly ServerProvider[];
  readonly git?: Pick<
    GitWorkflow.GitWorkflowService["Service"],
    "createWorktree" | "fetchWorktreeBaseCommit"
  >;
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(
      options.providers?.map(({ instanceId }) => ({ ...codexAdapter, instanceId })) ?? [
        codexAdapter,
      ],
    ),
    providerRegistry: Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
        ...registry,
        getProviders: Effect.succeed(options.providers ?? []),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const overrides = Layer.mergeAll(
    Layer.effect(
      GitWorkflow.GitWorkflowService,
      Effect.map(GitWorkflow.GitWorkflowService, (service) =>
        GitWorkflow.GitWorkflowService.of({ ...service, ...options.git }),
      ),
    ),
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.orDie),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return {
    setupCalls,
    layer: Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides))),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal((yield* readRan).trimEnd(), "create");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done", keepsWorktree: true },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped", keepsWorktree: false },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
            keepsWorktree: thread.worktreePath !== null,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const launchInExistingTaskFolder = <E>(
  prefix: string,
  run: (folder: {
    readonly projectPath: string;
    readonly api: string;
    readonly branch: string;
    readonly current: (cwd: string) => Effect.Effect<string>;
  }) => Effect.Effect<
    void,
    E,
    ThreadLaunch.ThreadLaunchService | ThreadManagement.ThreadManagementService
  >,
) =>
  withGitRepo(prefix, ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["clone", repo, "api"] });
      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const branch = "t3/aaaa1111";
        const plan = yield* folders.plan({ projectId });
        assert(plan !== null);
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const current = (cwd: string) =>
          git.execute({ operation: "launch-test", cwd, args: ["branch", "--show-current"] }).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
            Effect.orDie,
          );
        yield* run({
          projectPath: taskFolder.projectPath,
          api: taskFolder.repositories[0]!.worktreePath,
          branch,
          current,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("an existing task folder moves every checkout and its threads to the new branch", () =>
  launchInExistingTaskFolder("launch-existing-folder-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const siblingId = ThreadId.make("thread:api-sibling");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("sibling:create"),
        threadId: siblingId,
        projectId,
        title: "API",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: api,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-folder",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: projectPath, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(projectPath), "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(
        (yield* threads.getThreadProjection(siblingId)).thread.branch,
        "generated-branch",
      );
    }),
  ),
);

it.live("a thread on one checkout of a task folder renames only that checkout", () =>
  launchInExistingTaskFolder("launch-existing-nested-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-nested",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: api, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(yield* current(projectPath), branch);
    }),
  ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "t3/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "t3/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "t3/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { branchNamingMode: "custom" },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);
it.effect("an MCP attachment send moves off an account that is out of usage", () => {
  const personal = {
    instanceId: ProviderInstanceId.make("codex_personal"),
    model: modelSelection.model,
  } as const;
  const codex = (instanceId: ProviderInstanceId, usedPercent: number): ServerProvider => ({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-13T00:00:00.000Z",
    models: [
      { slug: modelSelection.model, name: "GPT-5.1 Codex", isCustom: false, capabilities: null },
    ],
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
  const harness = makeLaunchFixture({
    workspaceRoot: process.cwd(),
    providers: [codex(modelSelection.instanceId, 100), codex(personal.instanceId, 20)],
    serverSettings: {
      fallbackToAvailableAccounts: true,
      providerInstances: {
        [modelSelection.instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        [personal.instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    },
  });
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-send-limited-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const created = yield* launches.launch(
      launchInput({ command: "command:mcp-send:setup", thread: "thread:mcp-send:limited" }),
    );
    assert.equal(created.projection.thread.modelSelection.instanceId, modelSelection.instanceId);
    const pendingId = createPendingAttachmentId();
    assert.isNotNull(pendingId);
    const attachment: ChatAttachment = {
      type: "image",
      id: ChatAttachmentId.make(pendingId),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const pendingPath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment,
    });
    assert.isNotNull(pendingPath);
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(pendingPath, new Uint8Array([1, 2, 3, 4]));

    // The path t3_thread_send_attachments takes.
    const sendAttachments = yield* ThreadMessageIntake.makeAttachmentSender;
    const sent = yield* sendAttachments({
      retryable: false,
      commandId: CommandId.make("command:mcp-send:attachments"),
      projectId,
      threadId: created.threadId,
      messageId: MessageId.make("message:mcp-send:attachments"),
      text: "",
      attachments: [attachment],
      mode: "auto",
      createdBy: "agent",
      creationSource: "mcp",
    });
    // Another account of the same model, as the agent picked it.
    assert.deepEqual(sent.run.modelSelection, personal);
    assert.isTrue("message" in sent);
    if (!("message" in sent)) return;
    assert.equal(sent.message.attachments.length, 1);
    assert.notEqual(sent.message.attachments[0]?.id, attachment.id);
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

// Pinned worktree bases, with real repositories: an origin, the parent's clone, and the
// target's clone where the worktree is made. Test ideas and the dirty-checkout checks
// follow glouno's delegated-worktree tests (cf6df217b6).
const layerRealGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "launch-pinned-git-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const pinnedRepositories = Effect.fn("pinnedRepositories")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "launch-pinned-" });
  const origin = `${directory}/origin.git`;
  const parent = `${directory}/parent`;
  const target = `${directory}/target`;
  const other = `${directory}/other`;
  const worktreePath = `${directory}/worktree`;
  const run = (at: string, args: ReadonlyArray<string>) =>
    git.execute({ operation: "launch-test", cwd: at, args });
  const out = (at: string, args: ReadonlyArray<string>) =>
    run(at, args).pipe(Effect.map((result) => result.stdout.trim()));
  const configure = (at: string) =>
    run(at, ["config", "user.name", "Test"]).pipe(
      Effect.andThen(run(at, ["config", "user.email", "test@example.test"])),
    );
  /** Commits a new file named after `message` in `at` and returns the commit. */
  const commit = (at: string, message: string) =>
    fs
      .writeFileString(`${at}/${message.replaceAll(" ", "-")}.txt`, `${message}\n`)
      .pipe(
        Effect.andThen(run(at, ["add", "-A"])),
        Effect.andThen(run(at, ["commit", "-m", message])),
        Effect.andThen(out(at, ["rev-parse", "HEAD"])),
      );
  const clone = (at: string) =>
    run(directory, ["clone", "--quiet", origin, at]).pipe(Effect.andThen(configure(at)));
  yield* fs.makeDirectory(parent);
  yield* run(directory, ["init", "--quiet", "--bare", "-b", "main", origin]);
  yield* run(parent, ["init", "--quiet", "-b", "main"]);
  yield* configure(parent);
  yield* commit(parent, "initial");
  yield* run(parent, ["remote", "add", "origin", origin]);
  yield* run(parent, ["push", "--quiet", "-u", "origin", "main"]);
  /** The repository the parent publishes to, as a delegating environment names it. */
  const repository = yield* git.remoteRepositoryKey({ cwd: parent, remoteName: "origin" });
  assert.isNotNull(repository);
  return {
    fs,
    run,
    out,
    commit,
    clone,
    directory,
    origin,
    repository: repository!,
    parent,
    target,
    other,
    worktreePath,
  };
});

type PinnedRepositories = Effect.Success<ReturnType<typeof pinnedRepositories>>;

/** A launch harness whose project checkout is the target clone, with real Git. */
const pinnedHarness = Effect.fn("pinnedHarness")(function* (repos: PinnedRepositories) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const { target, worktreePath } = repos;
  const setupStarted = yield* Deferred.make<void>();
  const fetches = yield* Ref.make(0);
  const bases: Array<string | undefined> = [];
  const harness = makeLaunchFixture({
    workspaceRoot: target,
    git: {
      fetchWorktreeBaseCommit: (input) =>
        Ref.update(fetches, (count) => count + 1).pipe(
          Effect.andThen(git.fetchWorktreeBaseCommit(input)),
        ),
      createWorktree: (input, options) => {
        bases.push(input.baseRefName);
        return git.createWorktree({ ...input, path: worktreePath }, options);
      },
    },
    runSetup: () =>
      Deferred.succeed(setupStarted, undefined).pipe(Effect.as({ status: "no-script" as const })),
  });
  return { harness: { ...harness, bases }, setupStarted, fetches };
});

it.effect("starts a delegated worktree from the parent's commit when the target has it", () =>
  Effect.gen(function* () {
    const repos = yield* pinnedRepositories();
    const parentCommit = yield* repos.commit(repos.parent, "parent work");
    yield* repos.run(repos.parent, ["push", "--quiet", "origin", "main"]);
    yield* repos.clone(repos.target);
    const { harness, setupStarted, fetches } = yield* pinnedHarness(repos);
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const resolved = yield* launches.resolveWorktreeBase({
        projectId,
        workspaceStrategy: { type: "worktree", baseRef: parentCommit, startFromOrigin: false },
        fetchFrom: { ref: "main", repository: repos.repository },
      });
      assert.equal(resolved.baseCommit, parentCommit);
      assert.equal(yield* Ref.get(fetches), 0);
      yield* launches.launch(
        launchInput({
          command: "command:pinned:present",
          thread: "thread:pinned:present",
          workspace: resolved,
        }),
      );
      yield* Deferred.await(setupStarted);
      assert.equal(yield* repos.out(repos.worktreePath, ["rev-parse", "HEAD"]), parentCommit);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerRealGit)),
);

it.effect.each([
  { name: "the parent is behind it", parentFetched: true },
  { name: "it moved before the target fetched", parentFetched: false },
])("starts from the parent's commit, never the branch tip, when $name", ({ parentFetched }) =>
  Effect.gen(function* () {
    const repos = yield* pinnedRepositories();
    // The target cloned before the parent's commit existed, so it has to fetch it.
    yield* repos.clone(repos.target);
    const parentCommit = yield* repos.commit(repos.parent, "parent work");
    yield* repos.run(repos.parent, ["push", "--quiet", "origin", "main"]);
    yield* repos.clone(repos.other);
    const tip = yield* repos.commit(repos.other, "someone else");
    yield* repos.run(repos.other, ["push", "--quiet", "origin", "main"]);
    if (parentFetched) {
      yield* repos.run(repos.parent, ["fetch", "--quiet", "origin"]);
      assert.equal(
        yield* repos.out(repos.parent, ["rev-list", "--count", "HEAD..origin/main"]),
        "1",
      );
    }
    assert.equal(yield* repos.out(repos.parent, ["rev-parse", "HEAD"]), parentCommit);
    const { harness, setupStarted } = yield* pinnedHarness(repos);
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const resolved = yield* launches.resolveWorktreeBase({
        projectId,
        workspaceStrategy: { type: "worktree", baseRef: parentCommit, startFromOrigin: false },
        fetchFrom: { ref: "main", repository: repos.repository },
      });
      assert.equal(resolved.baseCommit, parentCommit);
      // The fetch brought the moved tip; it carried the commit and is not used.
      assert.equal(yield* repos.out(repos.target, ["rev-parse", "origin/main"]), tip);
      yield* launches.launch(
        launchInput({
          command: "command:pinned:behind",
          thread: "thread:pinned:behind",
          workspace: resolved,
        }),
      );
      yield* Deferred.await(setupStarted);
      assert.equal(yield* repos.out(repos.worktreePath, ["rev-parse", "HEAD"]), parentCommit);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerRealGit)),
);

it.effect(
  "keeps the commit startFromOrigin resolved when the branch moves before preparation",
  () =>
    Effect.gen(function* () {
      const repos = yield* pinnedRepositories();
      yield* repos.clone(repos.target);
      yield* repos.clone(repos.other);
      const fresh = yield* repos.commit(repos.parent, "fresh main");
      yield* repos.run(repos.parent, ["push", "--quiet", "origin", "main"]);
      const { harness, setupStarted, fetches } = yield* pinnedHarness(repos);
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const resolved = yield* launches.resolveWorktreeBase({
          projectId,
          workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
        });
        assert.equal(resolved.baseCommit, fresh);
        yield* repos.run(repos.other, ["pull", "--quiet", "origin", "main"]);
        yield* repos.commit(repos.other, "later main");
        yield* repos.run(repos.other, ["push", "--quiet", "origin", "main"]);
        yield* launches.launch(
          launchInput({
            command: "command:pinned:origin",
            thread: "thread:pinned:origin",
            workspace: resolved,
          }),
        );
        yield* Deferred.await(setupStarted);
        assert.equal(yield* repos.out(repos.worktreePath, ["rev-parse", "HEAD"]), fresh);
        assert.equal(yield* Ref.get(fetches), 1);
        // The branch still names its base for diffs and pull requests.
        assert.equal(harness.bases[0], "refs/remotes/origin/main");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerRealGit)),
);

it.effect(
  "refuses an unpublished commit before launch, and a launch with it never uses the checkout",
  () =>
    Effect.gen(function* () {
      const repos = yield* pinnedRepositories();
      yield* repos.clone(repos.target);
      const unpublished = yield* repos.commit(repos.parent, "not pushed");
      yield* repos.fs.writeFileString(`${repos.target}/initial.txt`, "dirty target\n");
      yield* repos.fs.writeFileString(`${repos.target}/untracked.txt`, "keep me\n");
      const targetHead = yield* repos.out(repos.target, ["rev-parse", "HEAD"]);
      const { harness } = yield* pinnedHarness(repos);
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const refused = yield* launches
          .resolveWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef: unpublished, startFromOrigin: false },
            fetchFrom: { ref: "main", repository: repos.repository },
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "ThreadLaunchBaseUnavailableError");
        assert.include(refused.message, `Push or fetch commit ${unpublished}`);
        assert.include(refused.message, "even after fetching origin/main");
        assert.equal(harness.bases.length, 0);

        // Were it launched anyway, preparation fails the run without a worktree or agent.
        const launched = yield* launches.launch(
          launchInput({
            command: "command:pinned:unpublished",
            thread: "thread:pinned:unpublished",
            message: "Work in the isolated checkout.",
            workspace: {
              type: "worktree",
              baseRef: unpublished,
              startFromOrigin: false,
              baseCommit: unpublished,
            },
          }),
        );
        const failed = yield* preparationSettled(launched.threadId);
        assert.equal(failed.runs[0]?.status, "failed");
        assert.equal(failed.thread.worktreePath, null);
        assert.equal(harness.setupCalls.length, 0);
        assert.equal(yield* repos.fs.exists(repos.worktreePath), false);
        assert.equal(yield* repos.out(repos.target, ["rev-parse", "HEAD"]), targetHead);
        assert.equal(
          yield* repos.fs.readFileString(`${repos.target}/initial.txt`),
          "dirty target\n",
        );
        assert.equal(yield* repos.fs.readFileString(`${repos.target}/untracked.txt`), "keep me\n");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerRealGit)),
);

it.effect("starts baseRef HEAD from the target checkout and a replay keeps that commit", () =>
  Effect.gen(function* () {
    const repos = yield* pinnedRepositories();
    yield* repos.clone(repos.target);
    const targetCommit = yield* repos.commit(repos.target, "target only");
    yield* repos.fs.writeFileString(`${repos.target}/initial.txt`, "dirty target\n");
    yield* repos.fs.writeFileString(`${repos.target}/untracked.txt`, "keep me\n");
    const { harness, setupStarted } = yield* pinnedHarness(repos);
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const resolve = launches.resolveWorktreeBase({
        projectId,
        workspaceStrategy: { type: "worktree", baseRef: "HEAD", startFromOrigin: false },
      });
      const resolved = yield* resolve;
      assert.equal(resolved.baseCommit, targetCommit);
      const input = launchInput({
        command: "command:pinned:head",
        thread: "thread:pinned:head",
        workspace: resolved,
      });
      const launched = yield* launches.launch(input);
      yield* Deferred.await(setupStarted);
      assert.equal(yield* repos.out(repos.worktreePath, ["rev-parse", "HEAD"]), targetCommit);
      assert.equal(
        yield* repos.fs.readFileString(`${repos.worktreePath}/initial.txt`),
        "initial\n",
      );
      assert.equal(yield* repos.fs.exists(`${repos.worktreePath}/untracked.txt`), false);
      assert.equal(yield* repos.fs.readFileString(`${repos.target}/untracked.txt`), "keep me\n");

      // The target moves on; the same command keeps the thread and base it started with.
      const moved = yield* repos.commit(repos.target, "target later");
      assert.equal((yield* resolve).baseCommit, moved);
      const replayed = yield* launches.launch({
        ...input,
        workspaceStrategy: { ...resolved, baseCommit: moved },
      });
      assert.equal(replayed.threadId, launched.threadId);
      assert.equal(harness.bases.length, 1);
      assert.equal(yield* repos.out(repos.worktreePath, ["rev-parse", "HEAD"]), targetCommit);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerRealGit)),
);

// A launch interrupted after its first durable step, then replayed with the same key: by
// the handler (which resolves nothing on replay) or by a concurrent same-key call that
// resolved the base later. Both must start from the base the first launch bound.
it.effect.each([
  { stage: "thread", startFromOrigin: false, replay: "handler" },
  { stage: "thread", startFromOrigin: true, replay: "handler" },
  { stage: "message", startFromOrigin: false, replay: "handler" },
  { stage: "message", startFromOrigin: true, replay: "handler" },
  { stage: "thread", startFromOrigin: false, replay: "concurrent" },
  { stage: "message", startFromOrigin: true, replay: "concurrent" },
] as const)(
  "a $replay replay after an accepted $stage keeps the pinned commit (startFromOrigin $startFromOrigin)",
  ({ stage, startFromOrigin, replay }) =>
    Effect.gen(function* () {
      const repos = yield* pinnedRepositories();
      yield* repos.clone(repos.target);
      yield* repos.clone(repos.other);
      const { harness, setupStarted } = yield* pinnedHarness(repos);
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const requested = {
          type: "worktree" as const,
          baseRef: startFromOrigin ? "main" : "HEAD",
          startFromOrigin,
        };
        const resolved = yield* launches.resolveWorktreeBase({
          projectId,
          workspaceStrategy: requested,
        });
        const input = launchInput({
          command: `command:pinned:replay-${stage}-${startFromOrigin}-${replay}`,
          thread: `thread:pinned:replay-${stage}-${startFromOrigin}-${replay}`,
          message: "Resume pinned preparation",
          workspace: resolved,
        });
        assert.isDefined(input.threadId);
        // Exactly what launch() made durable before it was interrupted.
        yield* threads.dispatch({
          type: "thread.create",
          commandId: input.commandId,
          threadId: input.threadId!,
          projectId: input.projectId,
          title: input.title,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          branch: null,
          worktreePath: null,
          worktreeBaseCommit: resolved.baseCommit,
          createdBy: input.createdBy,
          creationSource: input.creationSource,
        });
        if (stage === "message")
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${input.commandId}:initial-message`),
            threadId: input.threadId!,
            messageId: input.initialMessage!.messageId!,
            text: input.initialMessage!.text,
            attachments: [],
            modelSelection: input.modelSelection,
            dispatchMode: { type: "defer_start", workspaceStrategy: resolved },
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          });
        const before = yield* threads.getThreadProjection(input.threadId!);
        if (stage === "message") assert.equal(before.runs[0]?.status, "preparing");
        else assert.equal(before.runs.length, 0);

        // The base moves before the replay: the target's HEAD, or main on the remote.
        if (startFromOrigin) {
          yield* repos.run(repos.other, ["pull", "--quiet", "origin", "main"]);
          yield* repos.commit(repos.other, "main moved");
          yield* repos.run(repos.other, ["push", "--quiet", "origin", "main"]);
        } else {
          yield* repos.commit(repos.target, "target moved");
        }
        const later = yield* launches.resolveWorktreeBase({
          projectId,
          workspaceStrategy: requested,
        });
        assert.notEqual(later.baseCommit, resolved.baseCommit);

        const replayed = yield* launches.launch({
          ...input,
          workspaceStrategy: replay === "handler" ? requested : later,
        });
        assert.equal(replayed.threadId, input.threadId);
        yield* Deferred.await(setupStarted);
        assert.equal(
          yield* repos.out(repos.worktreePath, ["rev-parse", "HEAD"]),
          resolved.baseCommit,
        );
        const after = yield* threads.getThreadProjection(input.threadId!);
        assert.equal(after.runs.length, 1);
        assert.deepEqual(after.runs[0]?.workspacePreparation, resolved);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerRealGit)),
);

it.effect("binds the pinned base with the thread before its first message is accepted", () =>
  Effect.gen(function* () {
    const repos = yield* pinnedRepositories();
    yield* repos.clone(repos.target);
    const { harness } = yield* pinnedHarness(repos);
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const resolved = yield* launches.resolveWorktreeBase({
        projectId,
        workspaceStrategy: { type: "worktree", baseRef: "HEAD", startFromOrigin: false },
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "command:pinned:bound",
          thread: "thread:pinned:bound",
          workspace: resolved,
        }),
      );
      const { thread } = yield* threads.getThreadRecords(launched.threadId, []);
      assert.equal(thread.worktreeBaseCommit, resolved.baseCommit);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerRealGit)),
);

/** The parent publishes a feature branch on origin and returns its commit there. */
const publishFeature = (repos: PinnedRepositories) =>
  Effect.gen(function* () {
    yield* repos.run(repos.parent, ["checkout", "--quiet", "-b", "feature"]);
    const published = yield* repos.commit(repos.parent, "published feature");
    yield* repos.run(repos.parent, ["push", "--quiet", "-u", "origin", "feature"]);
    return published;
  });

/** A fork of origin at another URL, with a `feature` branch of its own. */
const forkWithOwnFeature = (repos: PinnedRepositories) =>
  Effect.gen(function* () {
    const fork = `${repos.directory}/fork.git`;
    yield* repos.run(repos.directory, ["clone", "--quiet", "--bare", repos.origin, fork]);
    const forkWork = `${repos.directory}/fork-work`;
    yield* repos.run(repos.directory, ["clone", "--quiet", fork, forkWork]);
    yield* repos.run(forkWork, ["config", "user.name", "Test"]);
    yield* repos.run(forkWork, ["config", "user.email", "test@example.test"]);
    yield* repos.run(forkWork, ["checkout", "--quiet", "-b", "feature"]);
    const forkTip = yield* repos.commit(forkWork, "fork feature");
    yield* repos.run(forkWork, ["push", "--quiet", "origin", "feature"]);
    return { fork, forkTip };
  });

it.effect(
  "fetches a published commit through the remote that names its repository, whatever its name",
  () =>
    Effect.gen(function* () {
      const repos = yield* pinnedRepositories();
      yield* repos.clone(repos.target);
      const { fork, forkTip } = yield* forkWithOwnFeature(repos);
      // There the parent's origin is "upstream", "origin" is another fork, and a local
      // `feature` tracks that fork's branch of the same name.
      yield* repos.run(repos.target, ["remote", "rename", "origin", "upstream"]);
      yield* repos.run(repos.target, ["remote", "add", "origin", fork]);
      yield* repos.run(repos.target, ["fetch", "--quiet", "origin"]);
      yield* repos.run(repos.target, ["branch", "--quiet", "--track", "feature", "origin/feature"]);
      const published = yield* publishFeature(repos);
      const { harness, setupStarted } = yield* pinnedHarness(repos);
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const resolved = yield* launches.resolveWorktreeBase({
          projectId,
          workspaceStrategy: { type: "worktree", baseRef: published, startFromOrigin: false },
          fetchFrom: { ref: "feature", repository: repos.repository },
        });
        assert.equal(resolved.baseCommit, published);
        assert.equal(yield* repos.out(repos.target, ["rev-parse", "upstream/feature"]), published);
        // The other fork's branch and the local branch were left as they were.
        assert.equal(yield* repos.out(repos.target, ["rev-parse", "feature"]), forkTip);
        yield* launches.launch(
          launchInput({
            command: "command:pinned:renamed-remote",
            thread: "thread:pinned:renamed-remote",
            workspace: resolved,
          }),
        );
        yield* Deferred.await(setupStarted);
        assert.equal(yield* repos.out(repos.worktreePath, ["rev-parse", "HEAD"]), published);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerRealGit)),
);

it.effect("never fetches the branch of the same name from another fork", () =>
  Effect.gen(function* () {
    const repos = yield* pinnedRepositories();
    const { fork } = yield* forkWithOwnFeature(repos);
    // That checkout knows only the other fork, as "origin".
    yield* repos.run(repos.directory, ["clone", "--quiet", fork, repos.target]);
    const published = yield* publishFeature(repos);
    const { harness, fetches } = yield* pinnedHarness(repos);
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const refused = yield* launches
        .resolveWorktreeBase({
          projectId,
          workspaceStrategy: { type: "worktree", baseRef: published, startFromOrigin: false },
          fetchFrom: { ref: "feature", repository: repos.repository },
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "ThreadLaunchBaseUnavailableError");
      assert.include(refused.message, `Commit ${published} is not in`);
      assert.include(refused.message, `No remote of that checkout points at ${repos.repository}`);
      assert.equal(yield* Ref.get(fetches), 0);
      // A peer's hint never adds a remote.
      assert.equal(yield* repos.out(repos.target, ["remote"]), "origin");
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerRealGit)),
);

it.effect.each([
  { name: "moved on past it", rewritten: false },
  { name: "rewritten without it", rewritten: true },
])("starts from the published commit only, after its branch $name", ({ rewritten }) =>
  Effect.gen(function* () {
    const repos = yield* pinnedRepositories();
    yield* repos.clone(repos.target);
    const published = yield* publishFeature(repos);
    // Someone moves the branch on (or force-pushes it) before the target fetches.
    if (rewritten) yield* repos.run(repos.parent, ["reset", "--quiet", "--hard", "HEAD~1"]);
    const tip = yield* repos.commit(repos.parent, "later feature");
    yield* repos.run(repos.parent, ["push", "--quiet", "--force", "origin", "feature"]);
    const { harness } = yield* pinnedHarness(repos);
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const result = yield* launches
        .resolveWorktreeBase({
          projectId,
          workspaceStrategy: { type: "worktree", baseRef: published, startFromOrigin: false },
          fetchFrom: { ref: "feature", repository: repos.repository },
        })
        .pipe(Effect.result);
      assert.equal(yield* repos.out(repos.target, ["rev-parse", "origin/feature"]), tip);
      if (rewritten) {
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure")
          assert.include(result.failure.message, "even after fetching origin/feature");
      } else {
        assert.equal(result._tag, "Success");
        if (result._tag === "Success") assert.equal(result.success.baseCommit, published);
      }
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerRealGit)),
);

it.effect("refuses a base ref the target cannot resolve", () =>
  Effect.gen(function* () {
    const repos = yield* pinnedRepositories();
    yield* repos.clone(repos.target);
    const { harness } = yield* pinnedHarness(repos);
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      for (const startFromOrigin of [false, true]) {
        const refused = yield* launches
          .resolveWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef: "no-such-branch", startFromOrigin },
          })
          .pipe(Effect.flip);
        assert.include(refused.message, `Base ref "no-such-branch" does not resolve`);
      }
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerRealGit)),
);

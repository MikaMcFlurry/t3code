import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it } from "vite-plus/test";
import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import {
  composerDraftContentChanged,
  environmentsReadingEveryThread,
  composerSendRefusal,
  composerSendRefusalToast,
  multipleModelSendBlock,
} from "./composerSend.logic";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const localThread = threadContextRecord(scopeThreadRef(local, ThreadId.make("a")), "Local");

it("detects draft edits during upload preparation without treating upload metadata as an edit", () => {
  const image = {
    type: "image" as const,
    id: "image",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "blob:image",
    file: new File(["before"], "a.png", { type: "image/png" }),
  };
  const draft: ComposerThreadDraftState = {
    prompt: "before",
    images: [image],
    files: [
      {
        type: "file",
        id: "file",
        name: "a.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        file: null,
      },
    ],
    nonPersistedImageIds: [],
    persistedAttachments: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    replyTo: null,
    modelSelectionByProvider: {},
    activeProvider: null,
    runtimeMode: null,
    interactionMode: null,
  };
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      files: [{ ...draft.files[0]!, uploadedAttachmentId: "upload", uploadEnvironmentId: local }],
    }),
  ).toBe(false);
  expect(composerDraftContentChanged(draft, { ...draft, prompt: "after" })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, files: [] })).toBe(true);
  expect(composerDraftContentChanged(draft, { ...draft, threadContexts: [localThread] })).toBe(
    true,
  );
  expect(composerDraftContentChanged(draft, { ...draft, images: [{ ...image }] })).toBe(false);
  expect(
    composerDraftContentChanged(draft, {
      ...draft,
      images: [{ ...image, file: new File(["after"], "a.png", { type: "image/png" }) }],
    }),
  ).toBe(true);
});

describe("multipleModelSendBlock", () => {
  const ready = {
    selectionCount: 2,
    serverSupportsWorktreeBootstrap: true,
    isLocalDraftThread: true,
    isGitRepo: true,
    branch: "main",
  };

  it("lets a new Git draft with a branch and models start", () => {
    expect(multipleModelSendBlock(ready)).toBeNull();
  });

  it("asks for a server update before checking the draft", () => {
    expect(
      multipleModelSendBlock({
        ...ready,
        serverSupportsWorktreeBootstrap: false,
        isGitRepo: false,
      }),
    ).toBe("server-outdated");
  });

  it.each([
    { isLocalDraftThread: false },
    { isGitRepo: false },
    { branch: null },
    { selectionCount: 0 },
  ])("needs a new Git thread with a branch and models (%o)", (override) => {
    expect(multipleModelSendBlock({ ...ready, ...override })).toBe("needs-new-git-thread");
  });
});

describe("environmentsReadingEveryThread", () => {
  const remote = EnvironmentId.make("remote");
  const remoteThread = threadContextRecord(scopeThreadRef(remote, ThreadId.make("b")), "Remote");
  const readers = (
    threadContexts: ReadonlyArray<typeof localThread>,
    draftEnvironmentId: EnvironmentId,
    linked: ReadonlyArray<EnvironmentId>,
  ) =>
    environmentsReadingEveryThread({
      threadContexts,
      candidateEnvironmentIds: [local, remote],
      draftEnvironmentId,
      linkedEnvironments: new Map(linked.map((id) => [id, id])),
    });

  it("keeps only a machine holding every thread, even when the draft's machine links to it", () => {
    expect(readers([remoteThread], local, [remote])).toEqual([remote]);
  });

  it("counts the draft's machine through its links when the threads are split", () => {
    expect(readers([localThread, remoteThread], local, [remote])).toEqual([local]);
    expect(readers([localThread, remoteThread], local, [])).toEqual([]);
    expect(readers([localThread, remoteThread], remote, [])).toEqual([]);
  });
});

describe("composerSendRefusal", () => {
  it("offers Stop next to a refusal over background work, with what still runs", () => {
    const message =
      'The previous account is still running background agents or commands, and switching would end them. Wait for them to finish, or press Stop, then send the message again. Still running: background task "npm test", wake turn.';
    expect(composerSendRefusal(message)).toEqual({
      title: "Message not sent",
      description: message,
      offersBackgroundStop: true,
    });
    expect(
      composerSendRefusal(
        "Claude is still running background agents or commands, and this model or setting change would end them.",
      ).offersBackgroundStop,
    ).toBe(true);
  });

  it("shows any other refusal without a Stop offer", () => {
    expect(composerSendRefusal("Thread is archived.")).toEqual({
      title: "Message not sent",
      description: "Thread is archived.",
      offersBackgroundStop: false,
    });
  });
});

describe("composerSendRefusalToast", () => {
  const busy =
    "Claude is still running background agents or commands, and this model or setting change would end them.";
  const click = (toast: ReturnType<typeof composerSendRefusalToast>) =>
    (toast.actionProps?.onClick as (() => void) | undefined)?.();

  it("stops the refused thread even after the user moved to another thread", () => {
    const refused = scopeThreadRef(local, ThreadId.make("thread-a"));
    // The thread open at click time, as a route-reading Stop would see it.
    let open = refused;
    const stopped: Array<unknown> = [];
    const toast = composerSendRefusalToast({
      message: busy,
      threadRef: refused,
      isServerThread: true,
      onStopBackgroundWork: (threadRef) => stopped.push(threadRef ?? open),
    });
    open = scopeThreadRef(local, ThreadId.make("thread-b"));
    click(toast);
    expect(stopped).toEqual([refused]);
    expect(toast.data?.threadRef).toEqual(refused);
  });

  it("keeps the refused thread's environment when another environment has the same thread id", () => {
    const refused = scopeThreadRef(remote, ThreadId.make("same"));
    const stopped: Array<unknown> = [];
    const toast = composerSendRefusalToast({
      message: busy,
      threadRef: refused,
      isServerThread: true,
      onStopBackgroundWork: (threadRef) => stopped.push(threadRef),
    });
    click(toast);
    expect(stopped).toEqual([scopeThreadRef(remote, ThreadId.make("same"))]);
  });

  it("offers no Stop for other refusals", () => {
    const toast = composerSendRefusalToast({
      message: "Thread is archived.",
      threadRef: scopeThreadRef(local, ThreadId.make("thread-a")),
      isServerThread: true,
      onStopBackgroundWork: () => {
        throw new Error("no Stop offered");
      },
    });
    expect(toast.actionProps).toBeUndefined();
  });
});

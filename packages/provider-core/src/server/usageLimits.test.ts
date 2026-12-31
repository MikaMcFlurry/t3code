import { describe, expect, it } from "vite-plus/test";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("timestamps credit-only changes and preserves the other snapshot fields", () => {
    const previous = { ...published, credentialFingerprint: "account" };
    const depleted = applyUsageLimitsUpdate({
      previous,
      checkedAt: "2026-09-03T12:00:02.000Z",
      update: { windows: [], workspaceCreditsDepleted: true },
    });
    expect(depleted).toStrictEqual({
      ...previous,
      checkedAt: "2026-09-03T12:00:02.000Z",
      workspaceCreditsDepleted: true,
    });
    const cleared = applyUsageLimitsUpdate({
      previous: depleted,
      checkedAt: "2026-09-03T12:00:04.000Z",
      update: { windows: [session], workspaceCreditsDepleted: false },
    });
    expect(cleared).toStrictEqual({ ...previous, checkedAt: "2026-09-03T12:00:04.000Z" });
  });

  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    expect(
      applyUsageLimitsUpdate({
        previous: published,
        checkedAt,
        update: { windows: [{ ...weekly, overageAllowed: true }] },
      })?.windows.find((window) => window.id === weekly.id)?.overageAllowed,
    ).toBe(true);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("keeps the login fingerprint through streamed updates", () => {
    const next = applyUsageLimitsUpdate({
      previous: { ...published, credentialFingerprint: "login" },
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { windows: [{ ...session, usedPercent: 55 }] },
    });
    expect(next?.windows[0]?.usedPercent).toBe(55);
    expect(next?.credentialFingerprint).toBe("login");
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });

  it("lets a complete update clear a failed probe but not an unsupported account", () => {
    const failed = { ...published, unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    const update = { clearsProbeFailure: true, windows: [session, weekly] };
    expect(applyUsageLimitsUpdate({ previous: failed, checkedAt, update })).toEqual(published);
    expect(applyUsageLimitsUpdate({ previous: undefined, checkedAt, update })).toEqual(published);
    expect(applyUsageLimitsUpdate({ previous: unsupported, checkedAt, update })).toBe(unsupported);
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it.each([true, false])(
    "keeps a later credit-only update (%s) over an older probe",
    (depleted) => {
      const previous = { ...published, ...(!depleted ? { workspaceCreditsDepleted: true } : {}) };
      const live = applyUsageLimitsUpdate({
        previous,
        checkedAt: "2026-09-03T12:00:02.000Z",
        update: { windows: [], workspaceCreditsDepleted: depleted },
      });
      const probed = { ...previous, checkedAt: "2026-09-03T12:00:01.000Z" };
      expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toStrictEqual({
        ...published,
        checkedAt: "2026-09-03T12:00:02.000Z",
        ...(depleted ? { workspaceCreditsDepleted: true } : {}),
      });
      expect(
        resolveUsageLimitsAfterProbe({
          published: live,
          probed: { ...probed, checkedAt: "2026-09-03T12:00:03.000Z" },
        }),
      ).toStrictEqual({ ...probed, checkedAt: "2026-09-03T12:00:03.000Z" });
    },
  );

  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });

  it("keeps streamed windows of an account whose probe cannot read limits", () => {
    // A Claude setup token: every probe fails, only turns stream the windows.
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const streamed = applyUsageLimitsUpdate({
      previous: failed,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: { clearsProbeFailure: true, windows: [session, weekly] },
    });
    expect(streamed).toEqual({ ...published, checkedAt: "2026-09-03T12:00:05.000Z" });
    const reprobed = { ...failed, checkedAt: "2026-09-03T12:00:10.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: streamed, probed: reprobed })).toBe(streamed);
  });
});

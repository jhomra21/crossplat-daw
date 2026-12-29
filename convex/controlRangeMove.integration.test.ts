import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { parseCapturedRecoveryPayload, type ControlActionV1 } from "@daw-browser/control";

import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { readProjectControlSnapshotV1 } from "./controlSnapshot";
import schema from "./schema";

const modules = {
  "./_generated/api.ts": () => import("./_generated/api"),
  "./clips.ts": () => import("./clips"),
  "./control.ts": () => import("./control"),
  "./projects.ts": () => import("./projects"),
  "./r2Deletes.ts": () => import("./r2Deletes"),
  "./tracks.ts": () => import("./tracks"),
};

const owner = "owner-1";
const collaborator = "collaborator-1";
const projectId = "project-1";

type World = Awaited<ReturnType<typeof setup>>;

const setup = async () => {
  const t = convexTest(schema, modules);
  await t.withIdentity({ subject: owner }).mutation(api.projects.createOwnedRoom, { projectId });
  await t.run(async (ctx) => {
    await ctx.db.insert("ownerships", { projectId, ownerUserId: "viewer-1", role: "viewer" });
  });

  return t;
};

const addTrack = (t: World, input: { name: string; index: number; lockedBy?: string }) => t.run(async (ctx) => {
  const trackId = await ctx.db.insert("tracks", { projectId, name: input.name, index: input.index, kind: "audio" });

  await ctx.db.insert("mixerChannels", {
    projectId, trackId, volume: 0.8, channelRole: "track", sends: [],
    lockedBy: input.lockedBy, lockedAt: input.lockedBy ? Date.now() : undefined,
  });
  await ctx.db.insert("ownerships", { projectId, ownerUserId: owner, trackId });

  return trackId;
});

const addClip = (t: World, trackId: Id<"tracks">, name: string, startSec: number, duration: number, ownerUserId = owner) => t.run(async (ctx) => {
  const clipId = await ctx.db.insert("clips", {
    projectId, trackId, name, startSec, duration, historyRef: `history-${name}`, bufferOffsetSec: 0, midiOffsetBeats: 0,
  });

  await ctx.db.insert("ownerships", { projectId, ownerUserId, clipId });

  return clipId;
});

const track = (id: Id<"tracks">) => ({ source: "persisted" as const, id: String(id) });

const moveAction = (id: Id<"tracks">, startSec: number, endSec: number, toStartSec: number) => (
  { kind: "timeline.range.move" as const, tracks: [track(id)], startSec, endSec, toStartSec }
);

const commitRequest = (actions: unknown[], idempotencyKey: string, extra: { approvalToken?: string; expectedRevision?: number } = {}) => (
  { version: "v1", projectId, idempotencyKey, actions, ...extra }
);

const approved = async (t: World, actions: unknown[], idempotencyKey: string) => {
  const approval = await t.withIdentity({ subject: owner }).mutation(api.control.requestApprovalV1, {
    request: { version: "v1", projectId, actions },
  });

  return commitRequest(actions, idempotencyKey, { approvalToken: approval.approvalToken });
};

const clipsOf = (t: World) => t.run(async (ctx) => (
  await ctx.db.query("clips").withIndex("by_room", (q) => q.eq("projectId", projectId)).collect()
));

const spansOf = async (t: World) => (await clipsOf(t))
  .map((clip) => [clip.startSec, clip.startSec + clip.duration])
  .sort((left, right) => left[0]! - right[0]!);

const revisionOf = (t: World) => t.run(async (ctx) => (
  (await ctx.db.query("projects").withIndex("by_room", (q) => q.eq("projectId", projectId)).unique())?.revision ?? 0
));

const snapshotOf = (t: World) => t.run(async (ctx) => {
  const snapshot = await readProjectControlSnapshotV1(ctx, projectId);

  return { clips: snapshot.clips, automation: snapshot.automation };
});

test("commits a move into free space without approval, keeps ids and ownership, and restores the exact prior state", async () => {
  const t = await setup();
  const audio = await addTrack(t, { name: "Audio", index: 0 });
  const clipId = await addClip(t, audio, "Long", 0, 8, collaborator);
  const before = await snapshotOf(t);

  const committed = await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest([moveAction(audio, 2, 4, 10)], "move-free"),
  });

  expect(await spansOf(t)).toEqual([[0, 2], [4, 8], [10, 12]]);
  const rows = await clipsOf(t);
  expect(rows.some((clip) => clip._id === clipId && clip.startSec === 0 && clip.duration === 2)).toBe(true);
  await t.run(async (ctx) => {
    const ownerships = await ctx.db.query("ownerships").collect();

    for (const row of rows) {
      expect(ownerships.find((entry) => entry.clipId === row._id)?.ownerUserId).toBe(collaborator);
    }
  });

  const descriptor = committed.recoveries[0];

  if (!descriptor) throw new Error("Expected a move recovery.");
  expect(descriptor.kind).toBe("timeline.range.delete");
  await t.run(async (ctx) => {
    const recoveryId = ctx.db.normalizeId("controlRecoveries", descriptor.id);
    const row = recoveryId ? await ctx.db.get(recoveryId) : null;
    const payload = parseCapturedRecoveryPayload(row?.payload ?? "");

    if (payload.kind !== "timeline.range.delete") throw new Error("Expected range recovery payload.");
    expect(payload.data.range).toEqual({ trackIds: [String(audio)], startSec: 2, endSec: 12 });
  });

  await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest([{ kind: "recovery.restore", recovery: { id: descriptor.id } }], "move-restore"),
  });
  expect(await snapshotOf(t)).toEqual(before);
});

test("a whole clip move is an update of the same row", async () => {
  const t = await setup();
  const audio = await addTrack(t, { name: "Audio", index: 0 });
  const clipId = await addClip(t, audio, "Whole", 3, 2);

  await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest([moveAction(audio, 2, 6, 10)], "move-whole"),
  });

  const rows = await clipsOf(t);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ _id: clipId, startSec: 11, duration: 2, historyRef: "history-Whole" });
});

test("a move onto existing clips needs approval and restores them", async () => {
  const t = await setup();
  const audio = await addTrack(t, { name: "Audio", index: 0 });
  await addClip(t, audio, "Source", 0, 2);
  await addClip(t, audio, "Covered", 10, 2);
  const before = await snapshotOf(t);
  const actions = [moveAction(audio, 0, 2, 9)];

  await expect(t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest(actions, "move-unapproved"),
  })).rejects.toThrow(/approval/i);
  expect(await spansOf(t)).toEqual([[0, 2], [10, 12]]);

  const committed = await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: await approved(t, actions, "move-approved"),
  });

  expect(await spansOf(t)).toEqual([[9, 11], [11, 12]]);
  await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest([{ kind: "recovery.restore", recovery: { id: committed.recoveries[0]!.id } }], "move-approved-restore"),
  });
  expect(await snapshotOf(t)).toEqual(before);
});

test("a stale expected revision is a conflict and a rebuilt request succeeds", async () => {
  const t = await setup();
  const audio = await addTrack(t, { name: "Audio", index: 0 });
  await addClip(t, audio, "Clip", 0, 8);
  const actions = [moveAction(audio, 2, 4, 10)];
  const stale = await revisionOf(t);

  await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest([{ kind: "project.rename", name: "Edited behind the move" }], "edit-behind-the-move"),
  });

  await expect(t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest(actions, "stale-move", { expectedRevision: stale }),
  })).rejects.toThrow("revision");
  expect(await spansOf(t)).toEqual([[0, 8]]);

  await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest(actions, "fresh-move", { expectedRevision: await revisionOf(t) }),
  });
  expect(await spansOf(t)).toEqual([[0, 2], [4, 8], [10, 12]]);
});

test("a track locked by another user refuses the move without writes", async () => {
  const t = await setup();
  const locked = await addTrack(t, { name: "Locked", index: 0, lockedBy: "other-user" });
  await addClip(t, locked, "Clip", 0, 8);
  const actions = [moveAction(locked, 2, 4, 10)];

  await expect(t.withIdentity({ subject: owner }).query(api.control.previewV1, {
    request: { version: "v1", projectId, actions },
  })).rejects.toThrow("Affected track is locked");
  await expect(t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest(actions, "locked-move"),
  })).rejects.toThrow("Affected track is locked");
  expect(await spansOf(t)).toEqual([[0, 8]]);
});

test("a track that is being frozen refuses the move without writes", async () => {
  const t = await setup();
  const audio = await addTrack(t, { name: "Rendering", index: 0 });
  await addClip(t, audio, "Clip", 0, 8);

  await t.run(async (ctx) => {
    await ctx.db.insert("trackFreezes", {
      projectId, trackId: audio, freezeId: "freeze-1", state: "rendering", startedBy: owner, createdAt: 1,
      leaseExpiresAt: Date.now() + 15 * 60_000,
      renderedBpm: 120,
      renderedWith: { runtime: "browser", timeSignature: { numerator: 4, denominator: 4 }, sampleRate: 48_000, tail: { thresholdDbfs: -60, holdSec: 0.5, maximumSec: 10 } },
      segments: [], windows: [], clipWindows: [],
      lockedInputsFingerprint: "locked", clipsFingerprintAtFreeze: "clips",
    });
  });

  await expect(t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest([moveAction(audio, 2, 4, 10)], "frozen-move"),
  })).rejects.toThrow(/frozen/i);
  expect(await spansOf(t)).toEqual([[0, 8]]);
});

test("a viewer cannot preview or commit a move", async () => {
  const t = await setup();
  const audio = await addTrack(t, { name: "Audio", index: 0 });
  await addClip(t, audio, "Clip", 0, 8);
  const actions = [moveAction(audio, 2, 4, 10)];

  await expect(t.withIdentity({ subject: "viewer-1" }).query(api.control.previewV1, {
    request: { version: "v1", projectId, actions },
  })).rejects.toThrow("Viewers cannot execute");
  await expect(t.withIdentity({ subject: "viewer-1" }).mutation(api.control.commitV1, {
    request: commitRequest(actions, "viewer-move"),
  })).rejects.toThrow("Viewers cannot execute");
  expect(await spansOf(t)).toEqual([[0, 8]]);
});

const longEnvelopes = (count: number) => (["volume", "pan"] as const).map((parameterId) => ({
  parameterId,
  // One point every 0.1s, so [20, 22] holds 21 points whatever the envelope's length.
  points: Array.from({ length: count }, (_, index) => ({
    id: `${parameterId}-${index}`,
    timeSec: index / 10,
    value: index % 2 === 0 ? 0.25 : 0.75,
    interpolation: index % 3 === 0 ? "hold" as const : "linear" as const,
  })),
}));

const addLongEnvelopes = (t: World, trackId: Id<"tracks">, count: number) => t.run(async (ctx) => {
  for (const { parameterId, points } of longEnvelopes(count)) {
    await ctx.db.insert("automationEnvelopes", {
      projectId, targetKind: "track", trackId, targetKey: `automation:v2:${JSON.stringify(["track", String(trackId), null, parameterId])}`,
      parameterId, enabled: true, points, updatedAt: 1,
    });
  }
});

const pointsOf = (t: World) => t.run(async (ctx) => (
  (await ctx.db.query("automationEnvelopes").collect()).map((row) => ({ parameterId: row.parameterId, points: row.points }))
));

for (const count of [1_001, 10_000]) {
  test(`a move over ${count}-point envelopes undoes and redoes exactly`, async () => {
    const t = await setup();
    const audio = await addTrack(t, { name: "Audio", index: 0 });
    await addClip(t, audio, "Source", 20, 2);
    await addClip(t, audio, "Covered", 39, 6);
    await addLongEnvelopes(t, audio, count);
    const before = await snapshotOf(t);
    const points = await pointsOf(t);
    const actions = [moveAction(audio, 20, 22, 40.05)];

    const committed = await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
      request: await approved(t, actions, `long-move-${count}`),
    });

    const moved = await pointsOf(t);
    expect(moved).not.toEqual(points);
    await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
      request: commitRequest([{ kind: "recovery.restore", recovery: { id: committed.recoveries[0]!.id } }], `long-move-undo-${count}`),
    });
    expect(await pointsOf(t)).toEqual(points);
    // The deleted clip comes back under a new row.
    expect((await snapshotOf(t)).clips.length).toBe(before.clips.length);

    await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
      request: await approved(t, actions, `long-move-redo-${count}`),
    });
    expect(await pointsOf(t)).toEqual(moved);
  });
}

test("undo after a tempo change puts a long envelope's removed points back on their beats", async () => {
  const t = await setup();
  const audio = await addTrack(t, { name: "Audio", index: 0 });
  await addLongEnvelopes(t, audio, 1_001);
  const points = await pointsOf(t);
  const actions = [{ kind: "timeline.range.delete", tracks: [track(audio)], startSec: 20, endSec: 22 }];

  const committed = await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: await approved(t, actions, "long-delete"),
  });

  await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest([{ kind: "project.settings.set", tempoBpm: 60 }], "halve-tempo"),
  });
  await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest([{ kind: "recovery.restore", recovery: { id: committed.recoveries[0]!.id } }], "long-delete-undo"),
  });

  for (const [index, envelope] of (await pointsOf(t)).entries()) {
    const original = points[index]!.points;
    expect(envelope.points.map((point) => point.id)).toEqual(original.map((point) => point.id));

    for (const [at, point] of envelope.points.entries()) expect(point.timeSec).toBeCloseTo(original[at]!.timeSec * 2, 9);
  }
});

test("an edit that removes more points than a recovery holds is refused without writes", async () => {
  const t = await setup();
  const audio = await addTrack(t, { name: "Audio", index: 0 });
  await addLongEnvelopes(t, audio, 1_200);
  const points = await pointsOf(t);

  await expect(approved(t, [{ kind: "timeline.range.delete", tracks: [track(audio)], startSec: 0, endSec: 119 }], "too-much"))
    .rejects.toThrow("Recovery payload exceeds recovery limits.");
  expect(await pointsOf(t)).toEqual(points);
});

const deleteAction = (id: Id<"tracks">, startSec: number, endSec: number) => (
  { kind: "timeline.range.delete" as const, tracks: [track(id)], startSec, endSec }
);

const commitApproved = async (t: World, action: ControlActionV1) => (
  await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: await approved(t, [action], crypto.randomUUID()),
  })
);

const restoreRecovery = async (t: World, committed: Awaited<ReturnType<typeof commitApproved>>) => (
  await t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest([{ kind: "recovery.restore", recovery: { id: committed.recoveries[0]!.id } }], crypto.randomUUID()),
  })
);

// Cloud ids are new after a restore, so the project is compared without them.
const materialOf = async (t: World) => (await snapshotOf(t)).clips
  .map(({ id: _id, ...clip }) => clip)
  .sort((left, right) => left.startSec - right.startSec);

// A clip with a history name and one that is named by its id alone.
const twoClips = async () => {
  const t = await setup();
  const audio = await addTrack(t, { name: "Audio", index: 0 });
  await addClip(t, audio, "Long", 0, 8);
  await t.run(async (ctx) => {
    const clipId = await ctx.db.insert("clips", { projectId, trackId: audio, name: "Plain", startSec: 10, duration: 4, bufferOffsetSec: 0, midiOffsetBeats: 0 });
    await ctx.db.insert("ownerships", { projectId, ownerUserId: owner, clipId });
  });

  return { t, audio };
};

test("undo walks back through edits whose clips a later undo restored under new ids", async () => {
  const { t, audio } = await twoClips();
  const before = await materialOf(t);
  const first = await commitApproved(t, deleteAction(audio, 2, 4));
  const second = await commitApproved(t, deleteAction(audio, 9, 11));
  const afterSecond = await materialOf(t);

  // Removes the piece the first edit created and the clip the second one trimmed.
  const third = await commitApproved(t, deleteAction(audio, 4, 20));
  await restoreRecovery(t, third);
  expect(await materialOf(t)).toEqual(afterSecond);
  await restoreRecovery(t, second);
  await restoreRecovery(t, first);
  expect(await materialOf(t)).toEqual(before);

  // Redo, then walk back once more.
  const redoFirst = await commitApproved(t, deleteAction(audio, 2, 4));
  const redoSecond = await commitApproved(t, deleteAction(audio, 9, 11));
  expect(await materialOf(t)).toEqual(afterSecond);
  await restoreRecovery(t, redoSecond);
  await restoreRecovery(t, redoFirst);
  expect(await materialOf(t)).toEqual(before);
});

test("undo walks back after a deleted clip comes back through clip history", async () => {
  const { t, audio } = await twoClips();
  const before = await materialOf(t);
  const first = await commitApproved(t, deleteAction(audio, 2, 4));
  const clipIds = (await clipsOf(t)).map((clip) => clip._id);
  const removed = await t.withIdentity({ subject: owner }).mutation(api.clips.removeMany, { projectId, clipIds, operationId: "remove-all" });

  for (const recovery of removed.recoveries ?? []) {
    await t.withIdentity({ subject: owner }).mutation(api.clips.restoreDeleted, { recoveryId: recovery.recoveryId });
  }

  await restoreRecovery(t, first);
  expect(await materialOf(t)).toEqual(before);
});

test("redoing a range edit names its pieces the same again", async () => {
  const { t, audio } = await twoClips();

  const namesOf = async () => (await clipsOf(t))
    .map((clip) => [clip.startSec, clip.historyRef ?? "own id"]).sort((left, right) => Number(left[0]) - Number(right[0]));

  const moveIntoFreeSpace = () => t.withIdentity({ subject: owner }).mutation(api.control.commitV1, {
    request: commitRequest([moveAction(audio, 2, 4, 20)], crypto.randomUUID()),
  });

  const first = await moveIntoFreeSpace();
  const names = await namesOf();
  await restoreRecovery(t, first);
  await moveIntoFreeSpace();
  expect(await namesOf()).toEqual(names);
  expect(names.filter(([startSec]) => startSec === 4)).not.toEqual([[4, "own id"]]);
});

test("undo still refuses to overwrite a restored clip that somebody changed", async () => {
  const { t, audio } = await twoClips();
  const first = await commitApproved(t, deleteAction(audio, 2, 4));
  const second = await commitApproved(t, deleteAction(audio, 4, 8));
  await restoreRecovery(t, second);
  await t.run(async (ctx) => {
    const piece = (await ctx.db.query("clips").withIndex("by_room", (q) => q.eq("projectId", projectId)).collect())
      .find((clip) => clip.startSec === 4);

    await ctx.db.patch(piece!._id, { duration: 3 });
  });
  const changed = await materialOf(t);

  await expect(restoreRecovery(t, first)).rejects.toThrow(/drifted/i);
  expect(await materialOf(t)).toEqual(changed);
});

// Where each read of every clip in the project came from, for the calls made while `run` is pending.
declare global {
  // The syscall table convex-test installs.
  var Convex: { syscall: (op: string, args: string) => string; asyncSyscall: (op: string, args: string) => Promise<string>; jsSyscall: () => void };
}

const projectClipReads = async <Result>(run: () => Promise<Result>) => {
  const convex = globalThis.Convex;
  const callers: string[] = [];
  globalThis.Convex = {
    get asyncSyscall() { return convex.asyncSyscall; },
    get jsSyscall() { return convex.jsSyscall; },
    get syscall() {
      const call = convex.syscall;

      return (op: string, args: string) => {
        if (op === "1.0/queryStream" && JSON.parse(args).query.source.indexName === "clips.by_room") {
          callers.push(new Error().stack ?? "");
        }

        return call(op, args);
      };
    },
  };

  try {
    await run();
  } finally {
    globalThis.Convex = convex;
  }

  return callers;
};

test("reads every clip for piece names and moved ids only when an edit or restore needs them", async () => {
  const { t, audio } = await twoClips();
  let committed: Awaited<ReturnType<typeof commitApproved>> | undefined;
  // Removes one whole clip, so there is no piece to name.
  const deleting = await projectClipReads(async () => { committed = await commitApproved(t, deleteAction(audio, 10, 14)); });

  expect(deleting.length).toBeGreaterThan(0);
  expect(deleting.filter((stack) => /at collect .*\n\s+at executeControlPlanV1 /.test(stack))).toEqual([]);

  const split = await commitApproved(t, deleteAction(audio, 2, 4));
  const restoring = await projectClipReads(() => restoreRecovery(t, split));

  expect(restoring.length).toBeGreaterThan(0);
  expect(restoring.filter((stack) => stack.includes("withCurrentClipIds"))).toEqual([]);
  expect(committed?.recoveries).toHaveLength(1);
});

test("finds a range piece that was named as a second copy after it comes back under a new id", async () => {
  const { t, audio } = await twoClips();
  const pieceAt = async (startSec: number) => (await clipsOf(t)).find((clip) => clip.startSec === startSec)!;

  const first = await commitApproved(t, deleteAction(audio, 2, 4));
  const takenName = (await pieceAt(4)).historyRef!;
  await restoreRecovery(t, first);
  await t.run(async (ctx) => {
    const clipId = await ctx.db.insert("clips", { projectId, trackId: audio, name: "Holder", startSec: 30, duration: 1, historyRef: takenName, bufferOffsetSec: 0, midiOffsetBeats: 0 });
    await ctx.db.insert("ownerships", { projectId, ownerUserId: owner, clipId });
  });
  const before = await materialOf(t);

  const second = await commitApproved(t, deleteAction(audio, 2, 4));
  const piece = await pieceAt(4);
  expect(piece.historyRef).toBe(`${takenName}:2`);
  const removed = await t.withIdentity({ subject: owner }).mutation(api.clips.removeMany, { projectId, clipIds: [piece._id], operationId: "remove-piece" });
  await t.withIdentity({ subject: owner }).mutation(api.clips.restoreDeleted, { recoveryId: removed.recoveries![0]!.recoveryId });

  await restoreRecovery(t, second);
  expect(await materialOf(t)).toEqual(before);
});

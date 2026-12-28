// A rollback deletes the track it created only while nobody has put anything on it. The check runs in the same mutation as the delete.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { createDefaultSynthParams } from "@daw-browser/shared";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = {
  "./_generated/api.ts": () => import("./_generated/api"),
  "./projects.ts": () => import("./projects"),
  "./tracks.ts": () => import("./tracks"),
};

const projectId = "project-1";

const setup = async () => {
  const t = convexTest(schema, modules);
  const user = t.withIdentity({ subject: "owner-1" });
  await user.mutation(api.projects.createOwnedRoom, { projectId });

  const create = async (kind: string) => {
    const created = await user.mutation(api.tracks.serverCreate, { projectId, kind });
    const id = await t.run(async (ctx) => ctx.db.normalizeId("tracks", created));

    if (!id) throw new Error("Expected a created track.");

    return id;
  };

  const trackId = await create("instrument");
  const other = await create("audio");
  const rollback = (unlessUsed = {}) => user.mutation(api.tracks.remove, { trackId, unlessUsed });
  const exists = (id: Id<"tracks">) => t.run(async (ctx) => await ctx.db.get(id) !== null);

  const addEffect = (type: string, instanceId: string, params: Record<string, string>) => t.run(async (ctx) => {
    await ctx.db.insert("effects", { projectId, targetType: "track", trackId, index: 1, type, instanceId, params, createdAt: 1 });
  });

  return { t, user, trackId, other, rollback, exists, addEffect };
};

test("a created instrument track with nothing but its default synth is removed", async () => {
  const world = await setup();

  expect(await world.rollback()).toEqual({ status: "deleted" });
  expect(await world.exists(world.trackId)).toBe(false);
});

test("the devices the caller inserted go with the track", async () => {
  const world = await setup();
  await world.t.run(async (ctx) => {
    const synth = await ctx.db.query("effects").withIndex("by_track", (q) => q.eq("trackId", world.trackId)).unique();

    if (synth) await ctx.db.patch(synth._id, { instanceId: "dropped", params: { kind: "sampler", instanceId: "dropped", params: {} } });
  });
  await world.addEffect("arpeggiator", "arp", {});

  expect(await world.rollback()).toEqual({ status: "conflict", reason: "not-empty" });
  expect(await world.rollback({ instrumentInstanceId: "dropped", arpeggiator: true })).toEqual({ status: "deleted" });
});

test("a clip, an effect, an edited synth, automation, a sidechain, a freeze or a grouped track keeps it", async () => {
  const uses: Array<(world: Awaited<ReturnType<typeof setup>>) => Promise<void>> = [
    ({ t, trackId }) => t.run(async (ctx) => { await ctx.db.insert("clips", { projectId, trackId, startSec: 0, duration: 1 }); }),
    ({ addEffect }) => addEffect("gate", "gate-1", {}),
    ({ t, trackId }) => t.run(async (ctx) => {
      const synth = await ctx.db.query("effects").withIndex("by_track", (q) => q.eq("trackId", trackId)).unique();

      if (synth) await ctx.db.patch(synth._id, { params: { kind: "synth", instanceId: synth.instanceId, params: { ...createDefaultSynthParams(), gain: 0.123 } } });
    }),
    ({ t, trackId }) => t.run(async (ctx) => { await ctx.db.insert("automationEnvelopes", { projectId, targetKind: "track", trackId, targetKey: "k", parameterId: "volume", enabled: true, points: [], updatedAt: 1 }); }),
    ({ t, trackId, other }) => t.run(async (ctx) => { await ctx.db.insert("sidechainRoutes", { projectId, sourceTrackId: trackId, targetTrackId: other, effectInstanceId: "c" }); }),
    ({ t, trackId }) => t.run(async (ctx) => { await ctx.db.insert("trackFreezes", { projectId, trackId, freezeId: "f", state: "frozen", startedBy: "owner-1", createdAt: 1 }); }),
    ({ t, trackId, other }) => t.run(async (ctx) => { await ctx.db.patch(other, { groupId: trackId }); }),
  ];

  for (const use of uses) {
    const world = await setup();
    await use(world);

    expect(await world.rollback()).toEqual({ status: "conflict", reason: "not-empty" });
    expect(await world.exists(world.trackId)).toBe(true);
  }
});

test("a delete the user asks for still takes everything on the track", async () => {
  const world = await setup();
  await world.addEffect("gate", "gate-1", {});

  expect(await world.user.mutation(api.tracks.remove, { trackId: world.trackId })).toEqual({ status: "deleted" });
});

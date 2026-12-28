// A rollback deletes the track it created only while nobody has put anything on it. The check runs in the same mutation as the delete.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { createDefaultArpeggiatorParams, createDefaultSynthParams, type ArpeggiatorParams, type TrackInstrumentParams } from "@daw-browser/shared";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = {
  "./_generated/api.ts": () => import("./_generated/api"),
  "./projects.ts": () => import("./projects"),
  "./tracks.ts": () => import("./tracks"),
};

const projectId = "project-1";
const color = "#336699";

const setup = async () => {
  const t = convexTest(schema, modules);
  const user = t.withIdentity({ subject: "owner-1" });
  await user.mutation(api.projects.createOwnedRoom, { projectId });

  const create = async (kind: string, channelRole?: string) => {
    const created = await user.mutation(api.tracks.serverCreate, { projectId, kind, channelRole, name: "Track", color });
    const id = await t.run(async (ctx) => ctx.db.normalizeId("tracks", created));

    if (!id) throw new Error("Expected a created track.");

    return id;
  };

  const trackId = await create("instrument");
  const other = await create("audio");

  const rollback = (inserted: { instrument?: TrackInstrumentParams; arpeggiator?: ArpeggiatorParams } = {}) => (
    user.mutation(api.tracks.remove, { trackId, unlessUsed: { name: "Track", color, ...inserted } })
  );

  const exists = (id: Id<"tracks">) => t.run(async (ctx) => await ctx.db.get(id) !== null);

  const addEffect = (type: string, instanceId: string, params: ArpeggiatorParams | Record<string, never>) => t.run(async (ctx) => {
    await ctx.db.insert("effects", { projectId, targetType: "track", trackId, index: 1, type, instanceId, params, createdAt: 1 });
  });

  return { t, user, create, trackId, other, rollback, exists, addEffect };
};

test("a created instrument track with nothing but its default synth is removed", async () => {
  const world = await setup();

  expect(await world.rollback()).toEqual({ status: "deleted" });
  expect(await world.exists(world.trackId)).toBe(false);
});

const dropped: TrackInstrumentParams = { kind: "synth", instanceId: "dropped", params: { ...createDefaultSynthParams(), gain: 0.5 } };
const arpeggiator = createDefaultArpeggiatorParams();

const insertDevices = async (world: Awaited<ReturnType<typeof setup>>, instrument: TrackInstrumentParams, arp: ArpeggiatorParams) => {
  await world.t.run(async (ctx) => {
    const synth = await ctx.db.query("effects").withIndex("by_track", (q) => q.eq("trackId", world.trackId)).unique();

    if (synth) await ctx.db.patch(synth._id, { instanceId: instrument.instanceId, params: instrument });
  });
  await world.addEffect("arpeggiator", "arp", arp);
};

test("the devices the caller inserted go with the track, unless a knob of theirs was moved", async () => {
  const world = await setup();
  await insertDevices(world, dropped, arpeggiator);

  expect(await world.rollback()).toEqual({ status: "conflict", reason: "not-empty" });
  expect(await world.rollback({ instrument: { ...dropped, params: { ...dropped.params, gain: 0.4 } }, arpeggiator })).toEqual({ status: "conflict", reason: "not-empty" });
  expect(await world.rollback({ instrument: dropped, arpeggiator: { ...arpeggiator, gate: 0.123 } })).toEqual({ status: "conflict", reason: "not-empty" });
  expect(await world.rollback({ instrument: dropped, arpeggiator })).toEqual({ status: "deleted" });
});

test("a track that moved in the order is still removed", async () => {
  const world = await setup();
  await world.t.run(async (ctx) => { await ctx.db.patch(world.trackId, { index: 7 }); });

  expect(await world.rollback()).toEqual({ status: "deleted" });
});

test("anything the user put on it or changed of it keeps the track", async () => {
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
    ({ t, trackId }) => t.run(async (ctx) => { await ctx.db.patch(trackId, { name: "Mine" }); }),
    ({ t, trackId }) => t.run(async (ctx) => { await ctx.db.patch(trackId, { color: "#ff0000" }); }),
    ({ t, trackId, other }) => t.run(async (ctx) => { await ctx.db.patch(trackId, { groupId: other }); }),
    async ({ user, trackId }) => { await user.mutation(api.tracks.setVolume, { trackId, volume: 0.3 }); },
    async ({ user, trackId }) => { await user.mutation(api.tracks.serverSetPan, { trackId, pan: 0.4 }); },
    async ({ user, trackId }) => { await user.mutation(api.tracks.setMix, { trackId, muted: true }); },
    async ({ user, trackId }) => { await user.mutation(api.tracks.setMix, { trackId, soloed: true }); },
    async ({ user, trackId, create }) => { await user.mutation(api.tracks.setRouting, { trackId, outputTargetId: await create("audio", "group") }); },
    async ({ user, trackId, create }) => { await user.mutation(api.tracks.setRouting, { trackId, sends: [{ targetId: await create("audio", "return"), amount: 0.5 }] }); },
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

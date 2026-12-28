// A crossfade is the incoming clip's fades with a crossfadeBeforeSec, so cloud edit, undo and redo are the setFades write the plain fades use.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";

import { api } from "./_generated/api";
import schema from "./schema";

const modules = {
  "./_generated/api.ts": () => import("./_generated/api"),
  "./clips.ts": () => import("./clips"),
  "./projects.ts": () => import("./projects"),
};

const owner = "owner-1";
const projectId = "project-1";
const plain = { fadeInSec: 0, fadeOutSec: 0, fadeInCurve: 0, fadeOutCurve: 0 };
const crossfade = { fadeInSec: 0.02, fadeOutSec: 0, fadeInCurve: 0.3, fadeOutCurve: 0, fadeInCurvePosition: 0.4, crossfadeBeforeSec: 0.04 };

const seed = async () => {
  const t = convexTest(schema, modules);
  await t.withIdentity({ subject: owner }).mutation(api.projects.createOwnedRoom, { projectId });

  const rows = await t.run(async (ctx) => {
    const trackId = await ctx.db.insert("tracks", { projectId, name: "Audio", index: 0, kind: "audio" });
    await ctx.db.insert("mixerChannels", { projectId, trackId, volume: 0.8, channelRole: "track", sends: [] });
    await ctx.db.insert("ownerships", { projectId, ownerUserId: owner, trackId });
    const outgoing = await ctx.db.insert("clips", { projectId, trackId, startSec: 2, duration: 2, name: "A", sourceDurationSec: 6, bufferOffsetSec: 0 });
    const incoming = await ctx.db.insert("clips", { projectId, trackId, startSec: 4, duration: 2, name: "B", sourceDurationSec: 6, bufferOffsetSec: 2 });
    await ctx.db.insert("ownerships", { projectId, ownerUserId: owner, clipId: outgoing });
    await ctx.db.insert("ownerships", { projectId, ownerUserId: owner, clipId: incoming });

    return { outgoing, incoming };
  });

  return { t: t.withIdentity({ subject: owner }), ...rows };
};

const stored = (world: Awaited<ReturnType<typeof seed>>) => world.t.run(async (ctx) => {
  const rows = await ctx.db.query("clips").withIndex("by_room", (q) => q.eq("projectId", projectId)).collect();

  return { starts: rows.map((row) => [row.startSec, row.duration]), fades: rows.find((row) => row._id === world.incoming)?.fades };
});

test("a crossfade is stored on the incoming clip, undone and redone as one write each, and never moves a clip", async () => {
  const world = await seed();
  const startsBefore = (await stored(world)).starts;

  expect(await world.t.mutation(api.clips.serverSetFades, { clipId: world.incoming, fades: crossfade })).toEqual({ status: "applied" });
  const created = await stored(world);
  expect(created.fades).toMatchObject({ fadeInSec: 0.02, fadeInCurve: 0.3, fadeInCurvePosition: 0.4, crossfadeBeforeSec: 0.04 });
  expect(created.starts).toEqual(startsBefore);

  expect(await world.t.mutation(api.clips.serverSetFades, { clipId: world.incoming, fades: plain })).toEqual({ status: "applied" });
  expect((await stored(world)).fades).not.toHaveProperty("crossfadeBeforeSec");

  expect(await world.t.mutation(api.clips.serverSetFades, { clipId: world.incoming, fades: crossfade })).toEqual({ status: "applied" });
  expect((await stored(world)).fades).toEqual(created.fades);
});

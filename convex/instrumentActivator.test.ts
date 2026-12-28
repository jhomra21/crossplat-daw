import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { createDefaultSynthParams, normalizeTrackInstrumentParams } from "@daw-browser/shared";

import { api } from "./_generated/api";
import schema from "./schema";

// The instrument activator is stored with the instrument row.
//
// - a switched-off instrument is refused by the argument validator -> switch-off-is-accepted
// - the row loses or ignores the off state                         -> off-state-is-stored
// - switching on leaves the off state behind                       -> switch-on-clears-it
const modules = {
  "./_generated/api.ts": () => import("./_generated/api"),
  "./automation.ts": () => import("./automation"),
  "./effects.ts": () => import("./effects"),
  "./projects.ts": () => import("./projects"),
  "./tracks.ts": () => import("./tracks"),
};

const owner = "activator-owner";
const projectId = "activator-project";

test("an instrument switched off is stored, read back, and switched on again", async () => {
  const t = convexTest(schema, modules);
  await t.withIdentity({ subject: owner }).mutation(api.projects.createOwnedRoom, { projectId });

  const trackId = await t.run(async (ctx) => {
    const id = await ctx.db.insert("tracks", { projectId, name: "Keys", index: 0, kind: "instrument" });
    await ctx.db.insert("mixerChannels", { projectId, trackId: id, volume: 1, channelRole: "track", sends: [] });
    await ctx.db.insert("ownerships", { projectId, ownerUserId: owner, trackId: id });

    return id;
  });

  const as = t.withIdentity({ subject: owner });
  const synth = { kind: "synth" as const, instanceId: "instrument:activator", params: createDefaultSynthParams() };

  const stored = async () => {
    const rows = await t.run((ctx) => ctx.db.query("effects").withIndex("by_track", (q) => q.eq("trackId", trackId)).collect());
    const row = rows.find((entry) => entry.type === "instrument");

    return row ? normalizeTrackInstrumentParams(row.params)?.enabled : "missing";
  };

  await as.mutation(api.effects.serverSetTrackInstrument, { projectId, trackId, instrument: synth });
  expect(await stored()).toBeUndefined();

  await as.mutation(api.effects.serverSetTrackInstrument, { projectId, trackId, instrument: { ...synth, enabled: false } });
  expect(await stored()).toBe(false);

  await as.mutation(api.effects.serverSetTrackInstrument, { projectId, trackId, instrument: synth });
  expect(await stored()).toBeUndefined();
});

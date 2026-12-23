import { expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { build } from "vite";
import solidPlugin from "@solidjs/vite-plugin";
import { z } from "zod";
import { agentBrowser } from "~/test-support/agent-browser";

const stateSchema = z.object({
  calls: z.array(z.string()),
  active: z.string(),
  activeTag: z.string(),
  menuOpen: z.boolean(),
  metronome: z.object({ pressed: z.string().nullable(), lit: z.boolean() }),
  viewMetronomeItem: z.boolean().nullable(),
});

type Driver = {
  browser: ReturnType<typeof agentBrowser>;
  directory: string;
  read: () => Promise<z.infer<typeof stateSchema>>;
  press: (chord: string) => Promise<string[]>;
  click: (selector: string) => Promise<string>;
  clickTrigger: (label: string) => Promise<void>;
};

const withFixture = async (name: string, scenario: (driver: Driver) => Promise<void>) => {
  const directory = `/tmp/daw-${name}-${crypto.randomUUID()}`;
  const repositoryRoot = new URL("../../../../", import.meta.url).pathname;
  const browser = agentBrowser(`daw-${name}-${crypto.randomUUID()}`, { timeoutMs: 60_000 });

  const read = async () => stateSchema.parse(JSON.parse(JSON.parse(await browser("eval", "JSON.stringify(window.menuTransportFocus.state())"))));

  // Presses a chord and returns only the calls it caused.
  const press = async (chord: string) => {
    await browser("eval", "window.menuTransportFocus.clear()");
    await browser("press", chord);

    return (await read()).calls;
  };

  const clickTrigger = async (label: string) => {
    const snapshot = await browser("snapshot", "-i");
    const ref = snapshot.match(new RegExp(`^.*menuitem "${label}".*ref=(e\\d+)`, "m"))?.[1];

    if (!ref) throw new Error(`The ${label} trigger is missing from:\n${snapshot}`);
    await browser("click", `@${ref}`);
  };

  await mkdir(directory, { recursive: true });

  try {
    const result = await build({
      root: repositoryRoot,
      configFile: false,
      logLevel: "silent",
      plugins: [solidPlugin()],
      resolve: { alias: { "~": `${repositoryRoot}src` } },
      build: {
        write: false,
        minify: false,
        lib: {
          entry: new URL("./menu-transport-focus.browser-runtime.tsx", import.meta.url).pathname,
          formats: ["iife"],
          name: "menuTransportFocusFixture",
        },
      },
    });

    const output = Array.isArray(result) ? result[0] : result;

    if (!output || !("output" in output)) throw new Error("Expected a single fixture bundle.");
    const bundle = output.output.find((chunk) => chunk.type === "chunk")?.code ?? "";
    await Bun.write(`${directory}/index.html`, `<!doctype html><body><script>window.addEventListener("error", (event) => { window.__fixtureError = event.message; });</script><script>${bundle}</script>`);
    await browser("open", `file://${directory}/index.html`);
    await browser("wait", "--fn", "!!window.menuTransportFocus || !!window.__fixtureError");
    expect(JSON.parse(JSON.parse(await browser("eval", "JSON.stringify(window.__fixtureError ?? null)")))).toBeNull();
    await scenario({ browser, directory, read, press, click: (selector) => browser("click", selector), clickTrigger });
    console.log(`${name} evidence: ${directory}`);
  } finally {
    await browser("close").catch(() => undefined);
    await rm(`${directory}/index.html`, { force: true });
  }
};

test("timeline shortcuts keep working after a menu or a transport button took focus", () => withFixture("menu-transport-focus", async ({ browser, directory, read, press, click, clickTrigger }) => {
      // Edit menu, then Escape: focus returns to the menubar trigger. Mac (Cmd) and Windows (Ctrl) chords.
      await clickTrigger("Edit");
      await browser("wait", "--fn", "document.querySelector('[role=menu]') !== null");
      await browser("press", "Escape");
      await browser("wait", "--fn", "document.querySelector('[role=menu]') === null");
      expect((await read()).active).toBe("Edit");
      expect(await press("Control+e")).toEqual(["timeline:split"]);
      expect(await press("Meta+e")).toEqual(["timeline:split"]);
      expect(await press("Control+d")).toEqual(["timeline:duplicate"]);
      expect(await press("Meta+z")).toEqual(["timeline:undo"]);
      expect(await press("Delete")).toEqual(["timeline:delete"]);

      // A menu that is open still owns its keys.
      await clickTrigger("Edit");
      await browser("wait", "--fn", "document.querySelector('[role=menu]')?.contains(document.activeElement)");
      expect(await press("Delete")).toEqual([]);
      expect((await read()).menuOpen).toBe(true);
      await browser("press", "Escape");
      await browser("wait", "--fn", "document.querySelector('[role=menu]') === null");

      // A transport button keeps focus after a click.
      await click('[aria-label="Play"]');
      expect((await read()).active).toBe("Play");
      expect(await press("Home")).toEqual(["timeline:locate-start"]);
      expect(await press("End")).toEqual(["timeline:locate-end"]);
      expect(await press("ArrowRight")).toEqual(["timeline:nudge:1"]);
      expect(await press("Control+z")).toEqual(["timeline:undo"]);

      // Space on a focused button is the transport shortcut once, and the button is not also clicked.
      expect(await press("Space")).toEqual(["timeline:space"]);

      // Loop button too.
      await click('[aria-label="Loop region"]');
      expect(await press("Home")).toEqual(["timeline:locate-start"]);

      // The tempo field and the time signature fields own their keys.
      await click('input[pattern="[0-9]*"]');
      expect((await read()).activeTag).toBe("INPUT");
      expect(await press("Home")).toEqual([]);
      expect(await press("Delete")).toEqual([]);
      expect(await press("Control+z")).toEqual([]);

  await browser("screenshot", `${directory}/after.png`);
}), 180_000);

test("the metronome shows its on/off state on the transport button and in the View menu", () => withFixture("metronome-state", async ({ browser, directory, read, click, clickTrigger }) => {
  const off = await read();
  expect(off.metronome).toEqual({ pressed: "false", lit: false });

  await click('[aria-label="Metronome"]');
  await browser("wait", "--fn", "window.menuTransportFocus.state().metronome.pressed === 'true'");
  // Lit the way the Loop and Snap toggles are.
  expect((await read()).metronome).toEqual({ pressed: "true", lit: true });

  await clickTrigger("View");
  await browser("wait", "--fn", "window.menuTransportFocus.state().viewMetronomeItem !== null");
  expect((await read()).viewMetronomeItem).toBe(true);
  await browser("press", "Escape");
  await browser("wait", "--fn", "document.querySelector('[role=menu]') === null");

  await click('[aria-label="Metronome"]');
  await browser("wait", "--fn", "window.menuTransportFocus.state().metronome.pressed === 'false'");
  expect((await read()).metronome).toEqual({ pressed: "false", lit: false });
  await clickTrigger("View");
  await browser("wait", "--fn", "window.menuTransportFocus.state().viewMetronomeItem !== null");
  expect((await read()).viewMetronomeItem).toBe(false);
  await browser("screenshot", `${directory}/metronome-off.png`);
}), 180_000);

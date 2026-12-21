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
  metronome: z.object({ pressed: z.string().nullable(), className: z.string() }),
  viewMetronomeItem: z.object({ role: z.string().nullable(), checked: z.string().nullable(), hasCheck: z.boolean() }).nullable(),
});

test("timeline shortcuts keep working after a menu or a transport button took focus", async () => {
  const directory = `/tmp/daw-menu-transport-focus-${crypto.randomUUID()}`;
  const repositoryRoot = new URL("../../../../", import.meta.url).pathname;
  const browser = agentBrowser(`daw-menu-transport-focus-${crypto.randomUUID()}`, { timeoutMs: 60_000 });

  const read = async () => stateSchema.parse(JSON.parse(JSON.parse(await browser("eval", "JSON.stringify(window.menuTransportFocus.state())"))));

  const click = (selector: string) => browser("click", selector);

  // Presses a chord and returns only the calls it caused.
  const press = async (chord: string) => {
    await browser("eval", "window.menuTransportFocus.clear()");
    await browser("press", chord);

    return (await read()).calls;
  };

  const clickEditTrigger = async () => {
    const snapshot = await browser("snapshot", "-i");
    const ref = snapshot.match(/^.*menuitem "Edit".*ref=(e\d+)/m)?.[1];

    if (!ref) throw new Error(`The Edit trigger is missing from:\n${snapshot}`);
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

    // Edit menu, then Escape: focus returns to the menubar trigger. Mac (Cmd) and Windows (Ctrl) chords.
    await clickEditTrigger();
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
    await clickEditTrigger();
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
    console.log(`Menu/transport focus evidence: ${directory}`);
  } finally {
    await browser("close").catch(() => undefined);
    await rm(`${directory}/index.html`, { force: true });
  }
}, 180_000);

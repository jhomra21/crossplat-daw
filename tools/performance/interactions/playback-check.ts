// Before the interactions: does Play start this project? A project over an engine limit is refused ("Playback is unavailable: ..."), and that is a capacity result,
// not a frame result. The caller records it as REFUSED and still measures every interaction that needs no playback.
import { z } from "zod"
import { evaluate, type Cdp } from "../profile/cdp"
import { click } from "./input"
import { pause, seekToStart } from "./interactions"
import { buttonCenter } from "./page-scripts"

const settleMs = 4000

export type PlaybackCheck = { readonly refused: boolean; readonly message: string }

export const checkPlayback = async (cdp: Cdp): Promise<PlaybackCheck> => {
  await pause(cdp)
  await seekToStart(cdp)
  await click(cdp, z.object({ x: z.number(), y: z.number() }).parse(await evaluate(cdp, buttonCenter("Play"))))
  await Bun.sleep(settleMs)

  const state = z.object({ playing: z.boolean(), message: z.string() }).parse(await evaluate(cdp, `(() => {
    const text = document.body.innerText
    const at = text.indexOf("Playback is unavailable")

    return { playing: document.querySelector("button[aria-label='Pause']") !== null, message: at === -1 ? "" : text.slice(at, at + 240).split("\\n")[0] ?? "" }
  })()`))

  await pause(cdp).catch(() => undefined)

  return { refused: !state.playing || state.message !== "", message: state.message === "" && !state.playing ? "Play did not start and no message was shown." : state.message }
}

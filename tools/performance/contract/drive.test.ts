import { expect, test } from "bun:test"
import { loadedProjectExpression } from "./drive"

const spec = { tracks: 2, clips: 1 }

// Evaluates the page expression against a document holding the given elements.
const loadedWith = (input: { tracks: number; clips: number; transportLabel?: "Play" | "Pause" }) => {
  const document = {
    querySelectorAll: (selector: string) => Array.from({ length: selector.startsWith("[aria-label^=") ? input.tracks : input.clips }),
    querySelector: (selector: string) => selector.includes(`'${input.transportLabel}'`) ? {} : null,
  }

  return new Function("document", `return ${loadedProjectExpression(spec)}`)(document)
}

test("a project is loaded once its tracks and clips show, whether the transport is stopped or already playing", () => {
  expect(loadedWith({ tracks: 2, clips: 1, transportLabel: "Play" })).toBe(true)
  // An armed auto play presses Play the moment the project is complete, and a healthy engine keeps playing from then on.
  expect(loadedWith({ tracks: 2, clips: 1, transportLabel: "Pause" })).toBe(true)
})

test("a project missing tracks, clips or a transport button is not loaded", () => {
  expect(loadedWith({ tracks: 1, clips: 1, transportLabel: "Play" })).toBe(false)
  expect(loadedWith({ tracks: 2, clips: 0, transportLabel: "Pause" })).toBe(false)
  expect(loadedWith({ tracks: 2, clips: 1 })).toBe(false)
})

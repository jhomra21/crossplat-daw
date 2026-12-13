export const benchmarkStartupStage = (
  enabled: string | undefined,
  stage: "before-native-helper" | "after-native-helper" | "before-socket" | "after-socket" | "window-created" | "native-ready" | "window-loaded" | "unexpected-window-loaded" | "session-committed",
  log: (line: string) => void,
  // Wall-clock stamp for stages the harness lines up with renderer marks (performance.timeOrigin + mark time).
  epochMs?: number,
  // What the committed native session holds, so the harness can tell a partial commit from the one with the whole project.
  // Read lazily: counting means parsing the graph frame, which only a benchmark run should pay for.
  session?: () => { tracks: number },
) => {
  if (enabled !== "1") return
  const stamp = epochMs === undefined ? "" : ` epochMs=${epochMs}`
  log(`[benchmark-startup] ${stage}${stamp}${session === undefined ? "" : ` tracks=${session().tracks}`}`)
}

export const benchmarkLoadFailure = (
  enabled: string | undefined, code: number, _url: string, log: (line: string) => void,
) => {
  if (enabled === "1") log(`[benchmark-startup] load-failed code=${code}`)
}

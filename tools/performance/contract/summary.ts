import { foreignCpuLimitPercent, medianByOpenIndex } from "./protocol"
import { summarizeSet } from "./stats"
import { primaryMetrics, zeroGates, type FixtureName, type SetRecording, type SummaryFile, type Target } from "./spec"

// Collects the runs of one target and fixture into one entry of summary.json. The primary open to ready is the first open of
// each timing launch (later opens are systematically faster on the web and bimodal on the Mac; they are reported as
// openToReadyRepeatMs, never gated). A set is valid only if every primary metric's interquartile range is within 15% of its
// median and no kept run is above the foreign CPU limit.
export const summarizeRuns = (target: Target, fixture: FixtureName, recording: SetRecording): SummaryFile["sets"][number] => {
  const { results, discarded } = recording
  const opens = results.flatMap((result) => result.opens)
  const [firstOpens, repeatOpens] = [opens.filter((open) => open.openIndex === 0), opens.filter((open) => open.openIndex > 0)]
  const names = [...new Set(results.flatMap((result) => Object.keys(result.metrics)))]

  const metrics = Object.fromEntries(names.map((name) => [name, summarizeSet(results.flatMap((result) => result.metrics[name] === undefined ? [] : [result.metrics[name]]))]))

  if (firstOpens.length > 0) metrics.openToReadyMs = summarizeSet(firstOpens.map((open) => open.openToReadyMs))

  if (repeatOpens.length > 0) metrics.openToReadyRepeatMs = summarizeSet(repeatOpens.map((open) => open.openToReadyMs))

  const gates = Object.fromEntries(zeroGates[target].map((name) => [name, results.reduce((total, result) => total + (result.metrics[name] ?? 0), 0)]))
  const keptOverForeignLimit = results.filter((result) => result.foreignCpuPercent > foreignCpuLimitPercent).length

  return {
    target,
    fixture,
    runs: results.length,
    loadAverage1m: results.map((result) => result.loadAverage1m),
    metrics,
    openToReadyMedianByIndex: medianByOpenIndex(opens),
    foreignCpuLimitPercent,
    keptOverForeignLimit,
    discarded,
    zeroGates: gates,
    valid: keptOverForeignLimit === 0 && primaryMetrics[target].every((name) => metrics[name]?.valid === true),
  }
}

// Busy time per process and thread over the trace window, from ThreadControllerImpl::RunTask.
// Usage: bun tools/performance/redraw-rates/threads.ts <out-directory> <run-name>...
import path from "node:path"
import { processNames, readTrace, round2, sum, threadNames, tracePath } from "./trace"

const [outDirectory, ...names] = Bun.argv.slice(2)

if (!outDirectory || names.length === 0) throw new Error("Usage: threads.ts <out-directory> <run-name>...")

const entries = await Promise.all(names.map(async (name): Promise<[string, { thread: string; msPerSec: number }[]]> => {
  const events = await readTrace(tracePath(outDirectory, name))
  const threads = threadNames(events)
  const processes = processNames(events)
  const tasks = events.filter((event) => event.ph === "X" && event.name === "ThreadControllerImpl::RunTask")
  const windowS = (Math.max(...tasks.map((task) => task.ts + task.dur)) - Math.min(...tasks.map((task) => task.ts))) / 1e6
  const busy = Map.groupBy(tasks, (task) => `${processes.get(task.pid) ?? task.pid} / ${threads.get(`${task.pid}:${task.tid}`) ?? task.tid}`)

  const top = [...busy]
    .map(([thread, set]) => ({ thread, msPerSec: round2(sum(set.map((task) => task.dur)) / 1000 / windowS) }))
    .toSorted((a, b) => b.msPerSec - a.msPerSec)
    .slice(0, 8)

  return [name, top]
}))

const out = Object.fromEntries(entries)

await Bun.write(path.join(outDirectory, "threads.json"), JSON.stringify(out, null, 1))

console.log(JSON.stringify(out, null, 1))

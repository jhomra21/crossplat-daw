import { expect, test } from "bun:test"
import { assertQuietMachine, foreignCpuPercent, maximumLoadAverage } from "./machine"

test("refuses to start when the 1-minute load average is above 2.0 and says what it saw", () => {
  expect(() => assertQuietMachine(2.01)).toThrow("2.01")
  expect(maximumLoadAverage).toBe(2)
})

test("records the load average when the machine is quiet", () => {
  expect(assertQuietMachine(1.59)).toBe(1.59)
  expect(assertQuietMachine(2)).toBe(2)
})

const row = (pid: number, ppid: number, cpuSeconds: number, command = "x") => ({ pid, ppid, rssKb: 0, cpuSeconds, command })

test("foreign CPU is the CPU of every process outside the launched tree, as percent of one core", () => {
  const start = [row(1, 0, 5), row(2, 1, 5), row(3, 99, 10)]
  // pid 4 started inside the window and counts from zero; pids 1 and 2 are the app and its child.
  const end = [row(1, 0, 25), row(2, 1, 25), row(3, 99, 40), row(4, 99, 6)]

  expect(foreignCpuPercent(start, end, [1], 60).percent).toBeCloseTo(60)
})

test("foreign CPU ignores the tree even when the tree is the only thing running", () => {
  expect(foreignCpuPercent([row(1, 0, 0)], [row(1, 0, 30)], [1], 60).percent).toBe(0)
})

test("foreign CPU excludes the harness process tree, so its own ps and helper processes do not count", () => {
  // pid 1 is the app; pid 50 is the bun harness and pid 51 a ps it spawned, which used 20 s inside the window.
  const start = [row(1, 0, 5), row(50, 0, 5)]
  const end = [row(1, 0, 25), row(50, 0, 5), row(51, 50, 20, "/bin/ps -axo pid=,ppid=,rss=,time=,command=")]

  expect(foreignCpuPercent(start, end, [1, 50], 60)).toEqual({ percent: 0, top: [] })
})

test("foreign CPU excludes WindowServer, coreaudiod and kernel_task, which the app's window and audio depend on", () => {
  const start = [row(1, 0, 5), row(10, 0, 5), row(11, 0, 5), row(12, 0, 5)]

  const end = [
    row(1, 0, 25),
    row(10, 0, 35, "/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer -daemon"),
    row(11, 0, 20, "/usr/sbin/coreaudiod"),
    row(12, 0, 35, "kernel_task"),
  ]

  expect(foreignCpuPercent(start, end, [1], 60)).toEqual({ percent: 0, top: [] })
})

test("foreign CPU counts a real other process such as clang by its executable name, summing its instances", () => {
  const start = [row(1, 0, 5), row(20, 0, 0)]
  const clang = "/Library/Developer/CommandLineTools/usr/bin/clang -c main.c -o main.o"
  const end = [row(1, 0, 25), row(20, 0, 30, clang), row(21, 0, 6, clang)]
  const result = foreignCpuPercent(start, end, [1], 60)

  expect(result.percent).toBeCloseTo(60)
  expect(result.top.map((entry) => entry.name)).toEqual(["clang"])
  expect(result.top[0]?.cpuPercent).toBeCloseTo(60)
})

test("the top five foreign processes are listed largest first, idle ones are left out, and the total counts every process", () => {
  // Seven busy processes at 10, 70, 40, 20, 60, 5 and 30 percent of one core over 60 s, plus one idle process.
  const busy = [6, 42, 24, 12, 36, 3, 18].map((cpuSeconds, index) => row(100 + index, 0, cpuSeconds, `/usr/bin/tool-${index}`))
  const end = [row(1, 0, 0), row(200, 0, 0, "/usr/bin/idle"), ...busy]
  const result = foreignCpuPercent([row(1, 0, 0), row(200, 0, 0, "/usr/bin/idle")], end, [1], 60)

  expect(result.percent).toBeCloseTo(235)
  expect(result.top.map((entry) => entry.name)).toEqual(["tool-1", "tool-4", "tool-2", "tool-6", "tool-3"])
  expect(result.top[0]?.cpuPercent).toBeCloseTo(70)
})

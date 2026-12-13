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

const row = (pid: number, ppid: number, cpuSeconds: number) => ({ pid, ppid, rssKb: 0, cpuSeconds, command: "x" })

test("foreign CPU is the CPU of every process outside the launched tree, as percent of one core", () => {
  const start = [row(1, 0, 5), row(2, 1, 5), row(3, 99, 10)]
  // pid 4 started inside the window and counts from zero; pids 1 and 2 are the app and its child.
  const end = [row(1, 0, 25), row(2, 1, 25), row(3, 99, 40), row(4, 99, 6)]

  expect(foreignCpuPercent(start, end, 1, 60)).toBeCloseTo(60)
})

test("foreign CPU ignores the tree even when the tree is the only thing running", () => {
  expect(foreignCpuPercent([row(1, 0, 0)], [row(1, 0, 30)], 1, 60)).toBe(0)
})

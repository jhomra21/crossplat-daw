import { expect, test } from "bun:test"
import { assertQuietMachine, maximumLoadAverage } from "./machine"

test("refuses to start when the 1-minute load average is above 2.0 and says what it saw", () => {
  expect(() => assertQuietMachine(2.01)).toThrow("2.01")
  expect(maximumLoadAverage).toBe(2)
})

test("records the load average when the machine is quiet", () => {
  expect(assertQuietMachine(1.59)).toBe(1.59)
  expect(assertQuietMachine(2)).toBe(2)
})

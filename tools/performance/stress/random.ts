// Seeded, dependency-free random numbers: the same seed always gives the same project.
export type Random = {
  readonly next: () => number
  readonly int: (min: number, max: number) => number
  readonly range: (min: number, max: number) => number
  readonly chance: (probability: number) => boolean
  readonly pick: <Value>(values: readonly Value[]) => Value
  readonly shuffle: <Value>(values: readonly Value[]) => Value[]
}

const fnv1a = (text: string) => {
  let hash = 0x811c9dc5

  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193)

  return hash >>> 0
}

// A stable child seed: adding a track or a label never changes the numbers drawn for another label.
export const childSeed = (seed: number, label: string) => (seed ^ fnv1a(label)) >>> 0

export const createRandom = (seed: number): Random => {
  let state = seed >>> 0

  // mulberry32
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)

    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }

  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1))

  const pick = <Value>(values: readonly Value[]): Value => {
    const value = values[int(0, values.length - 1)]

    if (value === undefined) throw new Error("Cannot pick from an empty list.")

    return value
  }

  const shuffle = <Value>(values: readonly Value[]): Value[] => {
    const copy = [...values]

    for (let index = copy.length - 1; index > 0; index -= 1) {
      const other = int(0, index)
      const held = copy[index]
      const swap = copy[other]

      if (held === undefined || swap === undefined) throw new Error("Shuffle index out of range.")
      copy[index] = swap
      copy[other] = held
    }

    return copy
  }

  return { next, int, range: (min, max) => min + next() * (max - min), chance: (probability) => next() < probability, pick, shuffle }
}

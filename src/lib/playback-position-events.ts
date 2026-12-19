// What the playhead waits for instead of the display: a backend says that its position moved or that it stopped being
// active, and the listener decides whether a frame is worth requesting.
export const createPositionEvents = () => {
  const listeners = new Set<() => void>()

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener)

      return () => { listeners.delete(listener) }
    },
    notify: () => {
      for (const listener of listeners) listener()
    },
  }
}

export type PositionEvents = ReturnType<typeof createPositionEvents>

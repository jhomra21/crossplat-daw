import { createMemo, type Accessor } from 'solid-js'
import type { RuntimeClip } from '~/lib/timeline-runtime-types'

const equalExceptStart = (a: RuntimeClip, b: RuntimeClip) => {
  const before = new Map(Object.entries(a))
  const after = Object.entries(b)

  return after.length === before.size && after.every(([key, value]) => key === 'startSec' || (before.has(key) && before.get(key) === value))
}

// The clip as if it started at zero. A clip's waveform does not depend on where the clip is, so what is computed from this stays
// as it is while the clip is dragged.
export const createClipAtOrigin = (clip: Accessor<RuntimeClip>) => createMemo<RuntimeClip>(
  () => ({ ...clip(), startSec: 0 }),
  { equals: equalExceptStart },
)

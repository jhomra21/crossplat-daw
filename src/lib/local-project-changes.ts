import { z } from 'zod'

const changeTarget = new EventTarget()
const projectStateChangeTarget = new EventTarget()

// Per-project count of notified changes, scoped like `changeTarget`: it lives for the page and is never reset, so a
// reader that sampled it before a read knows every change up to that number was already visible to the read.
const changeSequences = new Map<string, number>()

export const localProjectChangeSequence = (projectId: string) => changeSequences.get(projectId) ?? 0

// The same project can be open in more than one tab, and all of them read the same stored rows. A channel does not hear
// its own messages, so one channel per page counts only what other tabs saved. It opens with the first reader: an open
// channel keeps a command-line process that only writes from ending.
const otherTabsChannelName = 'daw-local-project-changes'
const otherTabChangeSequences = new Map<string, number>()
let otherTabs: BroadcastChannel | undefined

export const otherTabProjectChangeSequence = (projectId: string) => {
  if (!otherTabs) {
    otherTabs = new BroadcastChannel(otherTabsChannelName)
    otherTabs.addEventListener('message', ({ data }: MessageEvent<unknown>) => {
      const saved = z.string().safeParse(data)

      if (saved.success) otherTabChangeSequences.set(saved.data, (otherTabChangeSequences.get(saved.data) ?? 0) + 1)
    })
  }

  return otherTabChangeSequences.get(projectId) ?? 0
}

const tellOtherTabs = (projectId: string) => {
  if (otherTabs) return otherTabs.postMessage(projectId)
  const channel = new BroadcastChannel(otherTabsChannelName)
  channel.postMessage(projectId)
  channel.close()
}

let deliverChange: ((projectId: string) => void) | undefined

// A worker's own channel would reach the page that started it as a change of another tab. It hands its changes to that
// page instead, which notifies as for a change of its own.
export const deliverLocalProjectChanges = (deliver: (projectId: string) => void) => { deliverChange = deliver }

export const notifyLocalProjectChanged = (projectId: string) => {
  if (deliverChange) {
    deliverChange(projectId)

    return localProjectChangeSequence(projectId)
  }

  const sequence = localProjectChangeSequence(projectId) + 1
  changeSequences.set(projectId, sequence)
  changeTarget.dispatchEvent(new CustomEvent(projectId))
  tellOtherTabs(projectId)

  return sequence
}

export const notifyLocalProjectStateChanged = (projectId: string) => {
  projectStateChangeTarget.dispatchEvent(new CustomEvent(projectId))
}

export const subscribeToLocalProjectChanges = (
  projectId: string,
  callback: () => void,
) => {
  changeTarget.addEventListener(projectId, callback)

  return () => changeTarget.removeEventListener(projectId, callback)
}

export const subscribeToLocalProjectStateChanges = (
  projectId: string,
  callback: () => void,
) => {
  projectStateChangeTarget.addEventListener(projectId, callback)

  return () => projectStateChangeTarget.removeEventListener(projectId, callback)
}

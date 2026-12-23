export const userCaseSampleRate = 48_000
export const userCaseSourceSec = 8
export const userCaseCopies = 6
export const userCaseTracks = 6
export const userCaseProjectName = "User Case 6 Track v1"
export const userCaseArchiveName = "user-case-6-track-v1.dawproject"
export const userCaseClipGain = 1
export const userCaseColors = ["#ff5f57", "#febc2e", "#28c840", "#4da3ff", "#a78bfa", "#f472b6"] as const

// Tracks 2 to 6 hold one copy of the source; track 1 holds six in a row. Every first copy starts at bar 1 (0 s).
export const userCaseClips = Object.freeze(Array.from({ length: userCaseTracks }, (_, track) => Array.from({ length: track === 0 ? userCaseCopies : 1 }, (_, copy) => ({
  trackIndex: track,
  startSec: copy * userCaseSourceSec,
  name: `Dynamics ${track + 1}.${copy + 1} Clip`,
}))).flat())

// Decaying bursts: a 110 Hz tone with two harmonics hit on every beat at 120 bpm, alternating strong and soft, each decaying over about 0.25 s. Peak 0.9.

// The largest absolute value the decaying tone below reaches at 48 kHz before scaling.
const bodyPeak = 1.367035

export const userCaseSample = (frame: number) => {
  const t = frame / userCaseSampleRate
  const beat = Math.floor(t / 0.5)
  const age = t - beat * 0.5
  const strength = beat % 4 === 0 ? 1 : beat % 2 === 0 ? 0.6 : 0.3
  const body = Math.sin(2 * Math.PI * 110 * age) + 0.5 * Math.sin(2 * Math.PI * 220 * age) + 0.25 * Math.sin(2 * Math.PI * 330 * age)

  return 0.9 * strength * Math.exp(-age / 0.08) * body / bodyPeak
}

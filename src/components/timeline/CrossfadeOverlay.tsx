import { createMemo, createSignal, onCleanup, type Component } from 'solid-js'

import { withCrossfade, withoutCrossfade, type Crossfade, type CrossfadeLimits } from '@daw-browser/timeline-core/clip-crossfades'
import { clipFadesEqual, fadeGainAtClipTime, getNormalizedClipFadeBezierControlPoint, normalizeClipFades, type ClipFades } from '@daw-browser/timeline-core/clip-fades'
import { nativeListener } from '~/lib/native-listener'
import { pointerPositionInFadeOverlay, updateFadeDraft, updateFadeDraftForKeyboard } from './clip-fade-interaction'

// The crossfade between a clip and the one before it, drawn over both: the two curves cross, a diamond shapes them, and the squares at
// the ends set how far it reaches into each clip. It is the incoming clip's fade-in, so every edit is a write of that clip's fades.

type CrossfadeOverlayProps = {
  crossfade: Crossfade
  limits: CrossfadeLimits
  incoming: { id: string; name: string; duration: number; fades?: ClipFades }
  clipHeightPx: number
  pixelsPerSecond: number
  timeToX: (timeSec: number) => number
  clientXToTime: (clientX: number) => number
  canEdit: boolean
  onCommit: (clipId: string, fades: ClipFades, baseline: ClipFades) => void
}

type Draft = { before: number; after: number; curve: number; position: number }

type Mode = 'start' | 'end' | 'curve'

const KEY_STEP_SEC = 0.05
const HEADER_PX = 20

const CrossfadeOverlay: Component<CrossfadeOverlayProps> = (props) => {
  const [draft, setDraft] = createSignal<Draft>()
  let overlay: HTMLDivElement | undefined

  let active:
    | { pointerId: number; target: Element; mode: Mode; baseline: Draft }
    | undefined

  const stored = (): Draft => ({
    before: props.crossfade.beforeSec,
    after: props.crossfade.afterSec,
    curve: props.crossfade.curve,
    position: props.crossfade.curvePosition,
  })

  const current = createMemo(() => draft() ?? stored())
  const spanSec = () => current().before + current().after
  const baseline = () => normalizeClipFades(props.incoming.fades, props.incoming.duration)

  const fadesOf = (value: Draft) => normalizeClipFades({
    ...withCrossfade(props.incoming, props.limits, value.before, value.after),
    fadeInCurve: value.curve,
    fadeInCurvePosition: value.position,
  }, props.incoming.duration)

  const commit = (next: ClipFades) => {
    const from = baseline()

    if (!clipFadesEqual(next, from, props.incoming.duration)) props.onCommit(props.incoming.id, next, from)
  }

  const virtualFades = (value: Draft) => normalizeClipFades({ fadeInSec: value.before + value.after, fadeInCurve: value.curve, fadeInCurvePosition: value.position, fadeOutSec: 0, fadeOutCurve: 0 }, value.before + value.after)

  const finish = (apply: boolean) => {
    const interaction = active

    if (!interaction) return
    const result = draft()
    active = undefined
    setDraft()
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up, true)
    window.removeEventListener('pointercancel', cancel, true)

    try {
      if (interaction.target.hasPointerCapture(interaction.pointerId)) interaction.target.releasePointerCapture(interaction.pointerId)
    } catch {}

    if (apply && result) commit(fadesOf(result))
  }

  const move = (event: PointerEvent) => {
    if (!active || event.pointerId !== active.pointerId) return
    event.preventDefault()
    const from = active.baseline
    const border = props.crossfade.borderSec

    if (active.mode === 'start') {
      setDraft({ ...from, before: Math.min(props.limits.maxBeforeSec, Math.max(0, border - props.clientXToTime(event.clientX))) })

      return
    }

    if (active.mode === 'end') {
      setDraft({ ...from, after: Math.min(props.limits.maxAfterSec, Math.max(0, props.clientXToTime(event.clientX) - border)) })

      return
    }

    const bounds = overlay?.getBoundingClientRect()

    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return
    const position = pointerPositionInFadeOverlay(bounds, event)

    const next = updateFadeDraft({
      baseline: virtualFades(from), side: 'fadeIn', mode: 'curve', duration: from.before + from.after,
      overlayWidth: bounds.width, overlayHeight: bounds.height, currentX: position.x, currentY: position.y,
    })

    setDraft({ ...from, curve: next.fadeInCurve, position: next.fadeInCurvePosition })
  }

  const up = (event: PointerEvent) => {
    if (!active || event.pointerId !== active.pointerId) return
    event.preventDefault()
    event.stopPropagation()
    finish(true)
  }

  const cancel = (event: PointerEvent) => {
    if (active && event.pointerId === active.pointerId) finish(false)
  }

  onCleanup(() => finish(false))

  const begin = (mode: Mode, event: PointerEvent) => {
    const target = event.currentTarget

    if (!props.canEdit || event.button !== 0 || !(target instanceof Element)) return
    event.preventDefault()
    event.stopPropagation()
    active = { pointerId: event.pointerId, target, mode, baseline: current() }

    try {
      target.setPointerCapture(event.pointerId)
    } catch {}

    setDraft(current())
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', cancel, true)
  }

  const onKeyDown = (mode: Mode, event: KeyboardEvent) => {
    if (!props.canEdit) return

    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      event.stopPropagation()
      commit(withoutCrossfade(props.incoming))

      return
    }

    const value = stored()

    if (mode === 'curve') {
      const next = updateFadeDraftForKeyboard(virtualFades(value), 'fadeIn', 'curve', value.before + value.after, event.key)

      if (!next) return
      event.preventDefault()
      commit(fadesOf({ ...value, curve: next.fadeInCurve, position: next.fadeInCurvePosition }))

      return
    }

    const direction = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0

    if (direction === 0) return
    event.preventDefault()
    commit(fadesOf(mode === 'start'
      ? { ...value, before: value.before - direction * KEY_STEP_SEC }
      : { ...value, after: value.after + direction * KEY_STEP_SEC }))
  }

  const widthPx = () => spanSec() * props.pixelsPerSecond
  const leftPx = () => props.timeToX(props.crossfade.borderSec - current().before)
  const plotHeightPx = () => Math.max(1, props.clipHeightPx - HEADER_PX)

  const curves = createMemo(() => {
    const span = spanSec()
    const fades = virtualFades(current())

    const points = Array.from({ length: 17 }, (_, index) => {
      const time = (span * index) / 16

      return { x: (index / 16) * 100, gain: fadeGainAtClipTime(fades, span, time) }
    })

    const line = (gain: (value: number) => number) => points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x} ${100 - gain(point.gain) * 100}`).join(' ')

    return { fadeIn: line((gain) => gain), fadeOut: line((gain) => 1 - gain) }
  })

  const diamond = () => {
    const span = spanSec()
    const control = getNormalizedClipFadeBezierControlPoint(virtualFades(current()), span, 'fadeIn')

    return { left: `${(control.x / span) * 100}%`, top: `${100 - control.y * 100}%` }
  }

  const square = 'absolute z-40 size-4 -translate-x-1/2 cursor-ew-resize rounded-full bg-transparent touch-none pointer-events-auto'
  const squareFace = 'absolute left-1/2 size-2.5 -translate-x-1/2 border border-(--clip-content) bg-(--clip-body) pointer-events-none'

  return (
    <div
      ref={(element) => { overlay = element }}
      data-timeline-keyboard-delete="local"
      data-crossfade-for={props.incoming.id}
      data-crossfade-before-sec={current().before}
      data-crossfade-after-sec={current().after}
      class="group/crossfade pointer-events-none absolute z-30"
      style={{ left: `${leftPx()}px`, width: `${widthPx()}px`, top: `${HEADER_PX}px`, height: `${plotHeightPx()}px` }}
    >
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" class="absolute inset-0 size-full overflow-visible">
        <rect x="0" y="0" width="100" height="100" stroke="none" style={{ fill: 'var(--clip-fade-shade)' }} />
        <path d={curves().fadeIn} fill="none" stroke-width="1.5" vector-effect="non-scaling-stroke" style={{ stroke: 'var(--clip-content)' }} />
        <path d={curves().fadeOut} fill="none" stroke-width="1.5" vector-effect="non-scaling-stroke" style={{ stroke: 'var(--clip-content)' }} />
      </svg>
      {props.canEdit && (
        <>
          <button
            type="button"
            role="slider"
            aria-label={`Adjust crossfade start, ${props.incoming.name}`}
            aria-valuemin={0}
            aria-valuemax={props.limits.maxBeforeSec}
            aria-valuenow={current().before}
            class={`${square} bottom-0 left-0`}
            ref={nativeListener('pointerdown', (event) => begin('start', event))}
            onKeyDown={(event) => onKeyDown('start', event)}
          >
            <span class={`${squareFace} bottom-0`} />
          </button>
          <button
            type="button"
            role="slider"
            aria-label={`Adjust crossfade end, ${props.incoming.name}`}
            aria-valuemin={0}
            aria-valuemax={props.limits.maxAfterSec}
            aria-valuenow={current().after}
            class={`${square} bottom-0 left-full`}
            ref={nativeListener('pointerdown', (event) => begin('end', event))}
            onKeyDown={(event) => onKeyDown('end', event)}
          >
            <span class={`${squareFace} bottom-0`} />
          </button>
          <button
            type="button"
            aria-label={`Adjust crossfade curve, use left and right for position and up and down for gain, ${props.incoming.name}`}
            class="group/curve pointer-events-auto absolute z-40 size-4 -translate-x-1/2 -translate-y-1/2 cursor-move rounded-full bg-transparent touch-none"
            style={diamond()}
            ref={nativeListener('pointerdown', (event) => begin('curve', event))}
            onKeyDown={(event) => onKeyDown('curve', event)}
          >
            <span class="absolute left-1/2 top-1/2 size-1.75 -translate-x-1/2 -translate-y-1/2 rotate-45 border border-(--clip-content) bg-(--clip-body) pointer-events-none group-hover/curve:bg-sky-200 group-active/curve:bg-sky-200 group-focus-visible/curve:bg-sky-200" />
          </button>
        </>
      )}
    </div>
  )
}

export default CrossfadeOverlay

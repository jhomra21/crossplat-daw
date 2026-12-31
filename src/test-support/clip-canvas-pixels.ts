// The part of the shared clip canvas that lies over one clip's content, or null while the canvas does not reach it.
export const clipCanvasPixels = (clipId: string) => {
  const clip = document.querySelector(`[data-timeline-clip-id="${clipId}"]`)?.getBoundingClientRect()
  const titleBar = document.querySelector(`[data-timeline-clip-id="${clipId}"] [data-clip-title-bar]`)?.getBoundingClientRect()

  if (!clip || !titleBar) return null

  for (const canvas of document.querySelectorAll<HTMLCanvasElement>('canvas[data-clip-canvas]')) {
    const box = canvas.getBoundingClientRect()
    const scale = canvas.width / box.width
    const left = Math.max(clip.left, box.left)
    const top = Math.max(titleBar.bottom, box.top)
    const width = Math.floor((Math.min(clip.right, box.right) - left) * scale)
    const height = Math.floor((Math.min(clip.bottom, box.bottom) - top) * scale)

    if (width > 0 && height > 0) return canvas.getContext('2d')?.getImageData(Math.ceil((left - box.left) * scale), Math.ceil((top - box.top) * scale), width, height) ?? null
  }

  return null
}

// How much of the clip's content holds paint, from 0 to 1.
export const clipPaintedShare = (clipId: string) => {
  const pixels = clipCanvasPixels(clipId)?.data

  if (!pixels) return 0
  let painted = 0

  for (let index = 3; index < pixels.length; index += 4) if (pixels[index] !== 0) painted += 1

  return painted / (pixels.length / 4)
}

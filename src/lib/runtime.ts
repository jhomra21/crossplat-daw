export const isDesktopRenderer = () => import.meta.env.VITE_DESKTOP === 'true'

export const desktopBridge = () => globalThis.window?.dawDesktop

export const isMacPlatform = () => /Macintosh/.test(navigator.userAgent)

export const contextMenuShortcut = (macShortcut: string) => {
  if (isMacPlatform()) return macShortcut

  const modifiers = [
    ...(macShortcut.includes('⌘') ? ['Ctrl'] : []),
    ...(macShortcut.includes('⇧') ? ['Shift'] : []),
    ...(macShortcut.includes('⌥') ? ['Alt'] : []),
  ]

  const key = macShortcut.replace(/[⌘⇧⌥]/g, '').replace('⌫', 'Backspace')

  return [...modifiers, key].join('+')
}

// Ableton copies a drag with Ctrl on Windows and Option on Mac.
export const isCopyDragModifier = (event: Pick<PointerEvent, 'altKey' | 'ctrlKey'>) => isMacPlatform() ? event.altKey : event.ctrlKey

// Only the primary press starts a gesture. On Mac a Ctrl-press is the secondary click, which opens the context menu.
export const isPrimaryPress = (event: Pick<PointerEvent, 'button' | 'ctrlKey'>) => event.button === 0 && !(isMacPlatform() && event.ctrlKey)

export const isMacDesktop = () => desktopBridge() !== undefined && isMacPlatform()

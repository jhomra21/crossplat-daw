const editableKeyboardTargetTags = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

export const isEditableKeyboardTarget = (target: EventTarget | null) => (
  target instanceof HTMLElement
  && (editableKeyboardTargetTags.has(target.tagName) || target.isContentEditable)
)

export const isLocalTimelineKeyboardTarget = (target: EventTarget | null) => (
  target instanceof Element
  && target.closest('[data-timeline-keyboard-local="true"]') !== null
)

// A control that activates on Space itself, so Space must not also toggle the transport.
export const isLocalSpaceKeyboardTarget = (target: EventTarget | null) => (
  target instanceof Element
  && target.closest('[data-timeline-keyboard-space="local"], [role="menubar"] [aria-haspopup]') !== null
)

// A control whose Delete and Backspace edit its own value, so they must not also delete the selected clip or track.
export const isLocalDeleteKeyboardTarget = (target: EventTarget | null) => (
  target instanceof Element
  && target.closest('[data-timeline-keyboard-delete="local"]') !== null
)

// Arrow and Home keys drive the arrangement only from the page itself, a clip or a plain button (focus stays on a
// transport button after a click), never from a control that uses those keys, such as a menu trigger or a tab.
export const isArrangementKeyboardTarget = (path: readonly EventTarget[]) => {
  const target = path[0]

  return target instanceof Element
    && (target.tagName === 'BODY' || target.tagName === 'HTML' || target.matches('[data-timeline-clip="1"], button:not([role], [aria-haspopup])'))
}

// Kobalte dialog content is portalled and has role="dialog", without aria-modal.
// Inspect event ancestry, never unrelated dialogs elsewhere in the document.
const isDialogKeyboardTarget = (target: EventTarget | null) => (
  target instanceof Element
  && target.closest('[role="dialog"], [role="alertdialog"], dialog') !== null
)

// A menubar trigger owns keys only while its menu is open; once the menu closes it keeps focus but is just a button.
const isMenuKeyboardTarget = (target: EventTarget | null) => (
  target instanceof Element
  && target.closest('[role="menu"], [role="menubar"] [aria-expanded="true"]') !== null
)

// A range slider is a pointer control, not a text field. It owns keys only while its typed-value draft is open.
const isPointerControlKeyboardTarget = (target: EventTarget | null) => (
  target instanceof Element
  && target.matches('input[type="range"]:not([data-typed-value-draft])')
)

const isTextFieldKeyboardTarget = (target: EventTarget | null) => (
  isEditableKeyboardTarget(target) && !isPointerControlKeyboardTarget(target)
)

// Who owns a keyboard event's composed path: a text field, an overlay, or (null) the timeline.
export const keyboardTargetOwner = (path: readonly EventTarget[]): "editable" | "overlay" | null => {
  if (path.some(isTextFieldKeyboardTarget)) return "editable"

  if (path.some(isDialogKeyboardTarget) || path.some(isMenuKeyboardTarget)) return "overlay"

  return null
}

export const isKeyboardEventOwnedByOverlay = (event: KeyboardEvent) => (
  keyboardTargetOwner(event.composedPath().filter((target): target is EventTarget => target != null)) !== null
)

export const isButtonKeyboardTarget = (target: EventTarget | null) => (
  target instanceof Element
  && target.closest('button, [role="button"]') !== null
)

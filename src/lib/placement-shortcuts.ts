import type { BoardEdits } from "./board-edits"
import type { NativePlacementInteractions } from "./interactions"
import type { BoardAxis } from "./move-gizmo"
import type { PlacementDialog } from "./placement-dialogs"
import type { GroupAction, PlacementModel } from "./placement-model"
import { applyPlacementTool } from "./placement-tools"
import type { Point } from "./placement-types"
import type { PlacementMode, ViewportSettings } from "./viewport-gesture"

interface ShortcutOptions {
  root: HTMLElement
  signal: AbortSignal
  model: PlacementModel
  boardEdits: BoardEdits
  settings: ViewportSettings
  getGestures: () => NativePlacementInteractions | undefined
  canDispatch: (event: KeyboardEvent) => boolean
  selectSide: () => void
  startBox: () => void
  startRouteGuides: () => void
  setMode: (mode: PlacementMode) => void
  turn: (degrees: number) => void
  flip: () => void
  toggleLock: () => void
  editGroup: (action: GroupAction) => void
  editHistory: (action: "undo" | "redo") => void
  openRotation: () => void
  cancelAngleEntry: () => boolean
  closeOpenPrompt: () => boolean
  openDialog: (name: PlacementDialog, initial?: string) => void
  followSelection: () => void
  onDistanceChange: () => void
  toast: (message: string) => void
}

function arrowDirection(key: string): Point | undefined {
  switch (key) {
    case "arrowleft":
      return { x: -1, y: 0 }
    case "arrowright":
      return { x: 1, y: 0 }
    case "arrowup":
      return { x: 0, y: 1 }
    case "arrowdown":
      return { x: 0, y: -1 }
  }
}

export function installPlacementShortcuts(options: ShortcutOptions) {
  const { root, signal, model, boardEdits, settings, getGestures } = options
  let nudge: Point | null = null
  let moveDistance = ""

  function finishNudge() {
    if (!nudge) return
    nudge = null
    model.commit()
  }

  function handleMoveEntry(
    event: KeyboardEvent,
    key: string,
    gestures: NativePlacementInteractions,
  ) {
    const move = gestures.activeMove
    if (!move || event.altKey || event.ctrlKey || event.metaKey) return false
    if (key === "x" || key === "y" || (event.shiftKey && key === "z")) {
      const axis: BoardAxis | null =
        key === "x" ? "X" : key === "y" ? "Y" : null
      if (!event.repeat && move.handle !== "X" && move.handle !== "Y") {
        moveDistance = ""
        gestures.setMoveAxis(move.axis === axis ? null : axis)
        options.onDistanceChange()
      }
      return true
    }
    if (
      gestures.isPickedUp &&
      move.axis &&
      (key === "backspace" || /^[0-9.+-]$/.test(key))
    ) {
      const next =
        key === "backspace" ? moveDistance.slice(0, -1) : moveDistance + key
      if (/^[+-]?\d*\.?\d*$/.test(next) && next.length < 14) {
        moveDistance = next
        gestures.setMoveAxis(
          move.axis,
          next && Number.isFinite(Number(next)) ? Number(next) : null,
        )
        options.onDistanceChange()
      }
      return true
    }
    return (
      key === "enter" &&
      Boolean(moveDistance) &&
      !Number.isFinite(Number(moveDistance))
    )
  }

  function nudgeBoard(target: string, direction: Point, step: number) {
    if (boardEdits.drag) return
    if (!nudge) {
      model.begin([])
      nudge = { x: 0, y: 0 }
    }
    const state = boardEdits.state
    const hole = state.holes[target]
    model.previewBoard({
      ...state,
      holes: {
        ...state.holes,
        [target]: {
          ...hole,
          x: hole.x + direction.x * step,
          y: hole.y + direction.y * step,
        },
      },
    })
  }

  function nudgeSelection(
    gestures: NativePlacementInteractions,
    direction: Point,
    step: number,
  ) {
    const dx = direction.x * step
    const dy = direction.y * step
    if (gestures.transformMove({ dx, dy })) return
    if (settings.mode === "rotate") gestures.cancelGesture()
    if (!nudge) {
      if (!model.begin()) return
      nudge = { x: 0, y: 0 }
    }
    nudge.x += dx
    nudge.y += dy
    model.translate(nudge.x, nudge.y)
  }

  function handleEscape(gestures: NativePlacementInteractions) {
    if (options.cancelAngleEntry()) return
    if (gestures.boxArmed) gestures.setBoxArmed(false)
    else if (model.gesture || gestures.gesture) {
      nudge = null
      gestures.cancelGesture()
      model.cancel()
    } else if (!options.closeOpenPrompt()) model.select([])
  }

  function handleModifier(
    event: KeyboardEvent,
    key: string,
    gestures: NativePlacementInteractions,
  ): boolean {
    const command = event.ctrlKey || event.metaKey
    if (event.altKey && key !== "escape") {
      if (!command && (event.code === "KeyR" || key === "r")) {
        if (!event.repeat) options.openRotation()
        return true
      }
      if (key === "s" && !command && model.selected.length) {
        if (!event.repeat) {
          gestures.cancelGesture()
          try {
            applyPlacementTool(model, "swap")
            options.followSelection()
          } catch (error) {
            options.toast(
              error instanceof Error
                ? error.message
                : "Could not swap the selected placements.",
            )
          }
        }
        return true
      }
      return false
    }
    switch (key) {
      case "z":
      case "y":
        options.editHistory(key === "y" || event.shiftKey ? "redo" : "undo")
        return true
      case "a":
        options.selectSide()
        return true
      case "m":
        if (!event.repeat) gestures.startMoveIndividually()
        return true
      case "g":
        if (!event.repeat)
          options.editGroup(event.shiftKey ? "ungroup" : "group")
        return true
      default:
        return false
    }
  }

  function handlePlacementKey(
    event: KeyboardEvent,
    key: string,
    gestures: NativePlacementInteractions,
  ): boolean {
    switch (key) {
      case "escape":
        handleEscape(gestures)
        return true
      case "b":
        options.startBox()
        return true
      case "a":
        if (event.shiftKey) {
          boardEdits.exit()
          model.select([])
        } else options.selectSide()
        return true
      case "m":
      case "p":
        if (event.shiftKey) {
          if (gestures.selectAtCursor())
            options.openDialog("precision", key === "m" ? "offset" : "relative")
          return true
        }
        if (key === "p") options.openDialog("parts")
        else if (!event.repeat) {
          finishNudge()
          gestures.startMove()
        }
        return true
      case "g":
        if (!event.repeat) {
          finishNudge()
          gestures.startMove({ relative: true })
        }
        return true
      case "d":
        if (event.repeat) return false
        finishNudge()
        if (gestures.startMove()) options.startRouteGuides()
        return true
      case "q":
        options.setMode("pan")
        return true
      case "w":
        options.setMode("move")
        return true
      case "e":
        if (gestures.isMoving) options.openRotation()
        else options.setMode("rotate")
        return true
      case "r":
        if (!event.repeat)
          options.turn((event.shiftKey ? -1 : 1) * settings.rotationSnap)
        return true
      case "l":
        if (event.repeat) return false
        if (event.shiftKey) options.toggleLock()
        else options.flip()
        return true
      case "tab":
        return Boolean(gestures.individualStep && gestures.skipIndividual())
      case "enter":
        return gestures.placePickup()
      case "t":
        options.openDialog("findMove")
        return true
      case "f":
        gestures.frameSelection()
        return true
      case "home":
        gestures.fit()
        return true
      case "?":
        options.openDialog("help")
        return true
      case "[":
      case "]":
        options.turn((key === "]" ? 1 : -1) * settings.rotationSnap)
        return true
      default:
        return false
    }
  }

  root.addEventListener(
    "keydown",
    (event) => {
      const gestures = getGestures()
      if (!gestures || !options.canDispatch(event)) return
      const key = event.key.toLowerCase()
      const command = event.ctrlKey || event.metaKey
      if (key === "alt") gestures.updateRotationFreedom(event.altKey)
      if (gestures.isNavigating) {
        if (key === "escape") {
          gestures.cancelNavigation()
          event.preventDefault()
          event.stopImmediatePropagation()
        }
        return
      }
      if (event.repeat && ["a", "q", "w", "e"].includes(key)) return
      if (handleMoveEntry(event, key, gestures)) {
        event.preventDefault()
        return
      }
      const direction = arrowDirection(key)
      const step = (settings.snap || 0.1) * (event.shiftKey ? 10 : 1)
      if (boardEdits.editing) {
        if (key === "escape") {
          boardEdits.exit()
          event.preventDefault()
          return
        }
        if (
          !command &&
          direction &&
          boardEdits.target &&
          boardEdits.state.holes[boardEdits.target]
        ) {
          nudgeBoard(boardEdits.target, direction, step)
          event.preventDefault()
          return
        }
        if (!command && ["l", "r", "[", "]", "m", "g", "d"].includes(key)) {
          event.preventDefault()
          return
        }
      }

      let handled: boolean
      if (command || (event.altKey && key !== "escape")) {
        handled = handleModifier(event, key, gestures)
      } else if (direction && model.selected.length) {
        nudgeSelection(gestures, direction, step)
        handled = true
      } else {
        handled = handlePlacementKey(event, key, gestures)
      }
      if (handled) {
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    },
    { capture: true, signal },
  )

  root.addEventListener(
    "keyup",
    (event) => {
      if (event.key === "Alt")
        getGestures()?.updateRotationFreedom(event.altKey)
      if (event.key.startsWith("Arrow")) finishNudge()
    },
    { signal },
  )
  root.addEventListener(
    "focusout",
    (event) => {
      if (
        !(event.relatedTarget instanceof Node) ||
        !root.contains(event.relatedTarget)
      )
        finishNudge()
    },
    { signal },
  )
  window.addEventListener(
    "blur",
    () => {
      finishNudge()
      getGestures()?.cancelGesture()
    },
    { signal },
  )

  return {
    finishNudge,
    clearMoveDistance() {
      moveDistance = ""
    },
    get moveDistance() {
      return moveDistance
    },
  }
}

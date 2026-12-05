import type { AnyCircuitElement } from "circuit-json"
import type { CircuitJson3dPlacementViewerProps } from "../types"
import { BoardEdits } from "./board-edits"
import { installDesignUI, type RotationKind } from "./design-ui"
import { renderIcons } from "./icons"
import { NativePlacementInteractions } from "./interactions"
import {
  createNativeViewer,
  type NativeViewer,
  type ViewName,
} from "./native-viewer"
import {
  dialogHeading,
  renderPlacementDialog,
  type PlacementDialog,
} from "./placement-dialogs"
import { makePlacementDraft } from "./placement-draft"
import { createPlacementGeometry } from "./placement-geometry"
import { mountPlacementHistory } from "./placement-history"
import { mountShaprSidebar } from "./shapr-history/panel"
import {
  PlacementModel,
  type GroupAction,
  type PlacementChangeReason,
} from "./placement-model"
import { installPlacementShortcuts } from "./placement-shortcuts"
import { angleDelta } from "./placement-transform"
import type { BoardSnapshot, Point } from "./placement-types"
import { mountPromptReview } from "./prompt-review"
import { readPlacementBoard } from "./read-placement-board"
import { createRoutePreview, type RouteGuides } from "./routing-preview"
import { placementShell } from "./shell"
import {
  requireElement,
  scopeViewerControls,
  setText,
  viewerMarkup,
  viewerSelector,
} from "./viewer-markup"
import {
  defaultViewportSettings,
  type PlacementMode,
  type ViewportSettings,
} from "./viewport-gesture"

type ViewerOptions = Omit<
  CircuitJson3dPlacementViewerProps,
  "circuitJson" | "className" | "historyLayout"
> & {
  identifier: string
  historyLayout: NonNullable<CircuitJson3dPlacementViewerProps["historyLayout"]>
}

export function mountPlacementViewer(
  root: HTMLElement,
  circuit: readonly AnyCircuitElement[],
  options: ViewerOptions,
) {
  const {
    identifier,
    boardTitle = "PCB placement",
    sourcePath,
    historyLayout,
    onDraftChange,
    onUsePrompt,
    resolveStaticAsset,
  } = options
  const { board: pcbBoard, parts, cadByPart } = readPlacementBoard(circuit)
  const board = { ...pcbBoard, boardTitle, sourcePath }
  const lifetime = new AbortController()
  const { signal } = lifetime
  viewerMarkup(root, placementShell, identifier)
  root.dataset.historyLayout = historyLayout
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
    requireElement<T>(root, selector)
  $(".board-title").textContent = boardTitle
  const modal = $<HTMLDialogElement>("#modal")
  const cameraView = $<HTMLSelectElement>("#view")
  const undoButton = $<HTMLButtonElement>("#undo")
  const redoButton = $<HTMLButtonElement>("#redo")
  const boardEdits = new BoardEdits(circuit, pcbBoard)
  const model = new PlacementModel(parts, board, boardEdits)
  const groups = model.groups
  const geometry = createPlacementGeometry(parts, circuit)
  const routes = createRoutePreview(circuit, parts)
  const settings: ViewportSettings = {
    ...defaultViewportSettings,
    mode: "move",
  }
  let native: NativeViewer | undefined
  let gestures: NativePlacementInteractions | undefined
  let routeGuides: RouteGuides | undefined
  let pickingUp = false
  let viewName: ViewName = "Top"
  let toastTimer: ReturnType<typeof setTimeout> | undefined
  let boardPick: (() => void) | null = null
  let lastBoardProposal: BoardSnapshot | undefined
  const fmt = (value: number) =>
    String(Number(value.toFixed(4))).replace("-", "−")
  function toast(message: string) {
    clearTimeout(toastTimer)
    setText($("#notice"), message)
    $("#notice").hidden = false
    toastTimer = setTimeout(() => ($("#notice").hidden = true), 2100)
  }
  function currentSide() {
    return gestures?.visibleSide() ?? "top"
  }
  function followSelection(ids: readonly string[] = model.selected) {
    if (!gestures || !ids.length) return
    const side = model.poses[ids[0]].side
    if (!ids.every((id) => model.poses[id].side === side)) return
    // Follow the destination while a sided preset is still animating.
    const expectedSide =
      viewName === "Top" ||
      viewName === "Perspective" ||
      viewName === "Isometric"
        ? "top"
        : viewName === "Bottom" || viewName === "Underside"
          ? "bottom"
          : currentSide()
    if (side === expectedSide) return
    const flat = ["Top", "Bottom"].includes(viewName)
    setView(
      side === "bottom"
        ? flat
          ? "Bottom"
          : "Underside"
        : flat
          ? "Top"
          : "Perspective",
    )
  }
  function displayView(name: ViewName) {
    viewName = name
    const flat = name === "Top" || name === "Bottom"
    cameraView.value = flat ? name : "Perspective"
    refreshDesign()
  }
  function refreshDesign() {
    const mode =
      boardEdits.editing && boardEdits.target === "board"
        ? "outline"
        : gestures?.boxArmed
          ? "select"
          : settings.mode
    designUI?.refresh({
      mode,
      pivot: settings.pivot,
      selected: model.selected,
    })
  }
  function setView(view: ViewName) {
    native?.setProjection(
      view === "Top" || view === "Bottom" ? "orthographic" : "perspective",
    )
    displayView(view)
    gestures?.setView(view)
  }
  function syncTools() {
    gestures?.setState(settings)
    updateHint()
  }
  function updateHint() {
    $("#rotate-selection").setAttribute(
      "aria-pressed",
      String(settings.mode === "rotate"),
    )
    const handle = gestures?.hoverHandle
    const moveHint =
      handle === "X" || handle === "Y"
        ? "Drag along " + handle + "   ·   Ctrl / ⌘ to snap"
        : handle === "center"
          ? "Drag anywhere in the board plane"
          : "Drag a part to move freely   ·   Drag X or Y for one axis"
    const hints = {
      select:
        "Drag to box select   ·   Shift-click to add   ·   Middle-drag to pan",
      move: model.selected.length
        ? moveHint
        : "Drag to box select   ·   Middle-drag to pan   ·   Right-drag to orbit",
      pan: "Left or middle-drag to pan   ·   Hold Shift to pan faster",
      rotate: model.selected.length
        ? "Board angle snap · " +
          settings.rotationSnap +
          "°   ·   Hold Alt / Option for free rotation"
        : "Click a component to show its rotation ring",
    }
    const step = gestures?.individualStep
    const moveAxis = gestures?.activeMove?.axis
    const moving = step
      ? model.label(step.id) +
        " (" +
        step.index +
        "/" +
        step.total +
        ")   ·   Click to place   ·   Tab to skip   ·   Esc to cancel"
      : moveAxis
        ? "Move " +
          moveAxis +
          (shortcuts.moveDistance
            ? "   " + shortcuts.moveDistance + " mm"
            : "") +
          "   ·   Enter to place   ·   Esc to cancel"
        : "Move on PCB   ·   X / Y to constrain   ·   Click to place   ·   Esc to cancel"
    const mechanical =
      boardEdits.target === "board"
        ? "Squares resize   ·   Circles reshape   ·   Shift keeps proportions"
        : "Drag the mounting hole   ·   Esc to finish"
    let hint = hints[settings.mode]
    if (gestures?.boxArmed)
      hint =
        "Box select   ·   Drag from any point   ·   Shift to add   ·   Esc to cancel"
    else if (boardPick || gestures?.awaitingReference)
      hint = "Click a reference point   ·   Esc to cancel"
    else if (pickingUp) hint = moving
    else if (boardEdits.editing && settings.mode !== "pan") hint = mechanical
    setText($("#hint"), hint)
    $(".status").classList.toggle("carrying", pickingUp)
    refreshDesign()
  }
  function showMarqueeCount(count: number | null) {
    const label = $("#marquee-status")
    label.hidden = count == null
    $(".status").classList.toggle("boxing", count != null)
    if (count != null)
      setText(label, count + " selected   ·   Release to finish")
  }
  function sync(reason: PlacementChangeReason) {
    if (lastBoardProposal !== model.boardProposal) {
      lastBoardProposal = model.boardProposal
      boardEdits.sync(lastBoardProposal)
      model.board = { ...board, ...boardEdits.boundary }
    }
    gestures?.sync()
    routeGuides?.sync()
    const n = model.selected.length,
      count = model.changedIds.length + boardEdits.changedCount
    if (reason !== "preview")
      prompt.updateDraft(
        makePlacementDraft(model, routes.describe(model.changedIds)),
      )
    prompt.updateButton(count)
    $("#pending").hidden = !count
    setText($("#pending"), String(count))
    undoButton.disabled = !model.canUndo
    redoButton.disabled = !model.canRedo
    $("#precision").hidden = !n
    $("#rotate-selection").hidden = !n
    $("#flip-selection").hidden = !n
    $(".status").classList.toggle("has-selection", n > 0)
    if (!n) {
      const { width, height } = boardEdits.state
      const outline =
        "Board outline   ·   " + fmt(width) + " × " + fmt(height) + " mm"
      setText(
        $("#status-text"),
        boardEdits.editing
          ? boardEdits.target === "board"
            ? outline
            : (boardEdits.target ?? "")
          : "No selection",
      )
    } else {
      const pose = model.gesture?.ids.length
          ? model.center(model.poses, model.gesture.ids)
          : model.center(),
        id = model.selected[0],
        side = model.poses[id].side
      const selected = n === 1 ? model.label(id) : n + " selected"
      const where = model.selected.every(
        (ref) => model.poses[ref].side === side,
      )
        ? side === "top"
          ? "Top"
          : "Bottom"
        : "Both sides"
      const start = model.gesture?.center
      const xy = start
        ? "ΔX " + fmt(pose.x - start.x) + "   ΔY " + fmt(pose.y - start.y)
        : "X " + fmt(pose.x) + "   Y " + fmt(pose.y)
      const axis = gestures?.activeMove?.axis
      const constraint = start && axis ? `  ·  ${axis} axis` : ""
      setText(
        $("#status-text"),
        selected +
          "  ·  " +
          where +
          constraint +
          "  ·  " +
          xy +
          " mm" +
          (n === 1 ? "  ·  " + fmt(pose.rot) + "°" : "") +
          (model.hasLockedSelection ? "  ·  Locked" : ""),
      )
    }
    if (reason !== "preview") {
      updateHint()
      placementHistory?.sync(reason)
    }
  }
  function editHistory(action: "undo" | "redo") {
    if (boardEdits.drag) {
      boardEdits.cancelDrag()
      return
    }
    if (gestures?.isPickedUp) {
      gestures.cancelGesture()
      return
    }
    finishNudge()
    gestures?.cancelGesture()
    const sides = model.selected.map((id) => model.poses[id].side).join()
    model[action]()
    if (sides !== model.selected.map((id) => model.poses[id].side).join())
      followSelection()
  }
  function flip() {
    if (gestures?.transformMove({ flipSide: true })) return
    if (!gestures?.selectAtCursor()) return
    finishNudge()
    gestures.cancelGesture()
    model.flip()
    followSelection()
  }
  function turn(degrees: number) {
    if (gestures?.gesture?.type === "rotate") return
    if (gestures?.transformMove({ degrees })) return
    if (!gestures?.selectAtCursor()) return
    finishNudge()
    if (gestures.gesture) gestures.cancelGesture()
    gestures.rotateSelection(degrees)
  }
  function setMode(mode: PlacementMode) {
    boardEdits.cancelDrag()
    boardEdits.exit()
    designUI?.hideRotation()
    gestures?.placePickup()
    finishNudge()
    gestures?.cancelGesture()
    settings.mode = mode
    syncTools()
  }
  function rotationTargets() {
    return gestures?.isMoving && model.gesture?.ids.length
      ? model.gesture.ids
      : model.selected
  }
  function openRotation(anchor?: HTMLElement) {
    if (!gestures || boardEdits.editing || modal.open) return
    finishNudge()
    const hasTarget = gestures.selectAtCursor()
    if (hasTarget && !model.canTransform(rotationTargets())) return
    if (!hasTarget) return
    const ids = rotationTargets()
    const ref = ids.at(-1)
    if (!ref) return
    designUI.showRotation({
      angle: model.poses[ref].rot,
      ref: model.label(ref),
      count: ids.length,
      anchor,
    })
  }
  function cancelRotation() {
    designUI.hideRotation()
    native?.canvas.focus({ preventScroll: true })
  }
  function applyRotation(kind: RotationKind, value: number) {
    const ids = rotationTargets()
    const active = ids.at(-1)
    if (
      !gestures ||
      !active ||
      !Number.isFinite(value) ||
      !model.canTransform(ids)
    )
      return
    const degrees =
      kind === "to" ? angleDelta(model.poses[active].rot, value) : value % 360
    designUI.hideRotation()
    const absoluteFields = kind === "to" ? (["rot"] as const) : []
    if (degrees && !gestures.transformMove({ degrees, absoluteFields }))
      gestures.rotateSelection(degrees, absoluteFields)
    native?.canvas.focus({ preventScroll: true })
  }
  function toggleLock() {
    if (!gestures?.selectAtCursor()) return
    gestures.cancelGesture()
    const ids = model.selected,
      lock = !ids.every((id) => model.locked.has(id))
    model.setLocked(ids, lock)
  }
  function editGroup(action: GroupAction) {
    if (!model.selected.length) return
    gestures?.cancelGesture()
    finishNudge()
    if (!model.editGroup(action)) return
    if (action === "group")
      model.select(groups.expand(model.selected), model.directlySelected)
    else model.select(model.selected)
    toast(
      action === "group"
        ? "Selection grouped."
        : action === "split"
          ? "Selection detached from group."
          : "Selection ungrouped.",
    )
  }
  function finishNudge() {
    shortcuts.finishNudge()
  }

  function closeDialog() {
    if (modal.open) modal.close()
  }

  const prompt = mountPromptReview(root, {
    signal,
    onDraftChange,
    onUsePrompt,
    toast,
    beforeOpen() {
      if (!gestures) return false
      if (designUI.rotationOpen) cancelRotation()
      boardPick?.()
      gestures.placePickup()
      closeDialog()
      return true
    },
    onOpen() {
      native?.canvas.focus({ preventScroll: true })
    },
  })
  modal.addEventListener("click", (e) => {
    if (e.target === modal) {
      const r = modal.getBoundingClientRect()
      if (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      )
        closeDialog()
    }
  })
  $("#close").onclick = closeDialog
  function pickBoardPoint(onPicked: (point: Point) => void) {
    const viewportGestures = gestures
    if (!native || !viewportGestures) return
    const canvas = native.canvas,
      viewport = $("#native-viewport"),
      events = new AbortController()
    let pointer: number | null = null
    function end(point: Point | null) {
      events.abort()
      if (pointer !== null && canvas.hasPointerCapture(pointer))
        canvas.releasePointerCapture(pointer)
      boardPick = null
      viewport.classList.remove("picking-reference")
      if (signal.aborted) return
      modal.showModal()
      updateHint()
      if (point) onPicked(point)
    }
    boardPick = () => end(null)
    closeDialog()
    viewport.classList.add("picking-reference")
    canvas.focus({ preventScroll: true })
    updateHint()
    const listen = {
      capture: true,
      passive: false,
      signal: AbortSignal.any([events.signal, signal]),
    }
    viewport.addEventListener(
      "pointerdown",
      (e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.stopImmediatePropagation()
        pointer = e.pointerId
        canvas.setPointerCapture(pointer)
      },
      listen,
    )
    viewport.addEventListener(
      "pointerup",
      (e) => {
        if (e.pointerId !== pointer) return
        e.preventDefault()
        e.stopImmediatePropagation()
        const p = viewportGestures.point(e),
          side = currentSide(),
          z = (side === "top" ? 1 : -1) * viewportGestures.half
        const anchor =
          !e.ctrlKey &&
          !e.metaKey &&
          geometry.nearestAnchor(model.poses, p, {
            side,
            maxDistance: 7,
            project: (a) => viewportGestures.xy(a.x, a.y, z),
          })
        const point = anchor
          ? { x: anchor.x, y: anchor.y }
          : viewportGestures.plane(p, z)
        end(point)
      },
      listen,
    )
    viewport.addEventListener("pointercancel", () => end(null), listen)
    window.addEventListener("blur", () => end(null), {
      once: true,
      signal: listen.signal,
    })
  }
  function openDialog(name: PlacementDialog, initial = "absolute") {
    if (!gestures) return
    designUI.hideRotation()
    boardPick?.()
    if (boardEdits.editing) boardEdits.exit()
    prompt.close()
    closeDialog()
    gestures.placePickup()
    finishNudge()
    gestures.cancelGesture()
    const body = $("#modal-body")
    setText($("#modal-title"), dialogHeading(name, model))
    renderPlacementDialog(body, name, {
      model,
      boardEdits,
      gestures,
      settings,
      initial,
      closeDialog,
      followSelection,
      pickBoardPoint,
      syncTools,
      editGroup,
      toggleLock,
    })
    scopeViewerControls(body, identifier + "-dialog")
    renderIcons(body)
    modal.showModal()
    if (name === "parts" || name === "findMove") $("#search").focus()
  }
  $("#help").onclick = () => openDialog("help")
  $("#precision").onclick = () => openDialog("precision")
  const rotateButton = $<HTMLButtonElement>("#rotate-selection")
  rotateButton.onclick = () => openRotation(rotateButton)
  $("#flip-selection").onclick = () => {
    flip()
    native?.canvas.focus({ preventScroll: true })
  }
  undoButton.onclick = () => editHistory("undo")
  redoButton.onclick = () => editHistory("redo")
  cameraView.onchange = () => {
    const view = cameraView.value
    if (view === "Top" || view === "Bottom" || view === "Perspective")
      setView(view)
    native?.canvas.focus({ preventScroll: true })
  }
  $("#fit").onclick = () => gestures?.fit()

  const shortcuts = installPlacementShortcuts({
    root,
    signal,
    model,
    boardEdits,
    settings,
    getGestures: () => gestures,
    canDispatch(event) {
      if (boardPick) {
        if (event.key === "Escape") {
          boardPick()
          event.preventDefault()
          event.stopImmediatePropagation()
        }
        return false
      }
      if (prompt.handleEscape(event) || modal.open) return false
      const target = event.target
      return !(
        target instanceof Element &&
        target.closest(
          viewerSelector(
            "#rotation-entry,input,select,textarea,[contenteditable],.menu-popup,.menu-trigger,[data-history-ui]",
          ),
        )
      )
    },
    selectSide,
    startBox,
    setMode,
    turn,
    flip,
    toggleLock,
    editGroup,
    editHistory,
    openRotation,
    openDialog,
    followSelection,
    toast,
    onDistanceChange: updateHint,
    startRouteGuides: () => routeGuides?.start(),
    cancelAngleEntry() {
      if (!designUI.rotationOpen) return false
      cancelRotation()
      return true
    },
    closeOpenPrompt: prompt.close,
  })
  renderIcons(root)

  model.onBlocked = () =>
    toast(
      "Selection contains locked components. Unlock in Transform to move them.",
    )
  function startBox() {
    setMode("move")
    gestures?.setBoxArmed(true)
  }
  function selectSide() {
    boardEdits.cancelDrag()
    boardEdits.exit()
    gestures?.cancelGesture()
    model.select(
      parts
        .filter((part) => model.poses[part.id].side === currentSide())
        .map((part) => part.id),
    )
  }
  const designUI = installDesignUI(
    root,
    {
      togglePivot() {
        settings.pivot = settings.pivot === "center" ? "pivot" : "center"
        syncTools()
      },
      toggleOutline() {
        if (!gestures) return
        const wasEditing = boardEdits.editing && boardEdits.target === "board"
        setMode("move")
        if (!wasEditing) boardEdits.enter()
      },
      selectAll: selectSide,
      frameSelection: () => gestures?.frameSelection(),
      selectNone() {
        boardEdits.exit()
        gestures?.cancelGesture()
        model.select([])
      },
      setMode,
      openDialog,
      applyRotation,
      cancelRotation,
      reset() {
        if (boardPick) boardPick()
        closeDialog()
        prompt.close()
        boardEdits.cancelDrag()
        boardEdits.exit()
        finishNudge()
        gestures?.cancelGesture()
        model.reset()
        settings.pivot = "center"
        setMode("move")
        setView("Top")
        gestures?.fit()
        toast("Preview reset")
      },
    },
    signal,
  )
  const historyOptions = {
    identifier,
    prepareChange() {
      if (boardPick) {
        boardPick()
        closeDialog()
      }
      prompt.close()
      boardEdits.cancelDrag()
      boardEdits.exit()
      designUI.hideRotation()
      finishNudge()
      gestures?.cancelGesture()
    },
    afterChange: followSelection,
  }
  function updateIsolation() {
    if (!native) return
    for (const [id, roots] of native.roots)
      for (const component of roots) component.visible = model.isVisible(id)
    gestures?.setHover(null)
    gestures?.invalidate()
  }
  const placementHistory =
    historyLayout === "shapr3d"
      ? mountShaprSidebar(root, model, {
          ...historyOptions,
          signal,
          sample: Boolean(options.initialHistory?.length),
          undoRedo: editHistory,
          zoomTo(ids) {
            followSelection(ids)
            gestures?.frameSelection(ids)
          },
          isolate(ids) {
            model.isolatedIds = ids?.length ? new Set(ids) : null
            model.select(model.selected, model.directlySelected)
            updateIsolation()
          },
        })
      : mountPlacementHistory(root, model, historyLayout, historyOptions)
  for (const { pcbComponentIds, ...placement } of options.initialHistory ??
    []) {
    if (
      !pcbComponentIds.length ||
      !pcbComponentIds.every((id) => model.partById.has(id)) ||
      !model.begin([...new Set(pcbComponentIds)])
    )
      continue
    model.applyPlacement(placement)
    model.commit()
  }
  model.onChange = sync
  sync("load")
  async function mount() {
    try {
      const viewChanged = displayView
      native = await createNativeViewer(
        $("#native-viewport"),
        circuit,
        { board, parts, cadByPart },
        {
          signal,
          resolveStaticAsset,
          cameraType: "orthographic",
          onProjectionChange: refreshDesign,
          onGeometryChange: (ids) => {
            gestures?.refreshGeometry(ids)
            if (model.isolatedIds) updateIsolation()
          },
          onViewChange: viewChanged,
          onProgress: (fraction) => {
            const percent = Math.round(fraction * 100)
            setText(
              $("#loading-label"),
              percent > 0
                ? "Loading components · " + percent + "%"
                : "Opening PCB…",
            )
          },
        },
      )
      if (signal.aborted) {
        native.destroy()
        return
      }
      const interaction = new NativePlacementInteractions(native, model, {
        stage: $("#stage"),
        viewport: $("#native-viewport"),
        rotationReadout: $<HTMLOutputElement>("#rotation-readout"),
        geometry,
        expandSelection: (ids) => model.expandSelection(ids),
        onMarqueeChange: showMarqueeCount,
        onHandleHover: updateHint,
        onPickupChange(active) {
          shortcuts.clearMoveDistance()
          pickingUp = active
          designUI.hideRotation()
          routeGuides?.sync()
          updateHint()
        },
        onMovedToOtherSide: followSelection,
        onMoveStepChange() {
          shortcuts.clearMoveDistance()
          designUI.hideRotation()
          updateHint()
        },
        enteringAngle: () => designUI.rotationOpen,
      })
      gestures = interaction
      if (model.isolatedIds) updateIsolation()
      boardEdits.attach(native, interaction, {
        busy: () => Boolean(boardPick),
        getSnap: () => settings.snap,
        onBegin: () => {
          interaction.cancelGesture()
          model.begin([])
        },
        onPreview: (snapshot) => model.previewBoard(snapshot),
        onCommit: () => model.commit(),
        onCancel: () => model.cancel(),
        onModeChange(active) {
          if (active) {
            finishNudge()
            interaction.cancelGesture()
            interaction.setHover(null)
            settings.mode = "move"
            interaction.setMode("move")
            model.select([])
          }
          sync("mechanical")
        },
      })
      routeGuides = routes.attach(native, interaction, model)
      displayView("Top")
      syncTools()
      sync("ready")
      followSelection()
      $("#native-viewport").inert = false
      $("#loading").hidden = true
      root.dataset.ready = ""
    } catch (error) {
      if (signal.aborted) return
      console.error(error)
      $("#loading").classList.add("failed")
      $(".spinner").hidden = true
      $("#loading").setAttribute("role", "alert")
      setText(
        $("#loading-label"),
        "The 3D viewer could not start. Check that WebGL is available.",
      )
      closeScene()
    }
  }
  function closeScene() {
    routeGuides?.dispose()
    boardEdits.dispose()
    gestures?.dispose()
    native?.destroy()
  }
  void mount()
  return () => {
    lifetime.abort()
    model.onChange = () => {}
    if (boardPick) boardPick()
    clearTimeout(toastTimer)
    designUI?.hideRotation()
    placementHistory?.dispose()
    closeScene()
    delete root.dataset.ready
    root.replaceChildren()
  }
}

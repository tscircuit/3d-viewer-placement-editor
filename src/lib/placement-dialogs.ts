import type { BoardSide } from "../types"
import type { BoardEdits } from "./board-edits"
import { renderBoardEditDialog } from "./board-edit-dialog"
import type { NativePlacementInteractions } from "./interactions"
import type { GroupAction, PlacementModel } from "./placement-model"
import { mountPlacementTools } from "./placement-tool-form"
import { planPlacementTool } from "./placement-tools"
import type { Point } from "./placement-types"
import { escapeHtml, requireElement, setText } from "./viewer-markup"
import type { ViewportSettings } from "./viewport-gesture"

export type PlacementDialog =
  | "board"
  | "parts"
  | "findMove"
  | "help"
  | "precision"

interface DialogOptions {
  model: PlacementModel
  boardEdits: BoardEdits
  gestures: NativePlacementInteractions
  settings: ViewportSettings
  initial: string
  closeDialog: () => void
  followSelection: () => void
  pickBoardPoint: (onPicked: (point: Point) => void) => void
  syncTools: () => void
  editGroup: (action: GroupAction) => void
  toggleLock: () => void
}

const sideName = (side: BoardSide) => (side === "top" ? "Top" : "Bottom")

export function dialogHeading(name: PlacementDialog, model: PlacementModel) {
  switch (name) {
    case "board":
      return "Board geometry"
    case "parts":
      return "Components"
    case "findMove":
      return "Find and move a component"
    case "help":
      return "Scene controls"
    case "precision":
      return model.selected.length === 1
        ? `Transform · ${model.label(model.selected[0])}`
        : `Transform · ${model.selected.length} components`
  }
}

export function renderPlacementDialog(
  body: HTMLElement,
  name: PlacementDialog,
  options: DialogOptions,
) {
  switch (name) {
    case "board":
      renderBoardEditDialog(body, options.boardEdits, options.closeDialog)
      break
    case "parts":
    case "findMove":
      renderPartPicker(body, name, options)
      break
    case "precision":
      renderTransform(body, options)
      break
    case "help":
      renderHelp(body, options)
      break
  }
}

function renderPartPicker(
  body: HTMLElement,
  name: "parts" | "findMove",
  { model, gestures, editGroup, closeDialog, followSelection }: DialogOptions,
) {
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
    requireElement<T>(body, selector)
  const { groups } = model
  body.innerHTML =
    '<input type="search" id="search" autocomplete="off" placeholder="Search by reference or part number" aria-label="Find components"><div class="part-list" id="part-list"></div><div class="dialog-footer"><button id="clear-selection" class="quiet">Clear selection</button><button id="done" class="primary">Done</button></div>'
  const list = $("#part-list")
  const search = $<HTMLInputElement>("#search")
  const done = $<HTMLButtonElement>("#done")
  const groupControls = document.createElement("div")
  groupControls.className = "part-groups"
  list.before(groupControls)
  function renderGroups() {
    groupControls.replaceChildren()
    if (name === "findMove") return
    const add = (label: string, fn: () => void) => {
      const button = document.createElement("button")
      button.className = "quiet"
      button.type = "button"
      button.textContent = label
      button.onclick = () => {
        fn()
        filter()
      }
      groupControls.append(button)
    }
    if (groups.groups.length) {
      const picker = document.createElement("select")
      picker.setAttribute("aria-label", "Select a saved group")
      picker.add(new Option("Saved groups…", ""))
      const saved = groups.groups
      saved.forEach((members, index) =>
        picker.add(
          new Option(
            groups.label(members, (id) => model.label(id)),
            String(index),
          ),
        ),
      )
      picker.onchange = () => {
        if (picker.value !== "") {
          model.select(saved[Number(picker.value)], [])
          filter()
        }
      }
      groupControls.append(picker)
    }
    if (model.selected.length > 1)
      add("Group selection", () => editGroup("group"))
    if (
      model.selected.some(
        (id) =>
          groups.membersOf(id).length || model.lastMovedGroup.includes(id),
      )
    ) {
      add("Detach selection", () => editGroup("split"))
      add("Ungroup", () => editGroup("ungroup"))
    }
  }
  const updateSelected = () =>
    setText(
      done,
      (name === "findMove" ? "Pick up" : "Done") +
        (model.selected.length
          ? " · " + model.selected.length + " selected"
          : ""),
    )
  function filter() {
    const q = search.value.trim().toLowerCase()
    const rows = model.parts
      .filter((p) =>
        [p.reference, p.part, p.group, p.id]
          .join(" ")
          .toLowerCase()
          .includes(q),
      )
      .sort((a, b) =>
        a.reference.localeCompare(b.reference, undefined, {
          numeric: true,
        }),
      )
    list.innerHTML =
      rows
        .map(
          (p) =>
            '<label class="part-option"><input type="checkbox" data-part="' +
            escapeHtml(p.id) +
            '" aria-label="Select ' +
            escapeHtml(p.reference) +
            '" ' +
            (model.selected.includes(p.id) ? "checked" : "") +
            '><span class="ref">' +
            escapeHtml(p.reference) +
            '</span><span class="part-name">' +
            escapeHtml(p.part || p.group) +
            '</span><span class="part-side">' +
            sideName(model.poses[p.id].side) +
            "</span></label>",
        )
        .join("") || '<p class="muted">No matching parts.</p>'
    updateSelected()
    renderGroups()
  }
  list.onchange = (e) => {
    if (!(e.target instanceof HTMLInputElement)) return
    const id = e.target.dataset.part
    if (!id) return
    if (name === "findMove" && e.target.checked) model.select([id])
    else model.setMemberSelected(id, e.target.checked)
    filter()
  }
  $("#clear-selection").onclick = () => {
    model.select([])
    filter()
  }
  done.onclick = () => {
    closeDialog()
    if (name === "findMove") gestures.startMove()
    else followSelection()
  }
  search.oninput = filter
  filter()
}

function renderTransform(
  body: HTMLElement,
  {
    model,
    gestures,
    settings,
    initial,
    pickBoardPoint,
    closeDialog,
    followSelection,
    toggleLock,
  }: DialogOptions,
) {
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
    requireElement<T>(body, selector)
  const center = model.handleCenter(settings.pivot),
    id = model.selected[model.selected.length - 1]
  body.innerHTML =
    '<form id="transform-form"><div class="fields">' +
    (
      [
        ["x", "X (mm)"],
        ["y", "Y (mm)"],
        ["rot", "Rotation (°)"],
      ] as const
    )
      .map(
        ([k, label]) =>
          "<label>" +
          label +
          '<input class="number-field" type="number" required step="any" id="pose-' +
          k +
          '" value="' +
          center[k] +
          '"></label>',
      )
      .join("") +
    "</div>" +
    (model.selected.length > 1
      ? '<p class="muted" style="margin-top:8px">Position uses ' +
        (settings.pivot === "pivot"
          ? "the pivot of " + escapeHtml(model.label(id))
          : "the group center") +
        ". Rotation is relative to " +
        escapeHtml(model.label(id)) +
        ".</p>"
      : "") +
    '<label class="flip-field"><input type="checkbox" id="flip-side">Flip to the opposite board side</label><div class="dialog-footer"><button type="button" id="revert-selection" class="quiet">Revert selection</button><button class="primary" type="submit">Apply to preview</button></div></form>'
  $<HTMLButtonElement>("#revert-selection").disabled = !model.selected.some(
    (id) => model.changedIds.includes(id),
  )
  $("#revert-selection").onclick = () => {
    model.revert(model.selected)
    closeDialog()
    followSelection()
  }
  $("#transform-form").onsubmit = (e) => {
    e.preventDefault()
    const flipSide = $<HTMLInputElement>("#flip-side").checked
    gestures.setSelectionAxes({
      x: $<HTMLInputElement>("#pose-x").valueAsNumber,
      y: $<HTMLInputElement>("#pose-y").valueAsNumber,
      rot: $<HTMLInputElement>("#pose-rot").valueAsNumber,
      flipSide,
    })
    closeDialog()
    if (flipSide) followSelection()
  }
  const lock = document.createElement("button")
  lock.type = "button"
  lock.className = "quiet"
  lock.id = "lock-selection"
  lock.textContent = model.selected.every((id) => model.locked?.has(id))
    ? "Unlock selection"
    : "Lock selection"
  lock.onclick = () => {
    toggleLock()
    closeDialog()
  }
  $("#revert-selection").after(lock)
  mountPlacementTools(body, model, {
    initial,
    pickPoint: pickBoardPoint,
    onApply: () => {
      closeDialog()
      followSelection()
    },
    onCommand(action, options) {
      closeDialog()
      if (action === "individual") gestures.startMoveIndividually()
      else if (action === "reference") gestures.startMoveWithReference()
      else if (action === "packMove")
        gestures.startMove({
          initialPoses: planPlacementTool(model, "pack", options),
        })
    },
  })
}

function renderHelp(body: HTMLElement, { settings, syncTools }: DialogOptions) {
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
    requireElement<T>(body, selector)
  const shortcuts = [
    [
      "Orbit around the board",
      "Right-drag, Alt / Option + left-drag, or drag the view cube",
    ],
    ["Pan the view", "Middle-drag or left-drag with Pan (Q)"],
    ["Pan with a touchpad on Windows", "Ctrl + Alt + left-drag"],
    ["Pan with a trackpad on macOS", "⌘ + ⌥ + left-drag"],
    [
      "Zoom",
      "Wheel or two-finger scroll in Mouse mode. Pinch or Alt / Option + right-drag.",
    ],
    ["Zoom on macOS", "Control + left-drag, with or without Option"],
    ["Pan or zoom faster", "Hold Shift during the drag"],
    ["Frame selection / frame all", "F / Home"],
    [
      "Choose a board face or inspect in 3D",
      "Top view / Bottom view / Orbit view",
    ],
    ["Align the camera", "Click an axis on the view cube"],
    ["Switch perspective / orthographic", "Click the center of the view cube"],
    ["Move along one axis", "W, then drag the X or Y arrow"],
    ["Move in the board plane", "Drag a selected component"],
    ["Constrain a free drag or pickup", "X or Y, press again to release"],
    ["Rotate in the board plane", "E, then drag. Snaps to board angles."],
    ["Rotate counterclockwise / clockwise", "R / Shift + R"],
    ["Rotate freely with the ring", "Hold Alt / Option while dragging"],
    ["Rotate by or set an exact angle", "Alt / Option + R"],
    ["Snap a move", "Hold Ctrl / ⌘ during the drag"],
    ["Enter a position", "Select a part, then choose Placement → Transform"],
    ["Select multiple components", "Drag from empty space, or B then drag"],
    ["Extend or toggle selection", "Shift-drag or Shift-click"],
    [
      "Resize or reshape the board",
      "Edit board outline, then drag a square or circle",
    ],
    [
      "Move a group / isolate a member",
      "Drag a selected part / double-click it",
    ],
    ["Group / ungroup", "Ctrl / ⌘ G / Ctrl / ⌘ Shift G"],
    ["Flip to the other board side", "L"],
    ["Nudge by one or ten steps", "Arrow / Shift + arrow"],
    ["Undo / redo", "Ctrl / ⌘ Z / Ctrl / ⌘ Shift Z"],
    ["Cancel the current drag", "Esc"],
  ]
  body.innerHTML = shortcuts
    .map(
      ([a, b]) =>
        '<div class="key-row"><span>' + a + "</span><kbd>" + b + "</kbd></div>",
    )
    .join("")
  body.insertAdjacentHTML(
    "beforeend",
    '<label class="key-row snap-setting">Movement snap<select id="snap" aria-label="Movement snap"><option value="0">Free</option><option value="0.1">0.1 mm</option><option value="0.5">0.5 mm</option><option value="1">1 mm</option></select></label>',
  )
  const movementSnap = $<HTMLSelectElement>("#snap")
  movementSnap.value = String(settings.snap)
  movementSnap.onchange = () => {
    settings.snap = Number(movementSnap.value)
    syncTools()
  }
  body.insertAdjacentHTML(
    "beforeend",
    '<label class="key-row">Rotation step (°)<input id="rotation-snap" class="number-field" type="number" min="0.1" max="180" step="0.1" required></label>',
  )
  const rotationStep = $<HTMLInputElement>("#rotation-snap")
  rotationStep.value = String(settings.rotationSnap)
  rotationStep.onchange = () => {
    if (rotationStep.validity.valid)
      settings.rotationSnap = rotationStep.valueAsNumber
    rotationStep.value = String(settings.rotationSnap)
    syncTools()
  }
  body.insertAdjacentHTML(
    "beforeend",
    '<label class="key-row">Navigation<select id="navigation"><option value="mouse">Mouse</option><option value="trackpad">Trackpad</option></select></label><p class="muted" id="trackpad-help">Two-finger scroll orbits. Pinch zooms.</p><label class="key-row">Snap to pads and footprint origins<input id="anchor-snap" type="checkbox"></label><label class="key-row">Directional box selection (drag right to fully enclose)<input id="directional-box" type="checkbox"></label><label class="key-row">Show rotation ring on selection<input id="show-ring" type="checkbox"></label>',
  )
  const navigation = $<HTMLSelectElement>("#navigation")
  navigation.value = settings.trackpad ? "trackpad" : "mouse"
  $("#trackpad-help").hidden = !settings.trackpad
  navigation.onchange = () => {
    settings.trackpad = navigation.value === "trackpad"
    $("#trackpad-help").hidden = !settings.trackpad
    syncTools()
  }
  for (const [id, key] of [
    ["anchor-snap", "anchorSnap"],
    ["directional-box", "directionalBox"],
    ["show-ring", "showRotationRing"],
  ] as const) {
    const input = $<HTMLInputElement>("#" + id)
    input.checked = settings[key]
    input.onchange = () => {
      settings[key] = input.checked
      syncTools()
    }
  }
}

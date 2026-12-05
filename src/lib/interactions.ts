import type { Box3 } from "three"
import { isFootprintOffBoard } from "./board-boundary"
import { createComponentBody } from "./component-body"
import { pickMoveHandle, type BoardAxis, type MoveHandle } from "./move-gizmo"
import type { NativeViewer, ViewName } from "./native-viewer"
import { CourtyardContacts } from "./placement-feedback"
import type { PlacementGeometry } from "./placement-geometry"
import type {
  PlacementAxes,
  PlacementModel,
  PlacementTransform,
} from "./placement-model"
import { PlacementOverlay } from "./placement-overlay"
import { previewMove } from "./move-preview"
import { angleDelta, footprintCorners, rigidMove } from "./placement-transform"
import type {
  PlacementBoardContext,
  Point,
  Pose,
  PoseMap,
} from "./placement-types"
import { rotationTarget } from "./rotation-guide"
import { mountUnityNavigation } from "./unity-navigation"
import { orbitCamera, panCamera } from "./viewport-camera"
import {
  defaultViewportSettings,
  holdsPointer,
  isCameraDrag,
  type CameraDrag,
  type CameraDragKind,
  type CameraMotion,
  type IndividualMove,
  type MarqueeDrag,
  type MoveDrag,
  type MovePivot,
  type PlacementMode,
  type PointerLocation,
  type PointerPosition,
  type ViewportGesture,
  type ViewportSettings,
} from "./viewport-gesture"
import {
  partExtentZ,
  polygonIntersectsMarquee,
  ViewportPicking,
} from "./viewport-picking"
import { ViewportProjection } from "./viewport-projection"

const DEG = Math.PI / 180
const CAMERA_TURN_SCALE = 0.5
const FAST_NAVIGATION_SCALE = 3
// Left, middle, right in PointerEvent.button order.
const NAVIGATION_BUTTON_MASK = [1, 4, 2]
const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value))

function isMacPlatform() {
  const data =
    "userAgentData" in navigator ? navigator.userAgentData : undefined
  const platform =
    data && typeof data === "object" && "platform" in data
      ? data.platform
      : navigator.platform
  return typeof platform === "string" && /^mac/i.test(platform)
}

type TrackpadEvent = Event & PointerPosition & { scale?: number }

interface InteractionCallbacks {
  stage: HTMLElement
  viewport: HTMLElement
  rotationReadout: HTMLOutputElement
  geometry: PlacementGeometry
  expandSelection?: (ids: readonly string[]) => readonly string[]
  onMarqueeChange?: (count: number | null) => void
  onHandleHover?: () => void
  onPickupChange?: (active: boolean) => void
  onMoveStepChange?: () => void
  onMovedToOtherSide?: () => void
  enteringAngle?: () => boolean
}

interface PickupOptions {
  initialPoses?: ReadonlyMap<string, Pose>
  pivot?: Point & { kind?: MovePivot["kind"] }
}

interface Tap extends Point {
  id: string
  time: number
  touch: boolean
}

interface RotationMotion {
  ids: readonly string[]
  pivot: Point
  move: MoveDrag | null
  from: number
  offset: number
  duration: number
  progress: number
  started?: number
}

export class NativePlacementInteractions {
  readonly canvas: HTMLCanvasElement
  readonly half: number
  state = { ...defaultViewportSettings }
  gesture: ViewportGesture | null = null
  boxArmed = false
  hoverHandle: MoveHandle | "ring" | null = null

  private readonly inputEvents = new AbortController()
  private readonly boxes = new Map<string, Box3>()
  private readonly edgeWarnings = new Set<string>()
  private readonly bodies: Map<string, ReturnType<typeof createComponentBody>>
  private readonly geometry: PlacementGeometry
  private readonly contacts: CourtyardContacts
  private readonly projection: ViewportProjection
  private readonly picking: ViewportPicking
  private readonly overlay: PlacementOverlay
  private readonly resize: ResizeObserver
  private readonly removeNavigation: () => void
  private readonly stopFrames: () => void
  private readonly renderFrame = () => this.flushFrame()
  private readonly touches = new Map<number, PointerLocation>()
  private readonly reduceMotion = matchMedia("(prefers-reduced-motion: reduce)")
  private readonly isMac = isMacPlatform()
  private framePending = false
  private drawingFrame = false
  private rotationMotion: RotationMotion | null = null
  private trackpadScale: number | null = null
  private hover: string | null = null
  private hoverOrigin = false
  private pending: PointerLocation | null = null
  private marqueeCount: number | null = null
  private lastPoses: PoseMap | null = null
  private scenePoses: PoseMap | null = null
  private lastBoard?: PlacementBoardContext
  private cursorPoint: PointerLocation | null = null
  private lastTap: Tap | null = null
  private blockDropClick = false
  private droppedPointer: number | null = null
  private lastPointerId = 1
  private handledDouble = -Infinity

  private readonly invalidateBound = () => {
    this.projection.updateSize()
    if (this.gesture?.type === "marquee") this.gesture.polygons = null
    const move = this.activeMove
    if (move?.floating && !this.pending) this.reanchorMove(move, move.last)
    this.invalidate()
  }

  constructor(
    readonly native: NativeViewer,
    private readonly model: PlacementModel,
    private readonly callbacks: InteractionCallbacks,
  ) {
    this.canvas = native.canvas
    this.half = (model.board.thickness || 1.6) / 2
    this.bodies = new Map(
      model.parts.map((part) => [
        part.id,
        createComponentBody(native.roots.get(part.id) ?? [], part),
      ]),
    )
    this.geometry = callbacks.geometry
    this.contacts = new CourtyardContacts(model.parts, this.geometry)
    this.projection = new ViewportProjection(native)
    this.projection.updateSize()
    this.overlay = new PlacementOverlay(
      native,
      model,
      this.geometry,
      this.projection,
      this.boxes,
      this.edgeWarnings,
      this.contacts,
      callbacks.rotationReadout,
      this.half,
    )
    this.picking = new ViewportPicking(
      native,
      model,
      this.boxes,
      this.projection,
      this.overlay,
      this.half,
    )
    this.canvas.style.touchAction = "none"
    this.canvas.tabIndex = 0
    this.canvas.setAttribute("aria-label", "Interactive PCB placement viewport")
    const input = {
      capture: true,
      passive: false,
      signal: this.inputEvents.signal,
    }
    this.canvas.addEventListener(
      "pointerdown",
      (event) => this.down(event),
      input,
    )
    this.canvas.addEventListener(
      "pointermove",
      (event) => this.move(event),
      input,
    )
    this.canvas.addEventListener("pointerup", (event) => this.up(event), input)
    this.canvas.addEventListener(
      "mousedown",
      (event) => {
        const drag = this.activeMove
        if (!drag?.repeatTarget || event.button !== 0) return
        this.consume(event)
        // Prefer the OS click count when a compatibility mouse event is available.
        if (event.detail > 0) drag.pickupOnTap = false
        if (event.detail >= 2)
          this.pickUpMember(drag.directId, drag.start, drag.hitZ)
      },
      input,
    )
    this.canvas.addEventListener(
      "pointercancel",
      (event) => this.cancelPointer(event),
      input,
    )
    this.canvas.addEventListener(
      "lostpointercapture",
      (event) => {
        // Window listeners can finish a held drag after WebKit drops capture.
        if (!this.activeMove?.floating && !this.capturedDrag)
          this.cancelPointer(event)
      },
      input,
    )
    this.canvas.addEventListener(
      "pointerleave",
      () => {
        this.cursorPoint = null
        if (!this.gesture) this.pending = null
        this.setHover(null)
      },
      input,
    )
    this.canvas.addEventListener(
      "click",
      (event) => {
        if (!this.isPickedUp && !this.blockDropClick) return
        this.blockDropClick = false
        this.consume(event)
      },
      input,
    )
    this.canvas.addEventListener(
      "dblclick",
      (event) => this.doubleClick(event),
      input,
    )
    this.canvas.addEventListener("wheel", (event) => this.wheel(event), input)
    for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
      this.canvas.addEventListener(
        type,
        (event) => this.trackpadPinch(event),
        input,
      )
    }
    // Suppress native view context menus inside the placement viewport.
    callbacks.viewport.addEventListener(
      "contextmenu",
      (event) => this.consume(event),
      input,
    )
    callbacks.viewport.addEventListener(
      "mousedown",
      (event) => {
        if (event.button === 2) this.consume(event)
      },
      input,
    )
    callbacks.viewport.addEventListener(
      "touchstart",
      (event) => event.stopPropagation(),
      { ...input, passive: true },
    )

    const releaseDrag = (event: MouseEvent) => {
      const drag = this.capturedDrag
      if (!drag || event.button !== drag.button) return
      if (event instanceof PointerEvent && event.pointerId !== drag.pointer)
        return
      if (event.type === "mouseup" && drag.start.touch) return
      this.up(event, { ...this.point(event), id: drag.pointer })
    }
    window.addEventListener(
      "pointermove",
      (event) => {
        if (
          event.pointerId === this.capturedDrag?.pointer &&
          event.target !== this.canvas
        )
          this.move(event)
      },
      input,
    )
    window.addEventListener("pointerup", releaseDrag, input)
    window.addEventListener("mouseup", releaseDrag, input)
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.target === this.canvas) return
        this.lastTap = null
        const drag = this.activeMove
        if (!drag?.floating) return
        const target = event.target instanceof Element ? event.target : null
        if (target?.closest("[data-during-move]")) return
        if (!drag.batch && target?.closest("button,select,input"))
          this.placePickup()
        else this.cancelGesture()
      },
      input,
    )
    native.controls.addEventListener("change", this.invalidateBound)
    this.resize = new ResizeObserver(this.invalidateBound)
    this.resize.observe(this.canvas)
    this.removeNavigation = mountUnityNavigation(callbacks.stage, this)
    this.stopFrames = native.subscribeFrame(this.renderFrame)
    this.sync()
  }

  setState(patch: Partial<ViewportSettings>) {
    if (patch.mode && patch.mode !== this.state.mode) this.cancelGesture()
    this.state = { ...this.state, ...patch }
    if (patch.showGrid !== undefined) this.native.setGrid(patch.showGrid)
    this.configureNavigation()
    this.invalidate()
  }
  setMode(mode: PlacementMode) {
    this.setState({ mode })
  }
  setBoxArmed(armed: boolean) {
    if (this.boxArmed === armed) return
    this.boxArmed = armed
    this.setHover(null)
    this.configureNavigation()
    this.invalidate()
    this.callbacks.onMoveStepChange?.()
  }
  private get capturedDrag() {
    const gesture = this.gesture
    return gesture?.cameraDrag ?? (holdsPointer(gesture) ? gesture : null)
  }
  configureNavigation() {
    const mode = this.state.mode
    const canMove =
      this.hover &&
      (mode === "move" ||
        this.hoverOrigin ||
        this.model.selected.includes(this.hover))
    if (this.isNavigating) this.canvas.style.cursor = "grabbing"
    else if (
      this.awaitingReference ||
      this.boxArmed ||
      this.gesture?.type === "marquee"
    )
      this.canvas.style.cursor = "crosshair"
    else if (this.gesture) this.canvas.style.cursor = "grabbing"
    else if (mode === "pan" || this.hoverHandle)
      this.canvas.style.cursor = "grab"
    else
      this.canvas.style.cursor = canMove
        ? "move"
        : this.hover
          ? "pointer"
          : "crosshair"
  }
  sync() {
    const { poses } = this.model
    if (this.lastPoses !== poses) {
      this.contacts.sync(poses, this.model.original, this.model.gesture?.ids)
      this.lastPoses = poses
    }
    if (!this.rotationMotion) this.syncScenePoses(poses)
    this.configureNavigation()
    this.invalidate()
  }
  refreshGeometry(ids: readonly string[]) {
    this.overlay.clearHighlights()
    for (const id of ids)
      this.bodies.set(
        id,
        createComponentBody(
          this.native.roots.get(id) ?? [],
          this.scenePoses?.[id] ?? this.model.original[id],
        ),
      )
    this.scenePoses = null
    this.sync()
  }
  private syncScenePoses(poses: PoseMap) {
    const { board } = this.model,
      previous = this.scenePoses
    const boardChanged = this.lastBoard !== board
    if (previous === poses && !boardChanged) return
    if (previous !== poses) this.native.applyPoses(poses)
    for (const p of this.model.parts) {
      const id = p.id,
        pose = poses[id]
      if (previous?.[id] !== pose) {
        const box = this.boxes.get(id) ?? new this.native.THREE.Box3()
        box.makeEmpty()
        for (const root of this.native.roots.get(id) ?? [])
          box.expandByObject(root)
        this.boxes.set(id, box)
      } else if (!boardChanged) continue
      const body = this.bodies.get(id)
      const outside = body
        ? body.isOffBoard(pose, board, this.boxes.get(id))
        : isFootprintOffBoard(footprintCorners(p, pose), board)
      if (outside) this.edgeWarnings.add(id)
      else this.edgeWarnings.delete(id)
    }
    this.scenePoses = poses
    this.lastBoard = board
  }
  setView(name: ViewName) {
    if (!this.activeMove?.floating) this.cancelGesture()
    this.native.setView(name)
    this.invalidate()
  }
  beginWidgetNavigation() {
    if (this.isNavigating || (this.gesture && !this.activeMove?.floating))
      return false
    if (this.isMoving && this.pending) {
      this.update(this.pending)
      this.pending = null
    }
    this.native.stopCameraMotion()
    this.native.controls.dispatchEvent({ type: "start" })
    return true
  }
  widgetMotion(
    kind: CameraDragKind,
    dx: number,
    dy: number,
    navigation?: CameraMotion,
  ) {
    if (kind === "pan") panCamera(this.native, this.height, dx, dy)
    else if (kind === "zoom")
      this.zoomBy(Math.exp(clamp((dx - dy) * 0.006, -1, 1)))
    else orbitCamera(this.native, dx, dy, navigation)
    const move = this.activeMove
    if (move && !move.cameraDrag) this.reanchorMove(move, move.last)
    this.invalidate()
  }
  zoomBy(factor: number) {
    this.native.zoomBy(factor)
    this.invalidate()
  }
  frameSelection(ids: readonly string[] = this.model.selected) {
    if (!ids.length) {
      this.fit()
      return
    }
    if (this.isMoving && this.pending) {
      this.update(this.pending)
      this.pending = null
    }
    const { THREE } = this.native,
      bounds = new THREE.Box3()
    for (const id of ids) {
      const box = this.boxes.get(id)
      if (box && !box.isEmpty()) {
        bounds.union(box)
        continue
      }
      const pose = this.model.poses[id],
        z = pose.side === "top" ? this.half : -this.half
      const part = this.model.partById.get(id)
      if (!part) continue
      for (const p of footprintCorners(part, pose))
        bounds.expandByPoint(new THREE.Vector3(p.x, p.y, z))
    }
    if (bounds.isEmpty()) {
      this.fit()
      return
    }
    const size = bounds.getSize(new THREE.Vector3())
    const padding = Math.max(0.25, (7 - Math.max(size.x, size.y, size.z)) / 2)
    this.native.fit(bounds.expandByScalar(padding))
    const move = this.activeMove
    if (move) this.reanchorMove(move, move.last)
    this.invalidate()
  }
  fit() {
    if (this.isMoving && this.pending) {
      this.update(this.pending)
      this.pending = null
    }
    const { THREE } = this.native,
      b = this.model.board
    const center = b.center ?? { x: 0, y: 0 },
      proposal = this.model.boardProposal ?? b
    const w = Math.max(b.width, proposal.width) / 2,
      h = Math.max(b.height, proposal.height) / 2
    const bounds = new THREE.Box3(
      new THREE.Vector3(center.x - w, center.y - h, -this.half),
      new THREE.Vector3(center.x + w, center.y + h, this.half),
    )
    for (const box of this.boxes.values()) if (!box.isEmpty()) bounds.union(box)
    this.native.fit(bounds)
    const move = this.activeMove
    if (move) this.reanchorMove(move, move.last)
    this.invalidate()
  }
  dispose() {
    this.cancelGesture()
    this.inputEvents.abort()
    this.overlay.dispose()
    this.edgeWarnings.clear()
    this.stopFrames()
    this.resize.disconnect()
    this.removeNavigation()
    this.native.controls.removeEventListener("change", this.invalidateBound)
  }

  get activeMove(): MoveDrag | null {
    return this.gesture?.type === "move" ? this.gesture : null
  }

  get isPickedUp() {
    return Boolean(this.activeMove?.pickup)
  }

  get isMoving() {
    return this.activeMove !== null
  }

  get isNavigating() {
    return isCameraDrag(this.capturedDrag)
  }

  get awaitingReference() {
    return this.gesture?.type === "reference"
  }

  get individualStep() {
    const batch = this.activeMove?.batch
    return batch
      ? {
          id: batch.ids[batch.index],
          index: batch.index + 1,
          total: batch.ids.length,
        }
      : null
  }

  selectAtCursor() {
    if (this.model.selected.length) return true
    if (!this.cursorPoint || this.gesture) return false
    const id = this.hit(this.cursorPoint)
    if (!id) return false
    this.model.select(this.callbacks.expandSelection?.([id]) ?? [id], [id])
    return true
  }
  private projectedStart(point: Point, z: number): PointerLocation {
    return {
      ...this.xy(point.x, point.y, z),
      id: this.lastPointerId ?? 1,
      touch: false,
      buttons: 0,
      shift: false,
      add: false,
      increment: false,
      freeRotation: false,
    }
  }
  private moveReference(id: string, p: PointerLocation, z: number) {
    const pose = this.model.poses[id]
    if (!this.state.anchorSnap || p.increment) return pose
    return this.geometry.referenceForPart(id, pose, this.plane(p, z)) ?? pose
  }
  startMove({
    initialPoses,
    relative = false,
  }: Pick<PickupOptions, "initialPoses"> & { relative?: boolean } = {}) {
    if (this.gesture) return this.isMoving
    if (this.cursorPoint?.buttons || !this.selectAtCursor()) return false
    const group = this.model.selected,
      cursor = this.cursorPoint
    const pick = cursor && this.pick(cursor)
    const grabbed = !initialPoses && pick && group.includes(pick.id)
    const id = grabbed ? pick.id : group[0]
    const z = grabbed ? pick.z : this.extentZ(id, this.model.poses[id])
    const center = this.model.center()
    const start =
      (grabbed || relative) && cursor ? cursor : this.projectedStart(center, z)
    if (
      !this.beginPickup(id, start, group, true, z, {
        initialPoses,
        pivot: grabbed && cursor ? this.moveReference(id, cursor, z) : center,
      })
    )
      return false
    // With a selection and a free cursor, bring its center to the cursor.
    // When starting on a member, keep the precise point that was grabbed.
    if (cursor && !grabbed && !relative) this.update(cursor)
    return true
  }
  startMoveWithReference() {
    if (this.gesture || !this.selectAtCursor() || !this.model.canTransform())
      return false
    this.cancelGesture()
    this.canvas.focus({ preventScroll: true })
    this.native.stopCameraMotion?.()
    this.gesture = { type: "reference" }
    this.configureNavigation()
    this.invalidate()
    this.callbacks.onMoveStepChange?.()
    return true
  }
  private startMoveAt(p: PointerLocation) {
    if ((this.gesture && !this.awaitingReference) || !this.selectAtCursor())
      return false
    const z = this.visibleSide() === "top" ? this.half : -this.half
    const reference = this.plane(p, z)
    if (!reference) return false
    const group = this.model.selected
    return this.beginPickup(group[0], p, group, true, z, { pivot: reference })
  }
  startMoveIndividually() {
    if (this.gesture || !this.selectAtCursor()) return false
    this.cancelGesture()
    this.canvas.focus({ preventScroll: true })
    this.native.stopCameraMotion?.()
    if (!this.model.begin()) return false
    this.beginIndividualStep(
      { ids: [...this.model.selected], index: 0 },
      this.cursorPoint,
    )
    return true
  }
  private beginIndividualStep(
    batch: IndividualMove,
    cursor: PointerLocation | null,
  ) {
    const id = batch.ids[batch.index],
      pose = this.model.poses[id],
      z = this.extentZ(id, pose)
    this.model.beginStep([id])
    this.attachPickup(id, this.projectedStart(pose, z), true, z, pose, batch)
    if (cursor) this.update(cursor)
  }
  skipIndividual() {
    const g = this.activeMove
    if (!g?.batch) return false
    this.pending = null
    this.model.applyPlacement({})
    g.flipped = false
    this.finishPickupStep()
    return true
  }
  setMoveAxis(axis: BoardAxis | null, distance: number | null = null) {
    const move = this.activeMove
    if (!move || this.isNavigating) return false
    move.axis = axis
    move.exactDistance = distance
    move.moved = true
    const point = this.pending ?? move.last
    this.pending = null
    this.update(point)
    this.invalidate()
    return true
  }
  transformMove({
    dx = 0,
    dy = 0,
    degrees = 0,
    flipSide = false,
    absoluteFields,
  }: PlacementTransform) {
    const g = this.activeMove
    if (!g) return false
    if (degrees || flipSide) this.reanchorConstrainedMove(g)
    const point = this.pending ?? g.last
    this.pending = null
    if (absoluteFields?.includes("rot")) g.absoluteRotation = true
    g.degrees = ((g.degrees ?? 0) + degrees) % 360
    if (flipSide) g.flipped = !g.flipped
    g.nudgeX = (g.nudgeX ?? 0) + dx
    g.nudgeY = (g.nudgeY ?? 0) + dy
    g.moved = true
    const before = this.model.poses
    this.update(point)
    if (degrees && this.model.gesture && this.model.poses !== before) {
      this.animateRotation(this.model.gesture.ids, g.pivot, degrees, g)
    }
    return true
  }
  rotateSelection(
    degrees: number,
    absoluteFields: PlacementTransform["absoluteFields"] = [],
  ) {
    if (!degrees) return
    const ids = this.model.selected,
      pivot = this.model.handleCenter(this.state.pivot)
    const before = this.model.poses
    this.model.applyPlacement({ degrees, pivot, absoluteFields })
    if (this.model.poses !== before) this.animateRotation(ids, pivot, degrees)
  }
  setSelectionAxes(values: PlacementAxes) {
    const { selected, poses } = this.model
    const active = selected.at(-1)
    this.model.setAxes(values, this.state.pivot)
    if (!active || this.model.poses === poses || values.flipSide) return
    const pivot = this.model.handleCenter(this.state.pivot)
    this.animateRotation(
      selected,
      pivot,
      angleDelta(poses[active].rot, this.model.poses[active].rot),
    )
  }
  private animateRotation(
    ids: readonly string[],
    pivot: Point,
    degrees: number,
    move: MoveDrag | null = null,
  ) {
    if (!degrees || !ids.length || this.reduceMotion.matches) return
    const previous = this.rotationMotion
    // Consecutive steps on the same selection start from the angle that is
    // currently on screen, including if the user is carrying the selection.
    const continues =
      previous &&
      previous.move === move &&
      Math.abs(previous.pivot.x - pivot.x) < 1e-5 &&
      Math.abs(previous.pivot.y - pivot.y) < 1e-5 &&
      previous.ids.length === ids.length &&
      previous.ids.every((id, i) => id === ids[i])
    const from = (continues ? previous.offset : 0) - degrees
    const duration = clamp(115 + Math.abs(from) * 0.65, 130, 235)
    this.rotationMotion = {
      ids,
      pivot,
      move,
      from,
      offset: from,
      duration,
      progress: 0,
    }
    this.invalidate()
  }
  private rotationFrame(time: number) {
    const { poses } = this.model,
      motion = this.rotationMotion
    if (!motion) return poses
    motion.started ??= time
    const progress = (motion.progress = clamp(
      (time - motion.started) / motion.duration,
      0,
      1,
    ))
    if (progress === 1) {
      this.rotationMotion = null
      return poses
    }
    const ease = progress * progress * (3 - 2 * progress)
    motion.offset = motion.from * (1 - ease)
    const { pivot, move } = motion
    const center = move
      ? {
          x: pivot.x + (move.placementX ?? 0),
          y: pivot.y + (move.placementY ?? 0),
        }
      : pivot
    const displayed = { ...poses }
    for (const id of motion.ids)
      displayed[id] = rigidMove(poses[id], center, 0, 0, motion.offset)
    return displayed
  }
  stopRotationMotion() {
    if (!this.rotationMotion) return
    this.rotationMotion = null
    this.syncScenePoses(this.model.poses)
    this.invalidate()
  }
  private reanchorConstrainedMove(g: MoveDrag) {
    if (!g.started || !g.axis) return
    const point = this.pending ?? g.last
    this.pending = null
    this.update(point)
    this.reanchorMove(g, point)
    // The remainder of this drag starts where the component already is.
    g.axisOrigin = {
      x: (g.baseDx ?? 0) + (g.nudgeX ?? 0),
      y: (g.baseDy ?? 0) + (g.nudgeY ?? 0),
    }
    g.exactDistance = null
    this.callbacks.onMoveStepChange?.()
  }
  placePickup() {
    if (!this.isPickedUp) return false
    const p = this.pending
    this.pending = null
    if (p) this.update(p)
    this.finishPickupStep()
    return true
  }
  private finishPickupStep() {
    const g = this.activeMove
    if (!g) return
    const batch = g.batch
    if (batch) {
      batch.changedSide ||= g.flipped
      batch.index++
      if (batch.index < batch.ids.length) {
        this.beginIndividualStep(batch, this.cursorPoint)
        return
      }
    }
    this.gesture = null
    this.model.commit()
    if (this.canvas.hasPointerCapture(g.pointer))
      this.canvas.releasePointerCapture(g.pointer)
    this.touches.clear()
    this.lastTap = null
    this.setHover(null)
    this.configureNavigation()
    this.invalidate()
    this.callbacks.onPickupChange?.(false)
    this.callbacks.onMoveStepChange?.()
    if (g.flipped || batch?.changedSide) this.callbacks.onMovedToOtherSide?.()
  }
  private rememberTap(id: string | null | undefined, p: PointerLocation) {
    this.lastTap =
      id && !p.add
        ? { id, x: p.x, y: p.y, time: performance.now(), touch: p.touch }
        : null
  }
  private selectMemberGroup(id: string) {
    if (this.model.selected.includes(id)) {
      if (!this.model.directlySelected.has(id))
        this.model.select(this.model.selected, [id])
      return
    }
    this.model.select(this.callbacks.expandSelection?.([id]) ?? [id], [id])
  }
  private beginPickup(
    id: string,
    p: PointerLocation,
    group: readonly string[],
    floating: boolean,
    z?: number,
    { initialPoses, pivot }: PickupOptions = {},
  ) {
    if (!id) return false
    this.cancelGesture()
    if (group.includes(id)) {
      this.model.select(
        group,
        this.model.selected.includes(id) && group.length > 1
          ? this.model.directlySelected
          : [id],
      )
    } else
      this.model.select(this.callbacks.expandSelection?.([id]) ?? [id], [id])
    this.canvas.focus({ preventScroll: true })
    this.native.stopCameraMotion?.()
    if (!this.model.begin()) return false
    if (initialPoses) {
      this.model.transform(
        (pose, _center, ref) => initialPoses.get(ref) ?? pose,
      )
      this.model.beginStep(this.model.selected)
    }
    z ??= this.extentZ(id, this.model.poses[id])
    this.attachPickup(id, p, floating, z, pivot ?? this.moveReference(id, p, z))
    return true
  }
  private attachPickup(
    id: string,
    p: PointerLocation,
    floating: boolean,
    z: number,
    pivot: NonNullable<PickupOptions["pivot"]>,
    batch: IndividualMove | null = null,
  ) {
    this.gesture = {
      type: "move",
      id,
      axis: null,
      pointer: p.id,
      pivot: { ...pivot, z },
      point: this.plane(p, z),
      old: [...this.model.selected],
      start: p,
      last: p,
      moved: false,
      started: true,
      pickup: true,
      floating,
      batch,
    }
    this.setHover(null)
    this.configureNavigation()
    this.invalidate()
    this.callbacks.onPickupChange?.(true)
    this.callbacks.onMoveStepChange?.()
  }
  private pickUpMember(
    id: string | null | undefined,
    p: PointerLocation,
    z?: number,
    released = false,
  ) {
    if (!id) return
    this.handledDouble = performance.now()
    if (!this.beginPickup(id, p, [id], false, z)) return
    if (released) {
      this.placePickup()
      this.blockDropClick = true
    } else this.canvas.setPointerCapture(p.id)
  }
  private doubleClick(e: MouseEvent) {
    if (
      e.button !== 0 ||
      this.state.mode === "pan" ||
      e.altKey ||
      e.shiftKey ||
      e.metaKey ||
      e.ctrlKey
    )
      return
    this.consume(e)
    // Most devices were already handled on the second pointerdown. Native
    // dblclick is also honored for slower OS double-click settings.
    if (
      this.isPickedUp ||
      performance.now() - (this.handledDouble ?? -Infinity) < 700
    )
      return
    const p = this.point(e),
      pick = this.pick(p)
    if (!pick) return
    const { id } = pick
    // A completed drag must never become a second click on release.
    if (this.lastTap?.id !== id) return
    p.id = this.lastPointerId ?? 1
    this.pickUpMember(id, p, pick.z, true)
  }
  invalidate() {
    if (this.framePending || this.drawingFrame) return
    this.framePending = true
    this.native.requestRender()
  }
  flushFrame() {
    if (!this.framePending) return
    this.framePending = false
    this.drawingFrame = true
    try {
      const p = this.pending
      this.pending = null
      if (p) {
        if (this.gesture) this.update(p)
        else this.updateHover(p)
      }
      if (
        this.gesture?.type === "marquee" &&
        this.gesture.moved &&
        !this.gesture.polygons
      )
        this.previewMarquee(this.gesture)
      this.syncScenePoses(this.rotationFrame(performance.now()))
      this.overlay.draw({
        gesture: this.gesture,
        motion: this.rotationMotion,
        poses: this.scenePoses ?? this.model.poses,
        settings: this.state,
        pivot: this.pivot(this.scenePoses ?? this.model.poses),
        boxArmed: this.boxArmed,
        hover: this.hover,
        hoverHandle: this.hoverHandle,
        cursorPoint: this.cursorPoint,
      })
    } finally {
      this.drawingFrame = false
    }
    if (this.rotationMotion) this.invalidate()
  }
  point(event: PointerPosition) {
    return this.projection.point(event, this.lastPointerId)
  }

  get width() {
    return this.projection.width
  }
  get height() {
    return this.projection.height
  }

  visibleSide() {
    return this.projection.visibleSide()
  }
  xy(x: number, y: number, z: number) {
    return this.projection.project(x, y, z)
  }
  plane(point: Point, z: number) {
    return this.projection.plane(point, z)
  }
  pick(point: PointerLocation) {
    return this.picking.pick(point)
  }

  private extentZ(id: string, pose: Pose) {
    return partExtentZ(this.boxes.get(id), pose, this.half)
  }
  private hit(p: PointerLocation) {
    return this.pick(p)?.id ?? null
  }

  pivot(poses = this.model.poses) {
    const ids = this.model.gesture?.ids ?? this.model.selected
    const c = this.model.handleCenter(this.state.pivot, poses, ids),
      side = this.visibleSide(),
      visible = ids.filter((id) => poses[id].side === side)
    const zs = visible.map((id) => this.extentZ(id, poses[id]))
    return {
      ...c,
      z:
        side === "top"
          ? Math.max(this.half + 0.08, ...zs)
          : Math.min(-this.half - 0.08, ...zs),
    }
  }
  setHover(
    id: string | null,
    origin = false,
    handle: MoveHandle | "ring" | null = null,
  ) {
    if (
      this.hover === id &&
      this.hoverOrigin === origin &&
      this.hoverHandle === handle
    )
      return
    const handleChanged = this.hoverHandle !== handle
    this.hover = id
    this.hoverOrigin = origin
    this.hoverHandle = handle
    if (handleChanged) this.callbacks.onHandleHover?.()
    this.configureNavigation()
    this.invalidate()
  }
  private ringAt(p: PointerLocation, margin = p.touch ? 10 : 6) {
    if (this.overlay.handlesFor !== this.model.selected) return false
    const ring = this.overlay.rotationRing || []
    for (let i = 1; i < ring.length; i++) {
      const a = ring[i - 1],
        b = ring[i],
        dx = b.x - a.x,
        dy = b.y - a.y,
        len = dx * dx + dy * dy
      const t = len
        ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len, 0, 1)
        : 0
      if (Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy) < margin)
        return true
    }
    return false
  }
  private canGrabRotation(p: PointerLocation) {
    return (
      !p.shift &&
      !this.boxArmed &&
      !this.model.hasLockedSelection &&
      (this.state.mode === "rotate" || this.state.showRotationRing) &&
      this.ringAt(p)
    )
  }
  private moveHandleAt(p: PointerLocation) {
    if (
      this.state.mode !== "move" ||
      this.boxArmed ||
      this.overlay.handlesFor !== this.model.selected ||
      this.model.hasLockedSelection
    )
      return null
    return pickMoveHandle(this.overlay.moveGizmo, p)
  }
  updateRotationFreedom(freeRotation: boolean) {
    const g = this.gesture
    if (g?.type !== "rotate") return
    if (g.started || this.pending)
      this.pending = { ...(this.pending ?? g.last), freeRotation }
    else g.last = { ...g.last, freeRotation }
    this.invalidate()
  }
  private updateHover(p: PointerLocation) {
    const mode = this.state.mode
    if (this.boxArmed || mode === "pan") {
      this.setHover(null)
      return
    }
    const handle = !p.shift && this.moveHandleAt(p)
    if (handle) {
      this.setHover(null, false, handle)
      return
    }
    if (
      !p.shift &&
      mode === "rotate" &&
      !this.model.hasLockedSelection &&
      this.ringAt(p)
    ) {
      this.setHover(null, false, "ring")
      return
    }
    const pick = this.pick(p)
    this.setHover(pick?.id ?? null, !!pick?.original)
  }
  private consume(e: Event) {
    e.preventDefault()
    e.stopImmediatePropagation()
  }
  private beginMarquee(e: PointerEvent, p: PointerLocation, id: string | null) {
    this.consume(e)
    this.pending = null
    this.setHover(null)
    this.native.stopCameraMotion?.()
    this.canvas.focus({ preventScroll: true })
    try {
      this.canvas.setPointerCapture(p.id)
    } catch {}
    this.gesture = {
      type: "marquee",
      button: 0,
      buttonMask: 1,
      sawPressed: Boolean(e.buttons & 1),
      pointer: p.id,
      id,
      old: [...this.model.selected],
      start: p,
      last: p,
      add: p.add,
      moved: false,
      candidateIds: [],
      previewIds: [...this.model.selected],
    }
    this.configureNavigation()
    this.invalidate()
  }
  private beginNavigation(
    e: PointerEvent,
    p: PointerLocation,
    type: CameraDragKind,
  ) {
    this.consume(e)
    if (this.gesture?.cameraDrag) return
    if (this.activeMove?.floating && this.pending) this.update(this.pending)
    this.native.stopCameraMotion?.()
    this.pending = null
    this.lastTap = null
    this.setHover(null)
    this.canvas.focus({ preventScroll: true })
    try {
      this.canvas.setPointerCapture(p.id)
    } catch {}
    const buttonMask = NAVIGATION_BUTTON_MASK[e.button]
    const drag: CameraDrag = {
      type,
      pointer: p.id,
      button: e.button,
      buttonMask,
      sawPressed: Boolean(e.buttons & buttonMask),
      start: p,
      last: p,
      moved: false,
    }
    if (this.gesture) this.gesture.cameraDrag = drag
    else this.gesture = drag
    this.configureNavigation()
  }
  private updateCameraDrag(drag: CameraDrag, p: PointerLocation) {
    const dx = p.x - drag.last.x,
      dy = p.y - drag.last.y
    if (dx === 0 && dy === 0) return
    if (!drag.moved) {
      if (Math.hypot(p.x - drag.start.x, p.y - drag.start.y) < 3.5) return
      drag.moved = true
      this.native.controls.dispatchEvent({ type: "start" })
    }
    const scale =
      drag.type === "orbit"
        ? CAMERA_TURN_SCALE
        : p.shift
          ? FAST_NAVIGATION_SCALE
          : 1
    this.widgetMotion(drag.type, dx * scale, dy * scale, drag)
    drag.last = p
  }
  private endCameraDrag(drag: CameraDrag) {
    if (this.canvas.hasPointerCapture(drag.pointer))
      this.canvas.releasePointerCapture(drag.pointer)
    if (drag.moved) this.native.controls.dispatchEvent({ type: "end" })
  }
  cancelNavigation() {
    const drag = this.capturedDrag
    if (!isCameraDrag(drag)) return
    if (this.gesture?.cameraDrag) delete this.gesture.cameraDrag
    else this.gesture = null
    this.pending = null
    this.endCameraDrag(drag)
    this.configureNavigation()
    this.invalidate()
  }
  private reanchorMove(g: MoveDrag, p: PointerLocation) {
    g.baseDx = g.dragX ?? 0
    g.baseDy = g.dragY ?? 0
    g.start = p
    g.last = p
    g.point = this.plane(p, g.pivot.z)
  }
  private updateNestedCameraDrag(drag: CameraDrag, p: PointerLocation) {
    this.updateCameraDrag(drag, p)
    const move = this.activeMove
    if (move) this.reanchorMove(move, p)
  }
  private wheel(e: WheelEvent) {
    this.consume(e)
    if (this.trackpadScale !== null) return
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.height : 1
    const dx = e.deltaX * scale,
      dy = e.deltaY * scale
    if (this.state.trackpad && !e.ctrlKey && !e.metaKey)
      this.scrollCamera(e, null, -dx * 0.5, -dy * 0.5)
    else
      this.scrollCamera(
        e,
        Math.exp(clamp(-dy * (e.ctrlKey ? 0.01 : 0.002), -1, 1)),
      )
  }
  private trackpadPinch(e: TrackpadEvent) {
    this.consume(e)
    if (e.type === "gesturestart") {
      this.trackpadScale = 1
      return
    }
    if (e.type === "gestureend") {
      this.trackpadScale = null
      return
    }
    if (
      this.trackpadScale === null ||
      e.scale === undefined ||
      !Number.isFinite(e.scale) ||
      e.scale <= 0
    )
      return

    // WebKit reports scale accumulated from the start of the pinch.
    const factor = e.scale / this.trackpadScale
    this.trackpadScale = e.scale
    this.scrollCamera(e, factor)
  }
  private scrollCamera(
    e: PointerPosition,
    zoom: number | null,
    dx = 0,
    dy = 0,
  ) {
    const g = this.gesture
    if (g && (g.type !== "move" || !g.started || g.cameraDrag)) return
    if (g && this.pending) {
      this.update(this.pending)
      this.pending = null
    }
    this.native.controls.dispatchEvent({ type: "start" })
    if (zoom === null) orbitCamera(this.native, dx, dy)
    else this.zoomBy(zoom)
    this.native.controls.dispatchEvent({ type: "end" })
    if (g)
      this.reanchorMove(g, Number.isFinite(e.clientX) ? this.point(e) : g.last)
    this.invalidate()
  }
  private cameraGesture(
    e: MouseEvent,
    freeRotation: boolean,
  ): CameraDragKind | null {
    const { button, altKey, ctrlKey, metaKey } = e
    const panChord = altKey && (metaKey || (!this.isMac && ctrlKey))
    if (button === 1 || (button === 0 && panChord)) return "pan"
    // WebKit can report a macOS Control-click as a secondary button.
    if (this.isMac && ctrlKey && !metaKey && (button === 0 || button === 2))
      return "zoom"
    if (button === 2) return altKey ? "zoom" : "orbit"
    if (button === 0 && altKey && !freeRotation) return "orbit"
    return null
  }
  private down(e: PointerEvent) {
    const p = this.point(e)
    this.cursorPoint = p.touch ? null : p
    const mode = this.state.mode
    this.blockDropClick = false
    this.lastPointerId = p.id
    const freeRotation =
      e.button === 0 && e.altKey && !this.gesture && this.canGrabRotation(p)
    const navigation = this.cameraGesture(e, freeRotation)
    if (navigation || e.button !== 0) {
      if (
        navigation &&
        (!this.gesture || this.activeMove?.floating || this.awaitingReference)
      ) {
        this.beginNavigation(e, p, navigation)
      } else this.consume(e)
      return
    }
    if (this.gesture?.type === "reference") {
      this.consume(e)
      if (!this.gesture.cameraDrag) this.startMoveAt(p)
      return
    }
    if (this.activeMove?.floating) {
      this.consume(e)
      if (this.activeMove.cameraDrag) return
      this.pending = p
      this.placePickup()
      this.droppedPointer = p.id
      this.blockDropClick = true
      this.handledDouble = performance.now()
      return
    }
    if (p.touch) this.touches.set(p.id, p)
    if (p.touch && this.touches.size >= 2) {
      this.consume(e)
      this.canvas.setPointerCapture(p.id)
      if (isCameraDrag(this.gesture) && this.gesture.moved)
        this.native.controls.dispatchEvent({ type: "end" })
      if (this.isPickedUp) this.callbacks.onPickupChange?.(false)
      if (this.model.gesture) this.model.cancel()
      this.reportMarquee(null)
      const [a, b] = [...this.touches.values()]
      this.gesture = {
        type: "pinch",
        distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      }
      this.pending = null
      return
    }
    if (this.gesture) {
      this.consume(e)
      return
    }
    if (mode === "pan") {
      this.beginNavigation(e, p, "pan")
      return
    }
    this.stopRotationMotion()
    this.pending = null
    this.setHover(null)
    const tap = this.lastTap
    const repeat =
      tap &&
      !p.add &&
      p.touch === tap.touch &&
      Math.hypot(p.x - tap.x, p.y - tap.y) < (p.touch ? 13 : 7)
    // Resolve the painted control before raycasting parts underneath it.
    // At the origin keep double-click pickup available on a selected body.
    const handle = p.shift || freeRotation ? null : this.moveHandleAt(p)
    let pick = !handle || handle === "center" ? this.pick(p) : null
    if (handle === "center" && !(pick && this.model.selected.includes(pick.id)))
      pick = null
    const canRotate = mode === "rotate"
    if (
      canRotate &&
      !pick?.mesh &&
      !(pick && this.model.selected.includes(pick.id))
    ) {
      const id = this.picking.highlightedAt(p)
      if (id) pick = { id, z: this.extentZ(id, this.model.poses[id]) }
    }
    const directId = pick?.id ?? null
    if (this.boxArmed) {
      this.setBoxArmed(false)
      this.beginMarquee(e, p, directId)
      return
    }
    const ring = !handle && this.canGrabRotation(p)
    const repeatTarget = repeat && directId && directId === tap.id
    const secondTap = repeatTarget && tap && performance.now() - tap.time < 560
    if (secondTap && p.touch && pick) {
      this.consume(e)
      this.pickUpMember(directId, p, pick.z)
      return
    }
    this.lastTap = null
    // A selected component can move the whole selection.
    const axis = handle === "X" || handle === "Y" ? handle : null
    const grabSelection =
      !p.add &&
      (handle ||
        ring ||
        pick?.original ||
        (directId && this.model.selected.includes(directId)))
    if (
      !handle &&
      !ring &&
      (!directId ||
        p.shift ||
        (p.add && !this.model.selected.includes(directId)) ||
        (mode === "select" && !grabSelection))
    ) {
      this.beginMarquee(e, p, directId)
      return
    }
    this.canvas.focus({ preventScroll: true })
    const id = axis || ring ? null : directId,
      old = [...this.model.selected]
    if (id && !p.add) this.selectMemberGroup(id)
    else if (id && !old.includes(id)) this.model.setMemberSelected(id, true)
    // MouseEvent.detail carries the OS click count. Allow the compatibility
    // mousedown so a held double-click can isolate a member before it drags.
    if (repeatTarget && !p.touch) e.stopImmediatePropagation()
    else this.consume(e)
    this.canvas.setPointerCapture(p.id)
    this.native.stopCameraMotion?.()
    const pivot =
      !ring && id && pick
        ? { ...this.moveReference(id, p, pick.z), z: pick.z }
        : this.pivot()
    const point = this.plane(p, pivot.z)
    const drag = {
      start: p,
      last: p,
      point,
      moved: false,
      started: false,
      pointer: p.id,
      button: 0,
      buttonMask: 1,
      sawPressed: Boolean(e.buttons & 1),
    }
    if (ring) {
      const screen = this.xy(pivot.x, pivot.y, pivot.z)
      this.gesture = {
        ...drag,
        type: "rotate",
        pivot: this.pivot(),
        radius: this.overlay.rotationRadius,
        degrees: 0,
        angle: point ? Math.atan2(point.y - pivot.y, point.x - pivot.x) : 0,
        total: 0,
        near: Math.hypot(p.x - screen.x, p.y - screen.y) < 8,
      }
    } else {
      this.gesture = {
        ...drag,
        type: "move",
        id,
        directId,
        axis,
        handle,
        old,
        pivot,
        add: p.add,
        repeatTarget: Boolean(repeatTarget),
        hitZ: pick?.z,
        pickupOnTap: Boolean(grabSelection && secondTap),
      }
    }
    this.configureNavigation()
    this.invalidate()
  }
  private move(e: PointerEvent) {
    const p = this.point(e)
    this.cursorPoint = p.touch ? null : p
    const box = this.capturedDrag
    if (box && !p.touch && box.pointer === p.id) {
      const pressed = Boolean(e.buttons & box.buttonMask)
      // A chord release can arrive as pointermove. Some WKWebView hosts omit
      // the pressed mask throughout the drag, then report button=2/buttons=1
      // on releasing secondary. A zero mask alone is ambiguous in those hosts.
      const explicitRelease =
        !pressed &&
        e.button === box.button &&
        (e.buttons !== 0 || box.sawMotionButton)
      if (!pressed && (box.sawPressed || explicitRelease)) {
        this.up(e, explicitRelease ? p : this.pending || box.last)
        return
      }
      if (pressed) box.sawPressed = true
      if (e.button === -1) box.sawMotionButton = true
    }
    if (this.gesture?.cameraDrag) {
      this.consume(e)
      if (p.id === this.gesture.cameraDrag.pointer)
        this.updateNestedCameraDrag(this.gesture.cameraDrag, p)
      return
    }
    if (this.awaitingReference) {
      this.consume(e)
      return
    }
    if (this.activeMove?.floating) {
      if (!p.touch && !e.buttons && !this.callbacks.enteringAngle?.()) {
        this.consume(e)
        this.pending = p
        this.invalidate()
      }
      return
    }
    if (p.touch && this.touches.has(p.id)) this.touches.set(p.id, p)
    if (this.gesture) {
      this.consume(e)
      if (
        this.gesture.type === "pinch" ||
        ("pointer" in this.gesture && this.gesture.pointer === p.id)
      ) {
        this.pending = p
        this.invalidate()
      }
    } else if (!p.touch && !e.buttons) {
      this.pending = p
      this.invalidate()
    }
  }
  private update(p: PointerLocation) {
    const g = this.gesture
    if (!g || g.type === "reference") return
    if (isCameraDrag(g)) {
      this.updateCameraDrag(g, p)
      return
    }
    if (g.type === "pinch") {
      if (this.touches.size < 2) return
      const [a, b] = [...this.touches.values()]
      const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y))
      if (dist !== g.distance) this.zoomBy(dist / g.distance)
      g.distance = dist
      return
    }
    if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) < 3.5) return
    g.moved = true
    const dx = p.x - g.start.x
    g.last = p
    if (g.type === "marquee") {
      this.previewMarquee(g)
      return
    }
    if (!g.started) {
      if (g.blocked) return
      if (!this.model.begin()) {
        g.blocked = true
        return
      }
      g.started = true
    }
    if (g.type === "move") {
      previewMove(g, p, {
        model: this.model,
        projection: this.projection,
        geometry: this.geometry,
        settings: this.state,
        half: this.half,
        perspective:
          this.native.camera instanceof this.native.THREE.PerspectiveCamera,
      })
      return
    }
    const position = this.plane(p, g.pivot.z)
    const angle = position
      ? Math.atan2(position.y - g.pivot.y, position.x - g.pivot.x)
      : 0
    const delta = angle - g.angle
    g.total += Math.atan2(Math.sin(delta), Math.cos(delta)) / DEG
    g.angle = angle
    g.degrees = g.near || !position ? dx : g.total
    this.model.applyPlacement({ degrees: g.degrees, pivot: g.pivot })
  }

  private reportMarquee(count: number | null) {
    if (count === this.marqueeCount) return
    this.marqueeCount = count
    this.callbacks.onMarqueeChange?.(count)
  }
  private previewMarquee(g: MarqueeDrag) {
    if (!g.polygons) {
      g.polygons = new Map()
      const side = this.visibleSide()
      for (const part of this.model.parts) {
        const pose = this.model.poses[part.id]
        if (!this.model.isVisible(part.id) || pose.side !== side) continue
        g.polygons.set(part.id, this.picking.marqueeOutline(part, side))
      }
    }
    const rect = {
      x: (g.start.x + g.last.x) / 2,
      y: (g.start.y + g.last.y) / 2,
      halfWidth: Math.abs(g.last.x - g.start.x) / 2,
      halfHeight: Math.abs(g.last.y - g.start.y) / 2,
    }
    g.contain = this.state.directionalBox && g.last.x > g.start.x
    g.candidateIds = []
    for (const [id, corners] of g.polygons) {
      const hit = g.contain
        ? corners.every(
            (p) =>
              Math.abs(p.x - rect.x) <= rect.halfWidth &&
              Math.abs(p.y - rect.y) <= rect.halfHeight,
          )
        : polygonIntersectsMarquee(corners, rect)
      if (hit) g.candidateIds.push(id)
    }
    g.previewIds = g.add
      ? [...new Set([...g.old, ...g.candidateIds])]
      : g.candidateIds
    this.reportMarquee(g.previewIds.length)
  }
  private finishMarquee(g: MarqueeDrag, p: PointerLocation) {
    const original = g.old,
      hit = g.id
    // Release first: a selection update can synchronously refresh controls.
    this.gesture = null
    this.pending = null
    if (this.canvas.hasPointerCapture(g.pointer))
      this.canvas.releasePointerCapture(g.pointer)
    if (g.moved)
      this.model.select(
        g.previewIds,
        g.add
          ? [...this.model.directlySelected, ...g.candidateIds]
          : g.candidateIds,
      )
    else if (hit) {
      if (g.add) this.model.setMemberSelected(hit, !original.includes(hit))
      else this.selectMemberGroup(hit)
      this.rememberTap(hit, p)
    } else if (!g.add && !hit) this.model.select([])
    this.reportMarquee(null)
    this.configureNavigation()
    this.invalidate()
  }
  private up(e: MouseEvent, p = this.point(e)) {
    if (!p.touch && e.target === this.canvas)
      this.cursorPoint = { ...p, buttons: 0 }
    const g = this.gesture
    this.touches.delete(p.id)
    if (g?.cameraDrag) {
      if (p.id !== g.cameraDrag.pointer) return
      this.consume(e)
      this.updateNestedCameraDrag(g.cameraDrag, p)
      const drag = g.cameraDrag
      delete g.cameraDrag
      this.endCameraDrag(drag)
      this.configureNavigation()
      this.invalidate()
      return
    }
    if (g?.type === "reference") {
      this.consume(e)
      return
    }
    if (this.droppedPointer === p.id) {
      this.droppedPointer = null
      this.consume(e)
      return
    }
    if (!g) return
    if (g.type !== "pinch" && p.id !== g.pointer) return
    this.consume(e)
    this.pending = null
    if (g.type === "marquee") {
      this.update(p)
      this.finishMarquee(g, p)
      return
    }
    if (isCameraDrag(g)) {
      this.updateCameraDrag(g, p)
      this.gesture = null
      this.endCameraDrag(g)
      this.configureNavigation()
      this.invalidate()
      return
    }
    if (g.type === "rotate") {
      const displayed = g.degrees
      this.update(p)
      this.gesture = null
      if (g.started && this.model.gesture) {
        const target = rotationTarget(
          g.degrees,
          g.pivot.rot,
          p.freeRotation,
          this.state.rotationSnap,
        )
        this.animateRotation(
          this.model.gesture.ids,
          g.pivot,
          target - displayed,
        )
        this.model.applyPlacement({ degrees: target, pivot: g.pivot })
        this.model.commit()
      }
      if (this.canvas.hasPointerCapture(p.id))
        this.canvas.releasePointerCapture(p.id)
      this.configureNavigation()
      this.invalidate()
      return
    }
    if (g.type === "move" && g.pickup) {
      if (g.floating) return
      this.update(p)
      // A stationary double-click isolates the member and exposes its handles.
      // Holding the second press lets the same member move immediately.
      const r = this.canvas.getBoundingClientRect()
      if (g.moved && (p.x < 0 || p.y < 0 || p.x > r.width || p.y > r.height))
        this.cancelGesture()
      else {
        this.placePickup()
        this.blockDropClick = true
      }
      return
    }
    if (g.type !== "pinch") {
      this.update(p)
      if (g.started) this.model.commit()
      else if (!g.moved) {
        if (g.pickupOnTap) {
          this.pickUpMember(g.directId, p, g.hitZ, true)
          return
        }
        const tapped = g.directId || g.id
        this.rememberTap(tapped, p)
        if (g.id && g.add && g.old.includes(g.id))
          this.model.setMemberSelected(g.id, false)
        else if (tapped && !g.add) this.selectMemberGroup(tapped)
      }
    }
    this.gesture = null
    try {
      this.canvas.releasePointerCapture(p.id)
    } catch {}
    this.configureNavigation()
    this.invalidate()
    if (g.type === "move" && g.started && g.flipped)
      this.callbacks.onMovedToOtherSide?.()
  }
  private cancelPointer(e: PointerEvent) {
    const g = this.gesture
    if (e.type === "pointercancel") this.touches.delete(e.pointerId)
    if (g?.cameraDrag?.pointer === e.pointerId) {
      const drag = g.cameraDrag
      delete g.cameraDrag
      this.endCameraDrag(drag)
      this.configureNavigation()
      this.invalidate()
      return
    }
    if (
      g &&
      (g.type === "pinch" || ("pointer" in g && e.pointerId === g.pointer))
    )
      this.cancelGesture()
  }
  cancelGesture() {
    if (this.boxArmed) this.setBoxArmed(false)
    const pickup = this.isPickedUp
    const g = this.gesture
    const step = Boolean(this.activeMove?.batch) || this.awaitingReference
    this.gesture = null
    this.pending = null
    this.lastTap = null
    this.droppedPointer = null
    this.trackpadScale = null
    if ((g?.type === "move" || g?.type === "rotate") && g.started)
      this.model.cancel()
    this.stopRotationMotion()
    if (isCameraDrag(g)) this.endCameraDrag(g)
    else if (g && "pointer" in g && this.canvas.hasPointerCapture(g.pointer))
      this.canvas.releasePointerCapture(g.pointer)
    if (g?.cameraDrag) this.endCameraDrag(g.cameraDrag)
    for (const id of this.touches.keys())
      if (this.canvas.hasPointerCapture(id))
        this.canvas.releasePointerCapture(id)
    this.touches.clear()
    this.reportMarquee(null)
    this.setHover(null)
    this.configureNavigation()
    this.invalidate()
    if (pickup) this.callbacks.onPickupChange?.(false)
    if (step) this.callbacks.onMoveStepChange?.()
  }
}

import { createSelectionOutline, type SelectionRole } from "./selection-outline"
import type { Box3 } from "three"
import type { BoardSide } from "../types"
import type { NativeViewer } from "./native-viewer"
import {
  BOARD_AXES,
  drawMoveGizmo,
  makeMoveGizmo,
  type BoardAxis,
  type MoveHandle,
} from "./move-gizmo"
import {
  ROTATION_OPACITY,
  PartHighlights,
  type CourtyardContacts,
  type HighlightKind,
  type PlacementContact,
} from "./placement-feedback"
import type { PlacementGeometry } from "./placement-geometry"
import type { PlacementModel } from "./placement-model"
import { footprintCorners } from "./placement-transform"
import type { Point, Point3, Pose, PoseMap } from "./placement-types"
import type { PlacementPart } from "./read-placement-board"
import { rotationGuide, type RotationGuide } from "./rotation-guide"
import type {
  MoveDrag,
  RotateDrag,
  ViewportGesture,
  ViewportSettings,
} from "./viewport-gesture"
import { partExtentZ, type HitFace } from "./viewport-picking"
import type { ViewportProjection } from "./viewport-projection"

const DEG = Math.PI / 180
const COURTYARD_PREVIEW_GAP_MM = 0.5
const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value))
type RingPoint = (angle: number, scale?: number) => Point3

interface OverlayFrame {
  gesture: ViewportGesture | null
  motion: { ids: readonly string[]; progress: number } | null
  poses: PoseMap
  settings: ViewportSettings
  pivot: Point3
  boxArmed: boolean
  hover: string | null
  hoverHandle: MoveHandle | "ring" | null
  cursorPoint: Point | null
}

export class PlacementOverlay {
  private readonly overlay: HTMLCanvasElement
  private readonly ctx: CanvasRenderingContext2D
  private readonly highlights: PartHighlights
  private readonly outline: ReturnType<typeof createSelectionOutline>
  readonly selectedFaces = new Map<string, HitFace>()
  readonly originalFaces = new Map<string, HitFace & { z: number }>()
  moveGizmo: ReturnType<typeof makeMoveGizmo> = null
  rotationRing: Point3[] = []
  rotationRadius = 0
  handlesFor: readonly string[] = []

  constructor(
    private readonly native: NativeViewer,
    private readonly model: PlacementModel,
    private readonly geometry: PlacementGeometry,
    private readonly projection: ViewportProjection,
    private readonly boxes: ReadonlyMap<string, Box3>,
    private readonly edgeWarnings: ReadonlySet<string>,
    private readonly contacts: CourtyardContacts,
    private readonly rotationReadout: HTMLOutputElement,
    private readonly half: number,
  ) {
    const canvas = document.createElement("canvas")
    const context = canvas.getContext("2d")
    const mount = native.canvas.parentElement
    if (!context || !mount)
      throw new Error("Could not create placement guides.")
    canvas.setAttribute("aria-hidden", "true")
    canvas.dataset.placementGuides = ""
    canvas.style.cssText =
      "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2;background:transparent"
    if (getComputedStyle(mount).position === "static")
      mount.style.position = "relative"
    mount.append(canvas)
    this.overlay = canvas
    this.ctx = context
    this.highlights = new PartHighlights(native.roots)
    this.outline = createSelectionOutline(native.roots, native.addOverlay)
  }

  clearHighlights() {
    this.outline.update(new Map())
    this.highlights.update(new Map())
  }

  dispose() {
    this.outline.dispose()
    this.highlights.dispose()
    this.overlay.remove()
  }

  private get width() {
    return this.projection.width
  }
  private get height() {
    return this.projection.height
  }

  private line(
    points: readonly Point[],
    color: string,
    width = 1.5,
    dash: number[] = [],
    close = false,
  ) {
    const ctx = this.ctx
    if (!points.length) return
    ctx.beginPath()
    ctx.moveTo(points[0].x, points[0].y)
    for (const p of points.slice(1)) ctx.lineTo(p.x, p.y)
    if (close) ctx.closePath()
    ctx.strokeStyle = color
    ctx.lineWidth = width
    ctx.setLineDash(dash)
    ctx.stroke()
    ctx.setLineDash([])
  }
  private arrow(a: Point, b: Point, color: string, width = 2) {
    const dx = b.x - a.x,
      dy = b.y - a.y,
      len = Math.hypot(dx, dy)
    if (len < 0.6) return
    const ux = dx / len,
      uy = dy / len,
      sz = Math.min(7, len * 0.5)
    this.line([a, b], color, width)
    const ctx = this.ctx
    ctx.beginPath()
    ctx.moveTo(b.x, b.y)
    ctx.lineTo(b.x - ux * sz - uy * sz * 0.5, b.y - uy * sz + ux * sz * 0.5)
    ctx.lineTo(b.x - ux * sz + uy * sz * 0.5, b.y - uy * sz - ux * sz * 0.5)
    ctx.closePath()
    ctx.fillStyle = color
    ctx.fill()
  }
  private label(text: string, x: number, y: number, color = "#194f42") {
    const c = this.ctx
    c.font = "600 10px system-ui, sans-serif"
    c.textBaseline = "middle"
    const w = c.measureText(text).width + 12
    x = clamp(x, 2, this.width - w - 2)
    y = clamp(y, 2, this.height - 19)
    c.beginPath()
    c.roundRect(x, y, w, 17, 4)
    c.fillStyle = color
    c.fill()
    c.fillStyle = "#fff"
    c.fillText(text, x + 6, y + 8.5)
  }
  private polygon(part: PlacementPart, pose: Pose, z: number) {
    return this.projectPolygon(footprintCorners(part, pose), z)
  }
  private drawFixedObstruction(id: string, side: BoardSide) {
    const ctx = this.ctx,
      z = (side === "top" ? 1 : -1) * (this.half + 0.04)
    for (const shape of this.geometry.courtyards(id)) {
      if (shape.side !== side) continue
      this.line(this.projectPolygon(shape.points, z), "#c9273e", 1.5, [], true)
      ctx.fillStyle = "rgba(238,53,73,.32)"
      ctx.fill()
    }
  }
  private tracePolygon(points: readonly Point[]) {
    const ctx = this.ctx
    for (const [i, { x, y }] of points.entries()) {
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.closePath()
  }
  private projectPolygon(points: readonly Point[], z: number) {
    return points.map((p) => this.projection.project(p.x, p.y, z))
  }
  private drawPlacementClearance(
    side: BoardSide,
    z: number,
    selectedIds: ReadonlySet<string>,
    contacts: readonly PlacementContact[],
    drag: MoveDrag | RotateDrag | null,
  ) {
    const { poses, gesture: edit } = this.model
    const transforming =
      drag?.started &&
      edit?.ids.some((id) => this.model.placementChanged(id, edit.base))
    if (!transforming && !contacts.length) return
    const ctx = this.ctx
    if (contacts.length) {
      ctx.beginPath()
      for (const { regions } of contacts) {
        for (const region of regions)
          if (region.side === side)
            this.tracePolygon(this.projectPolygon(region.points, z))
      }
      ctx.fillStyle = "rgba(221,44,65,.32)"
      ctx.fill()
    }
    if (!transforming || !drag || !edit) return
    const movingIds = edit.ids
    const previous = drag.clearance
    if (
      !previous ||
      previous.poses !== poses ||
      previous.ids !== movingIds ||
      previous.side !== side
    ) {
      const shapes = this.geometry.nearbyCourtyards(
        poses,
        movingIds,
        side,
        COURTYARD_PREVIEW_GAP_MM,
      )
      drag.clearance = { poses, ids: movingIds, side, shapes }
    }
    const outlines = [...(drag.clearance?.shapes ?? [])].filter(
      (shape) => !selectedIds.has(shape.id),
    )
    if (!outlines.length) return
    for (const id of selectedIds) {
      for (const shape of this.geometry.courtyards(id, poses[id])) {
        if (shape.side === side)
          this.line(
            this.projectPolygon(shape.points, z),
            "#ffdf91",
            1.5,
            [],
            true,
          )
      }
    }
    for (const shape of outlines)
      this.line(this.projectPolygon(shape.points, z), "#ffdf91", 1.5, [], true)
  }
  private drawRotationSweep(
    center: Point,
    pointAt: RingPoint,
    drag: RotateDrag,
    guide: RotationGuide,
  ) {
    const ctx = this.ctx
    const delta = guide.end - guide.start
    const sweep = (delta % 360) * DEG,
      start = guide.start * DEG
    const segments = Math.max(1, Math.ceil(Math.abs(sweep) / (5 * DEG)))
    const arc = Array.from({ length: segments + 1 }, (_, i) =>
      pointAt(start + (sweep * i) / segments),
    )
    const fill = (points: readonly Point[]) => {
      ctx.beginPath()
      ctx.moveTo(center.x, center.y)
      for (const p of points) ctx.lineTo(p.x, p.y)
      ctx.closePath()
      ctx.fill()
    }
    ctx.fillStyle = "rgba(255,195,45,.19)"
    if (Math.abs(delta) >= 360) fill(this.rotationRing)
    if (sweep) {
      fill(arc)
      this.line([arc[0], center, arc[arc.length - 1]], "#ffd857", 1.65)
      this.line(arc, "#ffe780", 3)
    } else this.line([center, arc[0]], "#ffd857", 1.65)
    if (!guide.active) return

    const angle = guide.free ? drag.degrees : ((guide.target % 360) + 360) % 360
    const rounded = Math.round(angle * 10) / 10
    const degrees = guide.free ? rounded : rounded % 360
    const label =
      (guide.free && degrees > 0 ? "+" : "") +
      String(degrees).replace("-", "−") +
      "°"
    const readout = this.rotationReadout
    const description = guide.free ? "Rotation change" : "Snap angle"
    if (readout.getAttribute("aria-label") !== description)
      readout.setAttribute("aria-label", description)
    if (readout.value !== label) readout.value = label
    const endpoint = arc[arc.length - 1],
      dx = endpoint.x - center.x,
      dy = endpoint.y - center.y
    const distance = Math.hypot(dx, dy) || 1
    const x = guide.free ? drag.last.x + 39 : endpoint.x + (30 * dx) / distance
    const y = guide.free ? drag.last.y + 25 : endpoint.y + (17 * dy) / distance
    readout.style.left = clamp(x, 39, this.width - 39) + "px"
    readout.style.top = clamp(y, 14, this.height - 14) + "px"
  }
  private drawRotationMarks(
    pointAt: RingPoint,
    guide: RotationGuide | null,
    step: number,
  ) {
    const ctx = this.ctx
    const tick = (degrees: number, inner: number) => {
      const angle = degrees * DEG,
        a = pointAt(angle, inner),
        b = pointAt(angle)
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
    }
    // The ring is in PCB coordinates, so these project along the actual
    // board axes in top, bottom and orbit views.
    ctx.beginPath()
    for (let angle = 0; angle < 360; angle += 90) tick(angle, 0.83)
    ctx.strokeStyle = guide ? "#fff0a5" : "#c8dfff"
    ctx.lineWidth = 2
    ctx.stroke()
    if (!guide || guide.free) return

    if (step % 90 !== 0) {
      const count = Math.ceil(360 / step),
        stride = Math.ceil(count / 72)
      ctx.beginPath()
      for (let i = 0; i < count; i += stride) {
        const angle = i * step + guide.offset
        if (Math.abs(angle - Math.round(angle / 90) * 90) > 1e-6)
          tick(angle, 0.92)
      }
      ctx.strokeStyle = "#fff0a5"
      ctx.lineWidth = 1.5
      ctx.stroke()
    }
    if (guide.active) {
      const target = guide.end * DEG
      this.line([pointAt(target, 0.76), pointAt(target, 1.045)], "#fff5c8", 2.8)
    }
  }
  private drawSelectionCount(count: number, x: number, y: number) {
    const ctx = this.ctx,
      text = count + " selected"
    ctx.save()
    ctx.font = "600 12px system-ui, sans-serif"
    ctx.textAlign = "left"
    ctx.textBaseline = "middle"
    const w = Math.ceil(ctx.measureText(text).width) + 20,
      h = 25
    x = clamp(x, 5, this.width - w - 5)
    y = clamp(y, 5, this.height - h - 5)
    ctx.beginPath()
    ctx.roundRect(x, y, w, h, 6)
    ctx.fillStyle = "#064955"
    ctx.fill()
    ctx.strokeStyle = "#85f3f5"
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.fillStyle = "#fff"
    ctx.fillText(text, x + 10, y + h / 2)
    ctx.restore()
  }
  draw({
    gesture: g,
    motion,
    poses,
    settings,
    pivot: selectionPivot,
    boxArmed,
    hover,
    hoverHandle,
    cursorPoint,
  }: OverlayFrame) {
    this.projection.updateSize()
    if (!this.width || !this.height) return
    const dpr = this.native.getPixelRatio()
    const w = Math.round(this.width * dpr),
      h = Math.round(this.height * dpr)
    if (this.overlay.width !== w || this.overlay.height !== h) {
      this.overlay.width = w
      this.overlay.height = h
    }
    const ctx = this.ctx
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, this.width, this.height)
    const rotation = g?.type === "rotate" ? g : null
    const guide = rotation
      ? rotationGuide(rotation, settings.rotationSnap)
      : null
    const move = g?.type === "move" ? g : null
    this.rotationReadout.hidden = !guide?.active
    const marquee = g?.type === "marquee" && g.moved ? g : null
    const displayed = marquee
      ? (marquee.previewIds ?? [])
      : move?.batch && move.id
        ? [move.id]
        : this.model.selected
    const side = this.projection.visibleSide(),
      changed = this.model.isolatedIds
        ? this.model.changedIds.filter((id) => this.model.isVisible(id))
        : this.model.changedIds
    const visible = displayed.filter(
      (id) => poses[id].side === side && this.model.isVisible(id),
    )
    const styles = new Map<string, HighlightKind>()
    const rotating = new Set(
      motion?.ids ?? (rotation ? this.model.selected : []),
    )
    const contacts = [...this.contacts.contacts.values()].filter(
      ({ refs, blocker }) =>
        (!this.model.isolatedIds ||
          (this.model.isVisible(blocker) &&
            refs.some((id) => this.model.isVisible(id)))) &&
        (!motion || !refs.some((id) => rotating.has(id))),
    )
    const blockers = new Set(contacts.map(({ blocker }) => blocker))
    for (const id of blockers) {
      if (this.native.roots.has(id)) styles.set(id, "obstruction")
      else this.drawFixedObstruction(id, side)
    }
    for (const id of rotating) styles.set(id, "rotation")
    for (const id of this.edgeWarnings) {
      if (this.model.isVisible(id))
        styles.set(id, rotating.has(id) ? "off-board-rotation" : "obstruction")
    }
    const selection = new Map<string, SelectionRole>()
    if (
      this.model.boardEdits.editing &&
      this.model.boardEdits.target === "board"
    ) {
      // Board children only receive outlines. They never enter the transform selection.
      for (const { id } of this.model.parts)
        if (this.model.isVisible(id) && !styles.has(id))
          selection.set(id, "child")
    } else {
      const direct = marquee
        ? new Set([...this.model.directlySelected, ...marquee.candidateIds])
        : this.model.directlySelected
      for (const id of visible)
        if (!styles.has(id))
          selection.set(id, direct.has(id) ? "direct" : "child")
    }
    this.outline.update(selection)
    const recover = motion ? Math.max(0, (motion.progress - 0.6) / 0.4) : 0
    this.highlights.update(
      styles,
      ROTATION_OPACITY + (1 - ROTATION_OPACITY) * recover,
    )
    this.moveGizmo = null
    this.rotationRing = []
    this.handlesFor = this.model.selected
    this.selectedFaces.clear()
    this.originalFaces.clear()
    if (marquee) {
      const x = Math.min(marquee.start.x, marquee.last.x),
        y = Math.min(marquee.start.y, marquee.last.y)
      const width = Math.abs(marquee.last.x - marquee.start.x),
        height = Math.abs(marquee.last.y - marquee.start.y)
      ctx.fillStyle = marquee.contain
        ? "rgba(49,94,192,.075)"
        : "rgba(5,161,177,.075)"
      ctx.fillRect(x, y, width, height)
      ctx.strokeStyle = marquee.contain ? "#396bb1" : "#147b89"
      ctx.lineWidth = 1.8
      ctx.strokeRect(x, y, width, height)
      ctx.strokeStyle = "rgba(216,255,255,.9)"
      ctx.lineWidth = 0.9
      ctx.setLineDash(marquee.contain ? [] : [4, 3])
      ctx.strokeRect(x, y, width, height)
      ctx.setLineDash([])
    }
    const z = (side === "top" ? 1 : -1) * (this.half + 0.04)
    if (!marquee)
      this.drawPlacementClearance(
        side,
        z,
        new Set(visible),
        contacts,
        motion ? null : (move ?? rotation),
      )
    if (settings.showGuides && !marquee) {
      const guideIds = displayed.length ? displayed : this.contacts.movers
      const source: Point[] = []
      const destination: Point[] = []
      for (const id of changed) {
        const part = this.model.partById.get(id),
          old = this.model.original[id],
          now = poses[id]
        if (!part || (old.side !== side && now.side !== side)) continue
        const z = (side === "top" ? 1 : -1) * (this.half + 0.09),
          outline = this.polygon(part, old, z)
        const xs = outline.map((p) => p.x),
          ys = outline.map((p) => p.y)
        this.originalFaces.set(id, {
          outline,
          z,
          left: Math.min(...xs),
          right: Math.max(...xs),
          top: Math.min(...ys),
          bottom: Math.max(...ys),
        })
        if (!guideIds.includes(id)) continue
        source.push(old)
        destination.push(now)
      }
      // One board-plane displacement arrow for the working selection. Projecting
      // the destination on top of a tall connector would invent a displacement.
      if (source.length) {
        const mean = (list: Point[], key: keyof Point) =>
          list.reduce((n, p) => n + p[key], 0) / list.length
        const z = (side === "top" ? 1 : -1) * (this.half + 0.12)
        const oldPt = this.projection.project(
            mean(source, "x"),
            mean(source, "y"),
            z,
          ),
          target = this.projection.project(
            mean(destination, "x"),
            mean(destination, "y"),
            z,
          )
        if (Math.hypot(target.x - oldPt.x, target.y - oldPt.y) > 4) {
          this.arrow(oldPt, target, "rgba(48,39,29,.65)", 3.5)
          this.arrow(oldPt, target, "#ffc476", 1.8)
          ctx.beginPath()
          ctx.arc(oldPt.x, oldPt.y, 2.5, 0, 2 * Math.PI)
          ctx.fillStyle = "#ffc476"
          ctx.fill()
        }
      }
    }
    if (!marquee)
      for (const id of visible) {
        const part = this.model.partById.get(id)
        if (!part) continue
        const pose = poses[id]
        const outline = this.polygon(
          part,
          pose,
          partExtentZ(this.boxes.get(id), pose, this.half),
        )
        const xs = outline.map((p) => p.x),
          ys = outline.map((p) => p.y)
        this.selectedFaces.set(id, {
          outline,
          left: Math.min(...xs),
          right: Math.max(...xs),
          top: Math.min(...ys),
          bottom: Math.max(...ys),
        })
      }
    if (visible.length && !marquee) {
      const pivot = rotation?.pivot ?? selectionPivot,
        c = this.projection.project(pivot.x, pivot.y, pivot.z)
      const showHandles =
        !boxArmed &&
        !this.model.hasLockedSelection &&
        settings.mode === "move" &&
        (!move?.pickup || move.axis)
      if (showHandles) {
        const unit = (axis: BoardAxis) => {
          const v = BOARD_AXES[axis]
          return this.projection.project(pivot.x + v.x, pivot.y + v.y, pivot.z)
        }
        this.moveGizmo = makeMoveGizmo(
          c,
          unit("X"),
          unit("Y"),
          this.width < 580 ? 76 : 88,
        )
        const active =
          g?.type === "move"
            ? (g.axis ?? g.handle ?? null)
            : !g && hoverHandle !== "ring"
              ? hoverHandle
              : null
        drawMoveGizmo(ctx, this.moveGizmo, active)
      }
      if (
        !this.model.hasLockedSelection &&
        (settings.mode === "rotate" ||
          (showHandles && settings.showRotationRing))
      ) {
        const unitX = this.projection.project(pivot.x + 1, pivot.y, pivot.z),
          unitY = this.projection.project(pivot.x, pivot.y + 1, pivot.z)
        const pxPerMm = Math.max(
          0.5,
          Math.hypot(unitX.x - c.x, unitX.y - c.y),
          Math.hypot(unitY.x - c.x, unitY.y - c.y),
        )
        let radius = rotation?.radius ?? 49 / pxPerMm
        if (settings.mode === "rotate" && !rotation) {
          const distances = visible.flatMap((id) => {
            const part = this.model.partById.get(id)
            return part
              ? footprintCorners(part, poses[id]).map(
                  (p) => Math.hypot(p.x - pivot.x, p.y - pivot.y) + 0.5,
                )
              : []
          })
          const viewportLimit =
            (0.44 * Math.min(this.width, this.height)) / pxPerMm
          radius = Math.min(viewportLimit, Math.max(39 / pxPerMm, ...distances))
        }
        this.rotationRadius = radius
        const pointAt = (angle: number, scale = 1) =>
          this.projection.project(
            pivot.x + radius * scale * Math.cos(angle),
            pivot.y + radius * scale * Math.sin(angle),
            pivot.z,
          )
        const ring = this.rotationRing
        for (let i = 0; i <= 72; i++) ring.push(pointAt((i * Math.PI) / 36))
        const hot = rotation || hoverHandle === "ring"
        this.line(ring, "rgba(16,36,77,.7)", 3.8)
        this.line(ring, hot ? "#ffd34c" : "#70a8ff", 2.1)
        if (guide && rotation)
          this.drawRotationSweep(c, pointAt, rotation, guide)
        this.drawRotationMarks(pointAt, guide, settings.rotationSnap)
      }
    }
    if (move?.anchorMatch) {
      const a = move.anchorMatch,
        p = this.projection.project(
          a.x,
          a.y,
          a.side === "bottom" ? -this.half : this.half,
        )
      ctx.beginPath()
      ctx.arc(p.x, p.y, 5, 0, 2 * Math.PI)
      ctx.strokeStyle = "#065f46"
      ctx.lineWidth = 2
      ctx.stroke()
      this.label(
        this.model.label(a.id) +
          (a.kind === "pad" ? " · " + (a.padName || "pad") : " · origin"),
        p.x + 8,
        p.y + 6,
      )
    }
    if (marquee)
      this.drawSelectionCount(
        displayed.length,
        marquee.last.x + 10,
        marquee.last.y + 9,
      )
    if (!g && hover && cursorPoint && !motion) {
      this.label(
        this.model.label(hover),
        cursorPoint.x + 12,
        cursorPoint.y + 14,
        "#29343d",
      )
    }
  }
}

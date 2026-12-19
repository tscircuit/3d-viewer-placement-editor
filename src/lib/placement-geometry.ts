import type { AnyCircuitElement } from "circuit-json"
import { ShapeUtils, Vector2 } from "three"
import type { BoardSide } from "../types"
import { onBoard, pointSegmentDistanceSquared } from "./board-boundary"
import { oppositeSide } from "./placement-transform"
import type { Point, Pose, PoseMap } from "./placement-types"
import type { PlacementPart } from "./read-placement-board"

interface Courtyard {
  points: Point[]
  indices: number[][]
  side: BoardSide
}

interface CourtyardInput {
  type:
    | "pcb_courtyard_rect"
    | "pcb_courtyard_outline"
    | "pcb_courtyard_polygon"
    | "pcb_courtyard_circle"
    | "pcb_courtyard_pill"
  center?: Point
  width?: number
  height?: number
  radius?: number
  ccw_rotation?: number
  outline?: Point[]
  points?: Point[]
}

interface PadInput extends Partial<Point> {
  pcb_smtpad_id?: string
  pcb_plated_hole_id?: string
  pcb_port_id?: string
  shape: string
  points?: Point[]
  rect_pad_width?: number
  rect_pad_height?: number
  outer_width?: number
  outer_height?: number
  width?: number
  height?: number
  outer_diameter?: number
  radius?: number
  rect_ccw_rotation?: number
  ccw_rotation?: number
  corner_radius?: number
  rect_border_radius?: number
  layer?: string
  layers?: string[]
  port_hints?: string[]
}

interface Pad {
  id: string
  center: Point
  layers: readonly string[]
  name?: string
  contains(point: Point): boolean
}

interface FootprintRecord {
  part: Pose & { id: string }
  shapes: Courtyard[]
  pads: Pad[]
  cachedPose?: Pose
  cachedPolygons?: ProjectedCourtyard[]
}

export interface ProjectedCourtyard {
  id: string
  side: BoardSide
  points: Point[]
  pieces: Point[][]
  left: number
  right: number
  top: number
  bottom: number
}

export interface CourtyardContact {
  refs: [string, string]
  area: number
  regions: { side: BoardSide; points: Point[] }[]
}

export type PlacementAnchor = Point & { id: string; side: BoardSide } & (
    | { kind: "origin" }
    | { kind: "pad"; padId: string; padName?: string }
  )

interface AnchorSearch {
  side?: BoardSide
  ids?: readonly string[]
  exclude?: readonly string[]
  maxDistance?: number
  project?: (anchor: PlacementAnchor) => Point
}

const degree = Math.PI / 180
const epsilon = 1e-7
function isPoint(point: Partial<Point> | null | undefined): point is Point {
  return Number.isFinite(point?.x) && Number.isFinite(point?.y)
}

export function footprintFrame(part: Pose, pose: Pose) {
  const a = part.rot * degree,
    b = pose.rot * degree,
    sign = part.side === pose.side ? 1 : -1
  const ca = Math.cos(a),
    sa = Math.sin(a),
    cb = Math.cos(b),
    sb = Math.sin(b)
  const xx = cb * ca + sign * sb * sa,
    xy = cb * sa - sign * sb * ca
  const yx = sb * ca - sign * cb * sa,
    yy = sb * sa + sign * cb * ca
  return {
    apply(p: Point): Point {
      const dx = p.x - part.x,
        dy = p.y - part.y
      return { x: pose.x + xx * dx + xy * dy, y: pose.y + yx * dx + yy * dy }
    },
    unapply(p: Point): Point {
      const dx = p.x - pose.x,
        dy = p.y - pose.y
      return { x: part.x + xx * dx + yx * dy, y: part.y + xy * dx + yy * dy }
    },
  }
}

function bounds(points: readonly Point[]) {
  let left = Infinity,
    right = -Infinity,
    top = -Infinity,
    bottom = Infinity
  for (const p of points) {
    left = Math.min(left, p.x)
    right = Math.max(right, p.x)
    bottom = Math.min(bottom, p.y)
    top = Math.max(top, p.y)
  }
  return { left, right, top, bottom }
}
function sampleCircle(center: Point, radius: number, segments = 32): Point[] {
  return Array.from({ length: segments }, (_, i) => {
    const angle = (i * 2 * Math.PI) / segments
    return {
      x: center.x + Math.cos(angle) * radius,
      y: center.y + Math.sin(angle) * radius,
    }
  })
}

function samplePill(
  center: Point,
  width: number,
  height: number,
  radius: number,
  arcSegments = 8,
): Point[] {
  const halfW = width / 2,
    halfH = height / 2,
    r = Math.min(radius, halfW, halfH)
  if (r <= epsilon) {
    return [
      { x: center.x - halfW, y: center.y - halfH },
      { x: center.x + halfW, y: center.y - halfH },
      { x: center.x + halfW, y: center.y + halfH },
      { x: center.x - halfW, y: center.y + halfH },
    ]
  }
  const corners = [
    { cx: center.x + halfW - r, cy: center.y + halfH - r, start: 0 },
    { cx: center.x - halfW + r, cy: center.y + halfH - r, start: Math.PI / 2 },
    { cx: center.x - halfW + r, cy: center.y - halfH + r, start: Math.PI },
    {
      cx: center.x + halfW - r,
      cy: center.y - halfH + r,
      start: (3 * Math.PI) / 2,
    },
  ]
  const points: Point[] = []
  for (const { cx, cy, start } of corners) {
    for (let i = 0; i <= arcSegments; i++) {
      const angle = start + (i * Math.PI) / (2 * arcSegments)
      points.push({
        x: cx + Math.cos(angle) * r,
        y: cy + Math.sin(angle) * r,
      })
    }
  }
  return points
}

function courtyardShape(
  element: CourtyardInput,
): Omit<Courtyard, "side"> | null {
  let points =
    element.type === "pcb_courtyard_polygon" ? element.points : element.outline
  let convex = false
  if (element.type === "pcb_courtyard_rect") {
    const { center, width, height } = element
    if (
      !isPoint(center) ||
      width == null ||
      !Number.isFinite(width) ||
      width <= 0 ||
      height == null ||
      !Number.isFinite(height) ||
      height <= 0
    )
      return null
    const a = (element.ccw_rotation ?? 0) * degree,
      c = Math.cos(a),
      s = Math.sin(a)
    points = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ].map(([sx, sy]) => {
      const x = (sx * width) / 2,
        y = (sy * height) / 2
      return {
        x: center.x + x * c - y * s,
        y: center.y + x * s + y * c,
      }
    })
    convex = true
  } else if (element.type === "pcb_courtyard_circle") {
    const { center, radius } = element
    if (
      !isPoint(center) ||
      radius == null ||
      !Number.isFinite(radius) ||
      radius <= 0
    )
      return null
    points = sampleCircle(center, radius)
    convex = true
  } else if (element.type === "pcb_courtyard_pill") {
    const { center, width, height, radius } = element
    if (
      !isPoint(center) ||
      width == null ||
      !Number.isFinite(width) ||
      width <= 0 ||
      height == null ||
      !Number.isFinite(height) ||
      height <= 0 ||
      radius == null ||
      !Number.isFinite(radius) ||
      radius < 0
    )
      return null
    points = samplePill(center, width, height, radius)
    convex = true
  }
  if (!points?.length || !points.every(isPoint)) return null
  const clean: Point[] = []
  for (const point of points) {
    const last = clean.at(-1)
    if (!last || Math.hypot(point.x - last.x, point.y - last.y) > epsilon)
      clean.push(point)
  }
  const last = clean.at(-1)
  if (last && Math.hypot(clean[0].x - last.x, clean[0].y - last.y) < epsilon)
    clean.pop()
  if (clean.length < 3) return null
  // Convex primitives can be clipped in one piece. Partition arbitrary outlines
  // and polygons so concave notches never contribute to the shared area.
  const indices = convex
    ? [clean.map((_, i) => i)]
    : ShapeUtils.triangulateShape(
        clean.map((p) => new Vector2(p.x, p.y)),
        [],
      )
  return indices.length ? { points: clean, indices } : null
}

const cross = (a: Point, b: Point, p: Point) =>
  (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)
function signedArea(points: readonly Point[]) {
  let twiceArea = 0
  for (let i = 1; i + 1 < points.length; i++)
    twiceArea += cross(points[0], points[i], points[i + 1])
  return twiceArea / 2
}

function intersectConvex(subject: Point[], clip: Point[]) {
  const winding = Math.sign(signedArea(clip))
  let points = subject
  for (let i = 0; i < clip.length; i++) {
    const a = clip[i],
      b = clip[(i + 1) % clip.length],
      output: Point[] = []
    let previous = points[points.length - 1],
      before = winding * cross(a, b, previous)
    for (const p of points) {
      const after = winding * cross(a, b, p)
      if (before < 0 !== after < 0) {
        const t = before / (before - after)
        output.push({
          x: previous.x + t * (p.x - previous.x),
          y: previous.y + t * (p.y - previous.y),
        })
      }
      if (after >= 0) output.push(p)
      previous = p
      before = after
    }
    if (output.length < 3) return null
    points = output
  }
  const area = signedArea(points)
  // Suppress floating-point residue on coincident edges, without adding a
  // clearance margin to either authored polygon.
  const { left, right, top, bottom } = bounds(points)
  if (
    Math.abs(area) <=
    32 * Number.EPSILON * Math.max(1, (right - left) ** 2, (top - bottom) ** 2)
  )
    return null
  return { points: area < 0 ? points.reverse() : points, area: Math.abs(area) }
}

function verticesNearEdges(
  vertices: Point[],
  outline: Point[],
  maxGapSquared: number,
) {
  return vertices.some((p) =>
    outline.some(
      (a, i) =>
        pointSegmentDistanceSquared(p, a, outline[(i + 1) % outline.length]) <=
        maxGapSquared,
    ),
  )
}

function courtyardsWithinGap(
  a: ProjectedCourtyard,
  b: ProjectedCourtyard,
  maxGapSquared: number,
) {
  const dx = Math.max(0, a.left - b.right, b.left - a.right)
  const dy = Math.max(0, a.bottom - b.top, b.bottom - a.top)
  if (dx * dx + dy * dy > maxGapSquared) return false
  if (
    verticesNearEdges(a.points, b.points, maxGapSquared) ||
    verticesNearEdges(b.points, a.points, maxGapSquared)
  )
    return true
  // A courtyard can sit wholly inside another, or two long edges can cross
  // with all vertices far apart. In both cases the clearance is zero.
  return (
    dx === 0 &&
    dy === 0 &&
    a.pieces.some((first) =>
      b.pieces.some((second) => intersectConvex(first, second)),
    )
  )
}

function padInfo(e: PadInput, ports: ReadonlyMap<string, Point>): Pad | null {
  const poly =
    e.shape === "polygon" &&
    e.points &&
    e.points.length >= 3 &&
    e.points.every(isPoint)
      ? { outline: e.points }
      : null
  let center = isPoint(e)
    ? e
    : e.pcb_port_id
      ? ports.get(e.pcb_port_id)
      : undefined
  if (!isPoint(center) && poly) {
    const b = bounds(poly.outline)
    center = { x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 }
  }
  const id = e.pcb_smtpad_id ?? e.pcb_plated_hole_id
  if (!id || !isPoint(center)) return null
  const position = center
  const w =
    e.rect_pad_width ??
    e.outer_width ??
    e.width ??
    e.outer_diameter ??
    2 * (e.radius ?? NaN)
  const h =
    e.rect_pad_height ??
    e.outer_height ??
    e.height ??
    e.outer_diameter ??
    2 * (e.radius ?? NaN)
  const a = (e.rect_ccw_rotation ?? e.ccw_rotation ?? 0) * degree,
    c = Math.cos(a),
    s = Math.sin(a)
  const round =
    e.shape === "circle" ||
    (!e.rect_pad_width && ["pill", "rotated_pill"].includes(e.shape))
  const maxRadius = Math.min(w, h) / 2
  const requestedRadius = round
    ? (e.radius ?? maxRadius)
    : (e.corner_radius ?? e.rect_border_radius ?? 0)
  const radius = poly ? 0 : Math.max(0, Math.min(maxRadius, requestedRadius))
  return {
    id,
    center: position,
    layers: e.layers ?? (e.layer ? [e.layer] : []),
    name: e.port_hints?.[0],
    contains(q: Point) {
      if (poly) return onBoard(q, poly)
      const dx = q.x - position.x,
        dy = q.y - position.y
      const x = Math.abs(c * dx + s * dy),
        y = Math.abs(-s * dx + c * dy)
      if (
        !Number.isFinite(w) ||
        !Number.isFinite(h) ||
        x > w / 2 + epsilon ||
        y > h / 2 + epsilon
      )
        return false
      if (radius)
        return (
          Math.hypot(
            Math.max(0, x - (w / 2 - radius)),
            Math.max(0, y - (h / 2 - radius)),
          ) <=
          radius + epsilon
        )
      return true
    },
  }
}

export function createPlacementGeometry(
  parts: readonly PlacementPart[],
  circuit: readonly AnyCircuitElement[],
) {
  const records = parts.map(
    (part): FootprintRecord & { part: PlacementPart } => ({
      part,
      shapes: [],
      pads: [],
    }),
  )
  const collisionRecords: FootprintRecord[] = [...records]
  const byRef = new Map<string, FootprintRecord>(
    records.map((record) => [record.part.id, record]),
  )
  const byPcb = new Map<string, FootprintRecord>(
    records.map((record) => [record.part.pcbComponentId, record]),
  )
  const pcbs = new Map(
    circuit
      .filter((e) => e.type === "pcb_component")
      .map((e) => [e.pcb_component_id, e]),
  )
  const ports = new Map(
    circuit.filter((e) => e.type === "pcb_port").map((e) => [e.pcb_port_id, e]),
  )
  for (const e of circuit) {
    if (!("pcb_component_id" in e) || !e.pcb_component_id) continue
    let record = byPcb.get(e.pcb_component_id)
    if (
      e.type === "pcb_courtyard_rect" ||
      e.type === "pcb_courtyard_outline" ||
      e.type === "pcb_courtyard_polygon" ||
      e.type === "pcb_courtyard_circle" ||
      e.type === "pcb_courtyard_pill"
    ) {
      const shape = courtyardShape(e)
      if (!shape) continue
      if (!record) {
        // A do-not-place footprint can reserve space even without a CAD model.
        const pcb = pcbs.get(e.pcb_component_id)
        if (!pcb) continue
        const part: FootprintRecord["part"] = {
          id: pcb.pcb_component_id,
          ...(pcb.footprint_origin ?? pcb.center),
          rot: pcb.rotation ?? 0,
          side: pcb.layer === "bottom" ? "bottom" : "top",
        }
        record = { part, shapes: [], pads: [] }
        byPcb.set(pcb.pcb_component_id, record)
        byRef.set(part.id, record)
        collisionRecords.push(record)
      }
      record.shapes.push({
        ...shape,
        side:
          e.layer === "bottom" || e.layer === "top"
            ? e.layer
            : record.part.side,
      })
    } else if (
      record &&
      (e.type === "pcb_smtpad" || e.type === "pcb_plated_hole")
    ) {
      const pad = padInfo(e, ports)
      if (pad) record.pads.push(pad)
    }
  }
  for (const record of records) {
    const pcb = pcbs.get(record.part.pcbComponentId) ?? record.part.nativePcb
    if (record.shapes.length || !pcb?.obstructs_within_bounds) continue
    // pcb_component width/height describe its bounds in authored board axes.
    // Apply only the subsequent pose delta, as for a pre-positioned courtyard.
    const shape = courtyardShape({
      type: "pcb_courtyard_rect",
      center: pcb.center,
      width: pcb.width,
      height: pcb.height,
    })
    if (shape) record.shapes.push({ ...shape, side: record.part.side })
  }
  const origin = (id: string, pose: Pose): PlacementAnchor => ({
    id,
    x: pose.x,
    y: pose.y,
    kind: "origin",
    side: pose.side,
  })
  const padAnchor = (
    id: string,
    pad: Pad,
    transform: ReturnType<typeof footprintFrame>,
    side: BoardSide,
  ): PlacementAnchor => ({
    id,
    ...transform.apply(pad.center),
    kind: "pad",
    padId: pad.id,
    padName: pad.name,
    side,
  })
  function polygons(
    record: FootprintRecord,
    pose: Pose = record.part,
  ): ProjectedCourtyard[] {
    if (pose === record.cachedPose && record.cachedPolygons)
      return record.cachedPolygons
    const transform = footprintFrame(record.part, pose)
    record.cachedPose = pose
    record.cachedPolygons = record.shapes.map((shape) => {
      const points = shape.points.map(transform.apply)
      const pieces = shape.indices.map((indices) =>
        indices.map((i) => points[i]),
      )
      return {
        ...bounds(points),
        points,
        id: record.part.id,
        side:
          pose.side === record.part.side
            ? shape.side
            : oppositeSide(shape.side),
        pieces,
      }
    })
    return record.cachedPolygons
  }
  function courtyardIntersections(
    poses: PoseMap,
    changed?: ReadonlySet<string>,
  ) {
    const shapes = collisionRecords
      .flatMap((record) => polygons(record, poses[record.part.id]))
      .sort((a, b) => a.left - b.left)
    const found = new Map<string, CourtyardContact>()
    for (let i = 0; i < shapes.length; i++)
      for (let j = i + 1; j < shapes.length; j++) {
        const a = shapes[i],
          b = shapes[j]
        if (b.left >= a.right - epsilon) break
        if (
          a.id === b.id ||
          a.side !== b.side ||
          Math.min(a.top, b.top) - Math.max(a.bottom, b.bottom) <= epsilon
        )
          continue
        if (changed && !changed.has(a.id) && !changed.has(b.id)) continue
        const pair: [string, string] =
            a.id < b.id ? [a.id, b.id] : [b.id, a.id],
          key = JSON.stringify(pair)
        for (const first of a.pieces)
          for (const second of b.pieces) {
            const intersection = intersectConvex(first, second)
            if (!intersection) continue
            let contact = found.get(key)
            if (!contact) {
              contact = { refs: pair, area: 0, regions: [] }
              found.set(key, contact)
            }
            contact.area += intersection.area
            contact.regions.push({ side: a.side, points: intersection.points })
          }
      }
    return found
  }
  return {
    courtyards(id: string, pose?: Pose) {
      const record = byRef.get(id)
      return record ? polygons(record, pose) : []
    },
    nearbyCourtyards(
      poses: PoseMap,
      movingIds: readonly string[],
      side: BoardSide,
      maxGapMm: number,
    ) {
      const movingRefs = new Set(movingIds),
        moving: ProjectedCourtyard[] = [],
        stationary: ProjectedCourtyard[] = [],
        nearby = new Set<ProjectedCourtyard>()
      const maxGapSquared = (maxGapMm + epsilon) ** 2
      for (const record of collisionRecords) {
        const group = movingRefs.has(record.part.id) ? moving : stationary
        for (const shape of polygons(record, poses[record.part.id]))
          if (shape.side === side) group.push(shape)
      }
      for (const part of moving)
        for (const neighbor of stationary) {
          if (!courtyardsWithinGap(part, neighbor, maxGapSquared)) continue
          nearby.add(part)
          nearby.add(neighbor)
        }
      return nearby
    },
    courtyardIntersections,
    referenceForPart(id: string, pose: Pose, worldXY: Point | null) {
      const record = byRef.get(id)
      if (!record || !pose) return null
      if (!isPoint(worldXY)) return origin(id, pose)
      const t = footprintFrame(record.part, pose),
        q = t.unapply(worldXY)
      let best: Pad | null = null,
        distance = Infinity
      for (const pad of record.pads) {
        if (!pad.layers.includes(record.part.side) || !pad.contains(q)) continue
        const d = Math.hypot(q.x - pad.center.x, q.y - pad.center.y)
        if (d < distance) {
          distance = d
          best = pad
        }
      }
      return best ? padAnchor(id, best, t, pose.side) : origin(id, pose)
    },
    nearestAnchor(
      poses: PoseMap,
      point: Point | null,
      {
        side,
        ids,
        exclude,
        maxDistance = Infinity,
        project = (a) => a,
      }: AnchorSearch = {},
    ): PlacementAnchor | null {
      if (!isPoint(point) || maxDistance < 0) return null
      const included = ids ? new Set(ids) : null,
        skipped = exclude ? new Set(exclude) : null
      const target = point
      let best: PlacementAnchor | null = null,
        distance = maxDistance
      function consider(anchor: PlacementAnchor) {
        const screen = project(anchor)
        if (!isPoint(screen)) return
        const d = Math.hypot(screen.x - target.x, screen.y - target.y)
        if (
          d < distance ||
          (Math.abs(d - distance) < epsilon &&
            (!best || (anchor.kind === "pad" && best.kind === "origin")))
        ) {
          best = anchor
          distance = d
        }
      }
      for (const { part, pads } of records) {
        if ((included && !included.has(part.id)) || skipped?.has(part.id))
          continue
        const pose = poses[part.id],
          t = footprintFrame(part, pose)
        if (!side || pose.side === side) consider(origin(part.id, pose))
        const sourceSide =
          side && pose.side !== part.side ? oppositeSide(side) : side
        for (const pad of pads)
          if (!sourceSide || pad.layers.includes(sourceSide))
            consider(padAnchor(part.id, pad, t, side ?? pose.side))
      }
      return best
    },
  }
}

export type PlacementGeometry = ReturnType<typeof createPlacementGeometry>

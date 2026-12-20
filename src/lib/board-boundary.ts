import type { Point } from "./placement-types"

export interface BoardBoundary {
  outline?: readonly Point[]
  center?: Point
  width?: number
  height?: number
}

interface Edge {
  a: Point
  b: Point
  dx: number
  dy: number
  length: number
  minX: number
  maxX: number
  minY: number
  maxY: number
}

interface BoundaryProfile {
  edges: Edge[]
  convex: boolean
}

// PCB units are millimetres. Treat a point within 0.1 micrometre of the
// perimeter as touching; several registry outlines contain a repeated endpoint.
const EPS = 0.0001
const preparedOutlines = new WeakMap<BoardBoundary, BoundaryProfile>()
const cross = (ax: number, ay: number, bx: number, by: number) =>
  ax * by - ay * bx

function prepare(board: BoardBoundary) {
  let profile = preparedOutlines.get(board)
  if (profile) return profile
  let source = board.outline
  if (!source?.length) {
    const { width, height } = board
    if (
      width == null ||
      height == null ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    )
      return null
    const { x = 0, y = 0 } = board.center || {}
    const w = width / 2,
      h = height / 2
    source = [
      { x: x - w, y: y - h },
      { x: x + w, y: y - h },
      { x: x + w, y: y + h },
      { x: x - w, y: y + h },
    ]
  }
  const points: Point[] = []
  for (const p of source) {
    const last = points.at(-1)
    if (!last || Math.hypot(last.x - p.x, last.y - p.y) > EPS) points.push(p)
  }
  const last = points[points.length - 1]
  if (
    points.length > 2 &&
    Math.hypot(points[0].x - last.x, points[0].y - last.y) <= EPS
  )
    points.pop()
  if (points.length < 3) return null
  const edges = points.map((a, i) => {
    const b = points[(i + 1) % points.length],
      dx = b.x - a.x,
      dy = b.y - a.y
    return {
      a,
      b,
      dx,
      dy,
      length: Math.hypot(dx, dy),
      minX: Math.min(a.x, b.x) - EPS,
      maxX: Math.max(a.x, b.x) + EPS,
      minY: Math.min(a.y, b.y) - EPS,
      maxY: Math.max(a.y, b.y) + EPS,
    }
  })
  let clockwise = false,
    counterclockwise = false
  edges.forEach((e, i) => {
    const next = edges[(i + 1) % edges.length],
      turn = cross(e.dx, e.dy, next.dx, next.dy)
    if (turn > 1e-12) counterclockwise = true
    if (turn < -1e-12) clockwise = true
  })
  profile = { edges, convex: !(clockwise && counterclockwise) }
  preparedOutlines.set(board, profile)
  return profile
}

function rayCrossesEdge(p: Point, a: Point, b: Point) {
  return (
    a.y > p.y !== b.y > p.y &&
    p.x < a.x + ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y)
  )
}

function contains(p: Point, profile: BoundaryProfile) {
  let inside = false
  for (const e of profile.edges) {
    if (p.y < e.minY || p.y > e.maxY) continue
    if (
      p.x >= e.minX &&
      p.x <= e.maxX &&
      Math.abs(cross(e.dx, e.dy, p.x - e.a.x, p.y - e.a.y)) <= EPS * e.length
    )
      return true
    if (rayCrossesEdge(p, e.a, e.b)) inside = !inside
  }
  return inside
}

export function onBoard(point: Point, board: BoardBoundary) {
  const profile = prepare(board)
  return !profile || contains(point, profile)
}

function strictlyOnOneSide(a: number, b: number, tolerance: number) {
  return (a > tolerance && b > tolerance) || (a < -tolerance && b < -tolerance)
}

export function isFootprintOffBoard(
  points: readonly Point[],
  board: BoardBoundary,
) {
  const profile = prepare(board)
  if (!points.length || !profile || contains(points[0], profile)) return false

  // Disjoint perimeters can also mean one polygon entirely contains the other.
  const boardPoint = profile.edges[0].a
  let enclosesBoard = false
  for (let i = 0; i < points.length; i++) {
    const a = points[i],
      b = points[(i + 1) % points.length]
    if (rayCrossesEdge(boardPoint, a, b)) enclosesBoard = !enclosesBoard
    const dx = b.x - a.x,
      dy = b.y - a.y,
      tolerance = EPS * Math.hypot(dx, dy)
    const minX = Math.min(a.x, b.x),
      maxX = Math.max(a.x, b.x)
    const minY = Math.min(a.y, b.y),
      maxY = Math.max(a.y, b.y)
    for (const edge of profile.edges) {
      if (
        maxX < edge.minX ||
        minX > edge.maxX ||
        maxY < edge.minY ||
        minY > edge.maxY
      )
        continue
      if (
        strictlyOnOneSide(
          cross(dx, dy, edge.a.x - a.x, edge.a.y - a.y),
          cross(dx, dy, edge.b.x - a.x, edge.b.y - a.y),
          tolerance,
        )
      )
        continue
      if (
        !strictlyOnOneSide(
          cross(edge.dx, edge.dy, a.x - edge.a.x, a.y - edge.a.y),
          cross(edge.dx, edge.dy, b.x - edge.a.x, b.y - edge.a.y),
          EPS * edge.length,
        )
      )
        return false
    }
  }
  return !enclosesBoard
}

export function footprintCrossesEdge(
  corners: readonly Point[],
  board: BoardBoundary,
) {
  const profile = prepare(board)
  if (!profile) return false
  if (corners.some((point) => !contains(point, profile))) return true
  if (profile.convex) return false
  // A rectangle can bridge a concave notch with all four corners on board.
  // Split each footprint edge at perimeter crossings and check each open span.
  for (let i = 0; i < corners.length; i++) {
    const a = corners[i],
      b = corners[(i + 1) % corners.length],
      dx = b.x - a.x,
      dy = b.y - a.y
    const length = Math.hypot(dx, dy)
    if (length <= EPS) continue
    const fractions = [0, 1],
      tEps = EPS / length
    const add = (t: number) => {
      if (t > tEps && t < 1 - tEps) fractions.push(t)
    }
    for (const e of profile.edges) {
      if (
        Math.max(a.x, b.x) < e.minX ||
        Math.min(a.x, b.x) > e.maxX ||
        Math.max(a.y, b.y) < e.minY ||
        Math.min(a.y, b.y) > e.maxY
      )
        continue
      const qx = e.a.x - a.x,
        qy = e.a.y - a.y,
        det = cross(dx, dy, e.dx, e.dy)
      if (Math.abs(det) > 1e-12 * length * e.length) {
        const u = cross(qx, qy, dx, dy) / det
        if (u >= -EPS / e.length && u <= 1 + EPS / e.length)
          add(cross(qx, qy, e.dx, e.dy) / det)
      } else if (Math.abs(cross(dx, dy, qx, qy)) <= EPS * length) {
        add((qx * dx + qy * dy) / (length * length))
        add(((e.b.x - a.x) * dx + (e.b.y - a.y) * dy) / (length * length))
      }
    }
    fractions.sort((x, y) => x - y)
    for (let j = 1; j < fractions.length; j++) {
      if (fractions[j] - fractions[j - 1] <= tEps) continue
      const t = (fractions[j] + fractions[j - 1]) / 2
      if (!contains({ x: a.x + t * dx, y: a.y + t * dy }, profile)) return true
    }
  }
  return false
}

export function pointSegmentDistanceSquared(p: Point, a: Point, b: Point) {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    lengthSquared = dx * dx + dy * dy
  const t = lengthSquared
    ? Math.max(
        0,
        Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared),
      )
    : 0
  const x = p.x - a.x - t * dx,
    y = p.y - a.y - t * dy
  return x * x + y * y
}

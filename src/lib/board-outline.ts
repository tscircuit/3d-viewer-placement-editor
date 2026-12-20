import type {
  BoardBounds,
  PlacementBoardDefinition,
  Point,
} from "./placement-types"

const EPS = 0.000001
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const samePoint = (a: Point, b: Point) =>
  Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS
export const sameOutline = (a: readonly Point[], b: readonly Point[]) =>
  a === b || (a.length === b.length && a.every((p, i) => samePoint(p, b[i])))

export function bounds(points: readonly Point[]): BoardBounds {
  if (points.length === 0) {
    return {
      width: 0,
      height: 0,
      center: { x: 0, y: 0 },
    }
  }
  let left = Infinity,
    right = -Infinity,
    bottom = Infinity,
    top = -Infinity
  for (const { x, y } of points) {
    left = Math.min(left, x)
    right = Math.max(right, x)
    bottom = Math.min(bottom, y)
    top = Math.max(top, y)
  }
  return {
    width: right - left,
    height: top - bottom,
    center: { x: (left + right) / 2, y: (bottom + top) / 2 },
  }
}

// A manufactured fillet is sampled into short chords in circuit JSON. Treat
// the fillet as one handle and carry its samples together when it is pulled.
export function controlOutline(board: PlacementBoardDefinition) {
  const c = board.center ?? { x: 0, y: 0 },
    w = board.width / 2,
    h = board.height / 2
  const source =
    board.outline && board.outline.length >= 3
      ? board.outline
      : [
          { x: c.x - w, y: c.y - h },
          { x: c.x + w, y: c.y - h },
          { x: c.x + w, y: c.y + h },
          { x: c.x - w, y: c.y + h },
        ]
  const unique: Point[] = []
  for (const p of source) {
    const last = unique.at(-1)
    if (!last || distance(p, last) > 0.0001) unique.push(p)
  }
  if (
    unique.length > 1 &&
    distance(unique[0], unique[unique.length - 1]) < 0.0001
  )
    unique.pop()
  const span = Math.max(board.width, board.height),
    points: Point[] = []
  for (let i = 0; i < unique.length; i++) {
    const a = unique[i],
      b = unique[(i + 1) % unique.length]
    points.push(a)
    // A midpoint on a long straight side can be pulled into a notch. Merely
    // inserting the collinear midpoint leaves the authored perimeter intact.
    if (distance(a, b) > span * 0.35)
      points.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
  }
  const n = points.length,
    short =
      unique.length > 24 ? Math.min(board.width, board.height) * 0.0075 : 0
  const breaks = points.map(
    (p, i) => distance(p, points[(i + n - 1) % n]) > short,
  )
  const start = breaks.indexOf(true),
    groups: number[][] = []
  if (start < 0) return { points, groups: points.map((_, i) => [i]) }
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n
    if (breaks[i]) groups.push([])
    groups[groups.length - 1].push(i)
  }
  return { points, groups }
}

export function transformOutline(
  points: Point[],
  from: BoardBounds,
  to: BoardBounds,
): Point[] {
  if (
    samePoint(from.center, to.center) &&
    Math.abs(from.width - to.width) < EPS &&
    Math.abs(from.height - to.height) < EPS
  )
    return points
  const sx = from.width > EPS ? to.width / from.width : 1,
    sy = from.height > EPS ? to.height / from.height : 1
  return points.map((p) => ({
    x: to.center.x + (p.x - from.center.x) * sx,
    y: to.center.y + (p.y - from.center.y) * sy,
  }))
}

export interface ScaleHandle extends Point {
  name: string
}

export const scaleHandles: readonly ScaleHandle[] = [
  { name: "top-left", x: -1, y: 1 },
  { name: "top", x: 0, y: 1 },
  { name: "top-right", x: 1, y: 1 },
  { name: "right", x: 1, y: 0 },
  { name: "bottom-right", x: 1, y: -1 },
  { name: "bottom", x: 0, y: -1 },
  { name: "bottom-left", x: -1, y: -1 },
  { name: "left", x: -1, y: 0 },
]

export function dragBounds(
  from: BoardBounds,
  handle: ScaleHandle,
  dx: number,
  dy: number,
  proportional: boolean,
): BoardBounds {
  const { x, y } = handle,
    min = 0.01
  let width = x ? Math.max(min, from.width + x * dx) : from.width
  let height = y ? Math.max(min, from.height + y * dy) : from.height
  if (proportional && from.width > 0 && from.height > 0) {
    const sx = width / from.width,
      sy = height / from.height
    const ratio = !y || (x && Math.abs(sx - 1) >= Math.abs(sy - 1)) ? sx : sy
    const scale = Math.max(ratio, min / from.width, min / from.height)
    width = from.width * scale
    height = from.height * scale
  }
  return {
    width,
    height,
    center: {
      x: from.center.x + (x * (width - from.width)) / 2,
      y: from.center.y + (y * (height - from.height)) / 2,
    },
  }
}

const cross = (a: Point, b: Point, c: Point) =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
const between = (p: Point, a: Point, b: Point) =>
  p.x >= Math.min(a.x, b.x) - EPS &&
  p.x <= Math.max(a.x, b.x) + EPS &&
  p.y >= Math.min(a.y, b.y) - EPS &&
  p.y <= Math.max(a.y, b.y) + EPS
function intersects(a: Point, b: Point, c: Point, d: Point) {
  const s1 = cross(a, b, c),
    s2 = cross(a, b, d),
    s3 = cross(c, d, a),
    s4 = cross(c, d, b)
  if (s1 * s2 < 0 && s3 * s4 < 0) return true
  return (
    (Math.abs(s1) <= EPS && between(c, a, b)) ||
    (Math.abs(s2) <= EPS && between(d, a, b)) ||
    (Math.abs(s3) <= EPS && between(a, c, d)) ||
    (Math.abs(s4) <= EPS && between(b, c, d))
  )
}
const signedArea = (pts: readonly Point[]) =>
  pts.reduce(
    (s, p, i) =>
      s + p.x * pts[(i + 1) % pts.length].y - p.y * pts[(i + 1) % pts.length].x,
    0,
  )

export function moveWaypoint(
  points: Point[],
  group: readonly number[],
  dx: number,
  dy: number,
) {
  if (!dx && !dy) return points
  const next = points.slice(),
    edges = new Set<number>(),
    n = points.length
  for (const i of group) {
    next[i] = { x: points[i].x + dx, y: points[i].y + dy }
    edges.add(i)
    edges.add((i + n - 1) % n)
  }
  // Only edges incident on the moved points can create a new crossing.
  for (const i of edges) {
    const j = (i + 1) % n
    if (distance(next[i], next[j]) < EPS) return null
    for (let k = 0; k < n; k++) {
      const l = (k + 1) % n
      if (k === i || k === j || l === i) continue
      if (intersects(next[i], next[j], next[k], next[l])) return null
    }
  }
  return signedArea(points) * signedArea(next) > 0 ? next : null
}

import { DIRECT_SELECTION_COLOR } from "./placement-colors"
import { scaleHandles, type ScaleHandle } from "./board-outline"
import { pointSegmentDistanceSquared } from "./board-boundary"
import type { BoardBounds, Point } from "./placement-types"
import { createSvgElement } from "./viewer-markup"

type Handle<K extends string, E extends SVGElement> = Point & {
  kind: K
  el: E
  cursor: string
}
type ScaleGrip = Handle<"scale", SVGRectElement> & { handle: ScaleHandle }
type VertexGrip = Handle<"vertex", SVGCircleElement> & {
  group: readonly number[]
}

export type OutlineHandle = ScaleGrip | VertexGrip

function appendSvg<K extends keyof SVGElementTagNameMap>(
  parent: Element,
  tag: K,
  attributes: Record<string, string | number>,
) {
  const element = createSvgElement(tag, attributes)
  parent.append(element)
  return element
}
const coords = (points: readonly Point[]) =>
  points.map((p) => p.x.toFixed(2) + "," + p.y.toFixed(2)).join(" ")
export class OutlineOverlay {
  readonly svg: SVGSVGElement
  readonly handles: ScaleGrip[]
  private readonly frame: SVGPolygonElement
  private readonly halo: SVGPolygonElement
  private readonly contour: SVGPolygonElement
  private readonly vertices: VertexGrip[]

  constructor(host: HTMLElement, groups: readonly (readonly number[])[]) {
    this.svg = appendSvg(host, "svg", {
      class: "board-outline-overlay",
      "aria-hidden": "true",
    })
    this.svg.style.setProperty("--selection-color", DIRECT_SELECTION_COLOR)
    this.frame = appendSvg(this.svg, "polygon", { class: "board-scale-frame" })
    this.halo = appendSvg(this.svg, "polygon", { class: "board-contour-halo" })
    this.contour = appendSvg(this.svg, "polygon", {
      class: "board-contour",
      stroke: DIRECT_SELECTION_COLOR,
    })
    this.vertices = groups.map((group, i) => ({
      kind: "vertex",
      x: 0,
      y: 0,
      group,
      el: appendSvg(this.svg, "circle", { "data-outline-point": i, r: 3.7 }),
      cursor: "move",
    }))
    this.handles = scaleHandles.map((handle) => ({
      kind: "scale",
      x: 0,
      y: 0,
      cursor: "move",
      handle,
      el: appendSvg(this.svg, "rect", {
        "data-scale-handle": handle.name,
        x: -4.5,
        y: -4.5,
        width: 9,
        height: 9,
        rx: 1.4,
      }),
    }))
    this.show(false)
  }
  show(visible: boolean) {
    this.svg.style.display = visible ? "block" : "none"
  }
  draw(
    points: readonly Point[],
    state: BoardBounds,
    project: (point: Point) => Point,
    active: OutlineHandle | null,
  ) {
    this.show(true)
    const projected = points.map(project),
      line = coords(projected)
    this.contour.setAttribute("points", line)
    this.halo.setAttribute("points", line)
    const c = state.center,
      mid = project(c)
    const x = project({ x: c.x + state.width / 2, y: c.y }),
      y = project({ x: c.x, y: c.y + state.height / 2 })
    const xx = x.x - mid.x,
      xy = x.y - mid.y,
      yx = y.x - mid.x,
      yy = y.y - mid.y
    const wx = Math.hypot(xx, xy) || 1,
      wy = Math.hypot(yx, yy) || 1
    const sine = Math.abs(xx * yy - xy * yx) / (wx * wy)
    // Offset the grips in screen pixels, so a corner point and the enclosing
    // square stay separately grabbable at every zoom and either board face.
    const pad = Math.min(25, 11 / Math.max(0.01, sine))
    for (const item of this.handles) {
      const h = item.handle
      const anchor = project({
        x: c.x + (h.x * state.width) / 2,
        y: c.y + (h.y * state.height) / 2,
      })
      item.x = anchor.x + pad * ((h.x * xx) / wx + (h.y * yx) / wy)
      item.y = anchor.y + pad * ((h.x * xy) / wx + (h.y * yy) / wy)
      const angle = Math.round(
        Math.atan2(item.y - mid.y, item.x - mid.x) / (Math.PI / 4),
      )
      item.cursor = ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][
        ((angle % 4) + 4) % 4
      ]
    }
    this.frame.setAttribute("points", coords(this.handles))
    for (const item of this.vertices) {
      const index = item.group[Math.floor(item.group.length / 2)]
      Object.assign(item, projected[index])
    }
    for (const item of [...this.vertices, ...this.handles]) {
      item.el.setAttribute(
        "transform",
        "translate(" + item.x + " " + item.y + ")",
      )
      item.el.classList.toggle("active", item === active)
    }
  }
  hit(p: Point & { touch: boolean }): OutlineHandle | null {
    if (this.svg.style.display === "none") return null
    let near: OutlineHandle | null = null,
      best = p.touch ? 17 : 9
    for (const item of [...this.handles, ...this.vertices]) {
      const d = Math.hypot(p.x - item.x, p.y - item.y)
      if (d < best) {
        best = d
        near = item
      }
    }
    return near
  }
  onEdge(p: Point & { touch: boolean }, points: readonly Point[]) {
    return points.some(
      (a, i) =>
        pointSegmentDistanceSquared(p, a, points[(i + 1) % points.length]) <=
        (p.touch ? 9 : 5) ** 2,
    )
  }
}

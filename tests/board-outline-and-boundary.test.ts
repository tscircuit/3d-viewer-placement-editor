import { describe, expect, test } from "bun:test"
import { onBoard } from "../src/lib/board-boundary"
import {
  bounds,
  controlOutline,
  dragBounds,
  scaleHandles,
  transformOutline,
} from "../src/lib/board-outline"

describe("board-outline edge cases", () => {
  test("bounds returns finite zeroed bounds for an empty point list", () => {
    expect(bounds([])).toEqual({
      width: 0,
      height: 0,
      center: { x: 0, y: 0 },
    })
  })

  test("controlOutline deduplicates against the last kept point and preserves densely sampled arcs", () => {
    const denseEdge = Array.from({ length: 100 }, (_, i) => ({
      x: i * 0.00008,
      y: 0,
    }))
    const outline = [
      ...denseEdge,
      { x: 10, y: 0 },
      { x: 10, y: 10 },
      { x: 0, y: 10 },
    ]
    const result = controlOutline({
      type: "pcb_board",
      pcb_board_id: "board_1",
      num_layers: 2,
      material: "fr4",
      width: 10,
      height: 10,
      thickness: 1.6,
      center: { x: 5, y: 5 },
      outline,
    })
    // Accumulated 99 * 0.00008 = 0.00792 mm along the dense segment should retain
    // intermediate vertices beyond the initial (0, 0) instead of collapsing all of them.
    const intermediateCount = result.points.filter(
      (p) => p.y === 0 && p.x > 0 && p.x < 1,
    ).length
    expect(intermediateCount).toBeGreaterThan(0)
  })

  test("controlOutline does not pop the sole vertex when all outline points are coincident", () => {
    const result = controlOutline({
      type: "pcb_board",
      pcb_board_id: "board_2",
      num_layers: 2,
      material: "fr4",
      width: 10,
      height: 10,
      thickness: 1.6,
      center: { x: 0, y: 0 },
      outline: [
        { x: 2, y: 3 },
        { x: 2, y: 3 },
        { x: 2, y: 3 },
      ],
    })
    expect(result.points).toEqual([{ x: 2, y: 3 }])
  })

  test("transformOutline translates without NaN when from bounds have zero width or height", () => {
    const transformed = transformOutline(
      [
        { x: 1, y: 0 },
        { x: 1, y: 4 },
      ],
      { width: 0, height: 4, center: { x: 1, y: 2 } },
      { width: 10, height: 8, center: { x: 5, y: 6 } },
    )
    expect(transformed).toEqual([
      { x: 5, y: 2 },
      { x: 5, y: 10 },
    ])
  })

  test("dragBounds proportional resize avoids NaN when source width or height is zero", () => {
    const handle = scaleHandles.find((h) => h.name === "top-right")!
    const resized = dragBounds(
      { width: 0, height: 10, center: { x: 0, y: 0 } },
      handle,
      4,
      2,
      true,
    )
    expect(Number.isFinite(resized.width)).toBe(true)
    expect(Number.isFinite(resized.height)).toBe(true)
    expect(Number.isFinite(resized.center.x)).toBe(true)
    expect(Number.isFinite(resized.center.y)).toBe(true)
  })
})

describe("board-boundary edge cases", () => {
  test("treats boards with negative width or height as unbounded rather than inverted rectangles", () => {
    expect(onBoard({ x: 50, y: 50 }, { width: -10, height: 10 })).toBe(true)
  })
})

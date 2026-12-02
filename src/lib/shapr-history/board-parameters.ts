import type { BoardEdits } from "../board-edits"
import type { BoardSnapshot } from "../placement-types"
import { placementOf, type FeatureRow } from "./model"
import { holeFields } from "./replay"
import { field } from "./markup"
import {
  bounds,
  moveWaypoint,
  sameOutline,
  transformOutline,
} from "../board-outline"

export function boardParameters(row: FeatureRow, edits: BoardEdits) {
  const board = placementOf(row).board ?? edits.original,
    before = row.before.board ?? edits.original,
    after = row.after.board ?? edits.original,
    targets = row.boardTargets
  const mounts = Object.keys(board.holes).filter(
    (id) =>
      Boolean(targets?.holes?.[id]?.length) ||
      holeFields.some((key) => after.holes[id][key] !== before.holes[id][key]),
  )
  const reshaped =
    Boolean(targets?.waypoints?.length) ||
    !sameOutline(after.outline, transformOutline(before.outline, before, after))
  const vertices = reshaped
    ? edits.waypoints
        .map((group, index) => ({
          group,
          index,
          point: board.outline[group[0]],
        }))
        .filter(
          ({ group, index }) =>
            targets?.waypoints?.includes(index) ||
            group.some(
              (i) =>
                before.outline[i].x !== after.outline[i].x ||
                before.outline[i].y !== after.outline[i].y,
            ),
        )
    : []
  const hasOutline =
    Boolean(targets?.outline) || !sameOutline(before.outline, after.outline)
  const inputs = []
  if (!mounts.length || hasOutline) {
    inputs.push(
      field("width", "Board width (mm)", board.width, "number"),
      field("height", "Board height (mm)", board.height, "number"),
      field("centerX", "Center X (mm)", board.center.x, "number"),
      field("centerY", "Center Y (mm)", board.center.y, "number"),
    )
  }
  for (const { index, point } of vertices)
    for (const key of ["x", "y"] as const)
      inputs.push(
        field(
          "point-" + index + key,
          "Outline point " + (index + 1) + " " + key.toUpperCase() + " (mm)",
          point[key],
          "number",
        ),
      )
  for (const id of mounts)
    for (const key of ["x", "y", "drill", "outer"] as const)
      inputs.push(
        field(
          id + "-" + key,
          id + " " + key + " (mm)",
          board.holes[id][key],
          "number",
        ),
      )
  function read(data: FormData): BoardSnapshot | null {
    const holes = { ...board.holes }
    for (const id of mounts) {
      const hole = { ...holes[id] }
      for (const key of ["x", "y", "drill", "outer"] as const)
        hole[key] = Number(data.get(id + "-" + key))
      holes[id] = hole
    }
    let outline = board.outline
    for (const { index, group, point } of vertices) {
      const dx = Number(data.get("point-" + index + "x")) - point.x,
        dy = Number(data.get("point-" + index + "y")) - point.y
      const moved = moveWaypoint(outline, group, dx, dy)
      if (!moved)
        throw Error("The outline crosses itself at point " + (index + 1) + ".")
      outline = moved
    }
    const shape = bounds(outline)
    for (const key of ["width", "height"] as const)
      if (data.has(key) && Number(data.get(key)) !== board[key])
        shape[key] = Number(data.get(key))
    for (const key of ["x", "y"] as const) {
      const name = key === "x" ? "centerX" : "centerY"
      if (data.has(name) && Number(data.get(name)) !== board.center[key])
        shape.center[key] = Number(data.get(name))
    }
    const value = edits.normalize({ ...shape, outline, holes })
    if (
      sameOutline(value.outline, board.outline) &&
      mounts.every((id) =>
        (["x", "y", "drill", "outer"] as const).every(
          (k) => value.holes[id][k] === board.holes[id][k],
        ),
      )
    )
      return null
    return value
  }
  return { fields: inputs.join(""), read }
}

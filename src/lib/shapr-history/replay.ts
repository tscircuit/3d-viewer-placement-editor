import { sameOutline } from "../board-outline"
import type { BoardEdits } from "../board-edits"
import type { HistoryStep } from "../history-description"
import type { PlacementModel, PlacementSnapshot } from "../placement-model"
import type { BoardSnapshot, MountingHole, Pose } from "../placement-types"
import {
  angleDelta,
  normalizePose,
  oppositeSide,
  rigidMove,
  samePose,
} from "../placement-transform"

export const holeFields = ["x", "y", "drill", "outer"] as const
export type HoleField = (typeof holeFields)[number]

export interface BoardTargets {
  outline?: boolean
  waypoints?: number[]
  holes?: Record<string, HoleField[]>
}

export interface Feature extends Omit<HistoryStep, "index"> {
  id: number
  before: PlacementSnapshot
  after: PlacementSnapshot
  absoluteFields?: readonly (keyof Pose)[]
  targets?: Record<string, (keyof Pose)[]>
  boardTargets?: BoardTargets
  path: number[]
  suppressed: boolean
  poseOperation: boolean
}

function replayBoard(
  edits: BoardEdits,
  before: BoardSnapshot,
  after: BoardSnapshot,
  current: BoardSnapshot,
  targets?: BoardTargets,
) {
  if (before === current) return after
  const shape =
    Boolean(targets?.outline) || !sameOutline(before.outline, after.outline)
      ? after
      : current
  const holes: Record<string, MountingHole> = { ...current.holes }
  for (const [id, hole] of Object.entries(after.holes)) {
    const next = { ...holes[id] }
    const explicit = new Set<HoleField>(targets?.holes?.[id] ?? [])
    for (const field of holeFields) {
      if (explicit.has(field) || before.holes[id][field] !== hole[field])
        next[field] = hole[field]
    }
    holes[id] = next
  }
  return edits.normalize({ ...shape, holes })
}

const groupKey = (group: string[]) => JSON.stringify([...group].sort())
function replayGroups(
  before: string[][],
  after: string[][],
  current: string[][],
) {
  const previous = new Set(before.map(groupKey)),
    next = new Set(after.map(groupKey))
  const added = after.filter((group) => !previous.has(groupKey(group)))
  const reassigned = new Set(added.flat())
  const kept = current.filter(
    (group) => !previous.has(groupKey(group)) || next.has(groupKey(group)),
  )
  return [
    ...kept
      .map((group) => group.filter((id) => !reassigned.has(id)))
      .filter((group) => group.length > 1),
    ...added,
  ]
}

export function replayFeature(
  model: PlacementModel,
  step: Feature,
  current: PlacementSnapshot,
): PlacementSnapshot {
  const { before, after, refs } = step
  let result = current
  if (step.poseOperation) {
    const poses = { ...current.poses },
      oldCenter = model.center(before.poses, refs),
      newCenter = model.center(poses, refs)
    const locked = current.locks ?? model.authoredLocks
    for (const id of refs) {
      if (
        locked.includes(id) &&
        !(before.locks ?? model.authoredLocks).includes(id)
      )
        throw Error(model.label(id) + " is locked at this step.")
      const start = current.poses[id],
        old = before.poses[id],
        end = after.poses[id]
      const turn = angleDelta(old.rot, end.rot)
      // Recompute a group rotation about its revised center when an upstream
      // move changes a member's distance from the original pivot.
      const originalTurn = rigidMove(old, oldCenter, 0, 0, turn)
      const next = rigidMove(
        start,
        newCenter,
        end.x - originalTurn.x,
        end.y - originalTurn.y,
        turn,
      )
      if (old.side !== end.side) next.side = oppositeSide(start.side)
      const explicit = new Set(
        step.absoluteFields ??
          (["x", "y", "rot", "side"] as const).filter(
            (key) => old[key] !== end[key],
          ),
      )
      for (const key of step.targets?.[id] ?? []) explicit.add(key)
      for (const key of explicit) {
        if (key === "side") next.side = end.side
        else next[key] = end[key]
      }
      const normalized = normalizePose(next)
      if (!samePose(start, normalized)) poses[id] = normalized
    }
    result = { ...result, poses }
  }
  if (before.locks !== after.locks) {
    const old = before.locks ?? model.authoredLocks,
      end = after.locks ?? model.authoredLocks
    const locks = new Set(current.locks ?? model.authoredLocks)
    for (const id of old) if (!end.includes(id)) locks.delete(id)
    for (const id of end) if (!old.includes(id)) locks.add(id)
    result = { ...result, locks: [...locks] }
  }
  if (before.groups !== after.groups)
    result = {
      ...result,
      groups: replayGroups(
        before.groups ?? [],
        after.groups ?? [],
        current.groups ?? [],
      ),
    }
  if (before.lastMovedGroup !== after.lastMovedGroup)
    result = { ...result, lastMovedGroup: after.lastMovedGroup }
  if (before.board !== after.board || step.boardTargets) {
    const base = model.boardEdits.original
    const board = replayBoard(
      model.boardEdits,
      before.board ?? base,
      after.board ?? base,
      current.board ?? base,
      step.boardTargets,
    )
    result = { ...result, board: board === base ? undefined : board }
  }
  return result
}

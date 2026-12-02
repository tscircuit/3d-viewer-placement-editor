import { describeStep } from "../history-description"
import {
  angleDelta,
  rigidMove,
  isPlacementNumber,
  normalizePose,
} from "../placement-transform"
import { sameOutline, transformOutline } from "../board-outline"
import type { PlacementModel, PlacementSnapshot } from "../placement-model"
import type { BoardSnapshot, MountingHole, Pose } from "../placement-types"
import {
  holeFields,
  replayFeature,
  type BoardTargets,
  type Feature,
  type HoleField,
} from "./replay"

export type GroupPose = Omit<Pose, "side"> & { side: Pose["side"] | "mixed" }
export interface HistoryDocument {
  base: PlacementSnapshot
  steps: Feature[]
  groups: Record<number, string>
  breakpoint: number | null
  merged: boolean
  action: string | null
}
export interface FeatureRow extends Feature {
  error: string
  pending: boolean
  input: PlacementSnapshot
  output: PlacementSnapshot
}
interface Evaluation {
  snapshot: PlacementSnapshot
  rows: FeatureRow[]
}
const poseKeys = ["x", "y", "rot", "side"] as const
const poseKinds = new Set(["Move", "Rotate", "Flip", "Transform"])
const groupOf = (snapshot: PlacementSnapshot, id: string) =>
  (snapshot.groups ?? []).find((group) => group.includes(id)) ?? []
const sameMembers = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id) => b.includes(id))
export const placementOf = (row: FeatureRow) =>
  row.pending || row.suppressed || row.error ? row.after : row.output
const commonPath = (steps: Feature[]) => {
  const path = [...(steps[0]?.path ?? [])]
  while (
    path.length &&
    steps.some((step) => path.some((id, i) => step.path[i] !== id))
  )
    path.pop()
  return path
}

// Keep a folder together when all its children move. Taking just some of its
// children out must not leave the same folder at two locations in the tree.
function reparent(
  steps: Feature[],
  moved: Feature[],
  parent: number[],
  depth: number,
) {
  const picked = new Set(moved.map((step) => step.id))
  const leftBehind = new Set(
    steps.filter((step) => !picked.has(step.id)).flatMap((step) => step.path),
  )
  return moved.map((step) => ({
    ...step,
    path: [
      ...parent,
      ...step.path
        .slice(depth)
        .filter((id) => !leftBehind.has(id) && !parent.includes(id)),
    ],
  }))
}

function makeFeature(
  model: PlacementModel,
  id: number,
  before: PlacementSnapshot,
  after: PlacementSnapshot,
  absoluteFields?: readonly (keyof Pose)[],
): Feature {
  const info = describeStep(model, before, after, 1)
  const refs = info.refs.slice(),
    poseOperation = poseKinds.has(info.kind)
  if (info.kind === "Lock" || info.kind === "Group") {
    for (const { id } of model.parts) {
      const a = before.locks ?? model.authoredLocks,
        b = after.locks ?? model.authoredLocks
      if (
        a.includes(id) !== b.includes(id) ||
        !sameMembers(groupOf(before, id), groupOf(after, id)) ||
        (before.lastMovedGroup ?? []).includes(id) !==
          (after.lastMovedGroup ?? []).includes(id)
      )
        refs.push(id)
    }
  }
  return {
    id,
    kind: info.kind,
    icon: info.icon,
    title: info.title,
    summary: info.summary,
    refs,
    poseOperation,
    before,
    after,
    absoluteFields,
    path: [],
    suppressed: false,
  }
}

// The feature tree is distinct from the user's Undo stack. Each committed PCB
// snapshot identifies its tree, so ordinary Undo/Redo restores both together.
export class ShaprHistory {
  private readonly documents = new WeakMap<PlacementSnapshot, HistoryDocument>()
  private readonly evaluations = new WeakMap<HistoryDocument, Evaluation>()
  private nextId = 1
  constructor(readonly model: PlacementModel) {
    const states = model.historyStates()
    this.documents.set(states[0], {
      base: states[0],
      steps: [],
      groups: {},
      breakpoint: null,
      merged: false,
      action: null,
    })
    const record = (
      before: PlacementSnapshot,
      after: PlacementSnapshot,
      absolute?: readonly (keyof Pose)[],
    ) => {
      const doc = this.documents.get(before)!
      const step = makeFeature(model, this.nextId++, before, after, absolute)
      const steps = doc.steps.slice()
      const at =
        doc.breakpoint === null
          ? steps.length
          : steps.findIndex((item) => item.id === doc.breakpoint) + 1
      if (doc.breakpoint !== null) step.path = [...(steps[at - 1]?.path ?? [])]
      steps.splice(at, 0, step)
      const next = {
        ...doc,
        steps,
        breakpoint: doc.breakpoint === null ? null : step.id,
        action: null,
      }
      const previous = this.evaluate(doc).rows
      const rows = [
        ...previous.slice(0, at),
        { ...step, pending: false, error: "", input: before, output: after },
      ]
      for (const later of previous.slice(at))
        rows.push({
          ...later,
          pending: true,
          error: "",
          input: after,
          output: after,
        })
      this.evaluations.set(next, { snapshot: after, rows })
      this.documents.set(after, next)
    }
    for (let i = 1; i < states.length; i++) record(states[i - 1], states[i])
    model.onPlacementCommit = record
  }
  get document() {
    return this.documents.get(this.model.committedSnapshot)!
  }
  clear() {
    const base: PlacementSnapshot = { poses: this.model.original }
    this.documents.set(base, {
      base,
      steps: [],
      groups: {},
      breakpoint: null,
      merged: false,
      action: null,
    })
    this.model.replaceHistory([base], 0, "history-edit")
  }
  evaluate(doc: HistoryDocument = this.document): Evaluation {
    const previous = this.evaluations.get(doc)
    if (previous) return previous
    let snapshot = doc.base,
      afterBreak = doc.breakpoint === 0
    const rows = []
    for (const step of doc.steps) {
      let error = "",
        target = snapshot
      if (!afterBreak && !step.suppressed) {
        try {
          target = replayFeature(this.model, step, snapshot)
        } catch (e) {
          error = e instanceof Error ? e.message : String(e)
        }
      }
      rows.push({
        ...step,
        pending: afterBreak,
        error,
        input: snapshot,
        output: target,
      })
      snapshot = target
      if (step.id === doc.breakpoint) afterBreak = true
    }
    const result = { snapshot, rows }
    this.evaluations.set(doc, result)
    return result
  }
  private save(doc: Omit<HistoryDocument, "action">, action: string) {
    const used = new Set(doc.steps.flatMap((step) => step.path))
    const groups = Object.fromEntries(
      Object.entries(doc.groups).filter(([id]) => used.has(Number(id))),
    )
    const updated = { ...doc, groups, action }
    const result = this.evaluate(updated)
    const snapshot = { ...result.snapshot }
    this.documents.set(snapshot, updated)
    this.model.applyHistoryState(snapshot)
    return true
  }
  private update(
    ids: readonly number[],
    change: (step: Feature) => Feature,
    action: string,
  ) {
    if (!this.document.steps.some((step) => ids.includes(step.id))) return false
    return this.save(
      {
        ...this.document,
        steps: this.document.steps.map((step) =>
          ids.includes(step.id) ? change(step) : step,
        ),
      },
      action,
    )
  }
  rename(id: number, name: string) {
    name = name.trim()
    if (!name || this.document.steps.find((s) => s.id === id)?.title === name)
      return false
    return this.update([id], (step) => ({ ...step, title: name }), "rename")
  }
  suppress(ids: readonly number[], enabled: boolean) {
    return this.update(
      ids,
      (step) => ({ ...step, suppressed: enabled }),
      enabled ? "suppression" : "unsuppression",
    )
  }
  breakpoint(id: number | null) {
    if (
      id !== null &&
      !(id === 0 && this.document.steps.length) &&
      !this.document.steps.some((step) => step.id === id)
    )
      return false
    if (id === this.document.breakpoint) return false
    return this.save(
      { ...this.document, breakpoint: id },
      id === null ? "breakpoint removal" : "breakpoint",
    )
  }
  duplicate(ids: readonly number[]) {
    const steps = this.document.steps.flatMap((step) =>
      ids.includes(step.id) ? [step, { ...step, id: this.nextId++ }] : [step],
    )
    if (steps.length === this.document.steps.length) return false
    return this.save({ ...this.document, steps }, "duplication")
  }
  remove(ids: readonly number[]) {
    const doc = this.document,
      steps = doc.steps.filter((step) => !ids.includes(step.id))
    if (steps.length === doc.steps.length) return false
    const oldIndex = doc.steps.findIndex((step) => step.id === doc.breakpoint)
    let breakpoint = doc.breakpoint
    if (!steps.length) breakpoint = null
    else if (breakpoint !== null && ids.includes(breakpoint))
      breakpoint =
        doc.steps
          .slice(0, oldIndex)
          .filter((step) => !ids.includes(step.id))
          .at(-1)?.id ?? 0
    return this.save({ ...doc, steps, breakpoint }, "deletion")
  }
  groupPose(row: FeatureRow): GroupPose {
    const state = placementOf(row),
      poses = state.poses,
      input = (state === row.after ? row.before : row.input).poses
    const first = row.refs[0],
      side = poses[first].side
    const { x, y } = this.model.center(poses, row.refs)
    return {
      x,
      y,
      rot: angleDelta(input[first].rot, poses[first].rot),
      side: row.refs.every((ref) => poses[ref].side === side) ? side : "mixed",
    }
  }
  editPose(id: number, ref: string, pose: GroupPose) {
    const row = this.evaluate().rows.find((step) => step.id === id)
    const wholeGroup = ref === "" && (row?.refs.length ?? 0) > 1
    if (
      !row?.poseOperation ||
      (!wholeGroup && !row.refs.includes(ref)) ||
      !(
        pose.side === "top" ||
        pose.side === "bottom" ||
        (wholeGroup && pose.side === "mixed")
      ) ||
      ![pose.x, pose.y, pose.rot].every(isPlacementNumber)
    )
      return false
    const current = placementOf(row).poses,
      after = { ...row.after.poses },
      targets = { ...row.targets }
    const group = wholeGroup ? this.groupPose(row) : null
    let edited = false
    for (const member of wholeGroup ? row.refs : [ref]) {
      const old = current[member]
      const transformed: Pose = group
        ? rigidMove(
            old,
            group,
            pose.x - group.x,
            pose.y - group.y,
            angleDelta(group.rot, pose.rot),
          )
        : { ...pose, side: old.side }
      const next = normalizePose({
        ...transformed,
        side: pose.side === "mixed" ? old.side : pose.side,
      })
      const changed = poseKeys.filter((key) => old[key] !== next[key])
      if (!changed.length) continue
      after[member] = { ...after[member] }
      for (const key of changed) {
        if (key === "side") after[member].side = next.side
        else after[member][key] = next[key]
      }
      targets[member] = [...new Set([...(targets[member] ?? []), ...changed])]
      edited = true
    }
    return (
      edited &&
      this.update(
        [id],
        (feature) => ({
          ...feature,
          after: { ...feature.after, poses: after },
          targets,
        }),
        "parameter edit",
      )
    )
  }
  editBoard(id: number, board: BoardSnapshot) {
    const row = this.evaluate().rows.find((step) => step.id === id)
    if (row?.kind !== "Board") return false
    const edits = this.model.boardEdits,
      base = edits.original
    const next = edits.normalize(board)
    const current = placementOf(row).board ?? base
    const previousAfter = row.after.board ?? base
    const outlineChanged = !sameOutline(current.outline, next.outline)
    const holes: Record<string, MountingHole> = { ...previousAfter.holes }
    const holeTargets: Record<string, HoleField[]> = {
      ...row.boardTargets?.holes,
    }
    let edited = outlineChanged
    for (const [ref, hole] of Object.entries(next.holes)) {
      const old = current.holes[ref]
      const changed = holeFields.filter((key) => old[key] !== hole[key])
      if (!changed.length) continue
      const updated = { ...holes[ref] }
      for (const key of changed) updated[key] = hole[key]
      if (updated.outer < updated.drill) {
        updated.drill = hole.drill
        updated.outer = hole.outer
        for (const key of ["drill", "outer"] as const)
          if (!changed.includes(key)) changed.push(key)
      }
      holes[ref] = updated
      holeTargets[ref] = [...new Set([...(holeTargets[ref] ?? []), ...changed])]
      edited = true
    }
    if (!edited) return false
    const shape = outlineChanged ? next : previousAfter
    const normalized = edits.normalize({ ...shape, holes })
    const boardTargets: BoardTargets = { ...row.boardTargets }
    if (outlineChanged) {
      boardTargets.outline = true
      if (
        !sameOutline(
          next.outline,
          transformOutline(current.outline, current, next),
        )
      ) {
        const indices = edits.waypoints
          .map((group, index) =>
            group.some(
              (i) =>
                current.outline[i].x !== next.outline[i].x ||
                current.outline[i].y !== next.outline[i].y,
            )
              ? index
              : -1,
          )
          .filter((index) => index >= 0)
        if (indices.length)
          boardTargets.waypoints = [
            ...new Set([...(boardTargets.waypoints ?? []), ...indices]),
          ]
      }
    }
    if (Object.keys(holeTargets).length) boardTargets.holes = holeTargets
    return this.update(
      [id],
      (step) => ({
        ...step,
        after: {
          ...step.after,
          board: normalized === base ? undefined : normalized,
        },
        boardTargets,
      }),
      "parameter edit",
    )
  }
  move(
    ids: readonly number[],
    beforeId: number | null,
    intoPath?: number[],
    movingGroup: number | null = null,
  ) {
    const doc = this.document,
      picked = doc.steps.filter((step) => ids.includes(step.id))
    if (!picked.length || (beforeId !== null && ids.includes(beforeId)))
      return false
    const remaining = doc.steps.filter((step) => !ids.includes(step.id)),
      pos =
        beforeId == null
          ? remaining.length
          : remaining.findIndex((step) => step.id === beforeId)
    if (pos < 0) return false
    let sourcePath = commonPath(picked)
    if (movingGroup !== null && sourcePath.includes(movingGroup))
      sourcePath = sourcePath.slice(0, sourcePath.indexOf(movingGroup))
    const path = intoPath ?? sourcePath
    if (movingGroup !== null && path.includes(movingGroup)) return false
    const moved = reparent(doc.steps, picked, path, sourcePath.length)
    remaining.splice(pos, 0, ...moved)
    if (
      remaining.every(
        (s, i) =>
          s.id === doc.steps[i].id &&
          s.path.length === doc.steps[i].path.length &&
          s.path.every((group, d) => group === doc.steps[i].path[d]),
      )
    )
      return false
    return this.save({ ...doc, steps: remaining }, "reorder")
  }
  group(ids: readonly number[], name: string) {
    const doc = this.document,
      picked = doc.steps.filter((step) => ids.includes(step.id))
    if (!picked.length || !name.trim()) return false
    let path = commonPath(picked)
    // Grouping complete existing folders nests them inside the new folder.
    while (
      path.length &&
      doc.steps
        .filter((s) => s.path.includes(path[path.length - 1]))
        .every((s) => ids.includes(s.id))
    )
      path = path.slice(0, -1)
    const id = this.nextId++
    let index = doc.steps.indexOf(picked[0])
    // When the first selected step is inside a partially selected folder,
    // place the new sibling group before the folder, rather than splitting it.
    const enclosing = picked[0].path[path.length]
    if (enclosing !== undefined)
      index = doc.steps.findIndex((step) => step.path.includes(enclosing))
    const members = reparent(doc.steps, picked, [...path, id], path.length)
    const steps = doc.steps.filter((step) => !ids.includes(step.id))
    steps.splice(index, 0, ...members)
    return this.save(
      { ...doc, steps, groups: { ...doc.groups, [id]: name.trim() } },
      "grouping",
    )
  }
  renameGroup(id: number, name: string) {
    if (
      !this.document.groups[id] ||
      !name.trim() ||
      this.document.groups[id] === name.trim()
    )
      return false
    return this.save(
      {
        ...this.document,
        groups: { ...this.document.groups, [id]: name.trim() },
      },
      "group rename",
    )
  }
  ungroup(id: number) {
    if (!this.document.groups[id]) return false
    const steps = this.document.steps.map((step) => ({
      ...step,
      path: step.path.filter((group) => group !== id),
    }))
    return this.save({ ...this.document, steps }, "ungrouping")
  }
  merge() {
    if (!this.document.steps.length) return false
    return this.save(
      {
        base: this.model.committedSnapshot,
        steps: [],
        groups: {},
        breakpoint: null,
        merged: true,
      },
      "merge",
    )
  }
}

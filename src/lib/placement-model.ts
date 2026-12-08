import type { BoardEdits } from "./board-edits"
import { PlacementGroups } from "./placement-groups"
import {
  angleDelta,
  isPlacementNumber,
  normalizePose,
  oppositeSide,
  rigidMove,
  samePose,
} from "./placement-transform"
import type {
  BoardSnapshot,
  ComponentCenter,
  PivotMode,
  PlacementBoardContext,
  Point,
  Pose,
  PoseMap,
} from "./placement-types"
import type { PlacementPart } from "./read-placement-board"

const HISTORY_LIMIT = 80

export interface PlacementSnapshot {
  readonly poses: PoseMap
  readonly board?: BoardSnapshot
  readonly groups?: string[][]
  readonly locks?: string[]
  readonly lastMovedGroup?: string[]
}

interface PlacementGesture {
  before: PlacementSnapshot
  base: PoseMap
  ids: string[]
  center: ComponentCenter
  absoluteFields?: readonly (keyof Pose)[]
}

export type PlacementChangeReason =
  | "load"
  | "ready"
  | "mechanical"
  | "selection"
  | "preview"
  | "commit"
  | "cancel"
  | "undo"
  | "redo"
  | "history-jump"
  | "history-edit"

export interface PlacementTransform {
  dx?: number
  dy?: number
  degrees?: number
  flipSide?: boolean
  pivot?: Point
  absoluteFields?: readonly (keyof Pose)[]
}

export type PlacementAxes = Partial<ComponentCenter> & { flipSide?: boolean }
export type GroupAction = "group" | "ungroup" | "split"

export class PlacementModel {
  readonly partById: ReadonlyMap<string, PlacementPart>
  readonly original: PoseMap
  readonly groups: PlacementGroups
  locked: Set<string>
  gesture: PlacementGesture | null = null
  onChange: (reason: PlacementChangeReason) => void = () => {}
  onBlocked?: () => void
  onPlacementCommit?: (
    before: PlacementSnapshot,
    after: PlacementSnapshot,
    absoluteFields?: readonly (keyof Pose)[],
  ) => void
  isolatedIds: ReadonlySet<string> | null = null

  readonly authoredLocks: string[]
  private current: PlacementSnapshot
  private selection: string[] = []
  private direct = new Set<string>()
  private past: PlacementSnapshot[] = []
  private future: PlacementSnapshot[] = []

  constructor(
    readonly parts: readonly PlacementPart[],
    public board: PlacementBoardContext,
    readonly boardEdits: BoardEdits,
  ) {
    this.partById = new Map(parts.map((part) => [part.id, part]))
    this.original = Object.fromEntries(
      parts.map((part) => [part.id, normalizePose(part)]),
    )
    this.current = { poses: this.original }
    this.groups = new PlacementGroups(parts.map((part) => part.id))
    this.authoredLocks = parts
      .filter(
        (part) => "locked" in part.nativePcb && part.nativePcb.locked === true,
      )
      .map((part) => part.id)
    this.locked = new Set(this.authoredLocks)
  }

  get poses() {
    return this.current.poses
  }

  get committedSnapshot() {
    return this.gesture?.before ?? this.current
  }

  isVisible(id: string) {
    return !this.isolatedIds || this.isolatedIds.has(id)
  }

  get selected(): readonly string[] {
    return this.selection
  }

  get directlySelected(): ReadonlySet<string> {
    if (this.direct.size === this.selection.length) return this.direct
    // Group membership can disappear on undo and return on redo without a new pick.
    const recent = new Set(this.lastMovedGroup)
    return new Set(
      this.selection.filter(
        (id) =>
          this.direct.has(id) || (!this.groups.contains(id) && !recent.has(id)),
      ),
    )
  }

  label(id: string) {
    return this.partById.get(id)?.reference ?? id
  }

  get canUndo() {
    return this.past.length > 0
  }

  get canRedo() {
    return this.future.length > 0
  }

  get historyCursor() {
    return this.past.length
  }

  get boardProposal() {
    return this.current.board ?? this.boardEdits.original
  }

  previewBoard(snapshot: BoardSnapshot) {
    if (!this.gesture) return
    const board = this.boardEdits.normalize(snapshot)
    this.current = {
      ...this.current,
      board: board === this.boardEdits.original ? undefined : board,
    }
    this.onChange("preview")
  }

  get hasLockedSelection() {
    return this.selected.some((id) => this.locked.has(id))
  }

  placementChanged(id: string, baseline = this.original) {
    return !samePose(this.poses[id], baseline[id])
  }

  get changedIds() {
    return this.parts
      .filter((part) => this.placementChanged(part.id))
      .map((part) => part.id)
  }

  get lastMovedGroup() {
    return this.current.lastMovedGroup ?? []
  }

  expandSelection(ids: readonly string[]) {
    const recent = this.lastMovedGroup
    return [
      ...new Set(
        ids.flatMap((id) =>
          recent.includes(id) ? recent : this.groups.expand([id]),
        ),
      ),
    ].filter((id) => this.isVisible(id))
  }

  select(ids: readonly string[], directIds: Iterable<string> = ids) {
    const next = [...new Set(ids)].filter(
      (id) => this.partById.has(id) && this.isVisible(id),
    )
    const requested = new Set(directIds)
    const direct = new Set(next.filter((id) => requested.has(id)))
    const sameSelection =
      next.length === this.selection.length &&
      next.every((id, i) => this.selection[i] === id)
    if (
      sameSelection &&
      direct.size === this.direct.size &&
      [...direct].every((id) => this.direct.has(id))
    )
      return
    if (!sameSelection) this.commit()
    this.selection = next
    this.direct = direct
    this.onChange("selection")
  }

  setMemberSelected(id: string, included: boolean) {
    if (included) this.select([...this.selected, id], [...this.direct, id])
    else
      this.select(
        this.selected.filter((member) => member !== id),
        this.direct,
      )
  }

  setLocked(ids: readonly string[], locked: boolean) {
    const known = ids.filter((id) => this.partById.has(id))
    if (!known.some((id) => this.locked.has(id) !== locked)) return
    this.cancel()
    this.begin([])
    for (const id of known) {
      if (locked) this.locked.add(id)
      else this.locked.delete(id)
    }
    this.current = { ...this.current, locks: [...this.locked] }
    this.commit()
  }

  editGroup(action: GroupAction, ids = this.selected) {
    this.cancel()
    const affected = action === "split" ? ids : this.groups.expand(ids)
    const savedChanged = this.groups[action](ids)
    let recent = this.lastMovedGroup
    if (
      (savedChanged || action === "split" || action === "ungroup") &&
      affected.some((id) => recent.includes(id))
    ) {
      recent =
        action === "split" ? recent.filter((id) => !ids.includes(id)) : []
      if (recent.length < 2) recent = []
    } else if (!savedChanged) return false
    this.begin([])
    this.current = {
      ...this.current,
      groups: this.groups.groups,
      lastMovedGroup: recent,
    }
    return this.commit()
  }

  private restoreControls() {
    this.groups.restore(this.current.groups)
    this.locked = new Set(this.current.locks ?? this.authoredLocks)
  }

  canTransform(ids = this.selected) {
    if (!ids.some((id) => this.locked.has(id))) return true
    this.onBlocked?.()
    return false
  }

  center(poses = this.poses, ids = this.selected): ComponentCenter {
    if (!ids.length) return { x: 0, y: 0, rot: 0 }
    return {
      x: ids.reduce((sum, id) => sum + poses[id].x, 0) / ids.length,
      y: ids.reduce((sum, id) => sum + poses[id].y, 0) / ids.length,
      rot: poses[ids[0]].rot,
    }
  }

  handleCenter(
    pivotMode: PivotMode,
    poses = this.poses,
    ids = this.selected,
  ): ComponentCenter {
    const last = ids.at(-1)
    const active = last === undefined ? undefined : poses[last]
    if (pivotMode === "pivot" && active) return active
    return { ...this.center(poses, ids), rot: active?.rot ?? 0 }
  }

  begin(ids = this.selected): PlacementGesture | null {
    if (this.gesture) return this.gesture
    if (!this.canTransform(ids)) return null
    this.gesture = {
      before: this.current,
      base: this.poses,
      ids: ids.slice(),
      center: this.center(this.poses, ids),
    }
    return this.gesture
  }

  // A batch can advance to another component while preserving its undo snapshot.
  beginStep(ids: readonly string[]) {
    if (!this.canTransform(ids)) return false
    const gesture = this.begin(ids)
    if (!gesture) return false
    gesture.base = this.poses
    gesture.ids = ids.slice()
    gesture.center = this.center(this.poses, ids)
    return true
  }

  // Pointer updates are relative to the start of the gesture's current step.
  transform(
    mapPose: (pose: Pose, center: ComponentCenter, id: string) => Pose,
    absoluteFields?: readonly (keyof Pose)[],
  ) {
    const standalone = !this.gesture
    const gesture = this.begin()
    if (!gesture) return
    gesture.absoluteFields = absoluteFields
    const { base, ids, center } = gesture
    const next = { ...this.poses }
    let modified = false
    for (const id of ids) {
      const pose = mapPose(base[id], center, id)
      if (![pose.x, pose.y, pose.rot].every(isPlacementNumber)) continue

      const clean = normalizePose(pose)
      if (!samePose(clean, next[id])) {
        next[id] = clean
        modified = true
      }
    }
    if (modified) {
      this.current = { ...this.current, poses: next }
      if (!standalone) this.onChange("preview")
    }
    if (standalone) this.commit()
  }

  translate(
    dx: number,
    dy: number,
    absoluteFields: readonly (keyof Pose)[] = [],
  ) {
    this.transform(
      (pose) => ({ ...pose, x: pose.x + dx, y: pose.y + dy }),
      absoluteFields,
    )
  }

  rotate(degrees: number) {
    this.applyPlacement({ degrees })
  }

  applyPlacement({
    dx = 0,
    dy = 0,
    degrees = 0,
    flipSide = false,
    pivot,
    absoluteFields = [],
  }: PlacementTransform) {
    if (!degrees && !flipSide) {
      this.translate(dx, dy, absoluteFields)
      return
    }
    this.transform((pose, center) => {
      const next = rigidMove(pose, pivot ?? center, dx, dy, degrees)
      if (flipSide) next.side = oppositeSide(pose.side)
      return next
    }, absoluteFields)
  }

  setAxes(
    { x, y, rot, flipSide }: PlacementAxes,
    pivotMode: PivotMode = "center",
  ) {
    if (
      [x, y, rot].some(
        (value) => value !== undefined && !Number.isFinite(value),
      )
    )
      return
    const center = this.handleCenter(
      pivotMode,
      this.gesture?.base ?? this.poses,
      this.gesture?.ids ?? this.selected,
    )
    const targets = { x, y, rot }
    this.applyPlacement({
      pivot: center,
      absoluteFields: (["x", "y", "rot"] as const).filter(
        (key) => targets[key] !== undefined,
      ),
      dx: (x ?? center.x) - center.x,
      dy: (y ?? center.y) - center.y,
      degrees: rot === undefined ? 0 : angleDelta(center.rot, rot),
      flipSide,
    })
  }

  flip() {
    this.applyPlacement({ flipSide: true })
  }

  commit() {
    if (!this.gesture) return false
    const { before, ids, absoluteFields } = this.gesture
    this.gesture = null
    const { board, groups, locks, lastMovedGroup } = this.current
    const boardChanged =
      before.board !== board &&
      JSON.stringify(before.board) !== JSON.stringify(board)
    if (
      !boardChanged &&
      before.groups === groups &&
      before.locks === locks &&
      before.lastMovedGroup === lastMovedGroup &&
      this.parts.every(({ id }) => !this.placementChanged(id, before.poses))
    ) {
      this.current = before
      return false
    }

    // A separate edit to one of the last moved members ends its temporary group.
    if (ids.some((id) => this.placementChanged(id, before.poses))) {
      if (ids.length > 1)
        this.current = { ...this.current, lastMovedGroup: ids.slice() }
      else if (this.lastMovedGroup.includes(ids[0]))
        this.current = { ...this.current, lastMovedGroup: [] }
    }
    this.onPlacementCommit?.(before, this.current, absoluteFields)
    this.recordChange(before, "commit")
    return true
  }

  private recordChange(
    before: PlacementSnapshot,
    reason: PlacementChangeReason,
  ) {
    this.past.push(before)
    if (this.past.length > HISTORY_LIMIT) this.past.shift()
    this.future = []
    this.onChange(reason)
  }

  applyHistoryState(snapshot: PlacementSnapshot) {
    const before = this.current
    this.current = snapshot
    this.restoreControls()
    this.recordChange(before, "history-edit")
  }

  cancel() {
    if (!this.gesture) return
    this.current = this.gesture.before
    this.gesture = null
    this.onChange("cancel")
  }

  undo() {
    this.cancel()
    const previous = this.past.pop()
    if (!previous) return
    this.future.push(this.current)
    this.current = previous
    this.restoreControls()
    this.onChange("undo")
  }

  redo() {
    this.cancel()
    const next = this.future.pop()
    if (!next) return
    this.past.push(this.current)
    this.current = next
    this.restoreControls()
    this.onChange("redo")
  }

  historyStates() {
    return [
      ...this.past,
      this.gesture?.before ?? this.current,
      ...this.future.slice().reverse(),
    ]
  }

  replaceHistory(
    states: readonly PlacementSnapshot[],
    cursor: number,
    reason: PlacementChangeReason = "history-jump",
  ) {
    if (!Number.isInteger(cursor) || cursor < 0 || cursor >= states.length)
      return false
    this.gesture = null
    this.past = states.slice(0, cursor)
    this.current = states[cursor]
    this.future = states.slice(cursor + 1).reverse()
    this.restoreControls()
    this.onChange(reason)
    return true
  }

  reset() {
    this.cancel()
    // Reset forms a single undo entry for placement, board geometry, and locks.
    this.begin([])
    this.current = { poses: this.original }
    this.selection = []
    this.direct.clear()
    this.restoreControls()
    if (!this.commit()) this.onChange("selection")
  }

  revert(ids = this.selected) {
    this.commit()
    if (!this.begin(ids)) return
    const poses = { ...this.poses }
    for (const id of ids) {
      if (this.partById.has(id)) poses[id] = this.original[id]
    }
    this.current = { ...this.current, poses }
    this.commit()
  }
}

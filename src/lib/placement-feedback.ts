import { Color, Mesh, type Material, type Object3D } from "three"
import { PLACEMENT_SELECTION_COLOR } from "./placement-colors"
import type { CourtyardContact, PlacementGeometry } from "./placement-geometry"
import { samePose } from "./placement-transform"
import type { Pose, PoseMap } from "./placement-types"
import type { PlacementPart } from "./read-placement-board"

export interface PlacementContact extends CourtyardContact {
  blocker: string
}

interface ContactSnapshot {
  contacts: Map<string, PlacementContact>
  separated: Set<string>
  movers: string[]
}

export const PLACEMENT_WARNING_COLOR = "#ee3549"
export type HighlightKind =
  | "selection"
  | "rotation"
  | "obstruction"
  | "off-board-rotation"

// Moving an existing placement as a rigid group preserves the relation between
// the two footprints, including when both are flipped to the other face.
function sameRelativePose(a: Pose, b: Pose, pa: Pose, pb: Pose) {
  if (a.side !== b.side || pa.side !== pb.side) return false
  function relative(p: Pose, q: Pose) {
    const angle = (p.rot * Math.PI) / 180,
      c = Math.cos(angle),
      s = Math.sin(angle)
    const dx = q.x - p.x,
      dy = q.y - p.y,
      face = p.side === "bottom" ? -1 : 1
    return [dx * c + dy * s, face * (-dx * s + dy * c), face * (q.rot - p.rot)]
  }
  const [x, y, r] = relative(a, b),
    [nx, ny, nr] = relative(pa, pb)
  const delta = ((((nr - r) % 360) + 540) % 360) - 180
  return Math.hypot(nx - x, ny - y) < 1e-5 && Math.abs(delta) < 1e-5
}

export class CourtyardContacts {
  private readonly snapshots = new WeakMap<PoseMap, ContactSnapshot>()
  private separated = new Set<string>()
  private authored?: Map<string, CourtyardContact>
  private poses?: PoseMap
  contacts = new Map<string, PlacementContact>()
  movers: string[] = []

  constructor(
    private readonly parts: readonly PlacementPart[],
    private readonly geometry: PlacementGeometry,
  ) {}

  sync(poses: PoseMap, original: PoseMap, activeIds: readonly string[] = []) {
    if (this.poses === poses) return
    const previous = this.poses ?? original
    this.poses = poses
    const saved = this.snapshots.get(poses)
    if (saved) {
      this.contacts = saved.contacts
      this.separated = saved.separated
      this.movers = saved.movers
      return
    }
    this.authored ??= this.geometry.courtyardIntersections(original)
    const changed = new Set(
      this.parts
        .filter(({ id }) => !samePose(previous[id], poses[id]))
        .map((p) => p.id),
    )
    if (changed.size) {
      const moving = new Set(activeIds.length ? activeIds : changed)
      const next = new Map(this.contacts)
      const separated = new Set(this.separated)
      const overlaps = this.geometry.courtyardIntersections(poses, changed)
      // Contacts not touched by this edit retain the direction of their last move.
      for (const [key, { refs }] of next)
        if (refs.some((id) => changed.has(id))) next.delete(key)
      for (const [key, { refs }] of this.authored) {
        if (refs.some((id) => changed.has(id)) && !overlaps.has(key))
          separated.add(key)
      }
      for (const [key, overlap] of overlaps) {
        const [a, b] = overlap.refs
        const movedA = Boolean(original[a] && !samePose(poses[a], original[a]))
        const movedB = Boolean(original[b] && !samePose(poses[b], original[b]))
        if (
          (!movedA && !movedB) ||
          (movedA &&
            movedB &&
            sameRelativePose(original[a], original[b], poses[a], poses[b]))
        ) {
          separated.delete(key)
          continue
        }
        if (moving.has(a) && moving.has(b)) continue
        // Some authored courtyards overlap even at rest. Sliding out of that
        // overlap is not a new collision. After clearance, any re-entry is new.
        const baseline = this.authored.get(key)
        if (
          baseline &&
          !separated.has(key) &&
          overlap.area <= baseline.area + 1e-10 * Math.max(1, baseline.area)
        )
          continue
        next.set(key, { ...overlap, blocker: moving.has(a) ? b : a })
      }
      this.contacts = next
      this.separated = separated
      this.movers = [...changed]
    }
    this.snapshots.set(poses, {
      contacts: this.contacts,
      separated: this.separated,
      movers: this.movers,
    })
  }
}

export const ROTATION_OPACITY = 0.56

// Use cached variants so changing one component never mutates shared materials.
export class PartHighlights {
  private readonly active = new Map<
    string,
    { kind: HighlightKind; slots: Map<Mesh, Material | Material[]> }
  >()
  private readonly variants = new Map<Material, Map<HighlightKind, Material>>()
  private readonly rotationMaterials = new Map<Material, number>()
  private rotationOpacity = ROTATION_OPACITY

  constructor(
    private readonly roots: ReadonlyMap<string, readonly Object3D[]>,
  ) {}

  update(
    next: ReadonlyMap<string, HighlightKind>,
    rotationOpacity = ROTATION_OPACITY,
  ) {
    if (this.rotationOpacity !== rotationOpacity) {
      this.rotationOpacity = rotationOpacity
      for (const [material, opacity] of this.rotationMaterials)
        material.opacity = opacity * rotationOpacity
    }
    for (const [id, { kind, slots }] of this.active) {
      if (next.get(id) === kind) continue
      for (const [mesh, material] of slots) mesh.material = material
      this.active.delete(id)
    }
    for (const [id, kind] of next) {
      if (this.active.has(id)) continue
      const slots = new Map<Mesh, Material | Material[]>()
      for (const root of this.roots.get(id) ?? [])
        root.traverseVisible((mesh) => {
          if (
            !(mesh instanceof Mesh) ||
            mesh.userData.placementLoading ||
            !mesh.material ||
            slots.has(mesh)
          )
            return
          const original: Material | Material[] = mesh.material
          slots.set(mesh, original)
          mesh.material = Array.isArray(original)
            ? original.map((m) => this.variant(m, kind))
            : this.variant(original, kind)
        })
      this.active.set(id, { kind, slots })
    }
  }
  private variant(original: Material, kind: HighlightKind): Material {
    let styles = this.variants.get(original)
    if (!styles) {
      styles = new Map()
      this.variants.set(original, styles)
    }
    const existing = styles.get(kind)
    if (existing) return existing
    const material = original.clone()
    if (kind === "rotation" || kind === "off-board-rotation") {
      material.transparent = true
      material.depthWrite = false
      material.forceSinglePass = true
      material.opacity = original.opacity * this.rotationOpacity
      this.rotationMaterials.set(material, original.opacity)
    }
    if (kind === "selection") {
      const blue = new Color(PLACEMENT_SELECTION_COLOR)
      if ("color" in material && material.color instanceof Color)
        material.color.lerp(blue, 0.76)
      if ("emissive" in material && material.emissive instanceof Color) {
        material.emissive.copy(blue)
        if ("emissiveIntensity" in material) material.emissiveIntensity = 0.65
      }
    } else if (kind !== "rotation") {
      const color = new Color(PLACEMENT_WARNING_COLOR)
      if ("color" in material && material.color instanceof Color)
        material.color.lerp(color, 0.97)
      if ("emissive" in material && material.emissive instanceof Color) {
        material.emissive.copy(color)
        if ("emissiveIntensity" in material) material.emissiveIntensity = 0.28
      }
    }
    material.userData.placementFeedback = kind
    styles.set(kind, material)
    return material
  }
  dispose() {
    this.update(new Map())
    for (const styles of this.variants.values())
      for (const m of styles.values()) m.dispose()
    this.variants.clear()
    this.rotationMaterials.clear()
  }
}

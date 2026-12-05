// A part can belong to one placement group. Selection and undo remain the model's responsibility.
export class PlacementGroups {
  private readonly known: Set<string>
  private rows: string[][] = []
  private readonly byRef = new Map<string, string[]>()

  constructor(knownRefs: readonly string[]) {
    this.known = new Set(knownRefs)
  }

  get groups() {
    return this.rows.map((row) => [...row])
  }

  contains(ref: string) {
    return this.byRef.has(ref)
  }

  membersOf(ref: string) {
    return [...(this.byRef.get(ref) ?? [])]
  }

  label(members: readonly string[], label: (id: string) => string) {
    const refs = this.valid(members)
      .map(label)
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    if (refs.length <= 2) return refs.join(" + ")
    return refs.slice(0, 2).join(" + ") + " + " + (refs.length - 2) + " more"
  }

  valid(ids: readonly string[]) {
    return [...new Set(ids.filter((id) => this.known.has(id)))]
  }

  setRows(rows: string[][]) {
    this.rows = rows
    this.byRef.clear()
    for (const row of rows) for (const id of row) this.byRef.set(id, row)
  }

  expand(ids: readonly string[]) {
    const expanded = new Set<string>()
    for (const id of this.valid(ids))
      for (const member of this.byRef.get(id) ?? [id]) expanded.add(member)
    return [...expanded]
  }

  group(ids: readonly string[]) {
    const refs = this.valid(ids)
    if (refs.length < 2) return false
    const first = this.byRef.get(refs[0])
    if (first && refs.every((id) => this.byRef.get(id) === first)) return false
    const touched = new Set(
      refs.map((id) => this.byRef.get(id)).filter(Boolean),
    )
    const merged = this.expand(refs),
      rows = []
    let inserted = false
    for (const row of this.rows) {
      if (!touched.has(row)) rows.push(row)
      else if (!inserted) {
        rows.push(merged)
        inserted = true
      }
    }
    if (!inserted) rows.push(merged)
    this.setRows(rows)
    return true
  }

  ungroup(ids: readonly string[]) {
    const touched = new Set(
      this.valid(ids)
        .map((id) => this.byRef.get(id))
        .filter(Boolean),
    )
    if (!touched.size) return false
    this.setRows(this.rows.filter((row) => !touched.has(row)))
    return true
  }

  split(ids: readonly string[]) {
    const members = new Set(this.valid(ids).filter((id) => this.byRef.has(id)))
    if (!members.size) return false
    const rows = this.rows
      .map((row) => row.filter((id) => !members.has(id)))
      .filter((row) => row.length > 1)
    this.setRows(rows)
    return true
  }

  toggle(ids: readonly string[]) {
    const refs = this.valid(ids),
      row = this.byRef.get(refs[0])
    if (
      row &&
      refs.length === row.length &&
      refs.every((id) => this.byRef.get(id) === row)
    )
      return this.ungroup(refs)
    return this.group(refs)
  }

  restore(data: readonly (readonly string[])[] | undefined) {
    this.setRows([])
    for (const row of data ?? []) this.group(row)
  }
}

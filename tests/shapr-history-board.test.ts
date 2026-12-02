import { expect, test } from "bun:test"
import type { AnyCircuitElement } from "circuit-json"
import { placementBoard } from "../src/example-data/placement-board"
import { BoardEdits } from "../src/lib/board-edits"
import { PlacementModel } from "../src/lib/placement-model"
import type { BoardSnapshot } from "../src/lib/placement-types"
import { readPlacementBoard } from "../src/lib/read-placement-board"
import { boardParameters } from "../src/lib/shapr-history/board-parameters"
import { ShaprHistory } from "../src/lib/shapr-history/model"

function boardSession(extra: AnyCircuitElement[] = []) {
  const circuit = [...structuredClone(placementBoard), ...extra]
  const { parts, board } = readPlacementBoard(circuit)
  const boardEdits = new BoardEdits(circuit, board)
  const model = new PlacementModel(
    parts,
    { ...board, boardTitle: "Sensor hub" },
    boardEdits,
  )
  const history = new ShaprHistory(model)
  return { circuit, model, boardEdits, history }
}

function sessionWithMountingHole() {
  return boardSession([
    {
      type: "source_component",
      ftype: "simple_chip",
      source_component_id: "source_MH1",
      name: "MH1",
    },
    {
      type: "pcb_component",
      pcb_component_id: "pcb_MH1",
      source_component_id: "source_MH1",
      center: { x: -17.5, y: -12.5 },
      width: 5,
      height: 5,
      rotation: 0,
      layer: "top",
      do_not_place: true,
      obstructs_within_bounds: false,
    },
    {
      type: "pcb_plated_hole",
      pcb_plated_hole_id: "plated_MH1",
      pcb_component_id: "pcb_MH1",
      shape: "circle",
      x: -17.5,
      y: -12.5,
      hole_diameter: 2.6,
      outer_diameter: 5,
      layers: ["top", "bottom"],
    },
  ])
}

function commitBoardEdit(
  model: PlacementModel,
  boardEdits: BoardEdits,
  next: BoardSnapshot,
) {
  model.begin([])
  model.previewBoard(next)
  expect(model.commit()).toBe(true)
  boardEdits.sync(model.boardProposal)
}

test("retains edited board dimension even when set back to step.before", () => {
  const { model, boardEdits, history } = boardSession()
  commitBoardEdit(model, boardEdits, { ...boardEdits.original, width: 50 })
  commitBoardEdit(model, boardEdits, { ...model.boardProposal, width: 56 })
  const [step1, step2] = history.document.steps

  expect(
    history.editBoard(step1.id, { ...boardEdits.original, width: 46 }),
  ).toBe(true)
  expect(model.boardProposal.width).toBeCloseTo(56, 6)

  expect(
    history.editBoard(step2.id, { ...boardEdits.original, width: 50 }),
  ).toBe(true)
  expect(model.boardProposal.width).toBeCloseTo(50, 6)
})

test("retains edited mounting-hole parameter and inputs when restored to step.before", () => {
  const { model, boardEdits, history } = sessionWithMountingHole()
  commitBoardEdit(model, boardEdits, {
    ...boardEdits.original,
    holes: { MH1: { ...boardEdits.original.holes.MH1, x: -20 } },
  })
  commitBoardEdit(model, boardEdits, {
    ...model.boardProposal,
    holes: { MH1: { ...model.boardProposal.holes.MH1, x: -22 } },
  })
  const [step1, step2] = history.document.steps

  expect(
    history.editBoard(step1.id, {
      ...boardEdits.original,
      holes: { MH1: { ...boardEdits.original.holes.MH1, x: -18 } },
    }),
  ).toBe(true)

  const row2 = history.evaluate().rows[1]
  const params = boardParameters(row2, boardEdits)
  const form = new FormData()
  form.set("MH1-x", "-20")
  form.set("MH1-y", "-12.5")
  form.set("MH1-drill", "2.6")
  form.set("MH1-outer", "5")
  const next = params.read(form)
  expect(next).not.toBeNull()

  expect(history.editBoard(step2.id, next!)).toBe(true)
  expect(model.boardProposal.holes.MH1.x).toBe(-20)

  const updatedRow2 = history.evaluate().rows[1]
  const updatedParams = boardParameters(updatedRow2, boardEdits)
  expect(updatedParams.fields).toContain('name="MH1-x"')
  expect(updatedParams.fields).not.toContain('name="width"')
})

test("preserves upstream outline across suppression and reflects live values in boardParameters", () => {
  const suppressedCase = sessionWithMountingHole()
  commitBoardEdit(suppressedCase.model, suppressedCase.boardEdits, {
    ...suppressedCase.boardEdits.original,
    width: 54,
  })
  commitBoardEdit(suppressedCase.model, suppressedCase.boardEdits, {
    ...suppressedCase.model.boardProposal,
    holes: {
      MH1: { ...suppressedCase.model.boardProposal.holes.MH1, x: -20 },
    },
  })
  const [s1, s2] = suppressedCase.history.document.steps
  expect(suppressedCase.history.suppress([s1.id], true)).toBe(true)
  expect(
    suppressedCase.history.editBoard(s2.id, {
      ...suppressedCase.model.boardProposal,
      holes: {
        MH1: { ...suppressedCase.model.boardProposal.holes.MH1, x: -19 },
      },
    }),
  ).toBe(true)
  expect(suppressedCase.history.suppress([s1.id], false)).toBe(true)
  expect(suppressedCase.model.boardProposal.width).toBeCloseTo(54, 6)
  expect(suppressedCase.model.boardProposal.holes.MH1.x).toBe(-19)

  const liveCase = sessionWithMountingHole()
  commitBoardEdit(liveCase.model, liveCase.boardEdits, {
    ...liveCase.boardEdits.original,
    holes: { MH1: { ...liveCase.boardEdits.original.holes.MH1, x: -20 } },
  })
  commitBoardEdit(liveCase.model, liveCase.boardEdits, {
    ...liveCase.model.boardProposal,
    holes: { MH1: { ...liveCase.model.boardProposal.holes.MH1, y: -10 } },
  })
  const [h1, h2] = liveCase.history.document.steps
  expect(
    liveCase.history.editBoard(h1.id, {
      ...liveCase.boardEdits.original,
      holes: { MH1: { ...liveCase.boardEdits.original.holes.MH1, x: -18 } },
    }),
  ).toBe(true)

  const row2 = liveCase.history.evaluate().rows[1]
  const params = boardParameters(row2, liveCase.boardEdits)
  expect(params.fields).toContain('name="MH1-x" type="number" value="-18"')
  const form = new FormData()
  form.set("MH1-x", "-18")
  form.set("MH1-y", "-8")
  form.set("MH1-drill", "2.6")
  form.set("MH1-outer", "5")
  const edited = params.read(form)
  expect(edited).not.toBeNull()
  expect(liveCase.history.editBoard(h2.id, edited!)).toBe(true)
  expect(
    liveCase.history.editBoard(h1.id, {
      ...liveCase.boardEdits.original,
      holes: { MH1: { ...liveCase.boardEdits.original.holes.MH1, x: -16 } },
    }),
  ).toBe(true)
  expect(liveCase.model.boardProposal.holes.MH1).toEqual({
    x: -16,
    y: -8,
    drill: 2.6,
    outer: 5,
  })
})

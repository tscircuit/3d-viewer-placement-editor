import { expect, test } from "bun:test"
import type { AnyCircuitElement } from "circuit-json"
import { createPlacementGeometry } from "../src/lib/placement-geometry"
import { readPlacementBoard } from "../src/lib/read-placement-board"

function makeBoard(extra: AnyCircuitElement[]): AnyCircuitElement[] {
  return [
    {
      type: "pcb_board",
      pcb_board_id: "board_0",
      center: { x: 0, y: 0 },
      width: 40,
      height: 40,
      thickness: 1.6,
      num_layers: 2,
      material: "fr4",
    },
    ...extra,
  ]
}

function makePart(
  index: number,
  name: string,
  x: number,
  y: number,
  options: { doNotPlace?: boolean } = {},
): AnyCircuitElement[] {
  return [
    {
      type: "source_component",
      source_component_id: `src_${index}`,
      name,
      ftype: "simple_chip",
    },
    {
      type: "pcb_component",
      pcb_component_id: `pcb_${index}`,
      source_component_id: `src_${index}`,
      center: { x, y },
      width: 2,
      height: 2,
      rotation: 0,
      layer: "top",
      do_not_place: options.doNotPlace,
      obstructs_within_bounds: false,
    },
  ]
}

test("supports pcb_courtyard_circle for rendering, proximity, and overlap detection", () => {
  const circuit = makeBoard([
    ...makePart(1, "C1", 0, 0),
    ...makePart(2, "C2", 5, 0),
    {
      type: "pcb_courtyard_circle",
      pcb_courtyard_circle_id: "cc_1",
      pcb_component_id: "pcb_1",
      layer: "top",
      center: { x: 0, y: 0 },
      radius: 2,
    },
    {
      type: "pcb_courtyard_circle",
      pcb_courtyard_circle_id: "cc_2",
      pcb_component_id: "pcb_2",
      layer: "top",
      center: { x: 5, y: 0 },
      radius: 2,
    },
  ])
  const { parts } = readPlacementBoard(circuit)
  const geometry = createPlacementGeometry(parts, circuit)

  expect(geometry.courtyards("pcb_1")).toHaveLength(1)
  expect(geometry.courtyards("pcb_2")).toHaveLength(1)

  const separated = {
    pcb_1: { x: 0, y: 0, rot: 0, side: "top" as const },
    pcb_2: { x: 5, y: 0, rot: 0, side: "top" as const },
  }
  expect(geometry.courtyardIntersections(separated).size).toBe(0)
  expect(geometry.nearbyCourtyards(separated, ["pcb_1"], "top", 1.2).size).toBe(
    2,
  )

  const overlapping = {
    pcb_1: { x: 0, y: 0, rot: 0, side: "top" as const },
    pcb_2: { x: 3, y: 0, rot: 0, side: "top" as const },
  }
  const contacts = geometry.courtyardIntersections(overlapping)
  expect(contacts.size).toBe(1)
  const [contact] = contacts.values()
  expect(contact.refs).toEqual(["pcb_1", "pcb_2"])
  expect(contact.area).toBeGreaterThan(0.5)

  // Opposite board side must not collide
  const flipped = {
    pcb_1: { x: 0, y: 0, rot: 0, side: "top" as const },
    pcb_2: { x: 0, y: 0, rot: 0, side: "bottom" as const },
  }
  expect(geometry.courtyardIntersections(flipped).size).toBe(0)
})

test("supports pcb_courtyard_pill with rounded corner clearance", () => {
  const circuit = makeBoard([
    ...makePart(1, "U1", 0, 0),
    ...makePart(2, "R1", 4, 2),
    {
      type: "pcb_courtyard_pill",
      pcb_courtyard_pill_id: "cp_1",
      pcb_component_id: "pcb_1",
      layer: "top",
      center: { x: 0, y: 0 },
      width: 8,
      height: 4,
      radius: 2,
    },
    {
      type: "pcb_courtyard_rect",
      pcb_courtyard_rect_id: "cr_2",
      pcb_component_id: "pcb_2",
      layer: "top",
      center: { x: 4, y: 2 },
      width: 0.8,
      height: 0.8,
    },
  ])
  const { parts } = readPlacementBoard(circuit)
  const geometry = createPlacementGeometry(parts, circuit)

  expect(geometry.courtyards("pcb_1")).toHaveLength(1)

  // Corner cutout around (4, 2) is outside the pill (radius=2 semicircle centered at (2, 0))
  const inCornerCutout = {
    pcb_1: { x: 0, y: 0, rot: 0, side: "top" as const },
    pcb_2: { x: 4, y: 2, rot: 0, side: "top" as const },
  }
  expect(geometry.courtyardIntersections(inCornerCutout).size).toBe(0)

  // Moving R1 onto the rounded end cap overlaps the pill courtyard
  const onPillCap = {
    pcb_1: { x: 0, y: 0, rot: 0, side: "top" as const },
    pcb_2: { x: 3.5, y: 0, rot: 0, side: "top" as const },
  }
  expect(geometry.courtyardIntersections(onPillCap).size).toBe(1)
})

test("supports concave pcb_courtyard_polygon without false overlap in empty notch", () => {
  const circuit = makeBoard([
    ...makePart(1, "J1", 0, 0),
    ...makePart(2, "R2", 1.5, 1.5),
    {
      type: "pcb_courtyard_polygon",
      pcb_courtyard_polygon_id: "cpoly_1",
      pcb_component_id: "pcb_1",
      layer: "top",
      points: [
        { x: -2, y: -2 },
        { x: 2, y: -2 },
        { x: 2, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 2 },
        { x: -2, y: 2 },
      ],
    },
    {
      type: "pcb_courtyard_rect",
      pcb_courtyard_rect_id: "cr_2",
      pcb_component_id: "pcb_2",
      layer: "top",
      center: { x: 1.5, y: 1.5 },
      width: 0.8,
      height: 0.8,
    },
  ])
  const { parts } = readPlacementBoard(circuit)
  const geometry = createPlacementGeometry(parts, circuit)

  expect(geometry.courtyards("pcb_1")).toHaveLength(1)

  // (1.5, 1.5) sits inside the empty L-notch
  const inNotch = {
    pcb_1: { x: 0, y: 0, rot: 0, side: "top" as const },
    pcb_2: { x: 1.5, y: 1.5, rot: 0, side: "top" as const },
  }
  expect(geometry.courtyardIntersections(inNotch).size).toBe(0)

  // (-1, 1) overlaps the vertical arm of the L-polygon
  const onArm = {
    pcb_1: { x: 0, y: 0, rot: 0, side: "top" as const },
    pcb_2: { x: -1, y: 1, rot: 0, side: "top" as const },
  }
  expect(geometry.courtyardIntersections(onArm).size).toBe(1)
})

test("do-not-place component with pcb_courtyard_circle reserves collision space", () => {
  const circuit = makeBoard([
    ...makePart(1, "H1", 0, 0, { doNotPlace: true }),
    ...makePart(2, "R1", 1, 0),
    {
      type: "pcb_courtyard_circle",
      pcb_courtyard_circle_id: "cc_dnp",
      pcb_component_id: "pcb_1",
      layer: "top",
      center: { x: 0, y: 0 },
      radius: 2,
    },
    {
      type: "pcb_courtyard_rect",
      pcb_courtyard_rect_id: "cr_r1",
      pcb_component_id: "pcb_2",
      layer: "top",
      center: { x: 1, y: 0 },
      width: 1,
      height: 1,
    },
  ])
  const { parts } = readPlacementBoard(circuit)
  expect(parts.map((part) => part.id)).toEqual(["pcb_2"])
  const geometry = createPlacementGeometry(parts, circuit)
  const poses = {
    pcb_2: { x: 1, y: 0, rot: 0, side: "top" as const },
  }
  expect(geometry.courtyardIntersections(poses).size).toBe(1)
})

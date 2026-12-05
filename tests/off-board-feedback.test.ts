import { expect, test } from "bun:test"
import { Box3, BoxGeometry, Group, Mesh, MeshStandardMaterial } from "three"
import { isFootprintOffBoard } from "../src/lib/board-boundary"
import { createComponentBody } from "../src/lib/component-body"
import { PartHighlights } from "../src/lib/placement-feedback"
import type { Pose } from "../src/lib/placement-types"

test("checks the edge from the displayed pose when a model finishes loading after a move", () => {
  const board = { width: 20, height: 16 }
  const captured: Pose = { x: 8, y: 1, rot: 90, side: "bottom" }
  const mesh = new Mesh(new BoxGeometry(4, 2, 1))
  mesh.position.set(captured.x, captured.y, -1)
  mesh.rotation.z = Math.PI / 2
  const body = createComponentBody([mesh], captured)!

  expect(body.isOffBoard(captured, board)).toBe(false)
  expect(body.isOffBoard({ ...captured, x: 10.99 }, board)).toBe(false)
  expect(body.isOffBoard({ ...captured, x: 11 }, board)).toBe(false)
  expect(body.isOffBoard({ ...captured, x: 11.01 }, board)).toBe(true)
  expect(body.isOffBoard({ ...captured, x: 11.01, rot: 0 }, board)).toBe(false)
  expect(body.isOffBoard({ ...captured, x: 0, side: "top" }, board)).toBe(false)
})

test("a footprint can cross, touch, or enclose the board with every corner outside", () => {
  const board = { width: 10, height: 4 }
  function rectangle(left: number, right: number, bottom: number, top: number) {
    return [
      { x: left, y: bottom },
      { x: right, y: bottom },
      { x: right, y: top },
      { x: left, y: top },
    ]
  }
  expect(isFootprintOffBoard(rectangle(-6, 6, -1, 1), board)).toBe(false)
  expect(isFootprintOffBoard(rectangle(-6, 6, 2, 3), board)).toBe(false)
  expect(isFootprintOffBoard(rectangle(-6, 6, 2.01, 3), board)).toBe(true)
  expect(isFootprintOffBoard(rectangle(-6, 6, -3, 3).reverse(), board)).toBe(
    false,
  )
})

test("a concave board notch can entirely contain an off-board component", () => {
  const board = {
    outline: [
      { x: -4, y: -4 },
      { x: 4, y: -4 },
      { x: 4, y: 4 },
      { x: 1, y: 4 },
      { x: 1, y: 0 },
      { x: -1, y: 0 },
      { x: -1, y: 4 },
      { x: -4, y: 4 },
    ],
  }
  const inNotch = [
    { x: -0.5, y: 1 },
    { x: 0.5, y: 1 },
    { x: 0, y: 2 },
  ]
  expect(isFootprintOffBoard(inNotch, board)).toBe(true)
  expect(
    isFootprintOffBoard([...inNotch.slice(0, 2), { x: 1, y: 2 }], board),
  ).toBe(false)
})

test("the last connector pin counts, and empty space between meshes does not", () => {
  const board = { width: 2, height: 2 }
  const pose: Pose = { x: 0, y: 0, rot: 0, side: "top" }
  const housing = new Mesh(new BoxGeometry(2, 2, 1))
  const pin = new Mesh(new BoxGeometry(1, 0.25, 0.1))
  housing.position.x = 4
  pin.position.x = -2
  const root = new Group().add(housing, pin)
  const body = createComponentBody([root], pose)!
  expect(body.isOffBoard(pose, board, new Box3().setFromObject(root))).toBe(
    true,
  )
  expect(body.isOffBoard({ ...pose, x: 0.5 }, board)).toBe(false)
  expect(body.isOffBoard({ ...pose, x: 0.49 }, board)).toBe(true)
})

test("an off-board rotation keeps the red tint and restores shared materials independently", () => {
  const original = new MeshStandardMaterial({ color: "white" })
  const part = new Mesh(new BoxGeometry(), original)
  const neighbor = part.clone()
  const highlights = new PartHighlights(
    new Map([
      ["part", [part]],
      ["neighbor", [neighbor]],
    ]),
  )

  highlights.update(new Map([["part", "obstruction"]]))
  const red = part.material
  expect(red.color.r).toBeGreaterThan(red.color.g)
  expect(neighbor.material).toBe(original)

  highlights.update(
    new Map([
      ["part", "off-board-rotation"],
      ["neighbor", "obstruction"],
    ]),
    0.5,
  )
  expect(part.material.color.equals(red.color)).toBe(true)
  expect(part.material.opacity).toBe(0.5)
  expect(neighbor.material.opacity).toBe(1)

  highlights.update(new Map([["neighbor", "obstruction"]]))
  expect(part.material).toBe(original)
  expect(neighbor.material).toBe(red)
  highlights.dispose()
  expect(neighbor.material).toBe(original)
})

test("selection tints individual mesh materials without changing depth, opacity, or shared parts", () => {
  const body = new MeshStandardMaterial({
    color: "#242424",
    emissiveIntensity: 0,
  })
  const metal = new MeshStandardMaterial({ color: "#e0ddd5", metalness: 0.8 })
  const original = [body, metal]
  const r1 = new Mesh(new BoxGeometry(), original)
  const r2 = r1.clone()
  r2.material = original
  const highlights = new PartHighlights(
    new Map([
      ["R1", [r1]],
      ["R2", [r2]],
    ]),
  )

  highlights.update(new Map([["R2", "selection"]]))
  const selected = r2.material
  expect(r1.material).toBe(original)
  expect(selected[0].color.b).toBeGreaterThan(selected[0].color.r)
  expect(selected[0].color.equals(selected[1].color)).toBe(false)
  expect(selected[0].emissiveIntensity).toBeGreaterThan(0)
  expect(selected[1].metalness).toBe(metal.metalness)
  expect(selected[0].depthTest).toBe(body.depthTest)
  expect(selected[0].depthWrite).toBe(body.depthWrite)
  expect(selected[0].transparent).toBe(body.transparent)
  expect(selected[0].opacity).toBe(body.opacity)

  highlights.update(
    new Map([
      ["R1", "selection"],
      ["R2", "obstruction"],
    ]),
  )
  expect(r1.material[0]).toBe(selected[0])
  expect(r2.material[0].color.r).toBeGreaterThan(r2.material[0].color.b)
  highlights.update(new Map([["R2", "selection"]]))
  expect(r1.material).toBe(original)
  expect(r2.material[1]).toBe(selected[1])
  highlights.dispose()
  expect(r2.material).toBe(original)
})

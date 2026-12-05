import {
  Color,
  DoubleSide,
  Matrix3,
  Mesh,
  NearestFilter,
  NoBlending,
  PlaneGeometry,
  ShaderMaterial,
  Vector2,
  Vector3,
  WebGLRenderTarget,
  type Material,
  type Object3D,
  type Texture,
} from "three"
import {
  CHILD_SELECTION_COLOR,
  DIRECT_SELECTION_COLOR,
} from "./placement-colors"

type MaskSource = Material & { map?: Texture; alphaMap?: Texture }

export type SelectionRole = "direct" | "child"
// The high bit of the 24-bit ID records a directly selected component.
const DIRECT_MASK_BIT = 0x800000

// Each part gets one ID, shared by its body, terminals and any nested CAD meshes.
export function selectedMeshIds(
  roots: ReadonlyMap<string, readonly Object3D[]>,
  selection: ReadonlyMap<string, SelectionRole>,
) {
  const maskIds = new Map<Object3D, number>()
  let index = 0
  for (const [id, role] of selection) {
    const maskId = ++index | (role === "direct" ? DIRECT_MASK_BIT : 0)
    for (const root of roots.get(id) ?? [])
      root.traverse((object) => {
        if (object instanceof Mesh && !object.userData.placementLoading)
          maskIds.set(object, maskId)
      })
  }
  return maskIds
}

export function createSelectionOutline(
  roots: ReadonlyMap<string, readonly Object3D[]>,
  addOverlay: (object: Object3D) => () => void,
) {
  const target = new WebGLRenderTarget(1, 1, {
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    samples: 4,
  })
  const mask = new ShaderMaterial({
    side: DoubleSide,
    blending: NoBlending,
    uniforms: {
      part: { value: new Vector3() },
      alphaCutoff: { value: 0 },
      map: { value: null },
      alphaMap: { value: null },
      mapTransform: { value: new Matrix3() },
      alphaMapTransform: { value: new Matrix3() },
      hasMap: { value: false },
      hasAlphaMap: { value: false },
    },
    vertexShader: `
      varying vec2 texCoord;
      #include <common>
      #include <morphtarget_pars_vertex>
      #include <skinning_pars_vertex>
      void main() {
        texCoord = uv;
        #include <morphinstance_vertex>
        #include <skinbase_vertex>
        #include <begin_vertex>
        #include <morphtarget_vertex>
        #include <skinning_vertex>
        #include <project_vertex>
      }`,
    fragmentShader: `
      uniform vec3 part;
      uniform float alphaCutoff;
      uniform sampler2D map, alphaMap;
      uniform bool hasMap, hasAlphaMap;
      uniform mat3 mapTransform, alphaMapTransform;
      varying vec2 texCoord;
      void main() {
        float alpha = 1.0;
        if (hasMap) alpha *= texture2D(map, (mapTransform * vec3(texCoord, 1.0)).xy).a;
        if (hasAlphaMap) alpha *= texture2D(alphaMap, (alphaMapTransform * vec3(texCoord, 1.0)).xy).g;
        if (alpha < alphaCutoff) discard;
        // Resolving MSAA stores visible selection coverage in alpha.
        gl_FragColor = vec4(part, any(notEqual(part, vec3(0.0))) ? 1.0 : 0.0);
      }`,
  })
  let selected: ReadonlyMap<string, SelectionRole> = new Map()
  let meshIds = selectedMeshIds(roots, selected)
  mask.onBeforeRender = (
    _renderer,
    _scene,
    _camera,
    _geometry,
    object,
    group,
  ) => {
    const materials: MaskSource | MaskSource[] | undefined =
      object instanceof Mesh ? object.material : undefined
    // Three passes a geometry group here for meshes with multiple materials.
    const slot =
      (group as { materialIndex?: number } | null)?.materialIndex ?? 0
    const original = Array.isArray(materials) ? materials[slot] : materials
    mask.side = original?.side ?? DoubleSide
    const id = meshIds.get(object) ?? 0
    const u = mask.uniforms
    u.part.value.set(
      (id & 255) / 255,
      ((id >> 8) & 255) / 255,
      ((id >> 16) & 255) / 255,
    )
    // Helpers and invisible/transparent decals must not cut holes in the silhouette.
    u.alphaCutoff.value =
      original?.visible && original.opacity > 0 && (id || original.depthWrite)
        ? Math.max(original.alphaTest, 0.01) / original.opacity
        : 2
    u.map.value = original?.map ?? null
    u.alphaMap.value = original?.alphaMap ?? null
    if (original?.map) u.mapTransform.value.copy(original.map.matrix)
    if (original?.alphaMap)
      u.alphaMapTransform.value.copy(original.alphaMap.matrix)
    u.hasMap.value = Boolean(u.map.value)
    u.hasAlphaMap.value = Boolean(u.alphaMap.value)
    mask.uniformsNeedUpdate = true
  }

  const ink = new ShaderMaterial({
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      maskTexture: { value: target.texture },
      stepUV: { value: new Vector2() },
      directColor: { value: new Color(DIRECT_SELECTION_COLOR) },
      childColor: { value: new Color(CHILD_SELECTION_COLOR) },
    },
    vertexShader: `varying vec2 at;
      void main() { at = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: `
      uniform sampler2D maskTexture;
      uniform vec2 stepUV;
      uniform vec3 directColor, childColor;
      varying vec2 at;
      float boundary(vec3 center, vec2 offset) {
        vec4 neighbor = texture2D(maskTexture, at + offset);
        return any(notEqual(center, neighbor.rgb)) ? 1.0 : 1.0 - neighbor.a;
      }
      void main() {
        vec4 center = texture2D(maskTexture, at);
        if (center.a == 0.0) discard;
        float coverage = center.a < 1.0 ? 1.0 : 0.0;
        for (int i = 0; i < 8; i++) {
          float angle = float(i) * 0.7853981634;
          vec2 dir = vec2(cos(angle), sin(angle)) * stepUV;
          coverage = max(coverage, boundary(center.rgb, 2.25 * dir));
          coverage = max(coverage, 0.5 * boundary(center.rgb, 2.9 * dir));
        }
        if (coverage == 0.0) discard;
        // The resolved ID is premultiplied by MSAA sample coverage.
        float highByte = floor(255.0 * center.b / center.a + 0.5);
        vec3 ink = highByte >= 128.0 ? directColor : childColor;
        gl_FragColor = vec4(ink, coverage * center.a);
        #include <colorspace_fragment>
      }`,
  })
  const quad = new Mesh(new PlaneGeometry(2, 2), ink)
  quad.frustumCulled = false
  quad.renderOrder = Infinity
  quad.visible = false
  quad.raycast = () => {}
  const size = new Vector2(),
    clearColor = new Color()
  quad.onBeforeRender = (renderer, scene, camera) => {
    renderer.getDrawingBufferSize(size)
    target.setSize(size.x, size.y)
    const ratio = renderer.getPixelRatio()
    ink.uniforms.stepUV.value.set(ratio / size.x, ratio / size.y)
    const previous = renderer.getRenderTarget(),
      background = scene.background,
      override = scene.overrideMaterial
    renderer.getClearColor(clearColor)
    const alpha = renderer.getClearAlpha(),
      autoClear = renderer.autoClear
    // Render a depth-tested ID image with the same camera. Only the inside of a
    // visible selected pixel can receive ink, including at foreground occluders.
    try {
      quad.visible = false
      scene.background = null
      scene.overrideMaterial = mask
      renderer.setRenderTarget(target)
      renderer.setClearColor(0, 0)
      renderer.autoClear = false
      renderer.clear()
      renderer.render(scene, camera)
    } finally {
      renderer.setRenderTarget(previous)
      renderer.setClearColor(clearColor, alpha)
      renderer.autoClear = autoClear
      scene.overrideMaterial = override
      scene.background = background
      quad.visible = true
    }
  }
  const detach = addOverlay(quad)
  return {
    update(selection: ReadonlyMap<string, SelectionRole>) {
      if (
        selection.size === selected.size &&
        [...selection].every(([id, role]) => selected.get(id) === role)
      )
        return
      selected = selection
      meshIds = selectedMeshIds(roots, selection)
      quad.visible = meshIds.size > 0
    },
    dispose() {
      detach()
      quad.geometry.dispose()
      mask.dispose()
      ink.dispose()
      target.dispose()
    },
  }
}

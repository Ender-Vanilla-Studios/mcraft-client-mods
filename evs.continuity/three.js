//@ts-check
/**
 * Continuity-CTM — REAL connected textures for minecraft-web-client, three.js backend.
 * Targets: glass, stained glass (16 colors), bookshelves, sandstone, red sandstone.
 *
 * Format: mcraft-client-mods (https://github.com/zardoy/mcraft-client-mods) — threeJsBackend mod.
 *
 * v0.4.0 — full 47-tile OptiFine/MCPatcher CTM scheme ("ctm" method) with all 8 in-plane
 * neighbours per face (inner corners included), plus the "horizontal" 4-tile method for
 * bookshelves (rows merge, top/bottom boards preserved). Replaces the v0.3 16-variant hack.
 *
 * HOW IT WORKS — three independent pieces:
 *
 * 1. TILE GENERATION (honest redraw, not alpha erasure). Every CTM tile is assembled from the
 *    CURRENT resource pack's own texture (pack-adaptive, no embedded art):
 *      - frame47 families (glass/stained glass/sandstone): the vanilla tile is redrawn per the
 *        canonical 47-tile template layout. Each of the 4 tile quadrants gets one of 5 pieces:
 *        C corner (frame on 2 outer sides), H/V edge (frame on 1 outer side), N interior
 *        (frame removed), T inner-corner tick (the single corner pixel kept — the classic
 *        "inner corner" look where the boundary turns through a grid vertex). The piece layout
 *        per tile is the canonical alignment table extracted from MCPatcher's exact 47-class
 *        neighbourMap; a tick appears exactly where two connected sides meet a missing diagonal.
 *        Clearing a frame pixel: transparent families get alpha 0 (classic clear glass); OPAQUE
 *        families (sandstone) get the adjacent interior pixel instead (seamless interior
 *        extension — never a transparent hole in an opaque block).
 *      - bookshelf (horizontal): 4 tiles; the books band (rows 2..13) is periodically extended
 *        over the connected side (book spines are vertical, so column replication is seamless),
 *        the top (rows 0..1) and bottom (rows 14..15) plank boards stay on every tile.
 *
 * 2. CTM TILE STORAGE — separate texture, vanilla atlas untouched. The generated tiles live in
 *    their own power-of-two canvas (same width as the atlas, height fits all ~900 tiles). The
 *    shared atlas texture keeps its vanilla dimensions and only gets the same-size static base
 *    patch — the legacy path (glass panes) samples normalized UVs from blocksAtlasJson and must
 *    never see resized textures. The mesher keeps assigning vanilla base tile indices;
 *    blocksAtlasJson is NOT modified (the mesher's TextureIndexMapping stays valid).
 *
 * 3. PER-FACE SELECTION — new instanced attribute + minimal shader patch. w0..w3 have no free
 *    bits (12-bit texIndex caps at 4095), so the mod adds its own InstancedBufferAttribute
 *    `a_ctm` (location 4, one uint32 per face, zeros = vanilla) and patches the cube shaders:
 *      vertex:   `if (a_ctm != 0u) v_texIndex = <ctmBase-1> + int(a_ctm);`
 *      fragment: `v_texIndex >= <ctmBase> ? texelFetch(u_ctmAtlas, ...) : texelFetch(u_atlas, ...)`
 *    u_ctmAtlas is the mod's CTM texture (registered in material.uniforms). Connection bits come
 *    from the face buffer itself (8 in-plane cells around each face; connected = that cell has
 *    a DRAWN face with the same faceId and the same CTM family — so a bookshelf facing a stone
 *    wall does NOT connect: its parallel face is culled, no face in the map). Faces of
 *    non-target blocks get a_ctm zeroed, which also sanitises freed-slot reuse.
 *
 * NEIGHBOUR BITS (image space of the face, matching MCPatcher's bit diagram):
 *   bit0 W/left, bit1 SW/bottom-left, bit2 S/bottom, bit3 SE/bottom-right,
 *   bit4 E/right, bit5 NE/top-right, bit6 N/top, bit7 NW/top-left.
 * The 256-entry neighbourMap compresses them to one of 47 template tiles (exact OptiFine rule).
 *
 * Hooks (graphicsBackendBase.ts -> callModsMethod): worldReady(worldRenderer), deactivate().
 * The per-frame sync wraps documentRenderer.render the same way the backend itself does.
 *
 * Limitations:
 *   - Needs the shader-cube path (config `shaderCubeBlocks`, active whenever the WASM mesher
 *     is) and the cube vertex shader source with the expected anchors. Without it the mod
 *     falls back to the v0.2 static base patch (frameless glass for panes/legacy geometry).
 *   - Glass panes are legacy-path geometry (not full cubes) — they use the static frameless
 *     base tile, not per-position variants (same as v0.2/v0.3).
 *   - Connection requires the neighbour's parallel face to be meshed; sections that are not
 *     loaded yet count as "not connected" until they appear (sections are re-queued then).
 *   - Resource pack swap: the client recreates the atlas texture; the per-frame sync detects
 *     the new texture object, regenerates all CTM tiles for the new pack and re-queues every
 *     section (a_ctm values embed tile offsets, so they must be recomputed).
 */

const STAINED_GLASS_COLORS = [
  'white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink',
  'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'black', 'red',
]

export const CONFIG = {
  /** Extra console output (atlas inspection, throttled per-frame sync stats). */
  DEBUG_LOGS: true,
  /** frame47 families: full 47-tile CTM (8 in-plane neighbours, inner corners). */
  CTM_FULL_TARGETS: ['glass', ...STAINED_GLASS_COLORS.map(c => `${c}_stained_glass`), 'sandstone', 'red_sandstone'],
  /** horizontal families: 4-tile left/right merging only. */
  CTM_HORIZONTAL_TARGETS: ['bookshelf'],
  /** Texture basenames whose vanilla tile gets the static frame-removal (panes/legacy benefit). */
  STATIC_CLEAR_FRAME: ['glass', ...STAINED_GLASS_COLORS.map(c => `${c}_stained_glass`)],
  /** Bookshelf geometry in the 16px tile: plank bands top/bottom, books band, book source cols. */
  BOOKSHELF_BANDS: { rowTop: 2, rowBottom: 14, colFirst: 2, colLast: 14 },
  // --- v0.2 base-patch heuristics (static frame removal on the base tiles) ---
  FRAME_ALPHA_THRESHOLD: 25,
  TILE_SOLID_ALPHA_THRESHOLD: 250,
  MIN_FRAME_COVERAGE: 0.6,
  MAX_SOLID_INTERIOR_RATIO: 0.25,
  // --- per-frame sync budgets ---
  /** Sections whose CTM masks are recomputed per frame (new/remeshed sections first). */
  REWRITE_SECTIONS_PER_FRAME: 16,
  /** Sections whose face->family maps are (re)built per frame ahead of rewrites. */
  MAP_SECTIONS_PER_FRAME: 24,
  /** Vanilla tile size the band coordinates are expressed in. */
  VANILLA_TILE_SIZE: 16,
}

// --- Face word layout, mirrored from src/three/shaders/cubeBlockShader.ts (WORD0/WORD2/WORD3).
// GLSL cannot import TS, and neither can this mod — keep in sync manually. ---
export const WORD2 = {
  TEX_INDEX_MASK: 0xFFF,
  DIAGONAL_SHIFT: 12,
  SECTION_Y_SHIFT: 13,
  SECTION_Y_BITS: 5,
  EMPTY_SHIFT: 18,
  SECTION_X_HI_SHIFT: 19,
  SECTION_Z_HI_SHIFT: 25,
  SECTION_HI_BITS: 6,
}
export const WORD3 = { SECTION_BIAS: 2097152 }

/**
 * Tile-edge -> world-direction per faceId, in IMAGE space [left, right, top, bottom].
 * Derived from FACE_UV_TERMS + BASE/DU/DV in cubeBlockShader.ts: image +u/+v axes per face map
 * onto world axes; e.g. SOUTH (faceId 4) is uv=(u,v) with u=+X, v=-Y, so image right = +X and
 * image bottom = -Y. Face order: UP=0, DOWN=1, EAST=2, WEST=3, SOUTH=4, NORTH=5.
 */
export const EDGE_DIRS = [
  [[-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1]], // UP:     L -X, R +X, T -Z(north), B +Z(south)
  [[-1, 0, 0], [1, 0, 0], [0, 0, 1], [0, 0, -1]], // DOWN:   L -X, R +X, T +Z(south), B -Z(north)
  [[0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]], // EAST:   L +Z(south), R -Z(north), T +Y, B -Y
  [[0, 0, -1], [0, 0, 1], [0, 1, 0], [0, -1, 0]], // WEST:   L -Z(north), R +Z(south), T +Y, B -Y
  [[-1, 0, 0], [1, 0, 0], [0, 1, 0], [0, -1, 0]], // SOUTH:  L -X, R +X, T +Y, B -Y
  [[-1, 0, 0], [1, 0, 0], [0, 1, 0], [0, -1, 0]], // NORTH:  L -X, R +X, T +Y, B -Y
]

/** World direction -> faceId of the block face pointing that way (cube shader FACE_NORMAL). */
export const faceIdForDir = ([dx, dy, dz]) => {
  if (dx === 1) return 2 // EAST
  if (dx === -1) return 3 // WEST
  if (dy === 1) return 0 // UP
  if (dy === -1) return 1 // DOWN
  if (dz === 1) return 4 // SOUTH
  return 5 // NORTH
}

/**
 * Face word decoder. Section coords are the biased 22-bit indices of WORD2/WORD3 in SECTION
 * units — world = section * 16 + local (matches the vertex shader).
 */
export const decodeFace = (w0, w2, w3) => {
  const lx = w0 & 0xF
  const ly = (w0 >> 4) & 0xF
  const lz = (w0 >> 8) & 0xF
  const faceId = (w0 >> 12) & 0x7
  const sX = ((((w2 >> WORD2.SECTION_X_HI_SHIFT) & 0x3F) << 16) | (w3 & 0xFFFF)) - WORD3.SECTION_BIAS
  const sY = ((w2 >> WORD2.SECTION_Y_SHIFT) & 0x1F) - 4
  const sZ = ((((w2 >> WORD2.SECTION_Z_HI_SHIFT) & 0x3F) << 16) | ((w3 >> 16) & 0xFFFF)) - WORD3.SECTION_BIAS
  return {
    lx, ly, lz, faceId,
    texIndex: w2 & WORD2.TEX_INDEX_MASK,
    isEmpty: ((w2 >> WORD2.EMPTY_SHIFT) & 0x1) !== 0,
    section: [sX, sY, sZ],
    world: [sX * 16 + lx, sY * 16 + ly, sZ * 16 + lz],
  }
}

/** Section key format used by worldRenderer.sectionObjects / sectionSlots. */
export const sectionKeyOf = (x, y, z) => `${x},${y},${z}`
/** Block position packed into a 12-bit local key (lx | ly<<4 | lz<<8). */
export const localKeyOf = (lx, ly, lz) => lx | (ly << 4) | (lz << 8)

/** @type {any} */
let state = null

const TAG = '[Continuity-CTM]'

// ---------------------------------------------------------------------------
// The 47-tile CTM scheme (exact MCPatcher/OptiFine "ctm" method)
// ---------------------------------------------------------------------------

/** Neighbour bits in face IMAGE space (MCPatcher TileOverride.CTM bit diagram). */
export const CTM_BIT_L = 1
export const CTM_BIT_BL = 2
export const CTM_BIT_B = 4
export const CTM_BIT_BR = 8
export const CTM_BIT_R = 16
export const CTM_BIT_TR = 32
export const CTM_BIT_T = 64
export const CTM_BIT_TL = 128

/**
 * Piece layout of the 47 canonical template tiles, one code per tile quadrant (order
 * tl, tr, bl, br). Extracted from the ConnectedTexturesGenerator alignment table, which is
 * derived from the same 47-class partition as MCPatcher's neighbourMap below:
 *   C corner — frame on both outer sides of the quadrant
 *   H edge   — frame on the horizontal outer side only
 *   V edge   — frame on the vertical outer side only
 *   N none   — frame fully removed (interior shows)
 *   T tick   — only the quadrant's outer corner pixel (inner-corner tick)
 */
export const CTM_ALIGN = [
  'CCCC', 'CHCH', 'HHHH', 'HCHC', 'CHVT', 'HCTV',
  'VTVT', 'HHTT', 'TNTT', 'TTTN', 'NTNT', 'NNTT',
  'CCVV', 'CHVN', 'HHNN', 'HCNV', 'VTCH', 'TVHC',
  'TTHH', 'TVTV', 'NTTT', 'TTNT', 'TTNN', 'TNTN',
  'VVVV', 'VNVN', 'NNNN', 'NVNV', 'VTVN', 'HHNT',
  'VNVT', 'HHTN', 'NNNT', 'NNTN', 'TNNT', 'NTTN',
  'VVCC', 'VNCH', 'NNHH', 'NVHC', 'TNHH', 'NVTV',
  'NTHH', 'TVNV', 'NTNN', 'TNNN', 'TTTT',
]

/**
 * The exact MCPatcher TileOverride.CTM neighbourMap: 8 neighbour bits (index) -> template tile
 * (0..46). Ground truth for tile selection; CTM_ALIGN is its art-side equivalent.
 */
export const CTM_NEIGHBOR_MAP = [
  0, 3, 0, 3, 12, 5, 12, 15, 0, 3, 0, 3, 12, 5, 12, 15,
  1, 2, 1, 2, 4, 7, 4, 29, 1, 2, 1, 2, 13, 31, 13, 14,
  0, 3, 0, 3, 12, 5, 12, 15, 0, 3, 0, 3, 12, 5, 12, 15,
  1, 2, 1, 2, 4, 7, 4, 29, 1, 2, 1, 2, 13, 31, 13, 14,
  36, 17, 36, 17, 24, 19, 24, 43, 36, 17, 36, 17, 24, 19, 24, 43,
  16, 18, 16, 18, 6, 46, 6, 21, 16, 18, 16, 18, 28, 9, 28, 22,
  36, 17, 36, 17, 24, 19, 24, 43, 36, 17, 36, 17, 24, 19, 24, 43,
  37, 40, 37, 40, 30, 8, 30, 34, 37, 40, 37, 40, 25, 23, 25, 45,
  0, 3, 0, 3, 12, 5, 12, 15, 0, 3, 0, 3, 12, 5, 12, 15,
  1, 2, 1, 2, 4, 7, 4, 29, 1, 2, 1, 2, 13, 31, 13, 14,
  0, 3, 0, 3, 12, 5, 12, 15, 0, 3, 0, 3, 12, 5, 12, 15,
  1, 2, 1, 2, 4, 7, 4, 29, 1, 2, 1, 2, 13, 31, 13, 14,
  36, 39, 36, 39, 24, 41, 24, 27, 36, 39, 36, 39, 24, 41, 24, 27,
  16, 42, 16, 42, 6, 20, 6, 10, 16, 42, 16, 42, 28, 35, 28, 44,
  36, 39, 36, 39, 24, 41, 24, 27, 36, 39, 36, 39, 24, 41, 24, 27,
  37, 38, 37, 38, 30, 11, 30, 32, 37, 38, 37, 38, 25, 33, 25, 26,
]

/** MCPatcher TileOverride.Horizontal neighbourMap over bits L=1, R=2: none/left/right/both. */
export const HORIZONTAL_NEIGHBOR_MAP = [3, 2, 0, 1]

// ---------------------------------------------------------------------------
// Tile painters
// ---------------------------------------------------------------------------

/**
 * Redraws the vanilla tile as canonical template tile `tile` (0..46). Border pixels are
 * kept/removed per the quadrant piece codes; interior pixels are untouched.
 * clearMode: 'transparent' (glass — removed frame pixels become alpha 0) or
 * 'opaque' (sandstone — removed frame pixels become the adjacent interior pixel, so an
 * opaque block never shows a hole).
 * @returns {{data: Uint8ClampedArray, width: number, height: number}}
 */
export const paintFrame47Tile = (original, tile, clearMode) => {
  const { width, height } = original
  const out = new Uint8ClampedArray(original.data)
  const clear = (x, y) => {
    const i = (y * width + x) * 4
    if (clearMode === 'opaque') {
      // extend the interior: copy the pixel one step inside the tile edge
      const sx = x === 0 ? 1 : x === width - 1 ? width - 2 : x
      const sy = y === 0 ? 1 : y === height - 1 ? height - 2 : y
      const j = (sy * width + sx) * 4
      out[i] = out[j]
      out[i + 1] = out[j + 1]
      out[i + 2] = out[j + 2]
      out[i + 3] = out[j + 3]
    } else {
      out[i] = 0
      out[i + 1] = 0
      out[i + 2] = 0
      out[i + 3] = 0
    }
  }
  const align = CTM_ALIGN[tile]
  if (!align) throw new Error(`bad template tile ${tile}`)
  // quadrant geometry: quadrant q covers an 8px half of the tile on both axes
  for (let q = 0; q < 4; q++) {
    const x0 = (q & 1) !== 0 ? width / 2 : 0
    const y0 = (q & 2) !== 0 ? height / 2 : 0
    const x1 = (q & 1) !== 0 ? width - 1 : width / 2 - 1
    const y1 = (q & 2) !== 0 ? height - 1 : height / 2 - 1
    const horizY = (q & 2) !== 0 ? height - 1 : 0 // outer horizontal side
    const vertX = (q & 1) !== 0 ? width - 1 : 0 // outer vertical side
    const code = align[q]
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const onHoriz = y === horizY
        const onVert = x === vertX
        if (!onHoriz && !onVert) continue // interior of the quadrant — untouched
        let keep
        if (code === 'C') keep = true
        else if (code === 'H') keep = onHoriz
        else if (code === 'V') keep = onVert
        else if (code === 'T') keep = x === vertX && y === horizY // the corner tick
        else keep = false // 'N'
        if (!keep) clear(x, y)
      }
    }
  }
  return { data: out, width, height }
}

/**
 * Redraws the vanilla bookshelf tile as horizontal-method tile `tile` (0..3):
 * 0 = right connected (plank stays left), 1 = both connected (books across the full width),
 * 2 = left connected (plank stays right), 3 = isolated (vanilla). The plank bands
 * (rows 0..rowTop-1 and rowBottom..15) are preserved on every tile; the books band is filled
 * by periodic column replication of the book area (vertical book spines continue seamlessly).
 */
export const paintHorizontalTile = (original, tile, bands = CONFIG.BOOKSHELF_BANDS) => {
  const { width, height } = original
  const out = new Uint8ClampedArray(original.data)
  const { rowTop, rowBottom, colFirst, colLast } = bands
  const bandWidth = colLast - colFirst
  if (tile !== 3 && bandWidth > 0) {
    let xStart, xEnd // books replacement range, inclusive
    if (tile === 0) { xStart = colFirst; xEnd = width - 1 } // right connected: plank on the left
    else if (tile === 1) { xStart = 0; xEnd = width - 1 } // both: books across
    else { xStart = 0; xEnd = colLast - 1 } // left connected: plank on the right
    for (let y = rowTop; y < rowBottom; y++) {
      for (let x = xStart; x <= xEnd; x++) {
        const srcX = colFirst + (((x - colFirst) % bandWidth) + bandWidth) % bandWidth
        const i = (y * width + x) * 4
        const j = (y * width + srcX) * 4
        out[i] = out[j]
        out[i + 1] = out[j + 1]
        out[i + 2] = out[j + 2]
        out[i + 3] = out[j + 3]
      }
    }
  }
  return { data: out, width, height }
}

// ---------------------------------------------------------------------------
// Families
// ---------------------------------------------------------------------------

export const textureBasename = name => {
  const withoutNamespace = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name
  const withoutPrefix = withoutNamespace.replace(/^(block|blocks)\//, '')
  return withoutPrefix.replace(/\.[a-z]+$/, '')
}

/**
 * Builds the CTM family list from CONFIG: {id, basename, type: 'frame47'|'horizontal',
 * baseIndex, ctmOffset}. Families missing from the atlas json are skipped.
 * Atlas json keys are plain texture names WITHOUT the block/ prefix (the mesher strips
 * 'block/'/'blocks/' before querying — mc-assets worldBlockProvider.ts getTextureInfo), but
 * resolution is format-agnostic: exact plain key wins, otherwise basename match.
 */
export const buildFamilies = (atlas, config = CONFIG) => {
  const families = []
  const byBasename = new Map()
  for (const [key, info] of Object.entries(atlas.textures ?? {})) {
    const basename = textureBasename(key)
    if (!byBasename.has(basename) || key === basename) byBasename.set(basename, info)
  }
  const byTile = name => byBasename.get(name)?.tileIndex
  let id = 0
  const push = (basename, type) => {
    const baseIndex = byTile(basename)
    if (baseIndex === undefined || baseIndex >= 4096) return
    families.push({ id: id++, basename, type, baseIndex, ctmOffset: -1 })
  }
  for (const basename of config.CTM_FULL_TARGETS) push(basename, 'frame47')
  for (const basename of config.CTM_HORIZONTAL_TARGETS) push(basename, 'horizontal')
  return families
}

/**
 * Tile choice for one face given the 8-neighbour bit mask. frame47: exact MCPatcher
 * neighbourMap (47 template tiles). horizontal: L/R bits only, side faces only.
 */
export const pickCtmTile = (family, faceId, bits) => {
  if (family.type === 'frame47') return CTM_NEIGHBOR_MAP[bits & 255]
  if (faceId < 2) return -1 // horizontal CTM does not apply to top/bottom faces
  const hBits = (bits & CTM_BIT_L) | ((bits & CTM_BIT_R) >> 3)
  return HORIZONTAL_NEIGHBOR_MAP[hBits]
}

// ---------------------------------------------------------------------------
// Static base patch (v0.2, kept for panes/legacy geometry)
// ---------------------------------------------------------------------------

export const isFramedTransparentTile = (imageData, config = CONFIG) => {
  const { data, width, height } = imageData
  const alphaAt = i => data[i * 4 + 3]
  const isVisible = i => alphaAt(i) > config.FRAME_ALPHA_THRESHOLD
  const isSolid = i => alphaAt(i) >= config.TILE_SOLID_ALPHA_THRESHOLD
  let framePixels = 0
  let frameVisible = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x !== 0 && y !== 0 && x !== width - 1 && y !== height - 1) continue
      framePixels++
      if (isVisible(y * width + x)) frameVisible++
    }
  }
  let interiorPixels = 0
  let interiorSolid = 0
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      interiorPixels++
      if (isSolid(y * width + x)) interiorSolid++
    }
  }
  if (framePixels === 0 || interiorPixels === 0) return false
  return frameVisible / framePixels >= config.MIN_FRAME_COVERAGE && interiorSolid / interiorPixels <= config.MAX_SOLID_INTERIOR_RATIO
}

export const clearTileFrame = (imageData, depth = 1) => {
  const { data, width, height } = imageData
  let changed = 0
  const clear = index => {
    if (data[index * 4 + 3] !== 0) {
      data[index * 4 + 3] = 0
      changed++
    }
  }
  for (let d = 0; d < depth; d++) {
    const xStart = d
    const yStart = d
    const xEnd = width - 1 - d
    const yEnd = height - 1 - d
    if (xStart > xEnd || yStart > yEnd) break
    for (let x = xStart; x <= xEnd; x++) {
      clear(yStart * width + x)
      clear(yEnd * width + x)
    }
    for (let y = yStart; y <= yEnd; y++) {
      clear(y * width + xStart)
      clear(y * width + xEnd)
    }
  }
  return changed > 0
}

// ---------------------------------------------------------------------------
// Atlas patching: extended canvas (vanilla top half + CTM tiles below)
// ---------------------------------------------------------------------------

/**
 * The browser's ctx.putImageData rejects plain {data,width,height} pixel objects — it requires a
 * real ImageData instance. Converts pixel objects for canvas writes; passes through unchanged in
 * environments without the ImageData global (tests use their own compatible fake).
 */
const asImageData = pixels => (typeof ImageData === 'function'
  ? new ImageData(pixels.data, pixels.width, pixels.height)
  : pixels)

const createCanvas = (width, height) => {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height)
  const el = document.createElement('canvas')
  el.width = width
  el.height = height
  return el
}

/**
 * Builds the CTM textures: the SAME-SIZE atlas canvas with the static base patch (v0.2
 * frameless glass for panes/legacy — same size keeps the legacy normalized UVs valid), plus a
 * SEPARATE CTM canvas holding the generated tiles (appended below nothing — its own texture, so
 * the shared atlas texture keeps its vanilla dimensions and both the legacy path and the cube
 * shader's textureSize-derived tilesPerRow stay correct).
 * Returns { canvas, ctmCanvas, families (with ctmOffset), ctmBase, basePatched, totalCtmTiles }
 * or null when the atlas is not ready (transient) / { error: 'no-targets' } (permanent).
 * blocksAtlasJson is NOT touched — the mesher keeps assigning vanilla base tiles.
 */
const patchAtlas = (resources, config = CONFIG) => {
  const atlas = resources?.blocksAtlasJson
  const sourceImage = resources?.blocksAtlasImage
  if (!atlas?.textures || !sourceImage) return null

  const canvas = createCanvas(atlas.width, atlas.height)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(/** @type {any} */ (sourceImage), 0, 0)

  const families = buildFamilies(atlas, config)
  if (families.length === 0) {
    return { error: 'no-targets' }
  }
  const tilesPerRow = Math.ceil(atlas.width / config.VANILLA_TILE_SIZE)
  const ctmBase = tilesPerRow * Math.ceil(atlas.height / config.VANILLA_TILE_SIZE)
  const tileRect = (tileIndex, w) => ({
    x: (tileIndex % w) * config.VANILLA_TILE_SIZE,
    y: Math.floor(tileIndex / w) * config.VANILLA_TILE_SIZE,
  })
  // Original tile pixels (read BEFORE any modification) are the source for every generated tile.
  const originalTile = basename => {
    const key = Object.keys(atlas.textures).find(k => textureBasename(k) === basename)
    if (!key) return null
    const { x, y } = tileRect(atlas.textures[key].tileIndex, tilesPerRow)
    return ctx.getImageData(x, y, config.VANILLA_TILE_SIZE, config.VANILLA_TILE_SIZE)
  }
  // snapshot family sources BEFORE the static base patch clears the base glass frames
  const familyOriginals = new Map()
  for (const family of families) familyOriginals.set(family, originalTile(family.basename))

  // Static base patch (v0.2): frameless glass-family tiles for panes and the legacy path.
  const basePatched = []
  for (const name of Object.keys(atlas.textures)) {
    const basename = textureBasename(name)
    if (!config.STATIC_CLEAR_FRAME.includes(basename)) continue
    const info = atlas.textures[name]
    const { x, y } = tileRect(info.tileIndex, tilesPerRow)
    const imageData = ctx.getImageData(x, y, config.VANILLA_TILE_SIZE, config.VANILLA_TILE_SIZE)
    if (!isFramedTransparentTile(imageData)) continue
    if (clearTileFrame(imageData)) {
      ctx.putImageData(imageData, x, y)
      basePatched.push(name)
    }
  }

  // Generated CTM tiles in their own canvas (power-of-two height for mipmapped textures).
  const totalTiles = families.reduce((n, f) => n + (f.type === 'frame47' ? CTM_ALIGN.length : HORIZONTAL_NEIGHBOR_MAP.length), 0)
  const ctmCols = tilesPerRow
  const ctmRowsNeeded = Math.ceil(totalTiles / ctmCols)
  let ctmHeight = 16
  while (ctmHeight < ctmRowsNeeded * config.VANILLA_TILE_SIZE) ctmHeight *= 2
  const ctmCanvas = createCanvas(atlas.width, ctmHeight)
  const ctmCtx = ctmCanvas.getContext('2d')
  let offset = 0
  for (const family of families) {
    const original = familyOriginals.get(family)
    if (!original) continue
    family.ctmOffset = offset
    if (family.type === 'frame47') {
      const clearMode = /glass$/.test(family.basename) ? 'transparent' : 'opaque'
      for (let t = 0; t < CTM_ALIGN.length; t++) {
        const { x, y } = tileRect(offset + t, ctmCols)
        ctmCtx.putImageData(asImageData(paintFrame47Tile(original, t, clearMode)), x, y)
      }
      offset += CTM_ALIGN.length
    } else {
      for (let t = 0; t < HORIZONTAL_NEIGHBOR_MAP.length; t++) {
        const { x, y } = tileRect(offset + t, ctmCols)
        ctmCtx.putImageData(asImageData(paintHorizontalTile(original, t, config.BOOKSHELF_BANDS)), x, y)
      }
      offset += HORIZONTAL_NEIGHBOR_MAP.length
    }
  }
  return { canvas, ctmCanvas, families, ctmBase, basePatched, totalCtmTiles: offset }
}

// ---------------------------------------------------------------------------
// Face map: block position -> family per faceId (6 faceIds x 5 bits, 0 = no face)
// ---------------------------------------------------------------------------

const NEIGHBOR_SECTIONS = (() => {
  const offsets = []
  for (let dx = -1; dx <= 1; dx++)
    for (let dy = -1; dy <= 1; dy++)
      for (let dz = -1; dz <= 1; dz++)
        if (dx !== 0 || dy !== 0 || dz !== 0) offsets.push([dx, dy, dz])
  return offsets
})()

/** Packs (familyId+1) for one faceId into a cell value (5 bits per faceId, 30 bits total). */
const packFace = (cell, faceId, familyId) => cell | ((familyId + 1) << (5 * faceId))
/** Reads the family id present at (cell, faceId): -1 when the cell has no such face. */
const cellFaceFamily = (cell, faceId) => ((cell >>> (5 * faceId)) & 31) - 1

/**
 * Builds (or returns the cached) "local position -> packed cell" map for a section. Depends
 * only on the section's own words + slot range, so {start, count} is a sufficient cache key.
 */
const ensureFaceMap = (state, key) => {
  const slot = state.globalBuffer.getSectionSlot(key)
  if (!slot) return null
  const cached = state.faceMaps.get(key)
  if (cached && cached.start === slot.start && cached.count === slot.count) return cached.map
  const w0 = state.words.w0
  const w2 = state.words.w2
  const w3 = state.words.w3
  if (!w0 || !w2 || !w3) return null
  const map = new Uint32Array(4096)
  for (let i = slot.start; i < slot.start + slot.count; i++) {
    const face = decodeFace(w0[i], w2[i], w3[i])
    if (face.isEmpty) continue
    const familyId = state.tileIndexToFamily.get(face.texIndex)
    if (familyId === undefined) continue
    const localKey = localKeyOf(face.lx, face.ly, face.lz)
    map[localKey] = packFace(map[localKey], face.faceId, familyId)
  }
  state.faceMaps.set(key, { start: slot.start, count: slot.count, map })
  return map
}

/**
 * True when the cell at face.world + offset has a DRAWN face with the same faceId belonging to
 * the same CTM family (user rule: connect strictly along visible same-family faces, never
 * through a culled face — a bookshelf against a stone wall stays framed).
 */
const familyFaceAt = (state, family, face, dx, dy, dz) => {
  const wx = face.world[0] + dx
  const wy = face.world[1] + dy
  const wz = face.world[2] + dz
  const sX = Math.floor(wx / 16)
  const sY = Math.floor(wy / 16)
  const sZ = Math.floor(wz / 16)
  const nMap = ensureFaceMap(state, sectionKeyOf(sX, sY, sZ))
  if (!nMap) return false
  const cell = nMap[localKeyOf(wx - sX * 16, wy - sY * 16, wz - sZ * 16)]
  if (cell === undefined) return false
  return cellFaceFamily(cell, face.faceId) === family.id
}

/**
 * 8-neighbour bit mask (CTM_BIT_*) for one face: the cells around it IN ITS OWN PLANE, i.e. the
 * 8 combinations of the face's left/right/top/bottom world directions (EDGE_DIRS).
 */
export const computeNeighborBits = (state, family, face) => {
  const dirs = EDGE_DIRS[face.faceId] ?? EDGE_DIRS[0]
  const [L, R, T, B] = dirs
  const at = (dx, dy, dz) => familyFaceAt(state, family, face, dx, dy, dz)
  let bits = 0
  if (at(L[0], L[1], L[2])) bits |= CTM_BIT_L
  if (at(L[0] + B[0], L[1] + B[1], L[2] + B[2])) bits |= CTM_BIT_BL
  if (at(B[0], B[1], B[2])) bits |= CTM_BIT_B
  if (at(B[0] + R[0], B[1] + R[1], B[2] + R[2])) bits |= CTM_BIT_BR
  if (at(R[0], R[1], R[2])) bits |= CTM_BIT_R
  if (at(R[0] + T[0], R[1] + T[1], R[2] + T[2])) bits |= CTM_BIT_TR
  if (at(T[0], T[1], T[2])) bits |= CTM_BIT_T
  if (at(T[0] + L[0], T[1] + L[1], T[2] + L[2])) bits |= CTM_BIT_TL
  return bits
}

// ---------------------------------------------------------------------------
// a_ctm attribute (one uint32 per face instance; 0 = vanilla tile)
// ---------------------------------------------------------------------------

/** Creates/grows the mod's a_ctm attribute to match a_w0 (GBB recreates attributes on grow). */
const ensureCtmAttribute = () => {
  const geo = state.globalBuffer.mesh.geometry
  const w0 = geo.getAttribute('a_w0')
  if (!w0) return null
  let attr = geo.getAttribute('a_ctm')
  if (!attr || attr.array.length !== w0.array.length) {
    const arr = new Uint32Array(w0.array.length)
    if (attr) arr.set(attr.array.subarray(0, Math.min(attr.array.length, arr.length)))
    attr = new /** @type {any} */ (w0.constructor)(arr, 1)
    if (w0.usage !== undefined) attr.setUsage(w0.usage)
    geo.setAttribute('a_ctm', attr)
  }
  return attr
}

/** Marks an a_ctm index range for GPU upload (same mechanism GBB uses for w0..w3). */
const uploadCtmRange = (attr, start, end) => {
  try {
    attr.clearUpdateRanges()
    attr.addUpdateRange(start, end - start + 1)
    attr.needsUpdate = true
  } catch {
    attr.needsUpdate = true
  }
}

/**
 * Recomputes the a_ctm word of every face of one section: CTM faces get
 * family.ctmOffset + templateTile + 1, everything else (including stale entries from freed
 * slots) gets 0. Returns the merged changed index range or null.
 */
const rewriteSection = (state, key) => {
  const slot = state.globalBuffer.getSectionSlot(key)
  if (!slot) return null
  const myMap = ensureFaceMap(state, key)
  if (!myMap) return null
  const attr = state.ctmAttr
  if (!attr) return null
  const w0 = state.words.w0
  const w2 = state.words.w2
  const w3 = state.words.w3
  const arr = attr.array
  let changedStart = -1
  let changedEnd = -1
  for (let i = slot.start; i < slot.start + slot.count; i++) {
    let value = 0
    const face = decodeFace(w0[i], w2[i], w3[i])
    if (!face.isEmpty) {
      const familyId = state.tileIndexToFamily.get(face.texIndex)
      if (familyId !== undefined) {
        const family = state.families[familyId]
        const bits = computeNeighborBits(state, family, face)
        const tile = pickCtmTile(family, face.faceId, bits)
        if (tile >= 0) value = family.ctmOffset + tile + 1
      }
    }
    if (arr[i] !== value) {
      arr[i] = value
      if (changedStart < 0) changedStart = i
      changedEnd = i
    }
  }
  if (changedStart < 0) return null
  return { start: changedStart, end: changedEnd }
}

/** Zeros the a_ctm entries of a face range (slot released/moved — prevents stale reuse). */
const clearCtmRange = (start, count) => {
  const attr = state.ctmAttr
  if (!attr) return
  let changed = false
  const arr = attr.array
  for (let i = start; i < start + count; i++) {
    if (arr[i] !== 0) { arr[i] = 0; changed = true }
  }
  if (changed) trackCtmChange(start, start + count - 1)
}

/** Merges an index range into the per-frame a_ctm upload range. */
const trackCtmChange = (start, end) => {
  if (!state.ctmDirty) state.ctmDirty = { start, end }
  else {
    state.ctmDirty.start = Math.min(state.ctmDirty.start, start)
    state.ctmDirty.end = Math.max(state.ctmDirty.end, end)
  }
}

// ---------------------------------------------------------------------------
// Cube shader patch: one attribute declaration + one tile remap line
// ---------------------------------------------------------------------------

const SHADER_ATTR_ANCHOR = 'layout(location = 3) in uint a_w3;'
const SHADER_INDEX_ANCHOR = 'v_texIndex = int(a_w2 & 0xFFFu);'
const SHADER_SAMPLER_ANCHOR = 'uniform sampler2D u_atlas;'
const SHADER_FETCH_ANCHOR = 'vec4 baseColor = texelFetch(u_atlas, texel, 0);'

const patchVertexShader = source => source
  .replace(SHADER_ATTR_ANCHOR, `${SHADER_ATTR_ANCHOR}\nlayout(location = 4) in uint a_ctm;`)
  .replace(SHADER_INDEX_ANCHOR, `${SHADER_INDEX_ANCHOR}\n  if (a_ctm != 0u) v_texIndex = ${state.ctmBase - 1} + int(a_ctm);`)

const patchFragmentShader = source => source
  .replace(SHADER_SAMPLER_ANCHOR, `${SHADER_SAMPLER_ANCHOR}\nuniform sampler2D u_ctmAtlas;`)
  .replace(SHADER_FETCH_ANCHOR, `vec4 baseColor = v_texIndex >= ${state.ctmBase}\n        ? texelFetch(u_ctmAtlas, ivec2((v_texIndex - ${state.ctmBase}) % tilesPerRow, (v_texIndex - ${state.ctmBase}) / tilesPerRow) * 16 + clamp(ivec2(v_uv * 16.0), ivec2(0), ivec2(15)), 0)\n        : texelFetch(u_atlas, texel, 0);`)

/** Copies the atlas texture's sampling properties onto the CTM texture (flipY is critical). */
const copyTextureProps = (target, source) => {
  for (const prop of ['magFilter', 'minFilter', 'wrapS', 'wrapT', 'generateMipmaps', 'flipY', 'colorSpace', 'premultiplyAlpha', 'unpackAlignment', 'anisotropy']) {
    if (source?.[prop] !== undefined) {
      try { target[prop] = source[prop] } catch {}
    }
  }
}

/**
 * Patches the shared cube material: vertex shader reads a_ctm and redirects v_texIndex to
 * CTM tiles; fragment shader fetches CTM tiles from the separate u_ctmAtlas texture. The
 * shared atlas texture keeps its vanilla dimensions — the legacy path is untouched.
 */
const installShaderPatch = () => {
  if (!state.ctmBase) return false
  const mat = state.worldRenderer?.chunkMeshManager?.cubeShaderMaterial
  if (!mat?.vertexShader || !mat?.fragmentShader) return false
  if (state.shaderPatchedFor === mat && state.shaderCtmBase === state.ctmBase) return true
  const vertexSource = state.shaderPatchedFor === mat ? state.originalVertexShader : mat.vertexShader
  const fragmentSource = state.shaderPatchedFor === mat ? state.originalFragmentShader : mat.fragmentShader
  if (!vertexSource.includes(SHADER_ATTR_ANCHOR) || !vertexSource.includes(SHADER_INDEX_ANCHOR) ||
      !fragmentSource.includes(SHADER_SAMPLER_ANCHOR) || !fragmentSource.includes(SHADER_FETCH_ANCHOR)) {
    if (!state.shaderWarned) {
      state.shaderWarned = true
      console.warn(`${TAG} cube shader anchors not found — per-position CTM disabled, static base patch only`)
    }
    return false
  }
  if (!state.originalVertexShader) state.originalVertexShader = vertexSource
  if (!state.originalFragmentShader) state.originalFragmentShader = fragmentSource
  mat.vertexShader = patchVertexShader(state.originalVertexShader)
  mat.fragmentShader = patchFragmentShader(state.originalFragmentShader)
  if (state.ctmTexture) mat.uniforms.u_ctmAtlas = { value: state.ctmTexture }
  state.shaderPatchedFor = mat
  state.shaderCtmBase = state.ctmBase
  mat.needsUpdate = true
  return true
}

const uninstallShaderPatch = () => {
  const mat = state?.shaderPatchedFor
  if (mat && state.originalVertexShader) mat.vertexShader = state.originalVertexShader
  if (mat && state.originalFragmentShader) mat.fragmentShader = state.originalFragmentShader
  if (mat) {
    delete mat.uniforms.u_ctmAtlas
    mat.needsUpdate = true
  }
  if (state) {
    state.shaderPatchedFor = null
    state.shaderCtmBase = null
  }
}

// ---------------------------------------------------------------------------
// Per-frame sync
// ---------------------------------------------------------------------------

/**
 * Recomputes CTM words for every section whose slots changed. Returns the merged changed word
 * range (global buffer indices) or null when nothing changed.
 */
const syncSections = () => {
  // re-patch when the client replaced the atlas texture (updateAssetsData / resource pack)
  const { texture } = resolveRendererObjects(state.worldRenderer)
  if (texture && (texture !== state.atlasPatchedFor || !state.patchedCanvas)) applyAtlasPatch()

  const gbb = state.globalBuffer
  if (!gbb?.forEachSectionSlot || !gbb.getSectionSlot || !state.patchedCanvas) return
  state.words.w0 = gbb.mesh.geometry.getAttribute('a_w0')?.array
  state.words.w2 = gbb.mesh.geometry.getAttribute('a_w2')?.array
  state.words.w3 = gbb.mesh.geometry.getAttribute('a_w3')?.array
  if (!state.words.w0 || !state.words.w2 || !state.words.w3) return
  state.ctmAttr = ensureCtmAttribute()
  if (!state.ctmAttr) return
  installShaderPatch()

  // 1. diff section slots; zero the a_ctm of released ranges so slot reuse cannot go stale
  const seen = new Set()
  gbb.forEachSectionSlot((key, slot) => {
    seen.add(key)
    const prev = state.sectionSlotsSeen.get(key)
    if (!prev || prev.start !== slot.start || prev.count !== slot.count) {
      if (prev) clearCtmRange(prev.start, prev.count)
      state.sectionSlotsSeen.set(key, { start: slot.start, count: slot.count })
      markForRewrite(key)
    }
  })
  for (const key of [...state.sectionSlotsSeen.keys()]) {
    if (!seen.has(key)) {
      const prev = state.sectionSlotsSeen.get(key)
      if (prev) clearCtmRange(prev.start, prev.count)
      state.sectionSlotsSeen.delete(key)
      state.faceMaps.delete(key)
      markNeighborsForRewrite(key)
    }
  }

  // 2. budgeted face-map prebuild for the rewrite queue
  let mapsBuilt = 0
  for (const key of state.rewriteQueue) {
    if (mapsBuilt >= CONFIG.MAP_SECTIONS_PER_FRAME) break
    if (!state.sectionSlotsSeen.has(key)) continue
    if (ensureFaceMap(state, key) !== null) mapsBuilt++
  }

  // 3. budgeted rewrites (order: new/remeshed sections first — insertion order of the Set)
  let rewritten = 0
  const deferred = []
  for (const key of state.rewriteQueue) {
    if (rewritten >= CONFIG.REWRITE_SECTIONS_PER_FRAME) {
      deferred.push(key)
      continue
    }
    state.rewriteQueue.delete(key)
    if (!state.sectionSlotsSeen.has(key)) continue
    const changed = rewriteSection(state, key)
    rewritten++
    if (changed) trackCtmChange(changed.start, changed.end)
  }
  for (const key of deferred) state.rewriteQueue.add(key)

  // 4. upload the a_ctm ranges touched this frame (mirrors GBB's partial upload)
  if (state.ctmDirty) {
    uploadCtmRange(state.ctmAttr, state.ctmDirty.start, state.ctmDirty.end)
    state.ctmDirty = null
  }

  if (CONFIG.DEBUG_LOGS && rewritten > 0 && state.logThrottle !== state.frameCount) {
    state.logThrottle = state.frameCount
    console.log(`${TAG} frame ${state.frameCount}: face maps built ${mapsBuilt}, sections rewritten ${rewritten}, queue left ${state.rewriteQueue.size}`)
  }
}

const markForRewrite = key => {
  state.rewriteQueue.add(key)
  markNeighborsForRewrite(key)
}

const markNeighborsForRewrite = key => {
  const [sx, sy, sz] = key.split(',').map(Number)
  if ([sx, sy, sz].some(Number.isNaN)) return
  for (const [dx, dy, dz] of NEIGHBOR_SECTIONS) {
    state.rewriteQueue.add(sectionKeyOf(sx + dx, sy + dy, sz + dz))
  }
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

const resolveRendererObjects = worldRenderer => {
  const cm = worldRenderer?.chunkMeshManager
  const gbb = cm?.globalBlockBuffer
  return { cm, gbb, texture: cm?.material?.map ?? worldRenderer?.material?.map }
}

const installFrameWrapper = () => {
  const documentRenderer = globalThis.documentRenderer
  if (!documentRenderer?.render) {
    console.warn(`${TAG} documentRenderer not found, per-frame sync disabled`)
    return false
  }
  if (state.renderWrapperInstalled) return true
  const originalRender = documentRenderer.render
  state.originalRender = originalRender
  documentRenderer.render = function (sizeChanged) {
    if (state) {
      state.frameCount++
      try {
        syncSections()
      } catch (err) {
        console.error(`${TAG} sync failed:`, err)
      }
    }
    originalRender.call(this, sizeChanged)
  }
  state.renderWrapperInstalled = true
  return true
}

const uninstallFrameWrapper = () => {
  const documentRenderer = globalThis.documentRenderer
  if (state?.renderWrapperInstalled && documentRenderer && state.originalRender) {
    documentRenderer.render = state.originalRender
  }
  if (state) state.renderWrapperInstalled = false
}

const resetState = worldRenderer => {
  const { gbb, texture } = resolveRendererObjects(worldRenderer)
  state = {
    worldRenderer,
    globalBuffer: gbb,
    texture,
    originalTextureImage: texture?.image ?? null,
    atlasPatchedFor: null,
    patchedCanvas: null,
    ctmBase: null,
    ctmTexture: null,
    originalFragmentShader: null,
    families: [],
    tileIndexToFamily: new Map(),
    faceMaps: new Map(),
    sectionSlotsSeen: new Map(),
    rewriteQueue: new Set(),
    words: { w0: null, w2: null, w3: null },
    ctmAttr: null,
    ctmDirty: null,
    originalVertexShader: null,
    shaderPatchedFor: null,
    shaderCtmBase: null,
    shaderWarned: false,
    frameCount: 0,
    logThrottle: -1,
    renderWrapperInstalled: false,
    originalRender: null,
  }
}

/**
 * Patches the atlas (CTM tiles + static base patch) and swaps it into the live texture. The
 * texture object is NOT persisted back into resources — updateAssetsData rebuilds from the
 * vanilla image and the per-frame sync re-patches onto the new texture.
 */
const applyAtlasPatch = () => {
  const rm = state.worldRenderer?.resourcesManager
  const resources = rm?.currentResources
  const { texture } = resolveRendererObjects(state.worldRenderer)
  if (!resources?.blocksAtlasJson || !resources?.blocksAtlasImage || !texture) return
  if ((resources.blocksAtlasJson.tileSize ?? CONFIG.VANILLA_TILE_SIZE) !== CONFIG.VANILLA_TILE_SIZE) {
    // permanent for this texture: the cube shader hardcodes 16px tiles — stop retrying
    console.warn(`${TAG} atlas tileSize ${resources.blocksAtlasJson.tileSize} != 16 — CTM skipped`)
    state.atlasPatchedFor = texture
    return
  }
  let patch = null
  try {
    patch = patchAtlas(resources)
  } catch (err) {
    // an unexpected patch error repeats every frame while the sync retries — cap the attempts
    state.patchFailCount = (state.patchFailCount ?? 0) + 1
    if (state.patchFailCount <= 3) console.error(`${TAG} atlas patch failed (attempt ${state.patchFailCount}):`, err)
    if (state.patchFailCount === 4) {
      console.error(`${TAG} atlas patch keeps failing — CTM disabled for this texture`)
      state.atlasPatchedFor = texture
    }
    return
  }
  state.patchFailCount = 0
  if (!patch) return // transient (json/image not ready) — retried on the next frame
  if (patch.error) {
    // permanent for this texture — mark it patched to stop the per-frame retry
    console.warn(`${TAG} ${patch.error === 'no-targets' ? 'no CTM target textures found in the atlas json' : patch.error} — CTM disabled`)
    state.atlasPatchedFor = texture
    return
  }
  state.families = patch.families
  state.tileIndexToFamily = new Map(patch.families.map(f => [f.baseIndex, f.id]))
  state.ctmBase = patch.ctmBase
  state.patchedCanvas = patch.canvas
  state.atlasPatchedFor = texture
  if (!state.originalTextureImage) state.originalTextureImage = texture.image
  // same-size atlas canvas (static base patch only — legacy UVs stay valid)
  texture.image = /** @type {any} */ (patch.canvas)
  texture.needsUpdate = true
  // separate CTM texture (a THREE texture of the same class, sampling props copied — flipY!)
  if (!state.ctmTexture) {
    const Ctor = /** @type {any} */ (texture.constructor)
    state.ctmTexture = new Ctor(patch.ctmCanvas)
    copyTextureProps(state.ctmTexture, texture)
  } else {
    state.ctmTexture.image = patch.ctmCanvas
  }
  state.ctmTexture.needsUpdate = true
  if (state.shaderPatchedFor) state.shaderPatchedFor.uniforms.u_ctmAtlas = { value: state.ctmTexture }
  state.shaderWarned = false
  // sections meshed before this patch carry stale a_ctm offsets — schedule a full rescan
  for (const key of state.sectionSlotsSeen.keys()) markForRewrite(key)
  console.log(`${TAG} atlas patched: ${patch.families.length} CTM families, ${patch.totalCtmTiles} generated tiles ` +
    `(ctmBase ${patch.ctmBase}, ctm texture ${patch.ctmCanvas.width}x${patch.ctmCanvas.height})` +
    (patch.basePatched.length ? `, static frame removal: ${patch.basePatched.length} tiles` : ''))
}

/**
 * Deep inspection (inherited from the original base of this mod).
 * @param {any} worldRenderer
 */
const logWorldDebug = worldRenderer => {
  if (!CONFIG.DEBUG_LOGS) return
  try {
    console.groupCollapsed(`${TAG} world inspection`)
    const rm = worldRenderer?.resourcesManager
    const { cm, gbb } = resolveRendererObjects(worldRenderer)
    console.log('chunkMeshManager:', cm)
    console.log('globalBlockBuffer:', gbb)
    console.log('shader cubes enabled:', cm?.isShaderCubesGpuEnabled?.() ?? 'unknown')
    const atlas = rm?.currentResources?.blocksAtlasJson
    if (atlas) {
      console.log(`live atlas: ${atlas.width}x${atlas.height}, tileSize ${atlas.tileSize}, ${Object.keys(atlas.textures).length} textures`)
    }
    console.log('CTM families:', state?.families?.map(f => `${f.basename}(${f.type}, offset:${f.ctmOffset})`))
    console.groupEnd()
  } catch (err) {
    console.error(`${TAG} inspection error:`, err)
  }
}

/**
 * Main hook. The client rethrows sync errors from mod hooks (callModsMethod), which would
 * break world loading — everything is wrapped defensively here.
 * @param {any} worldRenderer
 */
export const worldReady = async worldRenderer => {
  try {
    if (state && state.worldRenderer === worldRenderer) return
    uninstallFrameWrapper()
    resetState(worldRenderer)
    installFrameWrapper()
    applyAtlasPatch()
    logWorldDebug(worldRenderer)
  } catch (err) {
    console.error(`${TAG} worldReady failed:`, err)
  }
}

/**
 * Called by the client (clientMods.ts) when the user disables the mod — zeroes a_ctm,
 * restores the shader sources, removes the u_ctmAtlas uniform and the vanilla atlas image.
 */
export const deactivate = () => {
  if (!state) return
  try {
    uninstallFrameWrapper()
    if (state.ctmAttr) {
      state.ctmAttr.array.fill(0)
      state.ctmAttr.needsUpdate = true
    }
    uninstallShaderPatch()
    const currentTexture = resolveRendererObjects(state.worldRenderer).texture ?? state.texture
    if (currentTexture && state.originalTextureImage) {
      currentTexture.image = state.originalTextureImage
      currentTexture.needsUpdate = true
    }
    console.log(`${TAG} deactivated, atlas and shader restored`)
  } catch (err) {
    console.error(`${TAG} deactivate failed:`, err)
  }
  state = null
}

/** Test-only escape hatch: current mod state (null when inactive). */
export const _getState = () => state


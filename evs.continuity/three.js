//@ts-check
/**
 * Continuity-CTM — REAL connected textures with neighbour checking for minecraft-web-client,
 * three.js backend. Targets: glass, stained glass (16 colors), bookshelves, sandstone.
 *
 * Format: mcraft-client-mods (https://github.com/zardoy/mcraft-client-mods) — threeJsBackend mod.
 *
 * v0.3.2 — fix putImageData: the browser canvas requires real ImageData instances, the variant painters returned plain pixel objects (tests passed only because the test fake accepted them). Also caps patch retry attempts so one failing patch cannot spam the console every frame.
 * v0.3.1 — fix atlas texture resolution: the live client's blocksAtlasJson uses plain texture
 * names without the `block/` prefix (mc-assets worldBlockProvider.ts strips `block/`/`blocks/`
 * before querying), so the v0.3.0 `block/<name>` lookups found no families and CTM stayed
 * disabled. Resolution is now basename-based (exact plain key wins); a permanently unusable
 * atlas no longer re-logs every frame.
 * v0.3.0 — per-position CTM. No shader patching at all; two ingredients:
 *
 * 1. ATLAS VARIANTS. The block atlas grid has free 16px cells (the packer never fills the
 *    power-of-2 canvas completely). The mod draws CTM variants into those free cells:
 *      - glass family (glass + 16 stained glass): 16 variants each; variant M (4 bits, one per
 *        tile edge: left/right/top/bottom) is the vanilla tile with the frame removed exactly on
 *        the connected edges (a corner pixel is cleared only when BOTH its edges connect);
 *      - bookshelf / sandstone / red_sandstone: 1 extra variant each — the clean band stretched
 *        over the whole tile (used when blocks stack vertically).
 *    Variant 0 of a glass family = the untouched vanilla tile, so isolated blocks keep their
 *    vanilla frame. The base glass tile is still frame-removed (legacy path / glass panes reuse
 *    it, same as v0.2). blocksAtlasJson is NOT touched — the mesher keeps assigning base tiles.
 *
 * 2. TEXINDEX REWRITE. Full cubes render through the instanced shader-cube path
 *    (GlobalBlockBuffer: 4 words per face, fragment shader picks the tile via
 *    `v_texIndex = int(a_w2 & 0xFFFu)`). The mod decodes each face (section + local pos +
 *    faceId + texIndex), computes the neighbour mask, and rewrites the 12-bit texIndex to the
 *    matching variant slot. Uploads piggyback on the renderer's own dirty-range pipeline:
 *    for not-yet-uploaded faces the rewrite lands before uploadDirtyRange runs, for already
 *    uploaded ranges the mod pushes into the same pendingRanges queue the renderer consumes.
 *
 * NEIGHBOURS (the part that makes this real CTM) come from the face buffer itself — no world
 * data is reachable from the graphics backend, but faces are: the mod builds a per-section map
 * "block position -> (CTM family bits | present face ids)" from the same words. Connection rules:
 *      - rule (a), exact for glass: the mesher culls a transparent block's face only when the
 *        neighbour is the identical block (wasm-mesher/src/mesher.rs: `cull_identical &&
 *        neighbor_state == block_state`; glass/stained glass are in cullIdenticalBlocks and
 *        transparent). So if my block has NO drawn face towards direction D, the block at D is
 *        the same block -> connect.
 *      - rule (b), best effort for opaque targets (bookshelf/sandstone): connect when the
 *        neighbour position carries a drawn face of the same texture family (an occluding
 *        neighbour's face towards me is culled, but any of its other visible faces still
 *        identifies it).
 *    Edge->world-direction mapping per faceId is derived from the cube shader's FACE_UV_TERMS +
 *    BASE/DU/DV tables (cubeBlockShader.ts) — single source of truth for both sides.
 *
 * Hooks (graphicsBackendBase.ts -> callModsMethod): worldReady(worldRenderer), deactivate().
 * The per-frame sync wraps documentRenderer.render the same way the backend itself does.
 *
 * Limitations:
 *   - Needs the shader-cube path (config `shaderCubeBlocks`, active whenever the WASM mesher
 *     is). Without it the mod falls back to v0.2 static behaviour only (frameless glass +
 *     stretched bands are NOT applied without variants... actually the static base patch still
 *     runs, band stretching does not — see applyAtlasPatch).
 *   - Glass fully enclosed by glass on all sides has no drawn faces and cannot be detected by
 *     rule (b); rule (a) covers exactly those directions where a face of mine is missing, which
 *     is the case that matters visually.
 *   - Glass panes are legacy-path geometry (not full cubes) — their flat faces use the frameless
 *     base tile (v0.2 look), not per-position variants.
 *   - If the atlas has fewer free cells than needed, the lowest-priority families are skipped
 *     (logged) and keep their vanilla base tile.
 *   - Resource pack swap: the client recreates the atlas texture; the per-frame sync detects
 *     the new texture object and re-applies variants for the new atlas.
 */

const STAINED_GLASS_COLORS = [
  'white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink',
  'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'black', 'red',
]

export const CONFIG = {
  /** Extra console output (atlas inspection, throttled per-frame sync stats). */
  DEBUG_LOGS: true,
  /** Texture basenames whose vanilla tile gets the static frame-removal (panes/legacy benefit). */
  STATIC_CLEAR_FRAME: ['glass', ...STAINED_GLASS_COLORS.map(c => `${c}_stained_glass`)],
  /** Band CTM families: basename -> [yStart, yEnd] of the clean band (16px tile coords). */
  BAND_FAMILIES: {
    bookshelf: [2, 13], // drop the oak planks border, keep the books band -> continuous book wall
    sandstone: [3, 13], // drop the carved top/bottom edges
    red_sandstone: [3, 13],
  },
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
  /** Hard cap for variant tile indices (texIndex is 12 bits). */
  MAX_TILE_INDEX: 4095,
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

/** Mask bit per tile edge (image space). */
export const EDGE_LEFT = 1
export const EDGE_RIGHT = 2
export const EDGE_TOP = 4
export const EDGE_BOTTOM = 8
export const EDGE_ALL = 15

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

/**
 * Builds the CTM family list from CONFIG: {id, basename, type: 'frame'|'band', baseIndex,
 * band?, slots: number[]}. Families missing from the atlas json are skipped.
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
  for (const basename of config.STATIC_CLEAR_FRAME) {
    const baseIndex = byTile(basename)
    if (baseIndex === undefined) continue
    families.push({ id: id++, basename, type: 'frame', baseIndex, slots: [] })
  }
  for (const [basename, band] of Object.entries(config.BAND_FAMILIES)) {
    const baseIndex = byTile(basename)
    if (baseIndex === undefined) continue
    families.push({ id: id++, basename, type: 'band', baseIndex, band, slots: [] })
  }
  return families
}

/**
 * Free 16px cells of the atlas grid: every tile NOT covered by any texture rect (u, v, su, sv).
 * Animated strips and non-square textures are covered by their rect. Candidate indices are
 * capped by the 12-bit texIndex field.
 */
export const computeFreeSlots = (atlas, config = CONFIG) => {
  const tileSize = atlas.tileSize ?? config.VANILLA_TILE_SIZE
  const tilesPerRow = Math.ceil(atlas.width / tileSize)
  const rows = Math.floor(atlas.height / tileSize)
  const capacity = Math.min(tilesPerRow * rows, config.MAX_TILE_INDEX + 1)
  const occupied = new Set()
  for (const info of Object.values(atlas.textures ?? {})) {
    const su = info.su ?? atlas.suSv
    const sv = info.sv ?? atlas.suSv
    const x0 = Math.floor((info.u * atlas.width) / tileSize)
    const x1 = Math.ceil(((info.u + su) * atlas.width) / tileSize) - 1
    const y0 = Math.floor((info.v * atlas.height) / tileSize)
    const y1 = Math.ceil(((info.v + sv) * atlas.height) / tileSize) - 1
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const idx = y * tilesPerRow + x
        if (idx >= 0 && idx < capacity) occupied.add(idx)
      }
    }
  }
  const free = []
  for (let i = 0; i < capacity; i++) {
    if (!occupied.has(i)) free.push(i)
  }
  return { free, tilesPerRow, tileSize }
}

/**
 * Allocates variant slots per family from the free list (glass first — highest value).
 * Frame families need 16 slots (all masks), band families 1. Returns the number of families
 * skipped due to insufficient free cells.
 */
export const allocateVariantSlots = (families, freeSlots) => {
  let cursor = 0
  let skipped = 0
  for (const family of families) {
    const need = family.type === 'frame' ? EDGE_ALL + 1 : 1
    if (cursor + need > freeSlots.length) {
      skipped++
      continue
    }
    family.slots = freeSlots.slice(cursor, cursor + need)
    cursor += need
  }
  return skipped
}

/**
 * Variant tile pixels for a frame family: the original tile with the frame cleared on every
 * edge set in `mask`; a corner pixel is cleared only when BOTH its edges are connected.
 */
export const generateFrameVariant = (original, mask) => {
  const { width, height } = original
  const out = new Uint8ClampedArray(original.data)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x !== 0 && y !== 0 && x !== width - 1 && y !== height - 1) continue
      const edges = []
      if (y === 0) edges.push(EDGE_TOP)
      if (y === height - 1) edges.push(EDGE_BOTTOM)
      if (x === 0) edges.push(EDGE_LEFT)
      if (x === width - 1) edges.push(EDGE_RIGHT)
      if (!edges.every(edge => (mask & edge) !== 0)) continue
      out[(y * width + x) * 4 + 3] = 0
    }
  }
  return { data: out, width, height }
}

/**
 * Variant selection for a computed neighbour mask.
 * Frame family: variant index = mask (0..15). Band family: the stretched variant only when the
 * face's vertical edges both connect (stacked blocks); otherwise keep the vanilla tile (null).
 */
export const pickVariantSlot = (family, mask) => {
  if (family.type === 'frame') {
    return family.slots[mask & EDGE_ALL] ?? null
  }
  const vertical = EDGE_TOP | EDGE_BOTTOM
  return (mask & vertical) === vertical ? (family.slots[0] ?? null) : null
}

// ---------------------------------------------------------------------------
// Mod state
// ---------------------------------------------------------------------------

/** @type {any} */
let state = null

const TAG = '[Continuity-CTM]'

/**
 * @param {number} width
 * @param {number} height
 */
/**
 * The browser's ctx.putImageData rejects plain {data,width,height} pixel objects — it requires a
 * real ImageData instance. Converts pixel objects for canvas writes; passes through unchanged in
 * environments without the ImageData global (tests use their own compatible fake).
 */
const asImageData = pixels => (typeof ImageData === 'function'
  ? new ImageData(pixels.data, pixels.width, pixels.height)
  : pixels)

const createCanvas = (width, height) => {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

export const textureBasename = name => {
  const withoutNamespace = name.includes(':') ? name.split(':').pop() : name
  return withoutNamespace.split('/').pop()
}

// --- v0.2 heuristics kept for the static base patch (panes / legacy path) ---

export const isFramedTransparentTile = (imageData, config = CONFIG) => {
  const { data, width, height } = imageData
  const isVisible = index => data[index * 4 + 3] >= config.FRAME_ALPHA_THRESHOLD
  const isSolid = index => data[index * 4 + 3] >= config.TILE_SOLID_ALPHA_THRESHOLD
  let framePixels = 0
  let frameVisible = 0
  for (let x = 0; x < width; x++) {
    for (const y of [0, height - 1]) {
      framePixels++
      if (isVisible(y * width + x)) frameVisible++
    }
  }
  for (let y = 1; y < height - 1; y++) {
    for (const x of [0, width - 1]) {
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

export const stretchVerticalBand = (imageData, yStart, yEnd, sourceTileSize = CONFIG.VANILLA_TILE_SIZE) => {
  const { data, width, height } = imageData
  const scale = height / sourceTileSize
  const start = Math.round(yStart * scale)
  const end = Math.round(yEnd * scale)
  const bandHeight = end - start + 1
  if (bandHeight < 1 || start < 0 || end > height - 1 || bandHeight >= height) return false
  const out = new Uint8ClampedArray(data.length)
  for (let y = 0; y < height; y++) {
    const srcY = start + Math.floor((y * bandHeight) / height)
    out.set(data.subarray(srcY * width * 4, srcY * width * 4 + width * 4), y * width * 4)
  }
  data.set(out)
  return true
}

// ---------------------------------------------------------------------------
// Atlas patching: variants into free cells + static base patch
// ---------------------------------------------------------------------------

/**
 * Draws CTM variant tiles into the free cells of a canvas copy of the atlas and applies the
 * static v0.2 base patch (frameless glass family for panes/legacy). Variant pixels always come
 * from the CURRENT (vanilla) atlas image, so re-patching after a resource pack swap is correct.
 * Returns null when the atlas is not ready (transient — retried next frame), or
 * { error: 'no-targets' } when the atlas json has no CTM targets (permanent for this texture).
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
  const { free } = computeFreeSlots(atlas, config)
  const skipped = allocateVariantSlots(families, free)

  const tilesPerRow = Math.ceil(atlas.width / config.VANILLA_TILE_SIZE)
  const tileRect = tileIndex => ({
    x: (tileIndex % tilesPerRow) * config.VANILLA_TILE_SIZE,
    y: Math.floor(tileIndex / tilesPerRow) * config.VANILLA_TILE_SIZE,
  })
  // Original tile pixels (read BEFORE the base patch) are the source for every variant.
  const originalTile = basename => {
    const key = Object.keys(atlas.textures).find(k => textureBasename(k) === basename)
    if (!key) return null
    const { x, y } = tileRect(atlas.textures[key].tileIndex)
    return ctx.getImageData(x, y, config.VANILLA_TILE_SIZE, config.VANILLA_TILE_SIZE)
  }

  const tileIndexToFamily = new Map() // base tile OR variant slot -> family id
  const tileIndexToBase = new Map() // variant slot -> family base tile (deactivate restore)
  for (const family of families) {
    tileIndexToFamily.set(family.baseIndex, family.id)
    const original = originalTile(family.basename)
    if (!original || family.slots.length === 0) continue
    if (family.type === 'frame') {
      for (let mask = 0; mask <= EDGE_ALL; mask++) {
        const slot = family.slots[mask]
        const { x, y } = tileRect(slot)
        ctx.putImageData(asImageData(generateFrameVariant(original, mask)), x, y)
        tileIndexToFamily.set(slot, family.id)
        tileIndexToBase.set(slot, family.baseIndex)
      }
    } else {
      const slot = family.slots[0]
      const bandTile = { data: new Uint8ClampedArray(original.data), width: original.width, height: original.height }
      if (stretchVerticalBand(bandTile, family.band[0], family.band[1])) {
        const { x, y } = tileRect(slot)
        ctx.putImageData(asImageData(bandTile), x, y)
        tileIndexToFamily.set(slot, family.id)
        tileIndexToBase.set(slot, family.baseIndex)
      } else {
        family.slots = []
      }
    }
  }

  // Static base patch (v0.2): frameless glass-family tiles for panes and the legacy path.
  const basePatched = []
  for (const name of Object.keys(atlas.textures)) {
    const basename = textureBasename(name)
    if (!config.STATIC_CLEAR_FRAME.includes(basename)) continue
    const info = atlas.textures[name]
    const { x, y } = tileRect(info.tileIndex)
    const imageData = ctx.getImageData(x, y, config.VANILLA_TILE_SIZE, config.VANILLA_TILE_SIZE)
    if (!isFramedTransparentTile(imageData)) continue
    if (clearTileFrame(imageData)) {
      ctx.putImageData(imageData, x, y)
      basePatched.push(name)
    }
  }

  return { canvas, families, tileIndexToFamily, tileIndexToBase, basePatched, skippedFamilies: skipped }
}

// ---------------------------------------------------------------------------
// Section face maps + mask computation + texIndex rewrite
// ---------------------------------------------------------------------------

const NEIGHBOR_OFFSETS = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
]

/**
 * Face map cell packing: bits 0..23 = CTM family ids, bits 26..31 = present face ids.
 */
const packCell = (familyBits, faceBits) => (familyBits & 0xFFFFFF) | ((faceBits & 0x3F) << 26)
const cellFamilyBits = cell => cell & 0xFFFFFF
const cellFaceBits = cell => (cell >> 26) & 0x3F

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
    const localKey = localKeyOf(face.lx, face.ly, face.lz)
    const familyId = state.tileIndexToFamily.get(face.texIndex)
    const prev = map[localKey]
    const familyBits = (prev ? cellFamilyBits(prev) : 0) | (familyId !== undefined ? 1 << familyId : 0)
    const faceBits = (prev ? cellFaceBits(prev) : 0) | (1 << face.faceId)
    map[localKey] = packCell(familyBits, faceBits)
  }
  state.faceMaps.set(key, { start: slot.start, count: slot.count, map })
  return map
}

/**
 * Neighbour connection test for one tile edge of a face.
 * Rule (b): the neighbour position carries a drawn face of the same CTM family -> connect.
 * Rule (a): my block has no drawn face towards the edge direction -> the mesher must have
 * culled it as identical (transparent + cull_identical) -> connect. Exact for glass.
 */
export const isEdgeConnected = (state, family, face, myMap, dir, nWorld) => {
  const nSection = [Math.floor(nWorld[0] / 16), Math.floor(nWorld[1] / 16), Math.floor(nWorld[2] / 16)]
  const nLocal = localKeyOf(nWorld[0] - nSection[0] * 16, nWorld[1] - nSection[1] * 16, nWorld[2] - nSection[2] * 16)
  const nMap = ensureFaceMap(state, sectionKeyOf(nSection[0], nSection[1], nSection[2]))
  if (nMap) {
    const cell = nMap[nLocal]
    if (cell !== undefined && (cellFamilyBits(cell) & (1 << family.id)) !== 0) return true
  }
  if (family.type === 'frame' && myMap) {
    const myCell = myMap[localKeyOf(face.lx, face.ly, face.lz)]
    if (myCell !== undefined && (cellFaceBits(myCell) & (1 << faceIdForDir(dir))) === 0) return true
  }
  return false
}

/**
 * Neighbour mask (4 tile-edge bits, EDGE_*) of one drawn face.
 */
export const computeFaceMask = (state, family, face, myMap) => {
  let mask = 0
  const dirs = EDGE_DIRS[face.faceId] ?? EDGE_DIRS[0]
  for (let edge = 0; edge < 4; edge++) {
    const dir = dirs[edge]
    const nWorld = [face.world[0] + dir[0], face.world[1] + dir[1], face.world[2] + dir[2]]
    if (isEdgeConnected(state, family, face, myMap, dir, nWorld)) mask |= 1 << edge
  }
  return mask
}

/**
 * Recomputes CTM texIndex for every CTM face of one section. Returns the merged changed word
 * range (global buffer indices) or null when nothing changed.
 */
const rewriteSection = (state, key) => {
  const slot = state.globalBuffer.getSectionSlot(key)
  if (!slot) return null
  const myMap = ensureFaceMap(state, key)
  const w0 = state.words.w0
  const w2 = state.words.w2
  const w3 = state.words.w3
  let changedStart = -1
  let changedEnd = -1
  for (let i = slot.start; i < slot.start + slot.count; i++) {
    const face = decodeFace(w0[i], w2[i], w3[i])
    if (face.isEmpty) continue
    const familyId = state.tileIndexToFamily.get(face.texIndex)
    if (familyId === undefined) continue
    const family = state.families[familyId]
    const mask = computeFaceMask(state, family, face, myMap)
    const newTex = pickVariantSlot(family, mask)
    if (newTex === null || newTex === face.texIndex) continue
    w2[i] = (w2[i] & ~WORD2.TEX_INDEX_MASK) | newTex
    if (changedStart < 0) changedStart = i
    changedEnd = i
  }
  if (changedStart < 0) return null
  return { start: changedStart, end: changedEnd }
}

/** Restores vanilla texIndex on every face the mod rewrote (deactivate path). */
const restoreSectionTexIndices = () => {
  if (!state?.globalBuffer || !state.words.w2) return
  const w0 = state.words.w0
  const w2 = state.words.w2
  const w3 = state.words.w3
  let changedStart = -1
  let changedEnd = -1
  for (const slot of state.sectionSlotsSeen.values()) {
    for (let i = slot.start; i < slot.start + slot.count; i++) {
      if ((w2[i] >> WORD2.EMPTY_SHIFT) & 0x1) continue
      const base = state.tileIndexToBase.get(w2[i] & WORD2.TEX_INDEX_MASK)
      if (base === undefined) continue
      w2[i] = (w2[i] & ~WORD2.TEX_INDEX_MASK) | base
      if (changedStart < 0) changedStart = i
      changedEnd = i
    }
  }
  if (changedStart >= 0) {
    try {
      state.globalBuffer.getPendingDirtyRanges()?.push({ start: changedStart, end: changedEnd })
    } catch {}
  }
}

/**
 * Per-frame pre-render sync: detect new/remeshed/moved/removed sections, rebuild face maps and
 * rewrite CTM texIndices with budgets. Runs inside the wrapped documentRenderer.render, before
 * the renderer's own uploadDirtyRange — so rewrites of pending ranges piggyback on its upload.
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

  // 1. diff section slots
  const seen = new Set()
  gbb.forEachSectionSlot((key, slot) => {
    seen.add(key)
    const prev = state.sectionSlotsSeen.get(key)
    if (!prev || prev.start !== slot.start || prev.count !== slot.count) {
      state.sectionSlotsSeen.set(key, { start: slot.start, count: slot.count })
      markForRewrite(key)
    }
  })
  for (const key of [...state.sectionSlotsSeen.keys()]) {
    if (!seen.has(key)) {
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
    if (changed) {
      try {
        gbb.getPendingDirtyRanges?.().push(changed)
      } catch {}
    }
  }
  for (const key of deferred) state.rewriteQueue.add(key)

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
  for (const [dx, dy, dz] of NEIGHBOR_OFFSETS) {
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
    families: [],
    tileIndexToFamily: new Map(),
    tileIndexToBase: new Map(),
    faceMaps: new Map(),
    sectionSlotsSeen: new Map(),
    rewriteQueue: new Set(),
    words: { w0: null, w2: null, w3: null },
    frameCount: 0,
    logThrottle: -1,
    renderWrapperInstalled: false,
    originalRender: null,
  }
}

/**
 * Patches the atlas (variant tiles into free cells + static base patch) and swaps it into the
 * live texture. The texture object is NOT persisted back into resources — updateAssetsData
 * rebuilds from the vanilla image and the per-frame sync re-patches onto the new texture.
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
  state.tileIndexToFamily = patch.tileIndexToFamily
  state.tileIndexToBase = patch.tileIndexToBase
  state.patchedCanvas = patch.canvas
  state.atlasPatchedFor = texture
  if (!state.originalTextureImage) state.originalTextureImage = texture.image
  texture.image = /** @type {any} */ (patch.canvas)
  texture.needsUpdate = true
  // sections meshed before this patch carry vanilla texIndices — schedule a full rescan
  for (const key of state.sectionSlotsSeen.keys()) markForRewrite(key)
  const withSlots = patch.families.filter(f => f.slots.length > 0)
  console.log(`${TAG} atlas patched: ${withSlots.length} CTM families, ` +
    `${withSlots.reduce((n, f) => n + f.slots.length, 0)} variant tiles` +
    (patch.skippedFamilies ? `, ${patch.skippedFamilies} families skipped (no free atlas cells)` : '') +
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
    console.log('CTM families:', state?.families?.map(f => `${f.basename}(${f.type}, slots:${f.slots.length})`))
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
 * Called by the client (clientMods.ts) when the user disables the mod — restores the atlas
 * texture and the vanilla texIndex of every rewritten face.
 */
export const deactivate = () => {
  if (!state) return
  try {
    uninstallFrameWrapper()
    restoreSectionTexIndices()
    const currentTexture = resolveRendererObjects(state.worldRenderer).texture ?? state.texture
    if (currentTexture && state.originalTextureImage) {
      currentTexture.image = state.originalTextureImage
      currentTexture.needsUpdate = true
    }
    console.log(`${TAG} deactivated, atlas and texIndices restored`)
  } catch (err) {
    console.error(`${TAG} deactivate failed:`, err)
  }
  state = null
}

/** Test-only escape hatch: current mod state (null when inactive). */
export const _getState = () => state

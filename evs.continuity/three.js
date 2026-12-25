//@ts-check
/**
 * Continuity-CTM — connected textures (seamless glass) for minecraft-web-client, three.js backend.
 *
 * Format: mcraft-client-mods (https://github.com/zardoy/mcraft-client-mods) — threeJsBackend mod.
 *
 * Hooks provided by the client (see minecraft-renderer/src/three/graphicsBackendBase.ts -> callModsMethod
 * and src/clientMods.ts -> activateMod / deactivate):
 *   - worldReady(worldRenderer)   — called once the world renderer is ready
 *   - deactivate()                — called when the user disables the mod
 *
 * How it works:
 *   1. Reads the block atlas json ({textures: {name: {u, v, su, sv}}, width, height, tileSize, suSv})
 *      from resourcesManager.currentResources.blocksAtlasJson (same data as blocksAtlasParser.atlas.latest).
 *   2. Draws resources.blocksAtlasImage (ImageBitmap of the whole block atlas) onto an OffscreenCanvas.
 *   3. For each target texture (default: "glass") removes the opaque 1px border frame, so neighbouring
 *      glass blocks visually connect (the classic "seamless glass" trick, like Continuity resource packs do).
 *   4. Swaps the patched canvas into the live THREE texture (worldRenderer.material.map) and sets needsUpdate,
 *      so the change is visible immediately without remeshing.
 *   5. Also replaces resources.blocksAtlasImage, so later updateAssetsData() rebuilds keep the patch.
 *
 * Limitations (documented, by design of v0.1.0):
 *   - No per-block-position neighbour logic (that lives in the mesher thread, not reachable from a
 *     three.js backend mod). Only frame-removal on transparent, framed tiles is applied.
 *   - Animated textures (water, lava, ...) are skipped — they are re-rendered per frame by blockAnimations.
 *   - If the user swaps resource packs mid-session the atlas is rebuilt from source: the patch is
 *     re-applied on the next world load (or mod toggle).
 */

export const CONFIG = {
  /** Extra console output with atlas inspection (the deep-inspection part of the original base). */
  DEBUG_LOGS: true,
  /** Texture basenames to make connected. Names in the atlas look like "block/glass". */
  TARGET_TEXTURES: ['glass'],
  /** How many outer pixel rings to clear. */
  BORDER_DEPTH: 1,
  /** Pixel counts as "frame" when alpha >= this value. */
  FRAME_ALPHA_THRESHOLD: 25,
  /** Required fraction of opaque pixels on the outer ring for a tile to be treated as framed. */
  MIN_FRAME_COVERAGE: 0.6,
  /** Interior of a framed transparent tile must have at most this fraction of opaque pixels (vanilla glass: ~0.05). */
  MAX_INTERIOR_OPAQUE_RATIO: 0.25,
}

/** @type {{originalImage: ImageBitmap | HTMLCanvasElement | null, resources: any, texture: any, patchedNames: string[]} | null} */
let state = null

const TAG = '[Continuity-CTM]'

/**
 * @param {number} width
 * @param {number} height
 */
const createCanvas = (width, height) => {
  // OffscreenCanvas keeps this working inside the off-thread graphics backend worker
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

/**
 * Normalizes an atlas texture name ("minecraft:block/glass" | "block/glass") to its basename.
 * @param {string} name
 */
export const textureBasename = name => {
  const withoutNamespace = name.includes(':') ? name.split(':').pop() : name
  const parts = withoutNamespace.split('/')
  return parts.pop()
}

/**
 * Pixel rect of a texture inside the atlas. Coordinates in the atlas json are normalized (0..1),
 * su/sv fall back to the atlas-wide suSv (normalized size of a single tile).
 */
export const getTileRect = (atlas, info) => {
  const su = info.su ?? atlas.suSv
  const sv = info.sv ?? atlas.suSv
  return {
    x: Math.round(info.u * atlas.width),
    y: Math.round(info.v * atlas.height),
    w: Math.round(su * atlas.width),
    h: Math.round(sv * atlas.height),
  }
}

/**
 * Decides whether a tile is a "framed transparent tile" (like vanilla glass):
 * mostly opaque outer ring + mostly transparent interior. Only such tiles are safe to patch.
 * Accepts an ImageData-like object so it can be unit-tested without a canvas.
 */
export const isFramedTransparentTile = (imageData, config = CONFIG) => {
  const { data, width, height } = imageData
  const isOpaque = index => data[index * 4 + 3] >= config.FRAME_ALPHA_THRESHOLD
  let framePixels = 0
  let frameOpaque = 0
  for (let x = 0; x < width; x++) {
    for (const y of [0, height - 1]) {
      framePixels++
      if (isOpaque(y * width + x)) frameOpaque++
    }
  }
  for (let y = 1; y < height - 1; y++) {
    for (const x of [0, width - 1]) {
      framePixels++
      if (isOpaque(y * width + x)) frameOpaque++
    }
  }
  let interiorPixels = 0
  let interiorOpaque = 0
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      interiorPixels++
      if (isOpaque(y * width + x)) interiorOpaque++
    }
  }
  if (framePixels === 0 || interiorPixels === 0) return false
  const frameCoverage = frameOpaque / framePixels
  const interiorOpaqueRatio = interiorOpaque / interiorPixels
  return frameCoverage >= config.MIN_FRAME_COVERAGE && interiorOpaqueRatio <= config.MAX_INTERIOR_OPAQUE_RATIO
}

/**
 * Clears the outer rings (alpha -> 0) of an ImageData-like object in place.
 * Returns true when at least one pixel was changed.
 */
export const clearTileFrame = (imageData, depth = CONFIG.BORDER_DEPTH) => {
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

/**
 * @param {any} worldRenderer
 */
const selectTargetTextures = worldRenderer => {
  const rm = worldRenderer?.resourcesManager
  const atlas = rm?.currentResources?.blocksAtlasJson ?? rm?.blocksAtlasParser?.atlas?.latest
  if (!atlas?.textures) return { atlas: undefined, targets: [] }
  const targets = []
  for (const name of Object.keys(atlas.textures)) {
    const basename = textureBasename(name)
    if (!CONFIG.TARGET_TEXTURES.includes(basename)) continue
    // skip animated textures (sv larger than one tile means a vertical frames strip)
    const info = atlas.textures[name]
    if ((info.sv ?? atlas.suSv) > atlas.suSv * 1.01) continue
    targets.push(name)
  }
  return { atlas, targets }
}

/**
 * Deep inspection of sourceBlocksAtlases / blocksAtlasParser (cleaned-up version of the original base).
 * @param {any} worldRenderer
 */
const logWorldDebug = worldRenderer => {
  if (!CONFIG.DEBUG_LOGS) return
  try {
    console.groupCollapsed(`${TAG} world inspection`)
    const rm = worldRenderer?.resourcesManager
    console.log('resourcesManager:', rm)
    const sourceAtlases = rm?.sourceBlocksAtlases
    console.log('sourceBlocksAtlases:', sourceAtlases ? Object.keys(sourceAtlases) : 'none')
    if (sourceAtlases?.latest?.textures) {
      console.log('source texture count:', Object.keys(sourceAtlases.latest.textures).length)
    }
    console.log('blocksAtlasParser:', rm?.blocksAtlasParser)
    const parserKeys = rm?.blocksAtlasParser ? Object.keys(rm.blocksAtlasParser) : []
    console.log('blocksAtlasParser keys:', parserKeys)
    const { atlas, targets } = selectTargetTextures(worldRenderer)
    if (atlas) {
      console.log(`live atlas: ${atlas.width}x${atlas.height}, tileSize ${atlas.tileSize}, ${Object.keys(atlas.textures).length} textures`)
      console.log(`CTM targets (${targets.length}):`, targets)
    } else {
      console.warn('no atlas json found on resourcesManager')
    }
    console.groupEnd()
  } catch (err) {
    console.error(`${TAG} inspection error:`, err)
  }
}

/**
 * @param {any} worldRenderer
 */
const applyConnectedTextures = async worldRenderer => {
  const rm = worldRenderer?.resourcesManager
  const resources = rm?.currentResources
  const { atlas, targets } = selectTargetTextures(worldRenderer)
  const sourceImage = resources?.blocksAtlasImage
  if (!atlas || !sourceImage) {
    console.warn(`${TAG} atlas or atlas image not ready, skipping`)
    return
  }
  // fresh world/session: (re)initialize state from the current unpatched atlas image
  if (!state || state.resources !== resources) {
    state = { originalImage: sourceImage, resources, texture: null, patchedNames: [] }
  }

  const canvas = createCanvas(atlas.width, atlas.height)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(/** @type {any} */ (state.originalImage), 0, 0)

  const patchedNames = []
  for (const name of targets) {
    const rect = getTileRect(atlas, atlas.textures[name])
    if (rect.w <= 0 || rect.h <= 0) continue
    const imageData = ctx.getImageData(rect.x, rect.y, rect.w, rect.h)
    if (!isFramedTransparentTile(imageData)) continue
    if (!clearTileFrame(imageData)) continue
    ctx.putImageData(imageData, rect.x, rect.y)
    patchedNames.push(name)
  }
  if (patchedNames.length === 0) {
    console.warn(`${TAG} no framed transparent textures matched ${JSON.stringify(CONFIG.TARGET_TEXTURES)}, nothing patched`)
    return
  }
  state.patchedNames = patchedNames

  // swap the patched atlas into the live texture (immediate effect, no remesh needed)
  const texture = worldRenderer.material?.map
  if (texture) {
    texture.image = /** @type {any} */ (canvas)
    texture.needsUpdate = true
    state.texture = texture
  } else {
    console.warn(`${TAG} worldRenderer.material.map not found, patched atlas image not displayed`)
  }

  // persist into resources so a later updateAssetsData() rebuild keeps the patch (best-effort)
  try {
    if (typeof OffscreenCanvas !== 'undefined' && canvas.transferToImageBitmap) {
      const copy = createCanvas(atlas.width, atlas.height)
      copy.getContext('2d').drawImage(/** @type {any} */ (canvas), 0, 0)
      resources.blocksAtlasImage = copy.transferToImageBitmap()
    }
  } catch (err) {
    console.warn(`${TAG} could not persist patched atlas image:`, err)
  }

  console.log(`${TAG} connected textures applied to: ${patchedNames.join(', ')}`)
}

/**
 * Main hook. IMPORTANT: the client rethrows sync errors from mod hooks (callModsMethod),
 * which would break world loading — so everything is wrapped defensively here.
 * @param {any} worldRenderer
 */
export const worldReady = async worldRenderer => {
  try {
    logWorldDebug(worldRenderer)
    await applyConnectedTextures(worldRenderer)
  } catch (err) {
    console.error(`${TAG} worldReady failed:`, err)
  }
}

/**
 * Called by the client (clientMods.ts) when the user disables the mod — restore the original atlas.
 */
export const deactivate = () => {
  if (!state) return
  try {
    if (state.texture) {
      state.texture.image = /** @type {any} */ (state.originalImage)
      state.texture.needsUpdate = true
    }
    if (state.resources && state.originalImage) {
      state.resources.blocksAtlasImage = state.originalImage
    }
    console.log(`${TAG} deactivated, atlas restored (${state.patchedNames.join(', ') || 'nothing was patched'})`)
  } catch (err) {
    console.error(`${TAG} deactivate failed:`, err)
  }
  state = null
}

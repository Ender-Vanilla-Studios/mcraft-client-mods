// evs.biome-blend — Biome Blend for the mcraft client (three.js backend mod)
//
// Smoothly blends biome-dependent colors (grass / tall grass / ferns / leaves /
// vines / water) across biome borders, like the vanilla "Biome Blend" option.
//
// How it works:
//  - the client's cube shader tints opaque full-cube faces (grass block etc.)
//    through a 256-entry palette texture: each face carries the biome color of
//    its own block (hard borders). This mod patches the shared cube shader:
//    tinted faces sample two mod-maintained "pre-blended colormap" textures
//    (grass + foliage) that store the biome-color average of the surrounding
//    columns for every block position.
//  - everything else biome-colored is rendered by the legacy vertex-color
//    shaders (water in the global blend buffer; plants/leaves/vines in the
//    global opaque buffer; per-section meshes only as a rare fallback). This
//    mod patches those shaders too: each vertex is classified as grass /
//    foliage / water tint by matching its baked color (biome tint x side/AO
//    shading) against the column's per-biome reference colors, then re-multiplied
//    by the blended average of the surrounding columns — entirely GPU-side.
//  - fixed tints (birch/spruce leaves, lily pad) and redstone never match the
//    blendable categories and keep their original colors.
//
// Settings (v0.2.0 — now in the game's options registry, no reload needed):
//  - Options screen -> Advanced tab -> Developer section -> "All Settings" ->
//    "Show..." -> search "biome-blend":
//      "Enabled" — toggle blending on/off (boolean, click to flip)
//      "Radius"  — 0 / 3 / 5 / 7 = the NxN column window (default 5)
//    Changes apply live (~0.4 s) and are persisted by the client itself.
//  - Alternatively the Mods page -> select the mod -> "Actions" buttons
//    (visible when the repo entry declares actionsMain):
//      toggleBlend  — enable/disable blending
//      cycleRadius  — 0 -> 3x3 -> 5x5 -> 7x7 -> 0 (default 5x5)
//      blendStatus  — print the current state

const MOD_NAME = 'evs.biome-blend'
const STORAGE_KEY = 'evs.biome-blend.state' // pre-0.2.0 backup, only used for migration
const MAP_SIZE = 512 // 1 texel = 1 block column, region = 512x512 blocks around the player

// --- Biome tint colors (vanilla colormaps) ---
// Source: PrismarineJS/minecraft-data data/pc/1.16.2/tints.json — the exact same data
// the client renderer (minecraft-renderer TintPalette) is built from.
const GRASS_TINTS = {
  'badlands': 0x90814d,
  'badlands_plateau': 0x90814d,
  'eroded_badlands': 0x90814d,
  'modified_badlands_plateau': 0x90814d,
  'modified_wooded_badlands_plateau': 0x90814d,
  'wooded_badlands_plateau': 0x90814d,
  'desert': 0xbfb755,
  'desert_hills': 0xbfb755,
  'desert_lakes': 0xbfb755,
  'savanna': 0xbfb755,
  'savanna_plateau': 0xbfb755,
  'shattered_savanna': 0xbfb755,
  'shattered_savanna_plateau': 0xbfb755,
  'nether_wastes': 0xbfb755,
  'soul_sand_valley': 0xbfb755,
  'crimson_forest': 0xbfb755,
  'warped_forest': 0x7ea39e,
  'bamboo_jungle': 0x59c93c,
  'jungle': 0x59c93c,
  'jungle_edge': 0x64c73f,
  'jungle_hills': 0x59c93c,
  'bamboo_jungle_hills': 0x59c93c,
  'modified_jungle_edge': 0x64c73f,
  'plains': 0x91bd59,
  'sunflower_plains': 0x91bd59,
  'mountains': 0x8ab689,
  'gravelly_mountains': 0x8ab689,
  'wooded_mountains': 0x8ab689,
  'mountain_edge': 0x8ab689,
  'taiga': 0x86b783,
  'taiga_hills': 0x86b783,
  'taiga_mountains': 0x86b783,
  'swamp': 0x6a7039,
  'swamp_hills': 0x6a7039,
  'forest': 0x79c05a,
  'flower_forest': 0x79c05a,
  'birch_forest': 0x88bb67,
  'birch_forest_hills': 0x88bb67,
  'dark_forest': 0x507a32,
  'dark_forest_hills': 0x507a32,
  'wooded_badlands_plateau_2': 0x90814d,
  'mushroom_fields': 0x55c93f,
  'mushroom_field_shore': 0x55c93f,
  'beach': 0x91bd59,
  'jungle_edge_2': 0x64c73f,
  'deep_ocean': 0x8eb971,
  'ocean': 0x8eb971,
  'warm_ocean': 0x8eb971,
  'lukewarm_ocean': 0x8eb971,
  'cold_ocean': 0x8eb971,
  'frozen_ocean': 0x8eb971,
  'river': 0x8eb971,
  'frozen_river': 0x8eb971,
  'stony_shore': 0x8ab689,
  'snowy_beach': 0x83b593,
  'snowy_tundra': 0x80b497,
  'snowy_mountains': 0x80b497,
  'ice_spikes': 0x80b497,
  'snowy_taiga': 0x80b497,
  'snowy_taiga_hills': 0x80b497,
  'snowy_taiga_mountains': 0x80b497,
  'stone_shore': 0x8ab689,
  'tall_birch_forest': 0x88bb67,
  'tall_birch_hills': 0x88bb67,
  'giant_tree_taiga': 0x86b783,
  'giant_spruce_taiga': 0x86b783,
  'giant_tree_taiga_hills': 0x86b783,
  'giant_spruce_taiga_hills': 0x86b783,
  'the_end': 0x8eb971,
  'end_highlands': 0x8eb971,
  'end_midlands': 0x8eb971,
  'small_end_islands': 0x8eb971,
  'end_barrens': 0x8eb971,
  'deep_warm_ocean': 0x8eb971,
  'deep_lukewarm_ocean': 0x8eb971,
  'deep_cold_ocean': 0x8eb971,
  'deep_frozen_ocean': 0x8eb971,
  'modified_gravelly_mountains': 0x8ab689,
  'modified_jungle': 0x59c93c,
  'modified_wooded_mountains': 0x8ab689,
  'shattered_savanna_plateau_2': 0xbfb755,
  'bog': 0x6a7039,
  'haunted_woods': 0x507a32,
  'tropical_island': 0x59c93c,
  DEFAULT: 0x79c05a
}

const FOLIAGE_TINTS = {
  'badlands': 0x9e814d,
  'badlands_plateau': 0x9e814d,
  'eroded_badlands': 0x9e814d,
  'modified_badlands_plateau': 0x9e814d,
  'modified_wooded_badlands_plateau': 0x9e814d,
  'wooded_badlands_plateau': 0x9e814d,
  'desert': 0xaea42a,
  'desert_hills': 0xaea42a,
  'desert_lakes': 0xaea42a,
  'savanna': 0xaea42a,
  'savanna_plateau': 0xaea42a,
  'shattered_savanna': 0xaea42a,
  'shattered_savanna_plateau': 0xaea42a,
  'nether_wastes': 0xaea42a,
  'soul_sand_valley': 0xaea42a,
  'crimson_forest': 0xaea42a,
  'warped_forest': 0x6ca39e,
  'bamboo_jungle': 0x30bb0b,
  'jungle': 0x30bb0b,
  'jungle_edge': 0x3eb80e,
  'jungle_hills': 0x30bb0b,
  'bamboo_jungle_hills': 0x30bb0b,
  'modified_jungle_edge': 0x3eb80e,
  'plains': 0x77ab2f,
  'sunflower_plains': 0x77ab2f,
  'mountains': 0x74ab49,
  'gravelly_mountains': 0x74ab49,
  'wooded_mountains': 0x74ab49,
  'mountain_edge': 0x74ab49,
  'taiga': 0x68c464,
  'taiga_hills': 0x68c464,
  'taiga_mountains': 0x68c464,
  'swamp': 0x6a7039,
  'swamp_hills': 0x6a7039,
  'forest': 0x59ae30,
  'flower_forest': 0x59ae30,
  'birch_forest': 0x83bb6d,
  'birch_forest_hills': 0x83bb6d,
  'dark_forest': 0x4a9331,
  'dark_forest_hills': 0x4a9331,
  'mushroom_fields': 0x55c93f,
  'mushroom_field_shore': 0x55c93f,
  'beach': 0x77ab2f,
  'deep_ocean': 0x65a355,
  'ocean': 0x65a355,
  'warm_ocean': 0x65a355,
  'lukewarm_ocean': 0x65a355,
  'cold_ocean': 0x65a355,
  'frozen_ocean': 0x65a355,
  'river': 0x65a355,
  'frozen_river': 0x65a355,
  'stony_shore': 0x74ab49,
  'snowy_beach': 0x83b593,
  'snowy_tundra': 0x76ba9d,
  'snowy_mountains': 0x76ba9d,
  'ice_spikes': 0x76ba9d,
  'snowy_taiga': 0x76ba9d,
  'snowy_taiga_hills': 0x76ba9d,
  'snowy_taiga_mountains': 0x76ba9d,
  'stone_shore': 0x74ab49,
  'tall_birch_forest': 0x83bb6d,
  'tall_birch_hills': 0x83bb6d,
  'giant_tree_taiga': 0x68c464,
  'giant_spruce_taiga': 0x68c464,
  'giant_tree_taiga_hills': 0x68c464,
  'giant_spruce_taiga_hills': 0x68c464,
  'the_end': 0x65a355,
  'end_highlands': 0x65a355,
  'end_midlands': 0x65a355,
  'small_end_islands': 0x65a355,
  'end_barrens': 0x65a355,
  'deep_warm_ocean': 0x65a355,
  'deep_lukewarm_ocean': 0x65a355,
  'deep_cold_ocean': 0x65a355,
  'deep_frozen_ocean': 0x65a355,
  'modified_gravelly_mountains': 0x74ab49,
  'modified_jungle': 0x30bb0b,
  'modified_wooded_mountains': 0x74ab49,
  'bog': 0x6a7039,
  'haunted_woods': 0x4a9331,
  'tropical_island': 0x30bb0b,
  DEFAULT: 0x59ae30
}

const WATER_TINTS = {
  'cold_ocean': 0x3d57d6,
  'deep_cold_ocean': 0x3d57d6,
  'frozen_ocean': 0x3938c9,
  'deep_frozen_ocean': 0x3938c9,
  'frozen_river': 0x3938c9,
  'lukewarm_ocean': 0x45adf2,
  'deep_lukewarm_ocean': 0x45adf2,
  'swamp': 0x617b64,
  'swamp_hills': 0x617b64,
  'warm_ocean': 0x43d5ee,
  'deep_warm_ocean': 0x43d5ee,
  DEFAULT: 0x3f76e4
}

// Fixed (non-blendable) tints: birch/spruce leaves, lily pad
const CONSTANT_TINTS = {
  'birch_leaves': 0x80a755,
  'spruce_leaves': 0x619961,
  'lily_pad': 0x208030,
  DEFAULT: 0x0
}

// Biome names introduced/renamed in 1.18+ mapped to their 1.16.2 equivalents.
const BIOME_NAME_ALIASES = {
  windswept_hills: 'mountains',
  windswept_forest: 'wooded_mountains',
  windswept_gravelly_hills: 'gravelly_mountains',
  windswept_savanna: 'shattered_savanna',
  sparse_jungle: 'jungle_edge',
  old_growth_pine_taiga: 'giant_tree_taiga',
  old_growth_spruce_taiga: 'giant_spruce_taiga',
  old_growth_birch_forest: 'tall_birch_forest',
  stony_shore: 'stone_shore',
  snowy_plains: 'snowy_tundra',
  frozen_peaks: 'snowy_mountains',
  jagged_peaks: 'snowy_mountains',
  snowy_slopes: 'snowy_mountains',
  stony_peaks: 'mountains',
  wooded_badlands: 'wooded_badlands_plateau',
  mangrove_swamp: 'swamp',
  grove: 'snowy_taiga',
  snowy_taiga_grove: 'snowy_taiga'
}

// Radius options like in vanilla: neighborhood of blocks averaged per vertex.
const RADIUS_OPTIONS = [
  { label: '0', blocks: 0 },
  { label: '3x3', blocks: 1 },
  { label: '5x5', blocks: 2 },
  { label: '7x7', blocks: 3 }
]

// Window sizes as stored in the settings registry (parallel to RADIUS_OPTIONS):
// "Radius" = 0 / 3 / 5 / 7, same numbers as the NxN labels.
const RADIUS_VALUES = [0, 3, 5, 7]

// ---------------------------------------------------------------------------
// State & settings
// ---------------------------------------------------------------------------
// The settings live in the game's global options registry (window.options) so
// they show up in Options -> Advanced -> Developer -> "All Settings" -> "Show..."
// and are persisted by the client itself. `state` is the in-memory mirror used
// by the render loop; localStorage is only a migration source / backup.
let state = { enabled: true, radiusIdx: 2 } // default: enabled, 5x5

const OPT_ENABLED = `mod-${MOD_NAME}-enabled`
const OPT_RADIUS = `mod-${MOD_NAME}-radius`

function optsAvailable () {
  return typeof window !== 'undefined' && !!window.options
}

function syncStateFromOptions () {
  if (!optsAvailable()) return
  const opts = window.options
  if (typeof opts[OPT_ENABLED] === 'boolean') state.enabled = opts[OPT_ENABLED]
  const value = Number(opts[OPT_RADIUS])
  const idx = RADIUS_VALUES.indexOf(value)
  if (idx >= 0) {
    state.radiusIdx = idx
  } else if (Number.isFinite(value)) {
    // heal a manually mistyped value back to the current valid one
    opts[OPT_RADIUS] = RADIUS_VALUES[state.radiusIdx] ?? 5
  }
}

function loadState () {
  // First run of 0.2.0: migrate the pre-0.2.0 localStorage backup, then defaults.
  if (optsAvailable()) {
    const opts = window.options
    if (opts[OPT_ENABLED] === undefined || opts[OPT_RADIUS] === undefined) {
      try {
        const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
        if (raw) {
          const parsed = JSON.parse(raw)
          if (opts[OPT_ENABLED] === undefined && typeof parsed.enabled === 'boolean') {
            opts[OPT_ENABLED] = parsed.enabled
          }
          if (opts[OPT_RADIUS] === undefined && Number.isInteger(parsed.radiusIdx)) {
            const value = RADIUS_VALUES[parsed.radiusIdx]
            if (value !== undefined) opts[OPT_RADIUS] = value
          }
        }
      } catch {}
    }
    if (opts[OPT_ENABLED] === undefined) opts[OPT_ENABLED] = true
    if (opts[OPT_RADIUS] === undefined) opts[OPT_RADIUS] = 5
  }
  syncStateFromOptions()
}

function saveState () {
  try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(state)) } catch {}
}

// Polls the options registry so edits made in "All Settings" apply live:
// a radius change just marks the blended colormaps dirty (they are rebuilt on
// the next tick), enable/disable flips the shader uniforms. No reload needed.
let settingsPollTimer = null
let lastSettingsSig = ''

function settingsSig () {
  if (!optsAvailable()) return 'unavailable'
  return `${window.options[OPT_ENABLED] === false ? 'off' : 'on'}|${Number(window.options[OPT_RADIUS])}`
}

function startSettingsPolling () {
  if (settingsPollTimer || !optsAvailable()) return
  lastSettingsSig = settingsSig()
  settingsPollTimer = setInterval(() => {
    try {
      const sig = settingsSig()
      if (sig === lastSettingsSig) return
      lastSettingsSig = sig
      syncStateFromOptions()
      mapDirty = true
      showOverlay(statusText())
      console.log('[biome-blend] settings changed ->', statusText())
    } catch {}
  }, 400)
}

function stopSettingsPolling () {
  if (settingsPollTimer) { clearInterval(settingsPollTimer); settingsPollTimer = null }
}

function getBot () { return globalThis.bot }

function playerPos () {
  try {
    const p = getBot()?.entity?.position
    if (p && Number.isFinite(p.x) && Number.isFinite(p.z)) return p
  } catch {}
  return null
}

// ---------------------------------------------------------------------------
// Biome colors
// ---------------------------------------------------------------------------
const colorCache = new Map() // biome id -> {grass, foliage, water} as [r,g,b] 0..255

function resolveTints (biomeName) {
  if (!biomeName) return null
  const name = BIOME_NAME_ALIASES[biomeName] || biomeName
  const g = GRASS_TINTS[name] ?? GRASS_TINTS.DEFAULT
  const f = FOLIAGE_TINTS[name] ?? FOLIAGE_TINTS.DEFAULT
  const w = WATER_TINTS[name] ?? WATER_TINTS.DEFAULT
  return {
    grass: [(g >> 16) & 255, (g >> 8) & 255, g & 255],
    foliage: [(f >> 16) & 255, (f >> 8) & 255, f & 255],
    water: [(w >> 16) & 255, (w >> 8) & 255, w & 255]
  }
}

function colorsForBiomeId (id) {
  if (!Number.isFinite(id) || id < 0) return null
  const cached = colorCache.get(id)
  if (cached) return cached
  let name
  try { name = getBot()?.registry?.biomesArray?.[id]?.name } catch {}
  const resolved = resolveTints(name)
  if (resolved) colorCache.set(id, resolved)
  return resolved
}

// ---------------------------------------------------------------------------
// Column biome map (region textures)
// ---------------------------------------------------------------------------
const biomeIdBuf = new Int16Array(MAP_SIZE * MAP_SIZE) // -1 = unknown
let mapOriginX = 0
let mapOriginZ = 0
const paintedChunks = new Set()
let mapDirty = true

const SAT_STRIDE = MAP_SIZE + 1
let sat = null // summed-area tables: {gr, gg, gb, fr, fg, fb, wr, wg, wb, cnt}

function ensureMapAnchor () {
  const p = playerPos()
  if (!p) return
  const half = MAP_SIZE / 2
  const wantX = Math.floor((p.x - half) / 16) * 16
  const wantZ = Math.floor((p.z - half) / 16) * 16
  if (wantX !== mapOriginX || wantZ !== mapOriginZ) {
    mapOriginX = wantX
    mapOriginZ = wantZ
    biomeIdBuf.fill(-1)
    paintedChunks.clear()
    mapDirty = true
  }
}

function sampleColumnBiome (column, lx, lz, fallbackY) {
  let y
  try {
    const h = column.getHeight?.({ x: lx, z: lz })
    if (Number.isFinite(h)) y = h
  } catch {}
  if (!Number.isFinite(y)) y = fallbackY
  try {
    const id = column.getBiome?.({ x: lx, y: Math.round(y), z: lz })
    if (Number.isFinite(id)) return id | 0
  } catch {}
  return -1
}

// Paints up to maxChunks chunk columns of biome data into biomeIdBuf.
function paintChunks (maxChunks) {
  const world = getBot()?.world
  if (!world?.getColumn) return 0
  const p = playerPos()
  const fallbackY = p ? Math.round(p.y) : 63
  const baseCx = Math.floor(mapOriginX / 16)
  const baseCz = Math.floor(mapOriginZ / 16)
  const chunksPerSide = MAP_SIZE / 16

  const pairs = []
  for (let ix = 0; ix < chunksPerSide; ix++) {
    for (let iz = 0; iz < chunksPerSide; iz++) {
      if (!paintedChunks.has(ix + ',' + iz)) pairs.push([ix, iz])
    }
  }
  if (!pairs.length) return 0

  if (p) {
    const pcx = p.x / 16
    const pcz = p.z / 16
    pairs.sort((a, b) =>
      ((baseCx + a[0] + 0.5 - pcx) ** 2 + (baseCz + a[1] + 0.5 - pcz) ** 2) -
      ((baseCx + b[0] + 0.5 - pcx) ** 2 + (baseCz + b[1] + 0.5 - pcz) ** 2))
  }

  let painted = 0
  for (const [ix, iz] of pairs) {
    if (painted >= maxChunks) break
    const cx = baseCx + ix
    const cz = baseCz + iz
    let column
    try { column = world.getColumn(cx, cz) } catch {}
    if (!column) continue // not loaded yet, retry later
    for (let lx = 0; lx < 16; lx++) {
      for (let lz = 0; lz < 16; lz++) {
        const tx = cx * 16 + lx - mapOriginX
        const tz = cz * 16 + lz - mapOriginZ
        if (tx < 0 || tz < 0 || tx >= MAP_SIZE || tz >= MAP_SIZE) continue
        biomeIdBuf[tz * MAP_SIZE + tx] = sampleColumnBiome(column, lx, lz, fallbackY)
      }
    }
    paintedChunks.add(ix + ',' + iz)
    mapDirty = true
    painted++
  }
  return painted
}

function clearChunkRegion (cx, cz) {
  for (let lx = 0; lx < 16; lx++) {
    for (let lz = 0; lz < 16; lz++) {
      const tx = cx * 16 + lx - mapOriginX
      const tz = cz * 16 + lz - mapOriginZ
      if (tx < 0 || tz < 0 || tx >= MAP_SIZE || tz >= MAP_SIZE) continue
      biomeIdBuf[tz * MAP_SIZE + tx] = -1
    }
  }
  mapDirty = true
}

// ---------------------------------------------------------------------------
// Blended colormap rebuild (2D summed-area tables -> RGBA textures)
// ---------------------------------------------------------------------------
function ensureSat () {
  if (sat) return
  const n = SAT_STRIDE * SAT_STRIDE
  sat = {
    gr: new Float64Array(n),
    gg: new Float64Array(n),
    gb: new Float64Array(n),
    fr: new Float64Array(n),
    fg: new Float64Array(n),
    fb: new Float64Array(n),
    wr: new Float64Array(n),
    wg: new Float64Array(n),
    wb: new Float64Array(n),
    cnt: new Float64Array(n)
  }
}

// Blended color average over a square window (radius r blocks) via SAT.
// cat: 0 = grass, 1 = foliage, 2 = water.
// Returns [r, g, b] 0..255 or null when there is no data in the window.
const SAT_KEYS = [['gr', 'gg', 'gb'], ['fr', 'fg', 'fb'], ['wr', 'wg', 'wb']]
function blendedAt (tx, tz, r, cat) {
  const x0 = Math.max(0, tx - r)
  const x1 = Math.min(MAP_SIZE - 1, tx + r)
  const z0 = Math.max(0, tz - r)
  const z1 = Math.min(MAP_SIZE - 1, tz + r)
  const a = z0 * SAT_STRIDE + x0
  const b = z0 * SAT_STRIDE + x1 + 1
  const c = (z1 + 1) * SAT_STRIDE + x0
  const d = (z1 + 1) * SAT_STRIDE + x1 + 1
  const cnt = sat.cnt[d] + sat.cnt[a] - sat.cnt[b] - sat.cnt[c]
  if (cnt < 1) return null
  const keys = SAT_KEYS[cat] || SAT_KEYS[0]
  return [0, 1, 2].map(ch => {
    const sum = sat[keys[ch]][d] + sat[keys[ch]][a] - sat[keys[ch]][b] - sat[keys[ch]][c]
    return Math.min(255, Math.max(0, Math.round(sum / cnt)))
  })
}

function rebuildBlends () {
  const THREE = globalThis.THREE
  if (!THREE) return
  ensureSat()
  const { gr, gg, gb, fr, fg, fb, wr, wg, wb, cnt } = sat
  gr.fill(0); gg.fill(0); gb.fill(0); fr.fill(0); fg.fill(0); fb.fill(0)
  wr.fill(0); wg.fill(0); wb.fill(0); cnt.fill(0)

  for (let z = 0; z < MAP_SIZE; z++) {
    let rowGr = 0, rowGg = 0, rowGb = 0, rowFr = 0, rowFg = 0, rowFb = 0
    let rowWr = 0, rowWg = 0, rowWb = 0, rowCnt = 0
    const prevBase = z * SAT_STRIDE
    const base = (z + 1) * SAT_STRIDE
    for (let x = 0; x < MAP_SIZE; x++) {
      const colors = colorsForBiomeId(biomeIdBuf[z * MAP_SIZE + x])
      if (colors) {
        rowGr += colors.grass[0]; rowGg += colors.grass[1]; rowGb += colors.grass[2]
        rowFr += colors.foliage[0]; rowFg += colors.foliage[1]; rowFb += colors.foliage[2]
        rowWr += colors.water[0]; rowWg += colors.water[1]; rowWb += colors.water[2]
        rowCnt += 1
      }
      const idx = base + x + 1
      gr[idx] = gr[prevBase + x + 1] + rowGr
      gg[idx] = gg[prevBase + x + 1] + rowGg
      gb[idx] = gb[prevBase + x + 1] + rowGb
      fr[idx] = fr[prevBase + x + 1] + rowFr
      fg[idx] = fg[prevBase + x + 1] + rowFg
      fb[idx] = fb[prevBase + x + 1] + rowFb
      wr[idx] = wr[prevBase + x + 1] + rowWr
      wg[idx] = wg[prevBase + x + 1] + rowWg
      wb[idx] = wb[prevBase + x + 1] + rowWb
      cnt[idx] = cnt[prevBase + x + 1] + rowCnt
    }
  }

  ensureTextures()
  const r = RADIUS_OPTIONS[state.radiusIdx].blocks
  const grassData = textures.grassTex.image.data
  const foliageData = textures.foliageTex.image.data
  const waterData = textures.waterTex.image.data
  const oGrassData = textures.origGrassTex.image.data
  const oFoliageData = textures.origFoliageTex.image.data
  const oWaterData = textures.origWaterTex.image.data
  for (let z = 0; z < MAP_SIZE; z++) {
    for (let x = 0; x < MAP_SIZE; x++) {
      const i = z * MAP_SIZE + x
      const o = i * 4
      const colors = colorsForBiomeId(biomeIdBuf[i])
      if (colors) {
        oGrassData[o] = colors.grass[0]
        oGrassData[o + 1] = colors.grass[1]
        oGrassData[o + 2] = colors.grass[2]
        oGrassData[o + 3] = 255
        oFoliageData[o] = colors.foliage[0]
        oFoliageData[o + 1] = colors.foliage[1]
        oFoliageData[o + 2] = colors.foliage[2]
        oFoliageData[o + 3] = 255
        oWaterData[o] = colors.water[0]
        oWaterData[o + 1] = colors.water[1]
        oWaterData[o + 2] = colors.water[2]
        oWaterData[o + 3] = 255
      } else {
        oGrassData[o + 3] = 0
        oFoliageData[o + 3] = 0
        oWaterData[o + 3] = 0
      }
      if (biomeIdBuf[i] < 0) {
        grassData[o + 3] = 0
        foliageData[o + 3] = 0
        waterData[o + 3] = 0
        continue
      }
      const g = blendedAt(x, z, r, 0) // cat 0 = grass
      const f = blendedAt(x, z, r, 1) // cat 1 = foliage
      const w = blendedAt(x, z, r, 2) // cat 2 = water
      if (g) { grassData[o] = g[0]; grassData[o + 1] = g[1]; grassData[o + 2] = g[2]; grassData[o + 3] = 255 } else { grassData[o + 3] = 0 }
      if (f) { foliageData[o] = f[0]; foliageData[o + 1] = f[1]; foliageData[o + 2] = f[2]; foliageData[o + 3] = 255 } else { foliageData[o + 3] = 0 }
      if (w) { waterData[o] = w[0]; waterData[o + 1] = w[1]; waterData[o + 2] = w[2]; waterData[o + 3] = 255 } else { waterData[o + 3] = 0 }
    }
  }
  textures.grassTex.needsUpdate = true
  textures.foliageTex.needsUpdate = true
  textures.waterTex.needsUpdate = true
  textures.origGrassTex.needsUpdate = true
  textures.origFoliageTex.needsUpdate = true
  textures.origWaterTex.needsUpdate = true
}

// ---------------------------------------------------------------------------
// Textures
// ---------------------------------------------------------------------------
let textures = null
let categoryTex = null

function ensureTextures () {
  const THREE = globalThis.THREE
  if (!THREE || textures) return
  const makeTex = () => {
    const data = new Uint8Array(MAP_SIZE * MAP_SIZE * 4)
    const tex = new THREE.DataTexture(data, MAP_SIZE, MAP_SIZE, THREE.RGBAFormat, THREE.UnsignedByteType)
    tex.minFilter = THREE.NearestFilter
    tex.magFilter = THREE.NearestFilter
    tex.wrapS = THREE.ClampToEdgeWrapping
    tex.wrapT = THREE.ClampToEdgeWrapping
    tex.needsUpdate = true
    return tex
  }
  // blended = pre-averaged colors (what gets rendered);
  // orig = per-column reference colors (what the mesher baked into vertices,
  // used by the legacy shader to classify each vertex category).
  textures = {
    grassTex: makeTex(),
    foliageTex: makeTex(),
    waterTex: makeTex(),
    origGrassTex: makeTex(),
    origFoliageTex: makeTex(),
    origWaterTex: makeTex()
  }
}

function packedSetOf (table) {
  const set = new Set()
  for (const [name, color] of Object.entries(table)) {
    if (name === 'DEFAULT') continue
    set.add(color)
  }
  return set
}

const GRASS_SET = packedSetOf(GRASS_TINTS)
const FOLIAGE_SET = packedSetOf(FOLIAGE_TINTS)

// Category per palette index: 0 = none/other (fixed tints, redstone), 1 = grass, 2 = foliage.
// Water is NOT palette-rendered (the mesher bakes water colors into legacy
// vertex-color geometry), so water is handled by the legacy shader patch only.
function buildCategoryTexture (paletteTex) {
  const THREE = globalThis.THREE
  if (!THREE) return null
  let src = null
  try { src = paletteTex?.image?.data } catch {}
  const data = new Uint8Array(256 * 4)
  for (let i = 0; i < 256; i++) {
    const r = Math.round((src?.[i * 4] ?? 1) * 255)
    const g = Math.round((src?.[i * 4 + 1] ?? 1) * 255)
    const b = Math.round((src?.[i * 4 + 2] ?? 1) * 255)
    data[i * 4 + 3] = 255
    if (r === 255 && g === 255 && b === 255) continue // index 0 = untinted
    const packed = (r << 16) | (g << 8) | b
    let cat = 0
    if (GRASS_SET.has(packed)) cat = 1
    else if (FOLIAGE_SET.has(packed)) cat = 2
    data[i * 4] = cat
  }
  const tex = new THREE.DataTexture(data, 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType)
  tex.minFilter = THREE.NearestFilter
  tex.magFilter = THREE.NearestFilter
  tex.needsUpdate = true
  return tex
}

// ---------------------------------------------------------------------------
// Cube shader patch
// ---------------------------------------------------------------------------
const V_OUT_ANCHOR = 'flat out int v_tintIndex;'
const V_POS_ANCHOR = /vec3 facePos = BASE\[faceId\] \+ u \* DU\[faceId\] \+ v \* DV\[faceId\];/
const F_IN_ANCHOR = 'flat in int v_tintIndex;'
const F_TINT_ANCHOR = /vec3 tint = texelFetch\(u_tintPalette, ivec2\(v_tintIndex, 0\), 0\)\.rgb;/

const F_TINT_BLOCK = `vec3 tint;
    {
      vec3 evsOrig = texelFetch(u_tintPalette, ivec2(v_tintIndex, 0), 0).rgb;
      tint = evsOrig;
      if (u_evsEnabled > 0.5 && v_tintIndex != 0) {
        float evsCat = texelFetch(u_evsCategories, ivec2(v_tintIndex, 0), 0).r * 255.0;
        if (evsCat > 0.5) {
          vec2 evsTexel = floor(v_evsWorldPos.xz - u_evsMapOrigin);
          if (all(greaterThanEqual(evsTexel, vec2(0.0))) && all(lessThan(evsTexel, vec2(u_evsMapSize)))) {
            ivec2 evsTc = ivec2(evsTexel);
            vec4 evsB;
            if (evsCat < 1.5) evsB = texelFetch(u_evsGrassMap, evsTc, 0);
            else evsB = texelFetch(u_evsFoliageMap, evsTc, 0);
            if (evsB.a > 0.5) tint = evsB.rgb;
          }
        }
      }
    }`

let targetMaterial = null
let origVertexShader = null
let origFragmentShader = null
let cubeAnchorWarnMat = null

// Pure cube-shader patch (no material side effects) — shared with the GLSL verifier.
const debugPatchCubeShaders = (v, f) => {
  if (!v || !f) return null
  if (v.includes('v_evsWorldPos') || f.includes('u_evsGrassMap')) return null // already patched
  if (!V_OUT_ANCHOR || !v.includes(V_OUT_ANCHOR) || !V_POS_ANCHOR.test(v) ||
    !f.includes(F_IN_ANCHOR) || !F_TINT_ANCHOR.test(f)) return null
  return {
    vertex: v
      .replace(V_OUT_ANCHOR, V_OUT_ANCHOR + '\nout vec3 v_evsWorldPos;')
      .replace(V_POS_ANCHOR,
        'v_evsWorldPos = vec3(float(sX * 16 + int(lx)), float(sY * 16 + int(ly)), float(sZ * 16 + int(lz)));\n    vec3 facePos = BASE[faceId] + u * DU[faceId] + v * DV[faceId];'),
    fragment: f
      .replace(F_IN_ANCHOR,
        F_IN_ANCHOR + `\nin vec3 v_evsWorldPos;
uniform sampler2D u_evsGrassMap;
uniform sampler2D u_evsFoliageMap;
uniform sampler2D u_evsCategories;
uniform vec2 u_evsMapOrigin;
uniform float u_evsMapSize;
uniform float u_evsEnabled;`)
      .replace(F_TINT_ANCHOR, F_TINT_BLOCK)
  }
}

function patchMaterial (mat) {
  const v = mat.vertexShader || ''
  const f = mat.fragmentShader || ''
  const patched = debugPatchCubeShaders(v, f)
  if (!patched) {
    if (cubeAnchorWarnMat !== mat) {
      cubeAnchorWarnMat = mat
      console.warn('[biome-blend] cube shader anchors not found, grass/foliage blending unavailable (renderer version mismatch?)')
    }
    return false
  }
  origVertexShader = v
  origFragmentShader = f
  mat.vertexShader = patched.vertex
  mat.fragmentShader = patched.fragment

  mat.uniforms.u_evsGrassMap = { value: textures.grassTex }
  mat.uniforms.u_evsFoliageMap = { value: textures.foliageTex }
  mat.uniforms.u_evsCategories = { value: categoryTex }
  mat.uniforms.u_evsMapOrigin = { value: new (globalThis.THREE.Vector2)(mapOriginX, mapOriginZ) }
  mat.uniforms.u_evsMapSize = { value: MAP_SIZE }
  mat.uniforms.u_evsEnabled = { value: blendEnabled() ? 1 : 0 }
  mat.needsUpdate = true
  return true
}

function restoreMaterial () {
  if (!targetMaterial) return
  try {
    if (origVertexShader) targetMaterial.vertexShader = origVertexShader
    if (origFragmentShader) targetMaterial.fragmentShader = origFragmentShader
    for (const key of ['u_evsGrassMap', 'u_evsFoliageMap', 'u_evsCategories', 'u_evsMapOrigin', 'u_evsMapSize', 'u_evsEnabled']) {
      delete targetMaterial.uniforms[key]
    }
    targetMaterial.needsUpdate = true
  } catch {}
  targetMaterial = null
}

function blendEnabled () {
  return state.enabled && RADIUS_OPTIONS[state.radiusIdx].blocks > 0
}

function syncUniforms () {
  const u = targetMaterial?.uniforms
  if (!u?.u_evsEnabled) return
  try {
    // rebind after textures were re-created (deactivate -> reactivate in same world)
    if (textures && u.u_evsGrassMap.value !== textures.grassTex) {
      u.u_evsGrassMap.value = textures.grassTex
      u.u_evsFoliageMap.value = textures.foliageTex
      if (categoryTex) u.u_evsCategories.value = categoryTex
    }
    u.u_evsMapOrigin.value.set(mapOriginX, mapOriginZ)
    u.u_evsMapSize.value = MAP_SIZE
    u.u_evsEnabled.value = blendEnabled() ? 1 : 0
  } catch {}
}

function findCubeMaterial () {
  // In shader-cubes mode the cube faces live in the GLOBAL block buffer mesh
  // (scene child with a_w0..a_w3 attributes), not in per-section objects —
  // search the whole scene graph.
  if (!worldRenderer?.scene) return null
  let found = null
  try {
    worldRenderer.scene.traverse(child => {
      if (found) return
      const mat = child?.material
      const geom = child?.geometry
      if (mat?.isShaderMaterial && mat.uniforms?.u_tintPalette && geom?.getAttribute?.('a_w0')) found = mat
    })
  } catch {}
  return found
}

function ensurePatched () {
  if (!worldRenderer) return
  const mat = findCubeMaterial()
  if (!mat) return
  if (targetMaterial === mat) { syncUniforms(); return }
  restoreMaterial()
  ensureTextures()
  if (!categoryTex || !categoryTex.__forPalette || categoryTex.__forPalette !== mat.uniforms.u_tintPalette.value) {
    categoryTex?.dispose?.()
    categoryTex = buildCategoryTexture(mat.uniforms.u_tintPalette.value)
    if (categoryTex) categoryTex.__forPalette = mat.uniforms.u_tintPalette.value
  }
  if (!categoryTex) return
  if (patchMaterial(mat)) {
    targetMaterial = mat
    console.log('[biome-blend] cube shader patched, biome blending active')
  }
}

// ---------------------------------------------------------------------------
// Legacy vertex-color shaders (water in the global blend buffer, plants /
// leaves / vines in the global opaque buffer, per-section fallback meshes).
// Patched on the GPU: each vertex is classified by matching its baked color
// against the column reference colors, then re-multiplied by the blended
// average. No CPU vertex work, survives partial buffer uploads and rebases.
// ---------------------------------------------------------------------------
const L_V_GLOBAL_ANCHOR = 'vec3 relativePos = a_origin + u_originDelta + position - u_cameraOriginFrac;'
const L_V_POOLED_ANCHOR = 'vec3 relativePos = modelMatrix[3].xyz + u_originDelta + position - u_cameraOriginFrac;'
const L_V_COLOR_ANCHOR = 'vColor = color;'
const L_F_IN_ANCHOR = 'in vec3 vColor;'
const L_F_COLOR_ANCHOR = 'vec3 rgb = texColor.rgb * vColor * Lm;'

const L_GLSL_LIB = `
uniform sampler2D u_evsOrigGrass;
uniform sampler2D u_evsOrigFoliage;
uniform sampler2D u_evsOrigWater;
uniform sampler2D u_evsBlendGrass;
uniform sampler2D u_evsBlendFoliage;
uniform sampler2D u_evsBlendWater;
uniform vec2 u_evsMapOrigin;
uniform float u_evsMapSize;
uniform float u_evsEnabled;
uniform vec3 u_evsRenderOrigin; // global buffers only (unused on pooled meshes)
out vec3 v_evsColor;

// Vanilla "Biome Blend": pick the vertex category by matching its baked color
// (biome tint x side/AO shading) against the column reference colors, then
// re-multiply by the blended average of the surrounding columns. Same
// heuristic as the CPU classification: grass is checked first, lowest
// residual wins (threshold 0.09 in 0..1 color units).
vec3 evsDetect (vec3 vcol, vec2 tc) {
  vec3 res = vcol;
  float best = 0.09;
  vec4 og = texelFetch(u_evsOrigGrass, ivec2(tc), 0);
  if (og.a > 0.5 && og.r > 0.08) {
    float m = vcol.r / og.r;
    if (m >= 0.15 && m <= 1.1) {
      float resid = abs(vcol.g - og.g * m) + abs(vcol.b - og.b * m);
      if (resid < best) {
        vec4 b = texelFetch(u_evsBlendGrass, ivec2(tc), 0);
        if (b.a > 0.5) { best = resid; res = b.rgb * m; }
      }
    }
  }
  vec4 ofo = texelFetch(u_evsOrigFoliage, ivec2(tc), 0);
  if (ofo.a > 0.5 && ofo.r > 0.08) {
    float m = vcol.r / ofo.r;
    if (m >= 0.15 && m <= 1.1) {
      float resid = abs(vcol.g - ofo.g * m) + abs(vcol.b - ofo.b * m);
      if (resid < best) {
        vec4 b = texelFetch(u_evsBlendFoliage, ivec2(tc), 0);
        if (b.a > 0.5) { best = resid; res = b.rgb * m; }
      }
    }
  }
  vec4 ow = texelFetch(u_evsOrigWater, ivec2(tc), 0);
  if (ow.a > 0.5 && ow.r > 0.08) {
    float m = vcol.r / ow.r;
    if (m >= 0.15 && m <= 1.1) {
      float resid = abs(vcol.g - ow.g * m) + abs(vcol.b - ow.b * m);
      if (resid < best) {
        vec4 b = texelFetch(u_evsBlendWater, ivec2(tc), 0);
        if (b.a > 0.5) { best = resid; res = b.rgb * m; }
      }
    }
  }
  return res;
}`

// Pure legacy-shader patch (no material side effects) — shared with the GLSL verifier.
const debugPatchLegacyShaders = (v, f) => {
  if (!v || !f) return null
  if (v.includes('u_evsOrigGrass') || f.includes('v_evsColor')) return null // already patched
  const isGlobal = v.includes(L_V_GLOBAL_ANCHOR)
  const isPooled = v.includes(L_V_POOLED_ANCHOR)
  if (!isGlobal && !isPooled) return null
  if (!v.includes(L_V_COLOR_ANCHOR) || !f.includes(L_F_IN_ANCHOR) || !f.includes(L_F_COLOR_ANCHOR)) return null
  // World block position: global buffers keep per-vertex section origin
  // (a_origin = sectionWorld - renderOrigin); pooled meshes translate via
  // modelMatrix (worldX = sectionWorld + 8, positions are section-local -8..8).
  const worldExpr = isGlobal
    ? '(a_origin + u_evsRenderOrigin + position)'
    : '(modelMatrix[3].xyz + position)'
  const vertex = v
    .replace('void main() {', L_GLSL_LIB + '\nvoid main() {')
    .replace(L_V_COLOR_ANCHOR, `{
  vec2 evsTexel = floor(${worldExpr}.xz) - u_evsMapOrigin;
  vec3 evsOut = color;
  if (u_evsEnabled > 0.5 && evsTexel.x >= 0.0 && evsTexel.y >= 0.0 && evsTexel.x < u_evsMapSize && evsTexel.y < u_evsMapSize) {
    evsOut = evsDetect(color, evsTexel);
  }
  v_evsColor = evsOut;
}
    vColor = color;`)
  const fragment = f
    .replace(L_F_IN_ANCHOR, L_F_IN_ANCHOR + '\nin vec3 v_evsColor;\nuniform float u_evsEnabled;')
    .replace(L_F_COLOR_ANCHOR, 'vec3 rgb = texColor.rgb * (u_evsEnabled > 0.5 ? v_evsColor : vColor) * Lm;')
  return { vertex, fragment, isGlobal }
}

const legacyPatched = new Set()

function patchLegacyMaterial (mat) {
  if (!textures || !globalThis.THREE || mat?.userData?.__evsLegacy) return false
  const patched = debugPatchLegacyShaders(mat.vertexShader, mat.fragmentShader)
  if (!patched) return false
  mat.userData.__evsLegacyOrig = { v: mat.vertexShader, f: mat.fragmentShader }
  mat.vertexShader = patched.vertex
  mat.fragmentShader = patched.fragment
  mat.uniforms.u_evsOrigGrass = { value: textures.origGrassTex }
  mat.uniforms.u_evsOrigFoliage = { value: textures.origFoliageTex }
  mat.uniforms.u_evsOrigWater = { value: textures.origWaterTex }
  mat.uniforms.u_evsBlendGrass = { value: textures.grassTex }
  mat.uniforms.u_evsBlendFoliage = { value: textures.foliageTex }
  mat.uniforms.u_evsBlendWater = { value: textures.waterTex }
  mat.uniforms.u_evsMapOrigin = { value: new (globalThis.THREE.Vector2)(mapOriginX, mapOriginZ) }
  mat.uniforms.u_evsMapSize = { value: MAP_SIZE }
  mat.uniforms.u_evsEnabled = { value: blendEnabled() ? 1 : 0 }
  if (patched.isGlobal) mat.uniforms.u_evsRenderOrigin = { value: new (globalThis.THREE.Vector3)() }
  mat.needsUpdate = true
  mat.userData.__evsLegacy = true
  legacyPatched.add(mat)
  console.log('[biome-blend] legacy shader patched (' + (patched.isGlobal ? 'global buffer' : 'pooled mesh') + ')')
  return true
}

let legacyScanCounter = 0

function ensureLegacyPatched () {
  if (!worldRenderer?.scene || !textures) return
  // materials are created lazily as the first legacy sections mesh; rescan
  // every 5th tick (~1.5 s) to catch late-created / cloned (fade pass) materials
  if (legacyScanCounter++ % 5 !== 0) return
  try {
    worldRenderer.scene.traverse(obj => {
      const mats = Array.isArray(obj?.material) ? obj.material : [obj?.material]
      for (const mat of mats) {
        if (mat?.isShaderMaterial && !mat.userData?.__evsLegacy) patchLegacyMaterial(mat)
      }
    })
  } catch {}
}

function syncLegacyUniforms () {
  if (!legacyPatched.size) return
  let ro = null
  try { ro = worldRenderer?.chunkMeshManager?.getRenderOrigin?.() } catch {}
  const enabled = blendEnabled() ? 1 : 0
  for (const mat of legacyPatched) {
    const u = mat?.uniforms
    if (!u?.u_evsEnabled) continue
    try {
      if (textures && u.u_evsBlendGrass.value !== textures.grassTex) {
        u.u_evsOrigGrass.value = textures.origGrassTex
        u.u_evsOrigFoliage.value = textures.origFoliageTex
        u.u_evsOrigWater.value = textures.origWaterTex
        u.u_evsBlendGrass.value = textures.grassTex
        u.u_evsBlendFoliage.value = textures.foliageTex
        u.u_evsBlendWater.value = textures.waterTex
      }
      u.u_evsMapOrigin.value.set(mapOriginX, mapOriginZ)
      u.u_evsMapSize.value = MAP_SIZE
      u.u_evsEnabled.value = enabled
      if (u.u_evsRenderOrigin && ro) u.u_evsRenderOrigin.value.set(ro.x, ro.y, ro.z)
    } catch {}
  }
}

function restoreLegacyMaterials () {
  for (const mat of legacyPatched) {
    try {
      const orig = mat.userData?.__evsLegacyOrig
      if (orig) {
        mat.vertexShader = orig.v
        mat.fragmentShader = orig.f
        for (const key of ['u_evsOrigGrass', 'u_evsOrigFoliage', 'u_evsOrigWater', 'u_evsBlendGrass', 'u_evsBlendFoliage', 'u_evsBlendWater', 'u_evsMapOrigin', 'u_evsMapSize', 'u_evsEnabled', 'u_evsRenderOrigin']) {
          delete mat.uniforms[key]
        }
        mat.needsUpdate = true
      }
      if (mat.userData) delete mat.userData.__evsLegacy
    } catch {}
  }
  legacyPatched.clear()
}

// ---------------------------------------------------------------------------
// Status overlay
// ---------------------------------------------------------------------------
let overlayEl = null
let overlayHideTimer = null

function showOverlay (text) {
  try {
    if (!overlayEl || !overlayEl.isConnected) {
      overlayEl = document.createElement('div')
      overlayEl.id = 'evs-biome-blend-status'
      overlayEl.style.cssText = 'position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:99999;' +
        'background:rgba(0,0,0,0.55);color:#fff;font:14px monospace;padding:4px 10px;border-radius:4px;' +
        'pointer-events:none;transition:opacity .3s;opacity:0;text-shadow:1px 1px 0 #000;'
      document.body?.appendChild(overlayEl)
    }
    overlayEl.textContent = text
    overlayEl.style.opacity = '1'
    clearTimeout(overlayHideTimer)
    overlayHideTimer = setTimeout(() => { if (overlayEl) overlayEl.style.opacity = '0' }, 2200)
  } catch {}
}

// ---------------------------------------------------------------------------
// User actions (rendered by the Mods page: mod -> Actions)
// ---------------------------------------------------------------------------
function statusText () {
  const label = RADIUS_OPTIONS[state.radiusIdx].label
  return `Biome Blend: ${state.enabled ? (RADIUS_OPTIONS[state.radiusIdx].blocks === 0 ? 'OFF (radius 0)' : 'ON, ' + label) : 'disabled'}`
}

function attachActions () {
  const entry = globalThis.loadedMods?.[MOD_NAME]
  if (!entry) return false
  entry.toggleBlend = () => {
    state.enabled = !state.enabled
    if (optsAvailable()) window.options[OPT_ENABLED] = state.enabled
    saveState()
    mapDirty = true
    showOverlay(statusText())
    console.log('[biome-blend]', statusText())
  }
  entry.cycleRadius = () => {
    state.radiusIdx = (state.radiusIdx + 1) % RADIUS_OPTIONS.length
    if (optsAvailable()) window.options[OPT_RADIUS] = RADIUS_VALUES[state.radiusIdx] ?? 5
    saveState()
    mapDirty = true
    showOverlay(statusText())
    console.log('[biome-blend]', statusText())
  }
  entry.blendStatus = () => statusText()
  return true
}

// ---------------------------------------------------------------------------
// World wiring
// ---------------------------------------------------------------------------
let worldRenderer = null
let loopTimer = null
let attachTimer = null
let chunkLoadHook = null
let disposed = false

function setWorld (world) {
  if (disposed || !world || world === worldRenderer) return
  worldRenderer = world
  legacyPatched.clear() // new world => new materials
  startLoop()
}

let worldTicks = 0
let diagLogged = false

function tick () {
  try {
    if (disposed) return
    if (!worldRenderer && globalThis.world) setWorld(globalThis.world)
    if (!worldRenderer) return
    worldTicks++
    ensurePatched()
    ensureLegacyPatched()
    if (!blendEnabled()) {
      if (targetMaterial) syncUniforms()
      syncLegacyUniforms()
      if (!diagLogged && worldTicks >= 40) {
        diagLogged = true
        console.log('[biome-blend] blending is off (disabled or radius 0) — change it in Options -> Advanced -> All Settings (search "biome-blend") or via mod Actions')
      }
      return
    }
    ensureMapAnchor()
    const painted = paintChunks(10)
    if (painted > 0 || mapDirty) {
      rebuildBlends()
      mapDirty = false
    }
    syncUniforms()
    syncLegacyUniforms()
    if (!diagLogged && worldTicks >= 40) {
      diagLogged = true
      if (!targetMaterial && !legacyPatched.size) {
        console.warn('[biome-blend] no renderer materials found after ~12 s (sections:', Object.keys(worldRenderer.sectionObjects || {}).length, ') — renderer version mismatch?')
      } else {
        console.log('[biome-blend] active: cube shader ' + (targetMaterial ? 'patched' : 'not found') + ', legacy materials: ' + legacyPatched.size)
      }
    }
  } catch (e) {
    console.warn('[biome-blend] tick error:', e?.message || e)
  }
}

function startLoop () {
  if (loopTimer || disposed) return
  loopTimer = setInterval(tick, 300)
  tick()
}

function hookChunkEvents () {
  try {
    const world = getBot()?.world
    if (!world?.on || world.__evsBiomeBlendHook) return
    world.__evsBiomeBlendHook = true
    chunkLoadHook = (cx, cz) => {
      if (Number.isFinite(cx) && Number.isFinite(cz)) clearChunkRegion(cx, cz)
      else mapDirty = true
    }
    world.on('chunkColumnUnload', chunkLoadHook)
  } catch {}
}

function cleanup () {
  disposed = true
  stopSettingsPolling()
  if (loopTimer) { clearInterval(loopTimer); loopTimer = null }
  if (attachTimer) { clearInterval(attachTimer); attachTimer = null }
  try {
    const world = getBot()?.world
    if (world && chunkLoadHook) {
      world.off?.('chunkColumnUnload', chunkLoadHook)
      world.__evsBiomeBlendHook = false
    }
  } catch {}
  restoreMaterial()
  restoreLegacyMaterials()
  try {
    if (textures) {
      for (const tex of Object.values(textures)) tex?.dispose?.()
    }
    categoryTex?.dispose?.()
  } catch {}
  textures = null
  categoryTex = null
  paintedChunks.clear()
  biomeIdBuf.fill(-1)
  worldTicks = 0
  diagLogged = false
  cubeAnchorWarnMat = null
  worldRenderer = null
}

// ---------------------------------------------------------------------------
// Mod hooks (called by minecraft-renderer callModsMethod)
// ---------------------------------------------------------------------------
export default (backend) => {
  loadState()
  startSettingsPolling()
  disposed = false
  hookChunkEvents()
  if (globalThis.world) setWorld(globalThis.world)
  console.log('[biome-blend] three.js backend loaded (v0.2.0)')
  if (!attachTimer) {
    attachTimer = setInterval(() => {
      if (attachActions() && attachTimer) { clearInterval(attachTimer); attachTimer = null }
    }, 800)
  }
}

export const worldReady = (world) => {
  loadState()
  startSettingsPolling()
  disposed = false
  hookChunkEvents()
  setWorld(world)
  console.log('[biome-blend] world renderer attached')
}

export const menuBackgroundReady = () => {
  // nothing to blend in the menu panorama
}

export const deactivate = () => {
  cleanup()
  console.log('[biome-blend] deactivated')
}

// debug/testing hooks (harmless in production)
export const __debug = {
  resolveTints,
  colorsForBiomeId,
  paintChunks,
  rebuildBlends,
  blendedAt,
  biomeIdBuf,
  get mapOriginX () { return mapOriginX },
  set mapOriginX (v) { mapOriginX = v },
  get mapOriginZ () { return mapOriginZ },
  set mapOriginZ (v) { mapOriginZ = v },
  get textures () { return textures },
  get sat () { return sat },
  state,
  MAP_SIZE,
  RADIUS_OPTIONS,
  RADIUS_VALUES,
  settings: { OPT_ENABLED, OPT_RADIUS },
  loadState,
  syncStateFromOptions,
  buildCategoryTexture,
  debugPatchCubeShaders,
  debugPatchLegacyShaders,
  ensureSat,
  get legacyPatched () { return legacyPatched },
  get paintedChunks () { return paintedChunks }
}


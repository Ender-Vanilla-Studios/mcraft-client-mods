//@ts-check
/**
 * evs.biome-blend — плавное смешивание цветов воды, травы, высокой травы,
 * папоротников, лиан и листвы на границах биомов (Biome Blend как в ванильном
 * Minecraft / Sodium).
 *
 * КАК РАБОТАЕТ (под текущий minecraft-web-client + minecraft-renderer 0.1.157+):
 *
 * 1. Геометрия секций в этом рендерере почти никогда не лежит в per-section мешах:
 *    она батчится в глобальные буферы chunkMeshManager.globalLegacyBuffer (opaque) и
 *    chunkMeshManager.globalLegacyBlendBuffer (вода/прозрачное). Per-section меш
 *    (sectionObjects[key].mesh) существует только как редкий fallback при переполнении
 *    глобального буфера. Мод обрабатывает ОБА пути.
 *
 * 2. Клиент вызывает у threeJsBackend-модов только:
 *      - callModsMethod('default', backend)          — при инициализации рендерера;
 *      - callModsMethod('worldReady', worldRenderer) — когда мир готов (graphicsBackendBase.ts);
 *      - module.deactivate()                         — при выключении мода (clientMods.ts).
 *    Поэтому мод также стартует прямо при import, если мир уже существует
 *    (установка мода после входа в мир), и сам периодически досматривает новые секции.
 *
 * 3. Месер печёт цвет вершины как tint(биом колонки блока) × AO/затенение; освещение
 *    (a_skyLight/a_blockLight) — отдельный атрибут. Поэтому корректный блендинг —
 *    умножить цвет каждой тинтованной грани на отношение усреднённого тинта соседних
 *    колонок (радиус как в ваниле: 3x3/5x5/7x7) к своему тинту. В однородном биоме
 *    отношение ровно 1 — мод не трогает ни один пиксель. Таблица тинтов — та же,
 *    что в месере (minecraft-data data/pc/1.16.2/tints.json, последний ключ побеждает).
 *
 * 4. Данные биомов/блоков читаются из bot.world (window.bot) — того же источника,
 *    из которого клиент кормит месер: getBiome/getBlock (prismarine-world, асинхронные,
 *    поэтому выборки батчатся). Имена биомов — из globalThis.loadedData.biomes.
 *
 * 5. Как отличить тинтованные грани: у нетинтованных вершин цвет серый
 *    (tint=[1,1,1] × затенение), у тинтованных — хроматичный. Дальше блок ячейки
 *    определяется через bot.world.getBlock по ячейке чуть «внутри» грани, и по имени
 *    блока выбирается категория тинта (grass/foliage/water; grass_block — только верх).
 *
 * НАСТРОЙКИ (читаются из window.options — то же хранилище, куда пишет
 * getModSettingsProxy в clientMods.ts; применяются на лету, без перезахода):
 *   window.options['mod-evs.biome-blend-enabled']     true | false (по умолчанию true)
 *   window.options['mod-evs.biome-blend-blendRadius'] '0' | '3x3' | '5x5' | '7x7' (по умолчанию '5x5')
 * В списке модов появляются кнопки Actions (actionsMain): cycleBlendRadius, toggleEnabled.
 *
 * Отключение мода / радиус '0' возвращает исходные цвета вершин (оригиналы хранятся).
 */

// #region настройки и утилиты

const MOD_NAME = 'evs.biome-blend'
const LOG_PREFIX = '[evs.biome-blend]'
const KEY_ENABLED = `mod-${MOD_NAME}-enabled`
const KEY_RADIUS = `mod-${MOD_NAME}-blendRadius`
const RADIUS_DEFAULT = 2 // '5x5'
const SCAN_INTERVAL_MS = 500
const MAX_CONCURRENT_SECTIONS = 16
/** Защита от зависания одной секции (недогруженный чанк и т.п.). */
const SECTION_TIMEOUT_MS = 8000

const readOption = (/** @type {string} */ key) => {
  try {
    const options = /** @type {any} */ (globalThis).options
    const value = options ? options[key] : undefined
    return value === undefined ? null : value
  } catch {
    return null
  }
}

const isEnabled = () => readOption(KEY_ENABLED) !== false

/** '0' → 0, '3x3' → 1, '5x5' → 2 (по умолчанию), '7x7' → 3. */
const blendRadius = () => {
  const value = readOption(KEY_RADIUS)
  if (value === '0' || value === 0) return 0
  if (value === '3x3') return 1
  if (value === '7x7') return 3
  return RADIUS_DEFAULT
}

const clamp = (/** @type {number} */ v, /** @type {number} */ min, /** @type {number} */ max) => (v < min ? min : v > max ? max : v)

// #endregion

// #region таблицы тинтов (точная копия data/pc/1.16.2/tints.json из minecraft-data,
// как её читает месер в minecraft-renderer/src/mesher-shared/models.ts — включая
// разрешение «последний ключ побеждает», поэтому значения всегда совпадают
// с теми, что уже запечены в цветах вершин)

const TINTS_GRASS = { badlands: 0x90814d, badlands_plateau: 0x90814d, eroded_badlands: 0x90814d, modified_badlands_plateau: 0x90814d, modified_wooded_badlands_plateau: 0x90814d, wooded_badlands_plateau: 0x90814d, desert: 0xbfb755, desert_hills: 0xbfb755, desert_lakes: 0xbfb755, savanna: 0xbfb755, savanna_plateau: 0xbfb755, shattered_savanna: 0xbfb755, shattered_savanna_plateau: 0xbfb755, nether_wastes: 0xbfb755, soul_sand_valley: 0xbfb755, crimson_forest: 0xbfb755, warped_forest: 0xbfb755, basalt_deltas: 0xbfb755, jungle: 0x59c93c, jungle_hills: 0x59c93c, modified_jungle: 0x59c93c, bamboo_jungle: 0x59c93c, bamboo_jungle_hills: 0x59c93c, jungle_edge: 0x64c73f, modified_jungle_edge: 0x64c73f, forest: 0x79c05a, flower_forest: 0x79c05a, wooded_hills: 0x79c05a, birch_forest: 0x88bb67, birch_forest_hills: 0x88bb67, tall_birch_forest: 0x88bb67, tall_birch_hills: 0x88bb67, dark_forest: 0x507a32, dark_forest_hills: 0x507a32, swamp: 0x4c763c, swamp_hills: 0x4c763c, plains: 0x91bd59, sunflower_plains: 0x91bd59, beach: 0x91bd59, ocean: 0x8eb971, deep_ocean: 0x8eb971, warm_ocean: 0x8eb971, deep_warm_ocean: 0x8eb971, lukewarm_ocean: 0x8eb971, deep_lukewarm_ocean: 0x8eb971, cold_ocean: 0x8eb971, deep_cold_ocean: 0x8eb971, deep_frozen_ocean: 0x8eb971, river: 0x8eb971, the_end: 0x8eb971, small_end_islands: 0x8eb971, end_barrens: 0x8eb971, end_midlands: 0x8eb971, end_highlands: 0x8eb971, the_void: 0x8eb971, mushroom_fields: 0x55c93f, mushroom_field_shore: 0x55c93f, mountains: 0x8ab689, mountain_edge: 0x8ab689, gravelly_mountains: 0x8ab689, modified_gravelly_mountains: 0x8ab689, wooded_mountains: 0x8ab689, stone_shore: 0x8ab689, snowy_beach: 0x83b593, giant_tree_taiga: 0x86b87f, giant_tree_taiga_hills: 0x86b87f, taiga: 0x86b783, taiga_hills: 0x86b783, taiga_mountains: 0x86b783, giant_spruce_taiga: 0x86b783, giant_spruce_taiga_hills: 0x86b783, snowy_tundra: 0x80b497, snowy_mountains: 0x80b497, ice_spikes: 0x80b497, snowy_taiga: 0x80b497, snowy_taiga_hills: 0x80b497, snowy_taiga_mountains: 0x80b497, frozen_ocean: 0x80b497, frozen_river: 0x80b497 }
const TINTS_GRASS_DEFAULT = 0x79c05a

const TINTS_FOLIAGE = { badlands: 0x9e814d, badlands_plateau: 0x9e814d, eroded_badlands: 0x9e814d, modified_badlands_plateau: 0x9e814d, modified_wooded_badlands_plateau: 0x9e814d, wooded_badlands_plateau: 0x9e814d, desert: 0xaea42a, desert_hills: 0xaea42a, desert_lakes: 0xaea42a, savanna: 0xaea42a, savanna_plateau: 0xaea42a, shattered_savanna: 0xaea42a, shattered_savanna_plateau: 0xaea42a, nether_wastes: 0xaea42a, soul_sand_valley: 0xaea42a, crimson_forest: 0xaea42a, warped_forest: 0xaea42a, basalt_deltas: 0xaea42a, jungle: 0x30bb0b, jungle_hills: 0x30bb0b, modified_jungle: 0x30bb0b, bamboo_jungle: 0x30bb0b, bamboo_jungle_hills: 0x30bb0b, jungle_edge: 0x3eb80f, modified_jungle_edge: 0x3eb80f, forest: 0x59ae30, flower_forest: 0x59ae30, wooded_hills: 0x59ae30, dark_forest: 0x59ae30, dark_forest_hills: 0x59ae30, birch_forest: 0x6ba941, birch_forest_hills: 0x6ba941, tall_birch_forest: 0x6ba941, tall_birch_hills: 0x6ba941, swamp: 0x6a7039, swamp_hills: 0x6a7039, plains: 0x77ab2f, sunflower_plains: 0x77ab2f, beach: 0x77ab2f, ocean: 0x71a74d, deep_ocean: 0x71a74d, warm_ocean: 0x71a74d, deep_warm_ocean: 0x71a74d, lukewarm_ocean: 0x71a74d, deep_lukewarm_ocean: 0x71a74d, cold_ocean: 0x71a74d, deep_cold_ocean: 0x71a74d, deep_frozen_ocean: 0x71a74d, river: 0x71a74d, the_end: 0x71a74d, small_end_islands: 0x71a74d, end_barrens: 0x71a74d, end_midlands: 0x71a74d, end_highlands: 0x71a74d, the_void: 0x71a74d, mushroom_fields: 0x2bbb0f, mushroom_field_shore: 0x2bbb0f, mountains: 0x6da36b, mountain_edge: 0x6da36b, gravelly_mountains: 0x6da36b, modified_gravelly_mountains: 0x6da36b, wooded_mountains: 0x6da36b, stone_shore: 0x6da36b, snowy_beach: 0x64a278, giant_tree_taiga: 0x68a55f, giant_tree_taiga_hills: 0x68a55f, taiga: 0x68a464, taiga_hills: 0x68a464, taiga_mountains: 0x68a464, giant_spruce_taiga: 0x68a464, giant_spruce_taiga_hills: 0x68a464, snowy_tundra: 0x60a17b, snowy_mountains: 0x60a17b, ice_spikes: 0x60a17b, snowy_taiga: 0x60a17b, snowy_taiga_hills: 0x60a17b, snowy_taiga_mountains: 0x60a17b, frozen_ocean: 0x60a17b, frozen_river: 0x60a17b }
const TINTS_FOLIAGE_DEFAULT = 0x59ae30

const TINTS_WATER = { cold_ocean: 0x3d57d6, deep_cold_ocean: 0x3d57d6, frozen_ocean: 0x3938c9, deep_frozen_ocean: 0x3938c9, frozen_river: 0x3938c9, lukewarm_ocean: 0x45adf2, deep_lukewarm_ocean: 0x45adf2, swamp: 0x617b64, swamp_hills: 0x617b64, warm_ocean: 0x43d5ee, deep_warm_ocean: 0x43d5ee }
const TINTS_WATER_DEFAULT = 0x3f76e4

const TINT_TABLES = {
  grass: { map: TINTS_GRASS, def: TINTS_GRASS_DEFAULT },
  foliage: { map: TINTS_FOLIAGE, def: TINTS_FOLIAGE_DEFAULT },
  water: { map: TINTS_WATER, def: TINTS_WATER_DEFAULT }
}

/** hex → [r, g, b] 0..1 (кэш). */
const tintRgbCache = new Map()
const tintRgb = (/** @type {number} */ hex) => {
  let rgb = tintRgbCache.get(hex)
  if (!rgb) {
    rgb = [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255]
    tintRgbCache.set(hex, rgb)
  }
  return rgb
}

/** Тинт категории для имени биома — та же логика, что prepareTints в месере. */
const biomeTintCache = new Map()
const biomeTint = (/** @type {string} */ category, /** @type {string} */ biomeName) => {
  const key = category + ':' + biomeName
  let rgb = biomeTintCache.get(key)
  if (!rgb) {
    const table = TINT_TABLES[category]
    rgb = tintRgb(table.map[biomeName] ?? table.def)
    biomeTintCache.set(key, rgb)
  }
  return rgb
}

// #endregion

// #region какие блоки тинтованы биомом (по логике месера: tintindex === 0 →
// grass | foliage | water | constant; constant и нетинтованные не трогаем)

/**
 * Значение: 'all' — все грани блока тинтованы, 'up' — только грань вверх
 * (grass_block: тинтована только верхняя текстура). Возвращаемая категория
 * из categoryForBlock: 'grass' | 'up-grass' | 'foliage' | 'water'.
 */
const TINTED_BLOCKS = {
  grass_block: 'up',
  grass: 'grass', short_grass: 'grass', tallgrass: 'grass', tall_grass: 'grass',
  fern: 'grass', large_fern: 'grass', double_plant: 'grass',
  sugar_cane: 'grass', reeds: 'grass',
  kelp: 'grass', kelp_plant: 'grass', seagrass: 'grass', tall_seagrass: 'grass',
  bamboo: 'grass',
  wheat: 'grass', carrots: 'grass', potatoes: 'grass', beetroots: 'grass', sweet_berry_bush: 'grass',
  bush: 'grass', firefly_bush: 'grass', short_dry_grass: 'grass', tall_dry_grass: 'grass', leaf_litter: 'grass',
  sunflower: 'grass', lilac: 'grass', rose_bush: 'grass', peony: 'grass', pitcher_plant: 'grass',
  oak_leaves: 'foliage', jungle_leaves: 'foliage', acacia_leaves: 'foliage',
  dark_oak_leaves: 'foliage', mangrove_leaves: 'foliage',
  azalea_leaves: 'foliage', flowering_azalea_leaves: 'foliage',
  vine: 'foliage',
  water: 'water', flowing_water: 'water', bubble_column: 'water'
}

const categoryForBlock = (/** @type {string | null | undefined} */ blockName) => {
  if (!blockName) return null
  const entry = TINTED_BLOCKS[blockName]
  if (!entry) return null
  return entry === 'up' ? 'up-grass' : entry
}

// #endregion

// #region состояние

const state = {
  /** @type {any} */ renderer: null,
  /** @type {any} */ scanTimer: 0,
  /** @type {number} */ inFlight: 0,
  /** @type {number} */ lastRadius: RADIUS_DEFAULT,
  /** @type {boolean} */ warnedDataSource: false,
  /** Состояние на каждый глобальный буфер (opaque / blend): layout-версия и секции. */
  /** @type {Map<any, { layout: number, sections: Map<string, any> }>} */ buffers: new Map(),
  /** Состояние pooled-мешей sectionObjects[key].mesh. */
  /** @type {Map<string, any>} */ pooled: new Map()
}

const biomeIdCache = new Map() // 'x,y,z' → biomeId | -1
const blendedTintCache = new Map() // 'cat|x,y,z' → [br, bg, bb, ownR, ownG, ownB] | null

const resetCaches = () => {
  biomeIdCache.clear()
  blendedTintCache.clear()
}

// #endregion

// #region доступ к данным (bot.world + loadedData)

const getBotWorld = () => {
  const bot = /** @type {any} */ (globalThis).bot
  return bot && bot.world ? bot.world : null
}

const getBiomesList = () => {
  const loadedData = /** @type {any} */ (globalThis).loadedData
  return loadedData && loadedData.biomes ? loadedData.biomes : null
}

const biomeNameAt = (/** @type {string} */ key) => {
  const id = biomeIdCache.get(key)
  if (id === undefined || id < 0) return null
  const biomes = getBiomesList()
  const biome = biomes ? biomes[id] : null
  return biome && biome.name ? biome.name : null
}

/** Батч-загрузка биомов (world.getBiome асинхронный). -1 — недоступно. */
const loadBiomes = async (/** @type {string[]} */ keys) => {
  const world = getBotWorld()
  if (!world || typeof world.getBiome !== 'function') return
  const missing = keys.filter(key => !biomeIdCache.has(key))
  if (!missing.length) return
  await Promise.all(missing.map(async key => {
    try {
      const [x, y, z] = key.split(',').map(Number)
      const id = await world.getBiome({ x, y, z })
      biomeIdCache.set(key, typeof id === 'number' ? id : -1)
    } catch {
      biomeIdCache.set(key, -1)
    }
  }))
  if (biomeIdCache.size > 120000) biomeIdCache.clear()
}

/** Батч-загрузка имён блоков ячеек. */
const loadBlockNames = async (/** @type {string[]} */ cells) => {
  const world = getBotWorld()
  /** @type {Map<string, string | null>} */
  const names = new Map()
  if (!world || typeof world.getBlock !== 'function') return names
  const CHUNK = 128
  for (let i = 0; i < cells.length; i += CHUNK) {
    const part = cells.slice(i, i + CHUNK)
    await Promise.all(part.map(async cell => {
      try {
        const [x, y, z] = cell.split(',').map(Number)
        const block = await world.getBlock({ x, y, z })
        names.set(cell, block && block.name && block.name !== 'air' ? block.name : null)
      } catch {
        names.set(cell, null)
      }
    }))
  }
  return names
}

const withTimeout = async (/** @type {Promise<any>} */ promise, /** @type {number} */ ms) => {
  let timer = 0
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('section timeout')), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

// #endregion

// #region геометрия: единый доступ к квадам глобального буфера и pooled-меша

/**
 * worldPos вершины = sectionOrigin + localPosition + 8
 * (месер пишет локальные позиции (x&15) - 8 в обоих путях; у глобального буфера
 * sectionOrigin = a_origin + renderOrigin буфера = sx, у pooled — worldX/Y/Z секции).
 */
const buildSectionView = (
    /** @type {any} */ colorsAttr,
    /** @type {any} */ positionAttr,
    /** @type {any} */ indexAttr, // null для глобального буфера: вершины идут по 4 подряд
    /** @type {[number, number, number]} */ sectionOrigin,
    /** @type {number} */ quadCount,
    /** @type {number} */ vertexBase
) => {
  const positions = positionAttr.array
  const colors = colorsAttr.array
  const indices = indexAttr ? indexAttr.array : null
  const ox = sectionOrigin[0]
  const oy = sectionOrigin[1]
  const oz = sectionOrigin[2]

  /** Float-смещения 4 углов квада внутри positions/colors. */
  const quadFloatOffsets = (/** @type {number} */ quad) => {
    const base = (vertexBase + quad * 4) * 3
    if (!indices) return [base, base + 3, base + 6, base + 9]
    const i0 = quad * 6
    const iEnd = Math.min(i0 + 6, indices.length)
    /** @type {number[]} */
    const out = []
    for (let i = i0; i < iEnd && out.length < 4; i++) {
      const value = indices[i] * 3
      if (!out.includes(value)) out.push(value)
    }
    return out
  }

  const quadWorldCorners = (/** @type {number} */ quad) => {
    const offs = quadFloatOffsets(quad)
    /** @type {number[][]} */
    const corners = []
    for (const off of offs) {
      const x = ox + positions[off] + 8
      const y = oy + positions[off + 1] + 8
      const z = oz + positions[off + 2] + 8
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null
      corners.push([x, y, z])
    }
    return corners
  }

  return { colors, quadCount, quadFloatOffsets, quadWorldCorners }
}

/** Центроид и нормаль квада (порядок вершин как у месера даёт внешнюю нормаль). */
const quadCentroidNormal = (/** @type {number[][]} */ corners) => {
  const [p0, p1, p2] = corners
  const e1x = p1[0] - p0[0]; const e1y = p1[1] - p0[1]; const e1z = p1[2] - p0[2]
  const e2x = p2[0] - p0[0]; const e2y = p2[1] - p0[1]; const e2z = p2[2] - p0[2]
  let nx = e1y * e2z - e1z * e2y
  let ny = e1z * e2x - e1x * e2z
  let nz = e1x * e2y - e1y * e2x
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz)
  if (!(len > 1e-8)) return null
  nx /= len; ny /= len; nz /= len
  let cx = 0; let cy = 0; let cz = 0
  for (const p of corners) { cx += p[0]; cy += p[1]; cz += p[2] }
  const inv = 1 / corners.length
  return { cx: cx * inv, cy: cy * inv, cz: cz * inv, nx, ny, nz }
}

/** Быстрый FNV-подобный хэш куска color-атрибута (каждая 4-я вершина). */
const hashColorRange = (/** @type {Float32Array} */ array, /** @type {number} */ from, /** @type {number} */ to) => {
  let h = 0x811c9dc5 | 0
  const end = Math.min(to, array.length)
  for (let i = from; i < end; i += 12) {
    h = Math.imul(h ^ ((array[i] * 4096) | 0), 16777619)
    h = Math.imul(h ^ ((array[i + 1] * 4096) | 0), 16777619)
    h = Math.imul(h ^ ((array[i + 2] * 4096) | 0), 16777619)
  }
  return (h >>> 0) + ':' + (end - from)
}

// #endregion

// #region тинты: средний по радиусу и собственный

/**
 * [blendedR, blendedG, blendedB, ownR, ownG, ownB] для ячейки, либо null.
 * Неизвестные соседи считаются своим биомом (стратегия «не портить»).
 */
const blendedAndOwnTint = (/** @type {string} */ category, /** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ z, /** @type {number} */ r) => {
  const cacheKey = category + '|' + x + ',' + y + ',' + z
  if (blendedTintCache.has(cacheKey)) return blendedTintCache.get(cacheKey)

  const ownBiome = biomeNameAt(x + ',' + y + ',' + z)
  const own = ownBiome ? biomeTint(category, ownBiome) : null
  if (!own) {
    if (blendedTintCache.size > 60000) blendedTintCache.clear()
    blendedTintCache.set(cacheKey, null)
    return null
  }
  let br = 0; let bg = 0; let bb = 0
  const n = (2 * r + 1) * (2 * r + 1)
  for (let dz = -r; dz <= r; dz++) {
    for (let dx = -r; dx <= r; dx++) {
      const neighborBiome = biomeNameAt((x + dx) + ',' + y + ',' + (z + dz))
      const tint = biomeTint(category, neighborBiome || /** @type {string} */ (ownBiome))
      br += tint[0]; bg += tint[1]; bb += tint[2]
    }
  }
  const result = [br / n, bg / n, bb / n, own[0], own[1], own[2]]
  if (blendedTintCache.size > 60000) blendedTintCache.clear()
  blendedTintCache.set(cacheKey, result)
  return result
}

// #endregion

// #region загрузка на GPU

/** Пометить диапазон color-атрибута к загрузке (частично, если буфер «спокоен»). */
const markColorRangeUploaded = (/** @type {any} */ buffer, /** @type {any} */ colorsAttr, /** @type {number} */ floatStart, /** @type {number} */ floatCount) => {
  const quiet = !buffer || (
      (!buffer.getPendingDirtyRanges || buffer.getPendingDirtyRanges().length === 0) &&
      (!buffer.hasPendingReplace || !buffer.hasPendingReplace())
  )
  if (quiet && typeof colorsAttr.addUpdateRange === 'function') {
    colorsAttr.addUpdateRange(floatStart, floatCount)
  }
  colorsAttr.needsUpdate = true
}

// #endregion

// #region очередь секций

const queue = []

const enqueue = (/** @type {any} */ rec) => {
  if (rec.inFlight || rec.queued) return
  rec.queued = true
  queue.push(rec)
}

/**
 * Обработка одной секции: снять оригинал, найти тинтованные грани, применить
 * отношение тинтов, пометить загрузку и зафиксировать ожидаемый хэш.
 */
const processOne = async (/** @type {any} */ rec) => {
  const desc = rec.pendingDesc
  if (!desc) return
  const radius = blendRadius()
  const view = buildSectionView(desc.colorsAttr, desc.positionAttr, desc.indexAttr, desc.sectionOrigin, desc.quadCount, desc.vertexBase)
  const colors = desc.colorsAttr.array

  // оригинал до любых записей (для отката при выключении/смене радиуса)
  const original = desc.kind === 'buffer'
      ? colors.slice(desc.floatStart, desc.floatStart + desc.floatCount)
      : colors.slice(0, colors.length)

  // 1) кандидаты: хроматичные квады + их ячейки блока
  /** @type {Map<string, number[]>} */
  const cellQuads = new Map()
  for (let quad = 0; quad < view.quadCount; quad++) {
    const corners = view.quadWorldCorners(quad)
    if (!corners) continue
    const cn = quadCentroidNormal(corners)
    if (!cn) continue
    let chromatic = false
    for (const off of view.quadFloatOffsets(quad)) {
      const r = view.colors[off]
      const g = view.colors[off + 1]
      const b = view.colors[off + 2]
      if (Math.abs(r - g) > 0.004 || Math.abs(g - b) > 0.004) { chromatic = true; break }
    }
    if (!chromatic) continue
    // ячейка блока-владельца: чуть внутрь от нормали (грани лежат на границе блока)
    const bx = Math.floor(cn.cx - cn.nx * 0.01)
    const by = Math.floor(cn.cy - cn.ny * 0.01)
    const bz = Math.floor(cn.cz - cn.nz * 0.01)
    if (!Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)) continue
    const cellKey = bx + ',' + by + ',' + bz
    let list = cellQuads.get(cellKey)
    if (!list) { list = []; cellQuads.set(cellKey, list) }
    list.push(quad)
  }
  if (!cellQuads.size) return

  // 2) имена блоков ячеек → категории тинта
  const blockNames = await loadBlockNames([...cellQuads.keys()])
  /** @type {Map<string, { quads: number[], cell: [number, number, number], category: string }>} */
  const tinted = new Map()
  for (const [cellKey, quads] of cellQuads) {
    const rawCategory = categoryForBlock(blockNames.get(cellKey))
    if (!rawCategory) continue
    const category = rawCategory === 'up-grass' ? 'grass' : rawCategory
    /** @type {number[]} */
    const accepted = []
    for (const quad of quads) {
      const cn = quadCentroidNormal(/** @type {number[][]} */ (view.quadWorldCorners(quad)))
      if (!cn) continue
      if (rawCategory === 'up-grass' && cn.ny <= 0.6) continue
      accepted.push(quad)
    }
    if (!accepted.length) continue
    const parts = cellKey.split(',').map(Number)
    tinted.set(cellKey, { quads: accepted, cell: [parts[0], parts[1], parts[2]], category })
  }
  if (!tinted.size) return

  // 3) биомы центральных ячеек и всех соседей в радиусе (одним батчем)
  /** @type {Set<string>} */
  const needed = new Set()
  for (const [, info] of tinted) {
    const [bx, by, bz] = info.cell
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dx = -radius; dx <= radius; dx++) {
        needed.add((bx + dx) + ',' + by + ',' + (bz + dz))
      }
    }
  }
  await loadBiomes([...needed])

  // 4) запись: цвет × blended / own
  let minOff = Infinity
  let maxOff = -Infinity
  let writes = 0
  for (const [, info] of tinted) {
    const [bx, by, bz] = info.cell
    const pair = blendedAndOwnTint(info.category, bx, by, bz, radius)
    if (!pair) continue
    const rr = pair[3] > 1e-6 ? pair[0] / pair[3] : 1
    const rg = pair[4] > 1e-6 ? pair[1] / pair[4] : 1
    const rb = pair[5] > 1e-6 ? pair[2] / pair[5] : 1
    if (!Number.isFinite(rr) || !Number.isFinite(rg) || !Number.isFinite(rb)) continue
    if (Math.abs(rr - 1) < 5e-5 && Math.abs(rg - 1) < 5e-5 && Math.abs(rb - 1) < 5e-5) continue
    for (const quad of info.quads) {
      for (const off of view.quadFloatOffsets(quad)) {
        view.colors[off] = clamp(view.colors[off] * rr, 0, 4)
        view.colors[off + 1] = clamp(view.colors[off + 1] * rg, 0, 4)
        view.colors[off + 2] = clamp(view.colors[off + 2] * rb, 0, 4)
      }
      for (const off of view.quadFloatOffsets(quad)) {
        if (off < minOff) minOff = off
        if (off + 3 > maxOff) maxOff = off + 3
      }
      writes++
    }
  }
  if (!writes || minOff === Infinity) return

  // 5) фиксация результата
  if (rec.kind === 'buffer') {
    rec.original = original
    rec.slotStart = desc.slotStart
    rec.slotCount = desc.slotCount
    markColorRangeUploaded(desc.buffer, desc.colorsAttr, minOff, maxOff - minOff)
    rec.expectedHash = hashColorRange(colors, desc.floatStart, desc.floatStart + desc.floatCount)
  } else {
    rec.original = original
    rec.attr = desc.colorsAttr
    desc.colorsAttr.needsUpdate = true
    rec.expectedHash = hashColorRange(colors, 0, colors.length)
  }
  rec.needBlend = false
  rec.blendedRadius = radius
  // радиус мог смениться, пока секция обрабатывалась — оставляем на переобработку
  if (radius !== blendRadius()) rec.needBlend = true
}

const pumpQueue = () => {
  while (queue.length && state.inFlight < MAX_CONCURRENT_SECTIONS) {
    const rec = queue.shift()
    rec.queued = false
    rec.inFlight = true
    state.inFlight++
    void withTimeout(processOne(rec), SECTION_TIMEOUT_MS).catch(() => {
      // таймаут/ошибка: expectedHash не зафиксирован → секция будет переобработана
    }).finally(() => {
      rec.inFlight = false
      rec.pendingDesc = null
      state.inFlight--
    })
  }
}

// #endregion

// #region сканирование: обнаружение новых/изменённых секций

const collectBufferChanges = (/** @type {any} */ buffer) => {
  if (!buffer || !buffer.sectionSlots || !buffer.mesh || !buffer.mesh.geometry) return
  const geometry = buffer.mesh.geometry
  const colorsAttr = geometry.attributes.color
  const positionAttr = geometry.attributes.position
  const originAttr = geometry.attributes.a_origin
  if (!colorsAttr || !positionAttr || !originAttr || !buffer.sectionSlots.size) return

  let bufferState = state.buffers.get(buffer)
  if (!bufferState) {
    bufferState = { layout: -1, sections: new Map() }
    state.buffers.set(buffer, bufferState)
  }
  const layoutChanged = buffer.layoutVersion !== bufferState.layout
  bufferState.layout = buffer.layoutVersion

  if (layoutChanged) {
    // новые секции: слоты без rec — добавить
    for (const [key, slot] of buffer.sectionSlots) {
      if (!bufferState.sections.has(key)) {
        bufferState.sections.set(key, {
          kind: 'buffer', buffer, key,
          slotStart: slot.start, slotCount: slot.count,
          expectedHash: -1, needBlend: false,
          /** @type {any} */ original: null, inFlight: false, queued: false,
          /** @type {any} */ pendingDesc: null
        })
      }
    }
    // проверить отслеживаемые: перезапись массива ремешем → хэш изменится
    for (const [key, rec] of bufferState.sections) {
      if (rec.inFlight) continue
      const slot = buffer.sectionSlots.get(key)
      if (!slot) { bufferState.sections.delete(key); continue }
      const floatStart = slot.start * 4 * 3
      const floatCount = slot.count * 4 * 3
      if (floatStart + floatCount > colorsAttr.array.length) { bufferState.sections.delete(key); continue }
      rec.slotStart = slot.start
      rec.slotCount = slot.count
      const hash = hashColorRange(colorsAttr.array, floatStart, floatStart + floatCount)
      if (rec.expectedHash !== hash) {
        rec.expectedHash = hash
        rec.needBlend = true
      }
    }
  }

  // переотправка зависших/необработанных — независимо от layout
  const renderOrigin = buffer.renderOrigin || { x: 0, y: 0, z: 0 }
  for (const [key, rec] of bufferState.sections) {
    if (!rec.needBlend || rec.inFlight || rec.queued || rec.pendingDesc) continue
    const slot = buffer.sectionSlots.get(key)
    if (!slot) { bufferState.sections.delete(key); continue }
    const floatStart = slot.start * 4 * 3
    if (floatStart + 3 > originAttr.array.length) continue
    const ao = originAttr.array
    rec.pendingDesc = {
      kind: 'buffer',
      buffer,
      key,
      colorsAttr,
      positionAttr,
      indexAttr: null,
      sectionOrigin: [ao[floatStart] + renderOrigin.x, ao[floatStart + 1] + renderOrigin.y, ao[floatStart + 2] + renderOrigin.z],
      quadCount: slot.count,
      vertexBase: slot.start * 4,
      slotStart: slot.start,
      slotCount: slot.count,
      floatStart,
      floatCount: slot.count * 4 * 3
    }
    enqueue(rec)
  }
}

const collectPooledChanges = (/** @type {any} */ renderer) => {
  const sectionObjects = renderer.sectionObjects
  if (!sectionObjects) return
  for (const key in sectionObjects) {
    const sectionObject = sectionObjects[key]
    if (!sectionObject) continue
    const mesh = sectionObject.mesh || (sectionObject.isMesh && sectionObject.geometry && sectionObject.geometry.attributes && sectionObject.geometry.attributes.color ? sectionObject : null)
    const geometry = mesh && mesh.geometry
    const colorsAttr = geometry && geometry.attributes && geometry.attributes.color
    const positionAttr = geometry && geometry.attributes && geometry.attributes.position
    if (!colorsAttr || !positionAttr) continue

    let rec = state.pooled.get(key)
    if (!rec || rec.attr !== colorsAttr) {
      rec = {
        kind: 'pooled', key,
        /** @type {any} */ attr: colorsAttr,
        expectedHash: -1, checkedVersion: -1, needBlend: false,
        /** @type {any} */ original: null, inFlight: false, queued: false,
        /** @type {any} */ pendingDesc: null
      }
      state.pooled.set(key, rec)
    }
    if (rec.inFlight) continue

    // дешёвый датчик изменений: версия атрибута растёт при любом needsUpdate
    const version = colorsAttr.version
    if (rec.checkedVersion === version && !rec.needBlend) continue
    rec.checkedVersion = version
    const hash = hashColorRange(colorsAttr.array, 0, colorsAttr.array.length)
    if (rec.expectedHash !== hash) {
      rec.expectedHash = hash
      rec.needBlend = true
    }
    if (!rec.needBlend || rec.queued || rec.pendingDesc) continue

    let sx; let sy; let sz
    if (typeof sectionObject.worldX === 'number' && typeof sectionObject.worldY === 'number' && typeof sectionObject.worldZ === 'number') {
      sx = sectionObject.worldX; sy = sectionObject.worldY; sz = sectionObject.worldZ
    } else {
      const parts = key.split(',').map(Number)
      sx = parts[0]; sy = parts[1]; sz = parts[2]
    }
    const indexAttr = geometry.index || null
    const quadCount = indexAttr ? Math.floor(indexAttr.array.length / 6) : Math.floor(colorsAttr.array.length / 12)
    if (quadCount <= 0) continue
    rec.pendingDesc = {
      kind: 'pooled',
      buffer: null,
      key,
      colorsAttr,
      positionAttr,
      indexAttr,
      sectionOrigin: [sx, sy, sz],
      quadCount,
      vertexBase: 0,
      floatStart: 0,
      floatCount: colorsAttr.array.length
    }
    enqueue(rec)
  }
}

// #endregion

// #region восстановление оригинальных цветов

const restoreBufferSection = (/** @type {any} */ rec) => {
  if (!rec.original || !rec.buffer) return
  const buffer = rec.buffer
  const slot = buffer.sectionSlots && buffer.sectionSlots.get(rec.key)
  if (!slot || slot.start !== rec.slotStart || slot.count !== rec.slotCount) return
  const colorsAttr = buffer.mesh && buffer.mesh.geometry && buffer.mesh.geometry.attributes.color
  if (!colorsAttr) return
  const floatStart = rec.slotStart * 4 * 3
  const floatCount = rec.slotCount * 4 * 3
  if (floatStart + floatCount > colorsAttr.array.length || rec.original.length !== floatCount) return
  colorsAttr.array.set(rec.original, floatStart)
  markColorRangeUploaded(buffer, colorsAttr, floatStart, floatCount)
}

const restorePooledSection = (/** @type {any} */ rec) => {
  if (!rec.original || !rec.attr) return
  const array = rec.attr.array
  if (!array || array.length !== rec.original.length) return
  array.set(rec.original)
  rec.attr.needsUpdate = true
}

const restoreAll = () => {
  for (const bufferState of state.buffers.values()) {
    for (const rec of bufferState.sections.values()) {
      try { restoreBufferSection(rec) } catch { /* секция могла исчезнуть */ }
    }
  }
  for (const rec of state.pooled.values()) {
    try { restorePooledSection(rec) } catch { /* аналогично */ }
  }
}

// #endregion

// #region тик

let cleanupCounter = 0

const cleanupStale = () => {
  for (const [buffer, bufferState] of state.buffers) {
    if (!buffer || !buffer.sectionSlots) { state.buffers.delete(buffer); continue }
    for (const key of [...bufferState.sections.keys()]) {
      if (!buffer.sectionSlots.has(key)) bufferState.sections.delete(key)
    }
  }
  const sectionObjects = state.renderer && state.renderer.sectionObjects
  if (!sectionObjects) {
    state.pooled.clear()
    return
  }
  for (const key of [...state.pooled.keys()]) {
    if (!sectionObjects[key]) state.pooled.delete(key)
  }
  if (queue.length > 400) queue.length = 0
}

const tick = () => {
  try {
    const renderer = state.renderer
    if (!renderer || /** @type {any} */ (globalThis).world !== renderer) return
    if (!getBiomesList() || !getBotWorld()) {
      if (!state.warnedDataSource && !getBotWorld()) {
        state.warnedDataSource = true
        console.info(LOG_PREFIX, 'ожидание window.bot (данные мира появятся после входа)')
      }
      return
    }

    const radius = blendRadius()
    if (!isEnabled() || radius === 0) {
      if (state.lastRadius !== 0 && (state.buffers.size || state.pooled.size)) {
        restoreAll()
      }
      state.lastRadius = 0
      return
    }
    if (state.lastRadius !== radius) {
      // смена радиуса: вернуть оригиналы и принудительно переобработать все
      // отслеживаемые секции (expectedHash сбрасывается — mismatch сам поставит needBlend;
      // rec НЕ очищаем, чтобы секции переобнаружились без ожидания ремеша)
      restoreAll()
      for (const bufferState of state.buffers.values()) {
        for (const rec of bufferState.sections.values()) {
          rec.needBlend = true
          rec.expectedHash = -1
          rec.pendingDesc = null
          rec.queued = false
        }
      }
      for (const rec of state.pooled.values()) {
        rec.needBlend = true
        rec.expectedHash = -1
        rec.pendingDesc = null
        rec.queued = false
      }
      queue.length = 0
      state.lastRadius = radius
      resetCaches()
    }

    const chunkMeshManager = renderer.chunkMeshManager
    if (chunkMeshManager) {
      collectBufferChanges(chunkMeshManager.globalLegacyBuffer)
      collectBufferChanges(chunkMeshManager.globalLegacyBlendBuffer)
    }
    collectPooledChanges(renderer)

    if ((cleanupCounter++ % 60) === 0) cleanupStale()

    pumpQueue()
  } catch (err) {
    console.warn(LOG_PREFIX, 'ошибка тика:', err)
  }
}

// #endregion

// #region запуск / остановка

const shutdownTimer = () => {
  if (state.scanTimer) {
    clearInterval(state.scanTimer)
    state.scanTimer = 0
  }
}

const ensureBooted = (/** @type {any} */ renderer) => {
  if (!renderer) renderer = /** @type {any} */ (globalThis).world
  if (!renderer) return
  if (state.renderer === renderer && state.scanTimer) return
  shutdownTimer()
  state.renderer = renderer
  state.buffers.clear()
  state.pooled.clear()
  queue.length = 0
  state.lastRadius = blendRadius()
  state.warnedDataSource = false
  resetCaches()
  state.scanTimer = setInterval(tick, SCAN_INTERVAL_MS)
}

const attachActions = () => {
  try {
    const loadedMods = /** @type {any} */ (globalThis).loadedMods
    if (!loadedMods || !loadedMods[MOD_NAME]) return
    const holder = loadedMods[MOD_NAME]
    holder.cycleBlendRadius = () => {
      const order = [1, 2, 3, 0] // 3x3 → 5x5 → 7x7 → 0
      const current = blendRadius()
      const next = order[(order.indexOf(current) + 1) % order.length]
      const asString = next === 0 ? '0' : next + 'x' + next
      const options = /** @type {any} */ (globalThis).options
      if (options) options[KEY_RADIUS] = asString
      console.info(LOG_PREFIX, 'blendRadius =', asString)
    }
    holder.toggleEnabled = () => {
      const options = /** @type {any} */ (globalThis).options
      if (!options) return
      options[KEY_ENABLED] = !isEnabled()
      console.info(LOG_PREFIX, 'enabled =', options[KEY_ENABLED])
    }
  } catch { /* кнопки Actions не критичны */ }
}

/**
 * Хук готовности мира. Клиент вызывает его как callModsMethod('worldReady', worldRenderer)
 * (graphicsBackendBase.ts, конец startWorld).
 */
export const worldReady = (/** @type {any} */ world) => {
  try {
    attachActions()
    ensureBooted(world || /** @type {any} */ (globalThis).world)
  } catch (err) {
    console.warn(LOG_PREFIX, 'worldReady:', err)
  }
}

/**
 * Вызывается клиентом при выключении мода (clientMods.ts → threeJsBackendModule.deactivate()).
 */
export const deactivate = () => {
  try {
    shutdownTimer()
    restoreAll()
    state.renderer = null
    state.buffers.clear()
    state.pooled.clear()
    queue.length = 0
    resetCaches()
    const loadedMods = /** @type {any} */ (globalThis).loadedMods
    if (loadedMods && loadedMods[MOD_NAME]) {
      delete loadedMods[MOD_NAME].cycleBlendRadius
      delete loadedMods[MOD_NAME].toggleEnabled
    }
  } catch (err) {
    console.warn(LOG_PREFIX, 'deactivate:', err)
  }
}

/**
 * Экспорт default: клиент вызывает его при инициализации рендерера
 * (callModsMethod('default', backend)) — здесь подключаются кнопки Actions
 * и подхватывается мир, если мод установили уже после входа.
 */
export default (/** @type {any} */ _backend) => {
  try {
    attachActions()
    ensureBooted(/** @type {any} */ (globalThis).world)
  } catch (err) {
    console.warn(LOG_PREFIX, 'default:', err)
  }
}

// Мгновенный старт при установке мода в уже запущенный мир (import в activateMod).
if (/** @type {any} */ (globalThis).world) {
  attachActions()
  ensureBooted(/** @type {any} */ (globalThis).world)
}

// #endregion

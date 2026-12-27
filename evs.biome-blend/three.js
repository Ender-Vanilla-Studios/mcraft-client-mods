/*
 * evs.biome-blend v0.6.0 — Biome Blend для mcraft (zardoy/minecraft-web-client)
 *
 * Плавно смешивает биомные цвета на границах биомов:
 *   - трава (grass_block, высокая трава, папоротники, сахарный тростник)
 *   - листва (leaves, лианы)
 *   - вода (и остальные прозрачные блоки)
 *
 * Куда вставлять: страница модов -> карандаш (Edit Mod) -> поле
 * "Three.js Renderer Backend Thread". Это ПОЛНЫЙ файл целиком.
 *
 * НАСТРОЙКИ (открываются в самой игре):
 *   Options -> Advanced -> Developer -> All Settings -> Show...
 *   Ключи:
 *     mod-evs.biome-blend-enabled  (true / false)
 *     mod-evs.biome-blend-radius   (0 = без смешивания, 3, 5, 7 = NxN)
 *   Изменения применяются сразу, без перезагрузки мира.
 *
 * ЧТО НОВОГО В v0.6.0 (диагноз "не работает" + белые пятна в v0.5.0):
 *   ГЛАВНОЕ. Мод красил блендинг НЕ ТЕМИ цветами, которыми рендерит сам
 *   движок. В логе v0.5.0 это видно буквально: "grass@center #ffffff" —
 *   в карту блендинга попадал БЕЛЫЙ цвет. Отсюда лоскуты бледной/тёмной
 *   травы и воды на скриншоте ("рендер по пизде").
 *   Разбор исходников движка (minecraft-renderer 0.1.157):
 *     1. Куб-путь (трава/листва) строит палитру из loadedData.tints ВЕРСИИ
 *        МИРА (1.21.4). При промахе имени биома движок падает на цвет
 *        PLAINS (getTintIndex: grass:<biome> ?? grass:plains ?? white), а
 *        мой мод падал на section.default ?? 0xffffff = БЕЛЫЙ (в tints
 *        1.21.4 поля default НЕТ вовсе). Всякая пещера/высокогорье/новый
 *        биом = белое пятно в блендинге. Теперь фолбэк: имя -> plains ->
 *        white — ровно как getTintIndex.
 *     2. Legacy-путь (вода, крестовые растения) тинтуется из tints,
 *        ЗАШИТЫХ в сам рендерер: import ... 'minecraft-data/data/pc/
 *        1.16.2/tints.json' — для ВСЕХ версий, промах -> default секции.
 *        Мод юзал tints 1.21.4 -> цвета не совпадали с запечённым vColor.
 *        Теперь в мод ВШИТЫ tints 1.16.2 (те же данные, что импортирует
 *        движок), фолбэк: имя -> default секции.
 *     3. Семплинг биомов шёл на фикс. высоте y=80: в холмах/горах y=80
 *        попадает ВНУТРЬ рельефа -> пещерные биомы (lush_caves и пр.) ->
 *        белые пятна на возвышенностях. Теперь: world.getHeight (если
 *        есть) -> y поверхности; иначе перебор высот с отбрасыванием
 *        пещерных биомов.
 *     4. Диагностика ребилда расширена: промахи имён, источник высоты,
 *        образцы цветов куб-пути и legacy-воды. По одной строке видно
 *        любое расхождение с движком.
 *
 * ИСТОРИЯ: v0.5.0 (жизненный цикл, наблюдатели, диагностика);
 *          v0.4.0 (фиксы двойной обёртки uniform, ratio 127/255,
 *          категории по цвету вершины, renderOrigin); v0.3.0/v0.2.0 —
 *          первые рабочие версии.
 *
 * Опционально (в JSON-манифест мода можно добавить кнопку на странице модов):
 *   "actionsMain": { "cycleRadius": { "label": "Cycle blend radius" } }
 * Мод сам регистрирует метод cycleRadius при запуске.
 */

// ============================================================================
// ЧАСТЬ 1. НАСТРОЙКИ (выполняется при импорте мода, main thread)
// ============================================================================

const BB_MOD_ID = 'evs.biome-blend'
const BB_VERSION = 'v0.6.0'
const bbKey = n => `mod-${BB_MOD_ID}-${n}`

const bbLog = (...args) => console.log('[biome-blend]', ...args)
const bbWarn = (...args) => console.warn('[biome-blend]', ...args)

// Радиусы, которые поддерживает настройка (NxN область смешивания)
const BB_RADII = [0, 3, 5, 7]
const BB_DEFAULT_RADIUS = 5

// Читатели настроек с безопасными значениями по умолчанию
const bbEnabled = () => {
  try {
    return window.options?.[bbKey('enabled')] !== false
  } catch (e) {
    return true
  }
}
const bbRadius = () => {
  try {
    const r = Number(window.options?.[bbKey('radius')])
    return BB_RADII.includes(r) ? r : BB_DEFAULT_RADIUS
  } catch (e) {
    return BB_DEFAULT_RADIUS
  }
}

// Регистрируем ключи в глобальном window.options (valtio proxy).
// Движок автоматически сохраняет любые изменённые ключи в localStorage
// (optionsStorage.ts: subscribe -> appStorage.changedSettings), а встроенный
// редактор "All Settings" показывает все существующие ключи — поэтому мод
// обязан сам создать ключи, чтобы настройки появились в интерфейсе.
let bbSettingsRegistered = false
function bbRegisterSettings () {
  if (bbSettingsRegistered) return true
  try {
    if (typeof window === 'undefined' || !window.options) return false
    if (window.options[bbKey('enabled')] === undefined) window.options[bbKey('enabled')] = true
    if (window.options[bbKey('radius')] === undefined) window.options[bbKey('radius')] = BB_DEFAULT_RADIUS
    bbSettingsRegistered = true
    bbLog(`settings registered: ${bbKey('enabled')} / ${bbKey('radius')} (Options -> Advanced -> Developer -> All Settings)`)
    return true
  } catch (e) {
    return false
  }
}
bbRegisterSettings()

// Состояние для наблюдателя и внешнего управления
let bbLastSig = `${bbEnabled()}|${bbRadius()}`

// ============================================================================
// ЧАСТЬ 2. TINTS 1.16.2 — ТОЧНАЯ КОПИЯ ДАННЫХ ДВИЖКА
// ============================================================================
// Движок для legacy-пути (вода/крестовые растения) использует tints,
// зашитые в minecraft-renderer на этапе сборки:
//   render-from-wasm.ts:37  import tintsJson from 'minecraft-data/minecraft-
//                           data/data/pc/1.16.2/tints.json'
//   models.ts:77            require('minecraft-data/minecraft-data/data/pc/
//                           1.16.2/tints.json')
// Промах имени -> Proxy возвращает default секции (prepareTints).
// Ниже — те же данные (minecraft-data 1.16.2), компактно. Формат:
//   [ 'биом,биом,...', цвет ]  — порядок и дубликаты сохранены (у swamp в
//   grass два вхождения, позднее перекрывает раннее — как Map.set в движке).

const BB_TINTS_1162 = {
  grass: {
    def: 7979098,
    data: [
      ['badlands,badlands_plateau,eroded_badlands,modified_badlands_plateau,modified_wooded_badlands_plateau,wooded_badlands_plateau', 9470285],
      ['desert,desert_hills,desert_lakes,savanna,savanna_plateau,shattered_savanna,shattered_savanna_plateau,nether_wastes,soul_sand_valley,crimson_forest,warped_forest,basalt_deltas', 12564309],
      ['jungle,jungle_hills,modified_jungle,bamboo_jungle,bamboo_jungle_hills', 5884220],
      ['jungle_edge,modified_jungle_edge', 6604607],
      ['forest,flower_forest,wooded_hills', 7979098],
      ['birch_forest,birch_forest_hills,tall_birch_forest,tall_birch_hills', 8960871],
      ['dark_forest,dark_forest_hills', 5274162],
      ['swamp,swamp_hills', 6975545],
      ['swamp,swamp_hills', 5011004],
      ['plains,sunflower_plains,beach', 9551193],
      ['ocean,deep_ocean,warm_ocean,deep_warm_ocean,lukewarm_ocean,deep_lukewarm_ocean,cold_ocean,deep_cold_ocean,deep_frozen_ocean,river,the_end,small_end_islands,end_barrens,end_midlands,end_highlands,the_void', 9353585],
      ['mushroom_fields,mushroom_field_shore', 5622079],
      ['mountains,mountain_edge,gravelly_mountains,modified_gravelly_mountains,wooded_mountains,stone_shore', 9090697],
      ['snowy_beach', 8631699],
      ['giant_tree_taiga,giant_tree_taiga_hills', 8829055],
      ['taiga,taiga_hills,taiga_mountains,giant_spruce_taiga,giant_spruce_taiga_hills', 8828803],
      ['snowy_tundra,snowy_mountains,ice_spikes,snowy_taiga,snowy_taiga_hills,snowy_taiga_mountains,frozen_ocean,frozen_river', 8434839]
    ]
  },
  foliage: {
    def: 5877296,
    data: [
      ['badlands,badlands_plateau,eroded_badlands,modified_badlands_plateau,modified_wooded_badlands_plateau,wooded_badlands_plateau', 10387789],
      ['desert,desert_hills,desert_lakes,savanna,savanna_plateau,shattered_savanna,shattered_savanna_plateau,nether_wastes,soul_sand_valley,crimson_forest,warped_forest,basalt_deltas', 11445290],
      ['jungle,jungle_hills,modified_jungle,bamboo_jungle,bamboo_jungle_hills', 3193611],
      ['jungle_edge,modified_jungle_edge', 4110351],
      ['forest,flower_forest,wooded_hills,dark_forest,dark_forest_hills', 5877296],
      ['birch_forest,birch_forest_hills,tall_birch_forest,tall_birch_hills', 7055681],
      ['swamp,swamp_hills', 6975545],
      ['plains,sunflower_plains,beach', 7842607],
      ['ocean,deep_ocean,warm_ocean,deep_warm_ocean,lukewarm_ocean,deep_lukewarm_ocean,cold_ocean,deep_cold_ocean,deep_frozen_ocean,river,the_end,small_end_islands,end_barrens,end_midlands,end_highlands,the_void', 7448397],
      ['mushroom_fields,mushroom_field_shore', 2865935],
      ['mountains,mountain_edge,gravelly_mountains,modified_gravelly_mountains,wooded_mountains,stone_shore', 7185259],
      ['snowy_beach', 6595192],
      ['giant_tree_taiga,giant_tree_taiga_hills', 6858079],
      ['taiga,taiga_hills,taiga_mountains,giant_spruce_taiga,giant_spruce_taiga_hills', 6857828],
      ['snowy_tundra,snowy_mountains,ice_spikes,snowy_taiga,snowy_taiga_hills,snowy_taiga_mountains,frozen_ocean,frozen_river', 6332795]
    ]
  },
  water: {
    def: 4159204,
    data: [
      ['cold_ocean,deep_cold_ocean', 4020182],
      ['frozen_ocean,deep_frozen_ocean,frozen_river', 3750089],
      ['lukewarm_ocean,deep_lukewarm_ocean', 4566514],
      ['swamp,swamp_hills', 6388580],
      ['warm_ocean,deep_warm_ocean', 4445678]
    ]
  }
}

// ============================================================================
// ЧАСТЬ 3. ОБЩЕЕ СОСТОЯНИЕ РЕНДЕРИНГ-ЧАСТИ
// ============================================================================

const MAP_SIZE = 256 // размер карты смешивания в блоках (texel = 1 блок)
const MAP_CENTER_REBUILD_DIST = 24 // перестроить карту при сдвиге камеры на столько блоков

const bbState = {
  attached: false,
  worldRenderer: null,
  worldView: null,
  world: null,
  backend: null,
  // patched materials
  matCube: null,
  matLegacyOpaque: null,
  matLegacyBlend: null,
  attachDoneLogged: false,
  // textures / data
  texCubeGrass: null, // СМЕШАННЫЙ цвет травы, палитра куб-пути (loadedData, версия мира)
  texCubeFoliage: null, // СМЕШАННЫЙ цвет листвы, палитра куб-пути
  texLegBlendGrass: null, // СМЕШАННЫЙ цвет травы legacy-пути (tints 1.16.2 движка)
  texLegBlendFoliage: null, // СМЕШАННЫЙ цвет листвы legacy-пути
  texLegBlendWater: null, // СМЕШАННЫЙ цвет воды legacy-пути
  texLegPureGrass: null, // ЧИСТЫЙ цвет травы СВОЕГО биома (эталон опознания категории)
  texLegPureFoliage: null, // ЧИСТЫЙ цвет листвы своего биома (legacy)
  texLegPureWater: null, // ЧИСТЫЙ цвет воды своего биома (legacy)
  texTintCat: null, // категория индекса палитры куба (R-канал)
  biomeIds: null, // Int16Array, -1 = неизвестно
  mapCenter: { x: 0, z: 0 },
  mapOrigin: { x: -128, z: -128 }, // мировые координаты texel (0,0)
  sharedOriginUniform: { x: 0, y: 0 }, // общий объект u_bbMapOrigin (мировые координаты) у всех материалов
  sharedRenderOrigin: { x: 0, y: 0, z: 0 }, // общий объект u_bbRenderOrigin (floating origin рендера)
  // tint model
  catOf: null, // Uint8Array(256): 0 нет, 1 grass, 2 foliage, 3 constant, 4 redstone
  palette: null, // { entries, catToIndex } — реплика палитры движка (см. bbBuildTintModelFull)
  colorCache: new Map(), // biomeId -> Float32Array(15), см. bbBiomeColors
  legacyTints: null, // { grass: {map, def}, foliage: {...}, water: {...} } — источник legacy-пути (1.16.2)
  cubeTintsReady: false,
  cubeFailed: false, // окончательный отказ куб-патча (якоря/палитра) — не ретраить
  cubeSkipWarned: false,
  missNames: new Set(), // имена биомов, промахнувшиеся в палитре куб-пути (за ребилд)
  // surface probing
  surfaceStats: { height: 0, fixed: 0, caveSkipped: 0, source: '-' },
  // loops
  pollTimer: null,
  mapTimer: null,
  rebuildQueued: false,
  rebuilding: false,
  rebuildLoggedCount: 0,
  lastChunkCount: -1,
  chunkStableSince: 0,
  radiusApplied: null,
  lastCenter: { x: 0, z: 0 },
  deactivated: false,
  activeLogged: false,
  actionsRegistered: false,
  warnedOff: null
}

// Биомы, в которых getBiome на фикс. высоте чаще всего означает "пробили
// рельеф насквозь". При переборе высот такие биомы пропускаем, если есть
// куда идти (1.18+ 3D-биомы; в старых версиях этих имён просто нет).
const BB_CAVE_BIOMES = new Set(['lush_caves', 'dripstone_caves', 'deep_dark'])

// ============================================================================
// ЧАСТЬ 4. ИСТОЧНИКИ ЦВЕТОВ (паритет с движком)
// ============================================================================
// Куб-путь: палитра движка = TintPalette.fromTintsData(globalThis.loadedData.tints),
// резолвинг = getTintIndex: `grass:${biome}` ?? `grass:plains` ?? 0 (white).
// Мы НЕ парсим tints по-своему: bbBuildTintModelFull повторяет fromTintsData
// шаг-в-шаг на ТЕХ ЖЕ данных и хранит catToIndex -> entries, а self-check
// сверяет entries с реальной u_tintPalette движка. Так паритет держится
// даже если рантаймные tints отличаются от эталонных (нули/кастом).
// Legacy-путь: tints 1.16.2 (см. BB_TINTS_1162): `tints.grass[biome]` ->
// Proxy-промах -> default секции; biome по умолчанию 'plains'
// (render-from-wasm.ts: liquidQueue biome: biome || 'plains').

function bbLoadTintSources () {
  let data = null
  try {
    data = (typeof window !== 'undefined' && window.loadedData) || globalThis.loadedData || null
  } catch (e) { /* ignore */ }
  if (!data?.tints || !data?.biomes) return false
  try {
    const toGl = tint => [((tint >> 16) & 255) / 255, ((tint >> 8) & 255) / 255, (tint & 255) / 255]
    // --- legacy-путь: зашитые tints 1.16.2 (как prepareTints/Proxy) ---
    const buildLegacy = section => {
      const map = new Map()
      for (const [keysStr, color] of section.data) {
        const c = toGl(color)
        for (const k of keysStr.split(',')) map.set(k, c)
      }
      return { map, def: toGl(section.def) }
    }
    bbState.legacyTints = {
      grass: buildLegacy(BB_TINTS_1162.grass),
      foliage: buildLegacy(BB_TINTS_1162.foliage),
      water: buildLegacy(BB_TINTS_1162.water)
    }
    // --- биомы: id -> имя (с ремонтом оптимизированного формата) ---
    let biomes = data.biomes
    if (!Array.isArray(biomes) && biomes && typeof biomes === 'object') {
      const arr = []
      for (const v of Object.values(biomes)) {
        if (typeof v === 'string') { arr.push({ name: v }); continue }
        const id = typeof v?.id === 'number' ? v.id : (typeof v?.protocol_id === 'number' ? v.protocol_id : null)
        if (id !== null && id >= 0) arr[id] = typeof v === 'object' ? v : { name: String(v) }
      }
      biomes = arr
    }
    if (Array.isArray(biomes)) {
      // элементы-строки тоже валидны
      bbBiomeNameById = biomes.map(e => (typeof e === 'string' ? { name: e } : e))
    } else {
      bbBiomeNameById = []
    }
    return bbBiomeNameById.length > 0
  } catch (e) {
    bbWarn('failed to load tint sources', e)
    return false
  }
}

// Данные biomes (из window.loadedData = MinecraftData(version))
let bbBiomeNameById = []

function bbBiomeName (id) {
  const entry = bbBiomeNameById[id]
  const raw = entry?.name ?? (typeof entry === 'string' ? entry : null)
  return raw ? String(raw).replace(/^minecraft:/, '') : null
}

// Цвета куб-пути: резолвим через реплику палитры движка — паритет
// getTintIndex: `grass:${biome}` ?? `grass:plains` ?? 0 (white).
// ВАЖНО: если в рантаймных tints цвет биома 0 (чёрный) — движок и покажет
// чёрный; мы блендим РОВНО то, что рендерит движок (паритет, не правка).
function bbCubeColor (kind, name) {
  const pal = bbState.palette
  if (!pal) return [1, 1, 1]
  const idx = (name && pal.catToIndex.get(`${kind}:${name}`)) ?? pal.catToIndex.get(`${kind}:plains`)
  if (idx === undefined) {
    // движок: ?? 0 -> entries[0] = белый
    if (name) bbState.missNames.add(name)
    const e0 = pal.entries[0]
    return [e0.r, e0.g, e0.b]
  }
  const e = pal.entries[idx]
  return [e.r, e.g, e.b]
}

// Цвета legacy-пути: имя -> default секции (паритет Proxy prepareTints)
function bbLegacyColor (kind, name) {
  const src = bbState.legacyTints[kind]
  if (name) {
    const c = src.map.get(name)
    if (c) return c
  }
  return src.def
}

// Цвета биома по id (кэшируются). Возвращает Float32Array(15):
//   [0..2]  куб-путь: трава       (loadedData tints, имя -> plains -> white)
//   [3..5]  куб-путь: листва      (там же)
//   [6..8]  legacy: трава         (tints 1.16.2, имя -> default)
//   [9..11] legacy: листва        (там же)
//   [12..14] legacy: вода         (там же)
function bbBiomeColors (id) {
  const cached = bbState.colorCache.get(id)
  if (cached) return cached
  const name = bbBiomeName(id)
  const g = bbCubeColor('grass', name)
  const f = bbCubeColor('foliage', name)
  const lg = bbLegacyColor('grass', name)
  const lf = bbLegacyColor('foliage', name)
  const lw = bbLegacyColor('water', name)
  const arr = new Float32Array([
    g[0], g[1], g[2],
    f[0], f[1], f[2],
    lg[0], lg[1], lg[2],
    lf[0], lf[1], lf[2],
    lw[0], lw[1], lw[2]
  ])
  bbState.colorCache.set(id, arr)
  return arr
}

// ============================================================================
// ЧАСТЬ 5. ТЕКСТУРЫ
// ============================================================================

function bbMakeDataTexture (w, h) {
  const T = globalThis.THREE
  if (!T || !T.DataTexture) throw new Error('THREE is not available')
  const data = new Uint8Array(w * h * 4)
  const tex = new T.DataTexture(data, w, h, T.RGBAFormat, T.UnsignedByteType)
  tex.minFilter = T.NearestFilter
  tex.magFilter = T.NearestFilter
  tex.wrapS = T.ClampToEdgeWrapping
  tex.wrapT = T.ClampToEdgeWrapping
  tex.generateMipmaps = false
  tex.needsUpdate = true
  return tex
}

function bbCreateTextures () {
  if (bbState.texCubeGrass) return
  bbState.texCubeGrass = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
  bbState.texCubeFoliage = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
  bbState.texLegBlendGrass = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
  bbState.texLegBlendFoliage = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
  bbState.texLegBlendWater = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
  bbState.texLegPureGrass = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
  bbState.texLegPureFoliage = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
  bbState.texLegPureWater = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
  bbState.texTintCat = bbMakeDataTexture(256, 1)
  // категория индекса палитры в R-канале
  const catData = bbState.texTintCat.image.data
  for (let i = 0; i < 256; i++) {
    catData[i * 4] = bbState.catOf ? bbState.catOf[i] : 0
    catData[i * 4 + 1] = 255
    catData[i * 4 + 2] = 255
    catData[i * 4 + 3] = 255
  }
  bbState.texTintCat.needsUpdate = true
  bbState.biomeIds = new Int16Array(MAP_SIZE * MAP_SIZE).fill(-1)
}

// ============================================================================
// ЧАСТЬ 6. GLSL-ПАТЧИ
// ============================================================================

// --- Cube-путь (opaque кубы: трава-блок, листва-блок и т.д.) -----------------
// sX/sZ в cube-шейдере — АБСОЛЮТНЫЕ мировые секционные координаты
// (cubeBlockShader.ts: sX = (a_w3 & 0xFFFF | ...) - 2097152), поэтому
// мировые координаты считаются без renderOrigin.

const BB_CUBE_VERTEX_DECL = [
  '// --- evs.biome-blend ---',
  'uniform sampler2D u_bbGrassMap;',
  'uniform sampler2D u_bbFoliageMap;',
  'uniform sampler2D u_bbTintCat;',
  'uniform vec2 u_bbMapOrigin;',
  'uniform float u_bbMapSize;',
  'uniform float u_bbBlendEnable;',
  'out vec3 v_bbTint;',
  'out float v_bbBlend;'
].join('\n')

// Вставляется после "vec3 facePos = ..." — в этой точке уже известны
// sX/sZ (int, секции), lx/lz (uint, блок внутри секции) и v_tintIndex.
const BB_CUBE_VERTEX_COMPUTE = [
  '    // --- evs.biome-blend: per-vertex biome blend ---',
  '    v_bbBlend = 0.0;',
  '    v_bbTint = vec3(1.0);',
  '    if (u_bbBlendEnable > 0.5) {',
  '        vec2 bbW = vec2(float(sX * 16) + float(lx), float(sZ * 16) + float(lz));',
  '        vec2 bbUV = (bbW - u_bbMapOrigin) / u_bbMapSize;',
  '        if (bbUV.x >= 0.0 && bbUV.x < 1.0 && bbUV.y >= 0.0 && bbUV.y < 1.0) {',
  '            float bbCat = floor(texelFetch(u_bbTintCat, ivec2(v_tintIndex, 0), 0).r * 255.0 + 0.5);',
  '            if (bbCat > 0.5 && bbCat < 2.5) {',
  '                ivec2 bbT = ivec2(bbUV * u_bbMapSize);',
  '                vec4 bbCol;',
  '                if (bbCat < 1.5) bbCol = texelFetch(u_bbGrassMap, bbT, 0);',
  '                else bbCol = texelFetch(u_bbFoliageMap, bbT, 0);',
  '                if (bbCol.a > 0.5) {',
  '                    v_bbTint = bbCol.rgb;',
  '                    v_bbBlend = 1.0;',
  '                }',
  '            }',
  '        }',
  '    }'
].join('\n')

const BB_CUBE_FRAGMENT_DECL = [
  '// --- evs.biome-blend ---',
  'in vec3 v_bbTint;',
  'in float v_bbBlend;'
].join('\n')

// --- Legacy-путь (global-буферы: вода/лава/стекло + крестовые растения) ------
// ВАЖНО: a_origin + position в global-буфере — это позиция МИРУС renderOrigin
// (GlobalLegacyBuffer.addSection пишет a_origin = sectionOrigin - renderOrigin).
// Полный мир = renderOrigin + a_origin + position. renderOrigin приходит
// отдельным uniform (u_bbRenderOrigin), его читает map-loop.
//
// Мешер запекает в vColor = biomeTint * скалярное затенение (AO, side shading,
// вода: 1.0 / 0.8 / 0.6 — vertexTintAoColor и renderLiquid). Скаляр не меняет
// оттенок, поэтому категория (трава/листва/вода) опознаётся по чистому цвету
// биома: m = dot(v,p)/dot(p,p), остаток |v - p*m|. К победившей категории
// применяется её смешанный цвет: vColor = blended * m. Серые вершины
// (нетонированные блоки: стекло, лёд, цветы, факелы) пропускаются.
const BB_LEGACY_VERTEX_DECL = [
  '// --- evs.biome-blend ---',
  'uniform sampler2D u_bbPureGrass;',
  'uniform sampler2D u_bbPureFoliage;',
  'uniform sampler2D u_bbPureWater;',
  'uniform sampler2D u_bbBlendGrass;',
  'uniform sampler2D u_bbBlendFoliage;',
  'uniform sampler2D u_bbBlendWater;',
  'uniform vec2 u_bbMapOrigin;',
  'uniform vec3 u_bbRenderOrigin;',
  'uniform float u_bbMapSize;',
  'uniform float u_bbBlendEnable;'
].join('\n')

// Вставляется после "vColor = color;" в global vertex shader.
const BB_LEGACY_VERTEX_COMPUTE = [
  '    // --- evs.biome-blend: per-vertex biome blend (legacy path) ---',
  '    if (u_bbBlendEnable > 0.5) {',
  '        vec2 bbW = (a_origin + position).xz + u_bbRenderOrigin.xz;',
  '        vec2 bbUV = (bbW - u_bbMapOrigin) / u_bbMapSize;',
  '        if (bbUV.x >= 0.0 && bbUV.x < 1.0 && bbUV.y >= 0.0 && bbUV.y < 1.0) {',
  '            float bbGray = abs(vColor.r - vColor.g) + abs(vColor.g - vColor.b);',
  '            if (bbGray > 0.004) {',
  '                ivec2 bbT = ivec2(bbUV * u_bbMapSize);',
  '                vec3 bbBest = vColor.rgb;',
  '                float bbBestD = 1e9;',
  '                vec4 bbP = texelFetch(u_bbPureGrass, bbT, 0);',
  '                if (bbP.a > 0.5) {',
  '                    float bbDp = dot(bbP.rgb, bbP.rgb);',
  '                    if (bbDp > 1e-6) {',
  '                        float bbM = clamp(dot(vColor.rgb, bbP.rgb) / bbDp, 0.05, 1.15);',
  '                        float bbD = dot(abs(vColor.rgb - bbP.rgb * bbM), vec3(1.0));',
  '                        if (bbD < bbBestD) {',
  '                            vec4 bbB = texelFetch(u_bbBlendGrass, bbT, 0);',
  '                            if (bbB.a > 0.5) { bbBestD = bbD; bbBest = bbB.rgb * bbM; }',
  '                        }',
  '                    }',
  '                }',
  '                bbP = texelFetch(u_bbPureFoliage, bbT, 0);',
  '                if (bbP.a > 0.5) {',
  '                    float bbDp = dot(bbP.rgb, bbP.rgb);',
  '                    if (bbDp > 1e-6) {',
  '                        float bbM = clamp(dot(vColor.rgb, bbP.rgb) / bbDp, 0.05, 1.15);',
  '                        float bbD = dot(abs(vColor.rgb - bbP.rgb * bbM), vec3(1.0));',
  '                        if (bbD < bbBestD) {',
  '                            vec4 bbB = texelFetch(u_bbBlendFoliage, bbT, 0);',
  '                            if (bbB.a > 0.5) { bbBestD = bbD; bbBest = bbB.rgb * bbM; }',
  '                        }',
  '                    }',
  '                }',
  '                bbP = texelFetch(u_bbPureWater, bbT, 0);',
  '                if (bbP.a > 0.5) {',
  '                    float bbDp = dot(bbP.rgb, bbP.rgb);',
  '                    if (bbDp > 1e-6) {',
  '                        float bbM = clamp(dot(vColor.rgb, bbP.rgb) / bbDp, 0.05, 1.15);',
  '                        float bbD = dot(abs(vColor.rgb - bbP.rgb * bbM), vec3(1.0));',
  '                        if (bbD < bbBestD) {',
  '                            vec4 bbB = texelFetch(u_bbBlendWater, bbT, 0);',
  '                            if (bbB.a > 0.5) { bbBestD = bbD; bbBest = bbB.rgb * bbM; }',
  '                        }',
  '                    }',
  '                }',
  '                if (bbBestD < 0.05) vColor.rgb = bbBest;',
  '            }',
  '        }',
  '    }'
].join('\n')

function bbInsertBeforeMain (src, decl) {
  const idx = src.lastIndexOf('void main() {')
  if (idx < 0) return null
  return src.slice(0, idx) + decl + '\n' + src.slice(idx)
}

function bbAddUniforms (mat, uniforms) {
  for (const [key, value] of Object.entries(uniforms)) {
    if (!mat.uniforms[key]) mat.uniforms[key] = { value }
  }
}

function bbBlendEnabledNow () {
  return bbEnabled() && bbRadius() > 0
}

function bbEnableValue () {
  return bbBlendEnabledNow() ? 1.0 : 0.0
}

// Проверка: совпадает ли наша реплика палитры с реальной палитрой движка
// (палитра куба строится движком из ТОГО ЖЕ loadedData.tints — расхождение
// означало бы, что данные версия-специфичные и реплика устарела)
function bbSelfCheckPalette (mat) {
  try {
    const tex = mat.uniforms?.u_tintPalette?.value
    const data = tex?.image?.data
    if (!data) return true
    const entries = bbPaletteEntriesForCheck
    if (!entries) return true
    let mismatches = 0
    const n = Math.min(entries.length, 256)
    for (let i = 1; i < n; i++) {
      const dr = Math.abs(data[i * 4] - entries[i].r)
      const dg = Math.abs(data[i * 4 + 1] - entries[i].g)
      const db = Math.abs(data[i * 4 + 2] - entries[i].b)
      if (dr > 0.02 || dg > 0.02 || db > 0.02) mismatches++
    }
    if (mismatches > Math.max(2, n * 0.05)) {
      bbWarn(`palette self-check failed (${mismatches}/${n} entries differ) — cube blending disabled`)
      return false
    }
    return true
  } catch (e) {
    return true // не в состоянии проверить — считаем ОК
  }
}

// Заполняется при построении категорий (см. bbBuildTintModelFull)
let bbPaletteEntriesForCheck = null

// Полная реплика палитры движка (цвета + категории + ключи). Повторяет
// TintPalette.fromTintsData ШАГ-В-ШАГ (тот же порядок add, тот же дедуп
// по цвету) на ТЕХ ЖЕ loadedData.tints — поэтому catToIndex/entries
// совпадают с рантаймной палитрой движка (проверяется self-check'ом).
// Возвращает { catOf, entries, catToIndex }.
function bbBuildTintModelFull (tints) {
  const entries = [{ r: 1, g: 1, b: 1 }]
  const colorToIndex = new Map()
  const catToIndex = new Map()
  const catOf = new Uint8Array(256)
  const pack = (r, g, b) => (Math.round(r * 255) << 16) | (Math.round(g * 255) << 8) | Math.round(b * 255)
  const add = (r, g, b, catKey, key, catId) => {
    const packed = pack(r, g, b)
    const ck = `${catKey}:${key}`
    const existing = catToIndex.get(ck)
    if (existing !== undefined) return catToIndex.get(ck)
    const colorIdx = colorToIndex.get(packed)
    if (colorIdx !== undefined) {
      catToIndex.set(ck, colorIdx)
      return colorIdx
    }
    const idx = entries.length
    entries.push({ r, g, b })
    colorToIndex.set(packed, idx)
    catToIndex.set(ck, idx)
    if (idx < 256) catOf[idx] = catId
    return idx
  }
  const toGl = tint => [((tint >> 16) & 255) / 255, ((tint >> 8) & 255) / 255, (tint & 255) / 255]
  if (tints.grass) {
    const d = toGl(tints.grass.default)
    for (const { keys, color } of tints.grass.data ?? []) {
      const c = toGl(color)
      for (const biome of keys) add(c[0], c[1], c[2], 'grass', biome, 1)
    }
    add(d[0], d[1], d[2], 'grass', 'plains', 1)
  }
  if (tints.foliage) {
    const d = toGl(tints.foliage.default)
    for (const { keys, color } of tints.foliage.data ?? []) {
      const c = toGl(color)
      for (const biome of keys) add(c[0], c[1], c[2], 'foliage', biome, 2)
    }
    add(d[0], d[1], d[2], 'foliage', 'plains', 2)
  }
  if (tints.redstone) {
    const d = toGl(tints.redstone.default)
    for (const { keys, color } of tints.redstone.data ?? []) {
      const c = toGl(color)
      for (const key of keys) add(c[0], c[1], c[2], 'redstone', key, 4)
    }
    add(d[0], d[1], d[2], 'redstone', '0', 4)
  }
  if (tints.constant) {
    const d = toGl(tints.constant.default)
    for (const { keys, color } of tints.constant.data ?? []) {
      const c = toGl(color)
      for (const key of keys) add(c[0], c[1], c[2], 'constant', key, 3)
    }
    add(d[0], d[1], d[2], 'constant', 'default', 3)
  }
  bbPaletteEntriesForCheck = entries
  return { catOf, entries, catToIndex }
}

// ============================================================================
// ЧАСТЬ 7. ПАТЧИНГ МАТЕРИАЛОВ
// ============================================================================

function bbPatchCubeMaterial (mat) {
  try {
    // окончательный отказ — не ретраим (иначе спам каждые 250 мс)
    if (bbState.cubeFailed) return false
    // Куб-путь без loadedData.tints не имеет смысла: движок строит палитру
    // из тех же данных (если их нет, движок сам отключает shader cubes)
    if (!bbState.cubeTintsReady) {
      if (!bbState.cubeSkipWarned) {
        bbState.cubeSkipWarned = true
        bbWarn('cube tint sources not ready — cube patch skipped (legacy path will still blend)')
      }
      return false
    }
    const vs = String(mat.vertexShader || '')
    const fs = String(mat.fragmentShader || '')
    const vAnchor = 'vec3 facePos = BASE[faceId] + u * DU[faceId] + v * DV[faceId];'
    const fAnchor = 'vec3 tint = texelFetch(u_tintPalette, ivec2(v_tintIndex, 0), 0).rgb;'
    if (!vs.includes(vAnchor) || !fs.includes(fAnchor)) {
      bbState.cubeFailed = true
      bbWarn('cube shader anchors not found (renderer version changed?) — cube patch skipped')
      return false
    }
    const newVs = bbInsertBeforeMain(vs, BB_CUBE_VERTEX_DECL)
    if (!newVs) {
      bbState.cubeFailed = true
      bbWarn('cube vertex: main() not found — skip')
      return false
    }
    mat.vertexShader = newVs.replace(vAnchor, vAnchor + '\n' + BB_CUBE_VERTEX_COMPUTE)
    const newFs = bbInsertBeforeMain(fs, BB_CUBE_FRAGMENT_DECL)
    if (!newFs) {
      bbState.cubeFailed = true
      bbWarn('cube fragment: main() not found — skip')
      return false
    }
    mat.fragmentShader = newFs.replace(fAnchor, fAnchor + '\n    if (v_bbBlend > 0.5) tint = v_bbTint;')
    // ВАЖНО: bbAddUniforms сам оборачивает значение в { value } — передаём
    // ГОЛЫЕ значения. В v0.3.0 сюда попадали { value: ... } и получалась
    // двойная обёртка { value: { value: ... } } — three.js вызывал
    // gl.uniform2fv с объектом, WebGL бросал TypeError, кадр падал после
    // clear() и частичной отрисовки (preserveDrawingBuffer: true) -> на
    // экране зависал недорисованный кадр: земля есть, вода и растения
    // исчезли. Это и было "рендер по пизде".
    bbAddUniforms(mat, {
      u_bbGrassMap: bbState.texCubeGrass,
      u_bbFoliageMap: bbState.texCubeFoliage,
      u_bbTintCat: bbState.texTintCat,
      u_bbMapOrigin: bbState.sharedOriginUniform,
      u_bbMapSize: MAP_SIZE,
      u_bbBlendEnable: bbEnableValue()
    })
    mat.needsUpdate = true
    const paletteOk = bbSelfCheckPalette(mat)
    if (!paletteOk) {
      // вернуть исходные шейдеры — безопаснее
      mat.vertexShader = vs
      mat.fragmentShader = fs
      mat.needsUpdate = true
      bbState.cubeFailed = true
      return false
    }
    bbState.matCube = mat
    bbLog('cube shader patched (palette: loadedData, версия мира)')
    return true
  } catch (e) {
    bbState.cubeFailed = true
    bbWarn('cube material patch failed', e)
    return false
  }
}

function bbPatchLegacyMaterial (mat, kind) {
  try {
    const vs = String(mat.vertexShader || '')
    const anchor = 'vColor = color;'
    if (!vs.includes(anchor)) {
      bbWarn(`legacy shader (${kind}) anchor not found — skip`)
      return false
    }
    const newVs = bbInsertBeforeMain(vs, BB_LEGACY_VERTEX_DECL)
    if (!newVs) {
      bbWarn(`legacy vertex (${kind}): main() not found — skip`)
      return false
    }
    mat.vertexShader = newVs.replace(anchor, anchor + '\n' + BB_LEGACY_VERTEX_COMPUTE)
    // голые значения — обёртку в { value } делает bbAddUniforms (см. куб выше)
    bbAddUniforms(mat, {
      u_bbPureGrass: bbState.texLegPureGrass,
      u_bbPureFoliage: bbState.texLegPureFoliage,
      u_bbPureWater: bbState.texLegPureWater,
      u_bbBlendGrass: bbState.texLegBlendGrass,
      u_bbBlendFoliage: bbState.texLegBlendFoliage,
      u_bbBlendWater: bbState.texLegBlendWater,
      u_bbMapOrigin: bbState.sharedOriginUniform,
      u_bbRenderOrigin: bbState.sharedRenderOrigin,
      u_bbMapSize: MAP_SIZE,
      u_bbBlendEnable: bbEnableValue()
    })
    mat.needsUpdate = true
    if (kind === 'blend') bbState.matLegacyBlend = mat
    else bbState.matLegacyOpaque = mat
    bbLog('legacy shader patched (global buffer, palette: engine 1.16.2 tints)')
    return true
  } catch (e) {
    bbWarn(`legacy material (${kind}) patch failed`, e)
    return false
  }
}

function bbApplySettingsToMaterials () {
  const v = bbEnableValue()
  for (const mat of [bbState.matCube, bbState.matLegacyOpaque, bbState.matLegacyBlend]) {
    try {
      if (mat?.uniforms?.u_bbBlendEnable) mat.uniforms.u_bbBlendEnable.value = v
    } catch (e) { /* ignore */ }
  }
  bbState.radiusApplied = bbRadius()
}

// ============================================================================
// ЧАСТЬ 8. ПОСТРОЕНИЕ КАРТ СМЕШИВАНИЯ (CPU)
// ============================================================================

function bbGetCenter () {
  try {
    const p = bbState.worldRenderer?.cameraWorldPos
    if (p && typeof p.x === 'number' && Number.isFinite(p.x)) {
      return { x: Math.round(p.x), z: Math.round(p.z) }
    }
  } catch (e) { /* ignore */ }
  try {
    const lp = bbState.worldView?.lastPos
    if (lp && Number.isFinite(lp.x)) return { x: Math.round(lp.x), z: Math.round(lp.z) }
  } catch (e) { /* ignore */ }
  return bbState.lastCenter
}

// Источник биомов последнего ребилда (диагностика в логе)
const bbBiomeSrc = { world: 0, column: 0 }

// Высота семплирования. Рендерер сам читает биом через getBiome с МИРОВЫМИ
// координатами (worldView.ts updateBiome), у 1.18+ биомы 3D. На фикс.
// высоте y=80 в холмах/горах getBiome возвращает ПЕЩЕРНЫЙ биом — это дало
// белые пятна v0.5.0. Теперь: getHeight(x, z) (если мир его даёт) ->
// поверхность; иначе перебор кандидатов с отбрасыванием пещерных биомов.
const BB_FALLBACK_YS = [80, 96, 64, 40]

function bbProbeYs (wx, wz) {
  const world = bbState.world
  try {
    if (typeof world?.getHeight === 'function') {
      const h = world.getHeight(wx, wz)
      if (typeof h === 'number' && Number.isFinite(h) && h >= 0 && h <= 512) {
        return [Math.min(h + 1, 500), h]
      }
    }
  } catch (e) { /* getHeight недоступен или бросил — fallback ниже */ }
  return BB_FALLBACK_YS
}

function bbColumnBiome (wx, wz) {
  const world = bbState.world
  if (!world) return -1
  const ys = bbProbeYs(wx, wz)
  let firstValid = -1
  try {
    for (const y of ys) {
      const probe = { x: wx, y, z: wz }
      // Незагруженная колонка -> тексел остаётся ванильным (alpha 0).
      // Проверяем ДО getBiome: у незагруженной колонки getBiome вернёт 0 —
      // это валидный id биома, он испортил бы карту.
      const col = typeof world.getColumnAt === 'function' ? world.getColumnAt(probe) : null
      if (!col) return firstValid
      // Способ 1 (движковый): world.getBiome с мировыми координатами
      let id = -1
      if (typeof world.getBiome === 'function') {
        try {
          const v = world.getBiome(probe)
          if (typeof v === 'number' && v >= 0) {
            bbBiomeSrc.world++
            id = v
          }
        } catch (e) { /* способ 2 ниже */ }
      }
      // Способ 2: column.getBiome — локальные x/z (0..15), абсолютный y
      if (id < 0 && typeof col.getBiome === 'function') {
        const lx = ((wx % 16) + 16) % 16
        const lz = ((wz % 16) + 16) % 16
        for (const py of [y, 4, 0]) {
          try {
            const v = col.getBiome({ x: lx, y: py, z: lz })
            if (typeof v === 'number' && v >= 0) {
              bbBiomeSrc.column++
              id = v
              break
            }
          } catch (e) { /* пробуем другую высоту */ }
        }
      }
      if (id < 0) continue
      if (firstValid < 0) firstValid = id
      // пещерный биом на фикс. высоте = пробили рельеф; есть куда идти выше
      if (!BB_CAVE_BIOMES.has(bbBiomeName(id) ?? '')) return id
      bbState.surfaceStats.caveSkipped++
    }
  } catch (e) { /* чанк не загружен */ }
  return firstValid
}

// Синхронное перестроение (тесты и отладка через window.biomeBlend.rebuildNow)
function bbRebuildSync () {
  if (!bbState.biomeIds || !bbState.world) return false
  if (bbState.rebuilding) return false
  bbState.rebuilding = true
  try {
    const center = bbGetCenter()
    bbState.mapCenter = { x: center.x, z: center.z }
    bbState.lastCenter = { x: center.x, z: center.z }
    const x0 = center.x - MAP_SIZE / 2
    const z0 = center.z - MAP_SIZE / 2
    bbState.mapOrigin = { x: x0, z: z0 }
    bbState.sharedOriginUniform.x = x0
    bbState.sharedOriginUniform.y = z0
    bbState.biomeIds.fill(-1)
    bbBiomeSrc.world = 0
    bbBiomeSrc.column = 0
    bbState.missNames.clear()
    const ids = bbState.biomeIds
    for (let row = 0; row < MAP_SIZE; row++) {
      const wz = z0 + row
      for (let col = 0; col < MAP_SIZE; col++) {
        ids[row * MAP_SIZE + col] = bbColumnBiome(x0 + col, wz)
      }
    }
    bbFinishRebuild(bbRadius())
    return true
  } finally {
    bbState.rebuilding = false
  }
}

// Порционная перезагрузка id биомов (чтобы не фризить страницу)
function bbStartRebuild () {
  if (bbState.rebuilding || !bbState.biomeIds || !bbState.world) return
  const radius = bbRadius()
  const center = bbGetCenter()
  bbState.rebuilding = true
  bbState.mapCenter = { x: center.x, z: center.z }
  bbState.lastCenter = { x: center.x, z: center.z }
  const x0 = center.x - MAP_SIZE / 2
  const z0 = center.z - MAP_SIZE / 2
  bbState.mapOrigin = { x: x0, z: z0 }
  bbState.sharedOriginUniform.x = x0
  bbState.sharedOriginUniform.y = z0
  bbState.biomeIds.fill(-1)
  bbBiomeSrc.world = 0
  bbBiomeSrc.column = 0
  bbState.missNames.clear()

  const ids = bbState.biomeIds
  let row = 0
  const ROWS_PER_TICK = 16
  const step = () => {
    if (bbState.deactivated) {
      bbState.rebuilding = false
      return
    }
    const rowEnd = Math.min(row + ROWS_PER_TICK, MAP_SIZE)
    for (; row < rowEnd; row++) {
      const wz = z0 + row
      for (let col = 0; col < MAP_SIZE; col++) {
        ids[row * MAP_SIZE + col] = bbColumnBiome(x0 + col, wz)
      }
    }
    if (row < MAP_SIZE) {
      setTimeout(step, 0)
    } else {
      bbFinishRebuild(radius)
    }
  }
  setTimeout(step, 0)
}

// Записывает RGBA texel (все компоненты 0..255)
function bbWriteTexel (data, t4, r, g, b, a) {
  data[t4] = Math.max(0, Math.min(255, Math.round(r * 255)))
  data[t4 + 1] = Math.max(0, Math.min(255, Math.round(g * 255)))
  data[t4 + 2] = Math.max(0, Math.min(255, Math.round(b * 255)))
  data[t4 + 3] = a
}

const bbHexAt = (data, row, col) => {
  const s4 = (row * MAP_SIZE + col) * 4
  if (data[s4 + 3] === 0) return 'unknown'
  return '#' + [data[s4], data[s4 + 1], data[s4 + 2]].map(v => Number(v).toString(16).padStart(2, '0')).join('')
}

function bbFinishRebuild (radius) {
  try {
    const ids = bbState.biomeIds
    const cubeGrass = bbState.texCubeGrass.image.data
    const cubeFoliage = bbState.texCubeFoliage.image.data
    const legBlendGrass = bbState.texLegBlendGrass.image.data
    const legBlendFoliage = bbState.texLegBlendFoliage.image.data
    const legBlendWater = bbState.texLegBlendWater.image.data
    const legPureGrass = bbState.texLegPureGrass.image.data
    const legPureFoliage = bbState.texLegPureFoliage.image.data
    const legPureWater = bbState.texLegPureWater.image.data
    const off = Math.floor(radius / 2)

    let knownTexels = 0
    for (let row = 0; row < MAP_SIZE; row++) {
      for (let col = 0; col < MAP_SIZE; col++) {
        const t = row * MAP_SIZE + col
        const t4 = t * 4
        const ownId = ids[t]
        if (ownId < 0) {
          // texel без данных: alpha 0 — шейдер оставляет ванильный цвет
          for (const d of [cubeGrass, cubeFoliage, legBlendGrass, legBlendFoliage, legBlendWater, legPureGrass, legPureFoliage, legPureWater]) {
            bbWriteTexel(d, t4, 0, 0, 0, 0)
          }
          continue
        }
        knownTexels++
        // среднее по NxN-окрестности (только известные биомы)
        const acc = new Float64Array(15)
        let n = 0
        if (off <= 0) {
          const c = bbBiomeColors(ownId)
          for (let i = 0; i < 15; i++) acc[i] = c[i]
          n = 1
        } else {
          const zStart = Math.max(0, row - off)
          const zEnd = Math.min(MAP_SIZE - 1, row + off)
          const xStart = Math.max(0, col - off)
          const xEnd = Math.min(MAP_SIZE - 1, col + off)
          for (let dz = zStart; dz <= zEnd; dz++) {
            const base = dz * MAP_SIZE
            for (let dx = xStart; dx <= xEnd; dx++) {
              const id = ids[base + dx]
              if (id < 0) continue
              const c = bbBiomeColors(id)
              for (let i = 0; i < 15; i++) acc[i] += c[i]
              n++
            }
          }
        }
        if (n <= 0) continue
        const own = bbBiomeColors(ownId)
        // blended-карты (средний цвет окрестности)
        bbWriteTexel(cubeGrass, t4, acc[0] / n, acc[1] / n, acc[2] / n, 255)
        bbWriteTexel(cubeFoliage, t4, acc[3] / n, acc[4] / n, acc[5] / n, 255)
        bbWriteTexel(legBlendGrass, t4, acc[6] / n, acc[7] / n, acc[8] / n, 255)
        bbWriteTexel(legBlendFoliage, t4, acc[9] / n, acc[10] / n, acc[11] / n, 255)
        bbWriteTexel(legBlendWater, t4, acc[12] / n, acc[13] / n, acc[14] / n, 255)
        // pure-карты (цвет СВОЕГО биома — эталон для опознания категории)
        bbWriteTexel(legPureGrass, t4, own[6], own[7], own[8], 255)
        bbWriteTexel(legPureFoliage, t4, own[9], own[10], own[11], 255)
        bbWriteTexel(legPureWater, t4, own[12], own[13], own[14], 255)
      }
    }
    bbState.texCubeGrass.needsUpdate = true
    bbState.texCubeFoliage.needsUpdate = true
    bbState.texLegBlendGrass.needsUpdate = true
    bbState.texLegBlendFoliage.needsUpdate = true
    bbState.texLegBlendWater.needsUpdate = true
    bbState.texLegPureGrass.needsUpdate = true
    bbState.texLegPureFoliage.needsUpdate = true
    bbState.texLegPureWater.needsUpdate = true
    bbApplySettingsToMaterials()
    // ДИАГНОСТИКА: одна строка на ребилд. coverage считается от всех 65536
    // текселей: при viewDistance 4-5 чанков здоровое значение ~25-35%,
    // 0% = биомы не читаются вообще. missNames — имена, промахнувшиеся в
    // палитре куб-пути (для них берём цвет plains — так же делает движок).
    const coverage = Math.round((knownTexels / (MAP_SIZE * MAP_SIZE)) * 100)
    const distinct = new Set()
    for (let i = 0; i < ids.length; i++) if (ids[i] >= 0) distinct.add(ids[i])
    const sc = bbState.mapCenter.x - bbState.mapOrigin.x
    const sr = bbState.mapCenter.z - bbState.mapOrigin.z
    const inMap = sc >= 0 && sc < MAP_SIZE && sr >= 0 && sr < MAP_SIZE
    const centerCube = inMap ? bbHexAt(cubeGrass, sr, sc) : 'offmap'
    const centerWater = inMap ? bbHexAt(legBlendWater, sr, sc) : 'offmap'
    const surfaceSrc = bbState.surfaceStats.height > 0
      ? `height:${bbState.surfaceStats.height}`
      : `fixed:${bbState.surfaceStats.fixed}`
    // РАЗРЕШЁННЫЕ палитрой движка цвета травы для биомов на карте (до 8) —
    // по ним сразу видно паритет: что движок реально показывает для каждого
    // биома, тем мы и блендим
    const resolved = []
    const seenNames = new Set()
    for (let i = 0; i < ids.length && resolved.length < 8; i++) {
      if (ids[i] < 0) continue
      const nm = bbBiomeName(ids[i])
      if (nm && !seenNames.has(nm)) {
        seenNames.add(nm)
        const c = bbCubeColor('grass', nm)
        resolved.push(`${nm}=#${[c[0], c[1], c[2]].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`)
      }
    }
    bbLog(`maps built (center ${bbState.mapCenter.x},${bbState.mapCenter.z}, radius ${radius}, ${bbEnabled() ? 'on' : 'OFF'}, ` +
      `coverage ${coverage}%, biomes ${distinct.size}, cube-miss ${bbState.missNames.size}${bbState.missNames.size <= 6 && bbState.missNames.size > 0 ? ': ' + [...bbState.missNames].join(',') : ''}, ` +
      `src world:${bbBiomeSrc.world}/col:${bbBiomeSrc.column}, ${surfaceSrc}, caveSkipped ${bbState.surfaceStats.caveSkipped}, ` +
      `cubeGrass@center ${centerCube}, water@center ${centerWater})`)
    bbLog(`resolved: ${resolved.join(' ') || 'no biomes'}`)
    bbState.rebuildLoggedCount++
  } catch (e) {
    bbWarn('rebuild failed', e)
  } finally {
    bbState.rebuilding = false
  }
}

// renderOrigin (floating origin) текущего рендера. GlobalLegacyBuffer хранит
// свою копию: a_origin = worldOrigin - renderOrigin, значит в шейдере мир =
// renderOrigin + a_origin + position. Свойство приватное в TS, но существует
// в рантайме.
function bbPollRenderOrigin () {
  try {
    const cmm = bbState.worldRenderer?.chunkMeshManager
    const ro = cmm?.globalLegacyBlendBuffer?.renderOrigin ?? cmm?.globalLegacyBuffer?.renderOrigin
    if (ro && Number.isFinite(ro.x) && Number.isFinite(ro.z)) {
      bbState.sharedRenderOrigin.x = ro.x
      bbState.sharedRenderOrigin.y = ro.y
      bbState.sharedRenderOrigin.z = ro.z
    }
  } catch (e) { /* ignore */ }
}

// Цикл обслуживания: триггеры перестроения + применение настроек
function bbStartMapLoop () {
  if (bbState.mapTimer) return
  bbState.mapTimer = setInterval(() => {
    try {
      if (bbState.deactivated || !bbState.world) return
      bbPollRenderOrigin()
      // смена настроек -> применить и перестроить
      const sig = `${bbEnabled()}|${bbRadius()}`
      if (sig !== bbLastSig) {
        bbLastSig = sig
        bbApplySettingsToMaterials()
        bbState.rebuildQueued = true
      }
      // блендинг выключен настройками — говорим явно (а не молча "ничего
      // не меняется", что выглядит как поломка)
      const offReason = !bbEnabled() ? 'enabled=false' : (bbRadius() === 0 ? 'radius=0 (0 = off)' : null)
      if (offReason && bbState.warnedOff !== offReason) {
        bbState.warnedOff = offReason
        bbWarn(`blending is disabled by settings (${offReason}) — fix in Options -> Advanced -> Developer -> All Settings: ${bbKey('enabled')} / ${bbKey('radius')} (set 3/5/7)`)
      } else if (!offReason) {
        bbState.warnedOff = null
      }
      // сдвиг камеры
      const center = bbGetCenter()
      if (Math.abs(center.x - bbState.mapCenter.x) > MAP_CENTER_REBUILD_DIST ||
        Math.abs(center.z - bbState.mapCenter.z) > MAP_CENTER_REBUILD_DIST) {
        bbState.rebuildQueued = true
      }
      // изменение набора загруженных чанков (с задержкой на стабилизацию)
      let chunkCount = -1
      try {
        chunkCount = Object.keys(bbState.worldView?.loadedChunks ?? {}).length
      } catch (e) { /* ignore */ }
      if (chunkCount !== bbState.lastChunkCount) {
        bbState.lastChunkCount = chunkCount
        bbState.chunkStableSince = Date.now()
        bbState.rebuildQueued = true
      }
      const stable = Date.now() - bbState.chunkStableSince > 1200
      if (bbState.rebuildQueued && stable && !bbState.rebuilding) {
        bbState.rebuildQueued = false
        bbStartRebuild()
      }
    } catch (e) { /* держим цикл живым */ }
  }, 500)
}

// Опрос материалов (создаются лениво по мере рендера секций)
function bbStartMaterialPoll (wr) {
  if (bbState.pollTimer) return
  bbState.pollTimer = setInterval(() => {
    try {
      if (bbState.deactivated) return
      const cmm = wr.chunkMeshManager
      if (!cmm) return
      const done = []
      if (!bbState.matCube && cmm.cubeShaderMaterial) {
        bbPatchCubeMaterial(cmm.cubeShaderMaterial)
      }
      if (!bbState.matLegacyOpaque && cmm.globalLegacyShaderMaterial) {
        bbPatchLegacyMaterial(cmm.globalLegacyShaderMaterial, 'opaque')
      }
      if (!bbState.matLegacyBlend && cmm.globalLegacyBlendShaderMaterial) {
        bbPatchLegacyMaterial(cmm.globalLegacyBlendShaderMaterial, 'blend')
      }
      if (bbState.matCube) done.push('cube')
      if (bbState.matLegacyOpaque) done.push('opaque')
      if (bbState.matLegacyBlend) done.push('blend')
      if (bbState.matLegacyOpaque && bbState.matLegacyBlend) {
        if (!bbState.activeLogged) {
          bbState.activeLogged = true
          bbLog(`active: legacy materials: 2${bbState.matCube ? ', cube shader patched' : ', cube path absent (engine uses legacy path)'}`)
        }
        // Сторож: движок может пересоздать материалы (render distance,
        // reconnect) — тогда накладываем патч заново.
        if (bbState.matCube && cmm.cubeShaderMaterial && cmm.cubeShaderMaterial !== bbState.matCube) {
          bbState.matCube = null
          bbLog('cube material replaced by engine — re-patching')
          return
        }
        if (cmm.globalLegacyShaderMaterial && cmm.globalLegacyShaderMaterial !== bbState.matLegacyOpaque) {
          bbState.matLegacyOpaque = null
          bbLog('legacy opaque material replaced by engine — re-patching')
          return
        }
        if (cmm.globalLegacyBlendShaderMaterial && cmm.globalLegacyBlendShaderMaterial !== bbState.matLegacyBlend) {
          bbState.matLegacyBlend = null
          bbLog('legacy blend material replaced by engine — re-patching')
          return
        }
        return
      }
      if (done.length > 0 && bbState.attachDoneLogged === false) {
        bbState.attachDoneLogged = true
        // ждём остальные материалы дальше, но сообщаем прогресс
        bbLog(`patched so far: ${done.join(', ')}`)
      }
    } catch (e) { /* держим цикл живым */ }
  }, 250)
}

// ============================================================================
// ЧАСТЬ 9. ATTACH И ЭКСПОРТИРУЕМЫЕ ХУКИ
// ============================================================================

function bbStartAttach (wr) {
  // Мир может пересоздаваться (смена мира / reconnect): новый WorldRendererThree
  // -> новые материалы в новом chunkMeshManager. Сбрасываем патчи и
  // перепривязываемся, текстуры и данные tints переиспользуем.
  if (bbState.attached && bbState.worldRenderer === wr) return
  if (bbState.attached && bbState.worldRenderer !== wr) {
    if (bbState.pollTimer) { clearInterval(bbState.pollTimer); bbState.pollTimer = null }
    bbState.matCube = null
    bbState.matLegacyOpaque = null
    bbState.matLegacyBlend = null
    bbState.attachDoneLogged = false
    bbState.activeLogged = false
    bbState.cubeFailed = false
    bbState.cubeSkipWarned = false
    bbLog('world renderer replaced — re-attaching')
  }
  bbState.attached = true
  bbState.worldRenderer = wr
  try {
    bbState.worldView = wr.displayOptions?.worldView ??
      (typeof window !== 'undefined' ? window.appViewer?.worldView : null) ?? null
    bbState.world = bbState.worldView?.world ?? null
  } catch (e) {
    bbState.worldView = null
    bbState.world = null
  }
  bbLog('world renderer attached')
  if (!bbLoadTintSources()) {
    // повторим пару раз — loadedData точно выставляется при подключении бота
    let tries = 0
    const retry = setInterval(() => {
      tries++
      if (bbState.deactivated) { clearInterval(retry); return }
      if (bbLoadTintSources()) {
        clearInterval(retry)
        bbBeginBlending(wr)
      } else if (tries >= 10) {
        clearInterval(retry)
        bbWarn('loadedData (tints/biomes) is not available — biome blending disabled (tints are required)')
      }
    }, 500)
    return
  }
  bbBeginBlending(wr)
}

function bbBeginBlending (wr) {
  try {
    const tints = (typeof window !== 'undefined' ? window.loadedData?.tints : null) ?? globalThis.loadedData?.tints
    const model = bbBuildTintModelFull(tints)
    bbState.catOf = model.catOf
    bbState.palette = { entries: model.entries, catToIndex: model.catToIndex }
    bbState.cubeTintsReady = true
    bbCreateTextures()
    bbStartMaterialPoll(wr)
    bbStartMapLoop()
    bbState.rebuildQueued = true
    bbState.chunkStableSince = 0 // строить сразу, не дожидаясь стабилизации
  } catch (e) {
    bbWarn('init failed', e)
  }
}

// Движок вызывает module.default(backend) при инициализации графики
// (minecraft-renderer graphicsBackendBase.ts -> callModsMethod('default', backend))
export default function onBackendInit (backend) {
  try {
    bbState.backend = backend
  } catch (e) { /* ignore */ }
}

// Движок вызывает module.worldReady(worldRenderer) при старте мира
// (graphicsBackendBase.ts startWorld -> callModsMethod('worldReady', worldRenderer))
export function worldReady (worldRenderer) {
  try {
    if (!worldRenderer) return
    bbStartAttach(worldRenderer)
  } catch (e) {
    bbWarn('worldReady failed', e)
  }
}

export function deactivate () {
  try {
    bbState.deactivated = true
    if (bbState.pollTimer) { clearInterval(bbState.pollTimer); bbState.pollTimer = null }
    if (bbState.mapTimer) { clearInterval(bbState.mapTimer); bbState.mapTimer = null }
    for (const mat of [bbState.matCube, bbState.matLegacyOpaque, bbState.matLegacyBlend]) {
      try {
        if (mat?.uniforms?.u_bbBlendEnable) mat.uniforms.u_bbBlendEnable.value = 0
      } catch (e) { /* ignore */ }
    }
    bbLog('deactivated (reload the world page to fully restore vanilla shaders)')
  } catch (e) { /* ignore */ }
}

// ============================================================================
// ЧАСТЬ 10. ВНЕШНИЙ API, КНОПКА actionsMain, СТРАХОВОЧНЫЕ ЦИКЛЫ
// ============================================================================

// Живое применение настроек без перезагрузки.
// Если рендер ещё не патчился — настройки применятся при первом патче.
function bbApply () {
  bbApplySettingsToMaterials()
  if (bbState.world) bbState.rebuildQueued = true
}

// Кнопка "Cycle blend radius" на странице модов (см. actionsMain в манифесте)
function bbCycleRadius () {
  try {
    const current = bbRadius()
    const idx = BB_RADII.indexOf(current)
    const next = BB_RADII[(idx + 1) % BB_RADII.length]
    if (window.options) window.options[bbKey('radius')] = next
    bbLastSig = `${bbEnabled()}|${next}`
    bbApplySettingsToMaterials()
    if (bbState.world) bbState.rebuildQueued = true
    bbLog(`blend radius -> ${next === 0 ? '0 (off)' : `${next}x${next}`}`)
  } catch (e) {
    bbWarn('cycleRadius failed', e)
  }
}

// Кнопка "Toggle Biome Blend" на странице модов
function bbToggleBlend () {
  try {
    const next = !bbEnabled()
    if (window.options) window.options[bbKey('enabled')] = next
    bbLastSig = `${next}|${bbRadius()}`
    bbApply()
    bbLog(`blending ${next ? 'ENABLED' : 'disabled'}`)
  } catch (e) {
    bbWarn('toggleBlend failed', e)
  }
}

// Кнопка "Show blend status" — полное состояние в консоль
function bbStatus () {
  try {
    bbLog(`status: ${BB_VERSION} enabled=${bbEnabled()} radius=${bbRadius()} | attached=${bbState.attached} world=${!!bbState.world} ` +
      `cube=${!!bbState.matCube} (ready=${bbState.cubeTintsReady}) legacyOpaque=${!!bbState.matLegacyOpaque} legacyBlend=${!!bbState.matLegacyBlend} | ` +
      `mapCenter=${bbState.mapCenter.x},${bbState.mapCenter.z} enableFlag=${bbEnableValue()} | ` +
      `biomes=${bbBiomeNameById.length} paletteEntries=${bbState.palette?.entries.length ?? '-'} surface=${bbState.surfaceStats.source} rebuilds=${bbState.rebuildLoggedCount}`)
  } catch (e) {
    bbWarn('status failed', e)
  }
}

// Наблюдатель настроек: ключи меняются из редактора All Settings —
// применяем сразу, без перезагрузки страницы.
setInterval(() => {
  try {
    if (bbState.deactivated) return
    bbRegisterSettings()
    const sig = `${bbEnabled()}|${bbRadius()}`
    if (sig === bbLastSig) return
    bbLastSig = sig
    bbApply()
  } catch (e) { /* ignore */ }
}, 400)

// Страховка: если hook worldReady не сработал (гонка загрузки или off-thread
// рендер) — опрашиваем globalThis.world, который выставляет startWorld.
let bbFallbackTicks = 0
setInterval(() => {
  try {
    if (bbState.deactivated) return
    bbFallbackTicks++
    // регистрация кнопки в загруженных модах
    if (!bbState.actionsRegistered) {
      const entry = typeof window !== 'undefined' ? window.loadedMods?.[BB_MOD_ID] : null
      if (entry) {
        entry.toggleBlend = bbToggleBlend
        entry.cycleRadius = bbCycleRadius
        entry.blendStatus = bbStatus
        bbState.actionsRegistered = true
      }
    }
    if (!bbState.attached) {
      const wr = globalThis.world
      if (wr && wr.chunkMeshManager) {
        bbLog('world renderer attached (via polling fallback)')
        bbStartAttach(wr)
      } else if (bbFallbackTicks === 120 && typeof window !== 'undefined' && window.appViewer?.backend) {
        bbWarn('renderer backend did not expose worldRenderer on this thread for 2 minutes; ' +
          'if renderer settings use off-thread mode, switch to single-thread for biome blending')
      }
    }
  } catch (e) { /* ignore */ }
}, 1000)

// Экспортируем настройки наружу для отладки в консоли
try {
  if (typeof window !== 'undefined') {
    window.biomeBlend = {
      get enabled () { return bbEnabled() },
      get radius () { return bbRadius() },
      apply: bbApply,
      cycleRadius: bbCycleRadius,
      rebuild () { bbState.rebuildQueued = true },
      rebuildNow: bbRebuildSync
    }
    window.biomeBlendApply = bbApply
  }
} catch (e) { /* ignore */ }

// ============================================================================
// ЧАСТЬ 11. ХУКИ ДЛЯ АВТОТЕСТОВ (движком не используются)
// ============================================================================

export function __bbTestHooks () {
  return {
    state: bbState,
    version: BB_VERSION,
    mapSize: MAP_SIZE,
    tints1162: BB_TINTS_1162,
    caveBiomes: BB_CAVE_BIOMES,
    loadTintSources: bbLoadTintSources,
    buildTintModelFull: bbBuildTintModelFull,
    createTextures: bbCreateTextures,
    patchCube: bbPatchCubeMaterial,
    patchLegacy: bbPatchLegacyMaterial,
    finishRebuild: bbFinishRebuild,
    rebuildNow: bbRebuildSync,
    columnBiome: bbColumnBiome,
    probeYs: bbProbeYs,
    biomeColors: bbBiomeColors,
    biomeName: bbBiomeName,
    cubeColor: bbCubeColor,
    legacyColor: bbLegacyColor,
    pollRenderOrigin: bbPollRenderOrigin,
    enableValue: bbEnableValue,
    biomeSrc: bbBiomeSrc,
    GLSL: {
      cubeVertexDecl: BB_CUBE_VERTEX_DECL,
      cubeVertexCompute: BB_CUBE_VERTEX_COMPUTE,
      cubeFragmentDecl: BB_CUBE_FRAGMENT_DECL,
      legacyVertexDecl: BB_LEGACY_VERTEX_DECL,
      legacyVertexCompute: BB_LEGACY_VERTEX_COMPUTE
    }
  }
}

bbLog(`three.js backend loaded (${BB_VERSION})`)

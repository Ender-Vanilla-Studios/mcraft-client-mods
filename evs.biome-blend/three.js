/*
 * evs.biome-blend v0.3.0 — Biome Blend для mcraft (zardoy/minecraft-web-client)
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
 * Опционально (в JSON-манифест мода можно добавить кнопку на странице модов):
 *   "actionsMain": { "cycleRadius": { "label": "Cycle blend radius" } }
 * Мод сам регистрирует метод cycleRadius при запуске.
 */

// ============================================================================
// ЧАСТЬ 1. НАСТРОЙКИ (выполняется при импорте мода, main thread)
// ============================================================================

const BB_MOD_ID = 'evs.biome-blend'
const BB_VERSION = 'v0.3.0'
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

// export ниже (ES module). Все хуки объявлены как function declarations.

// ============================================================================
// ЧАСТЬ 2. ОБЩЕЕ СОСТОЯНИЕ РЕНДЕРИНГ-ЧАСТИ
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
  texGrass: null,
  texFoliage: null,
  texMulOpaque: null,
  texMulWater: null,
  texTintCat: null,
  biomeIds: null, // Int16Array, -1 = неизвестно
  mapCenter: { x: 0, z: 0 },
  mapOrigin: { x: -128, z: -128 }, // мировые координаты texel (0,0)
  sharedOriginUniform: { x: 0, y: 0 }, // общий объект для u_bbMapOrigin у всех материалов
  // tint model
  catOf: null, // Uint8Array(256): 0 нет, 1 grass, 2 foliage, 3 constant, 4 redstone
  colorCache: new Map(), // biomeId -> Float32Array(9): grass rgb, foliage rgb, water rgb
  // loops
  pollTimer: null,
  mapTimer: null,
  rebuildQueued: false,
  rebuilding: false,
  rebuildLoggedOnce: false,
  lastChunkCount: -1,
  chunkStableSince: 0,
  radiusApplied: null,
  lastCenter: { x: 0, z: 0 },
  deactivated: false
}

// Данные tints (из window.loadedData = MinecraftData(version), выставляется движком в connect.ts)
let bbBiomeNameById = []
let bbTintMaps = null // { grass: Map, foliage: Map, water: Map, grassDef, foliageDef, waterDef }

function bbLoadTintModel () {
  if (bbTintMaps) return true
  let data = null
  try {
    data = (typeof window !== 'undefined' && window.loadedData) || globalThis.loadedData || null
  } catch (e) { /* ignore */ }
  const tints = data?.tints
  if (!tints) return false
  try {
    const buildMap = section => {
      const map = new Map()
      let def = [1, 1, 1]
      const toGl = tint => [((tint >> 16) & 255) / 255, ((tint >> 8) & 255) / 255, (tint & 255) / 255]
      if (section) {
        def = toGl(section.default ?? 0xffffff)
        for (const { keys, color } of section.data ?? []) {
          const c = toGl(color)
          for (const k of keys) map.set(k, c)
        }
      }
      return { map, def }
    }
    const grass = buildMap(tints.grass)
    const foliage = buildMap(tints.foliage)
    const water = buildMap(tints.water)
    bbTintMaps = {
      grass: grass.map, grassDef: grass.def,
      foliage: foliage.map, foliageDef: foliage.def,
      water: water.map, waterDef: water.def
    }
    bbBiomeNameById = Array.isArray(data.biomes) ? data.biomes : []
    return true
  } catch (e) {
    bbWarn('failed to parse tints data', e)
    return false
  }
}

// Цвета биома по id (кэшируются). Возвращает Float32Array(9):
// [grassR, grassG, grassB, foliageR, foliageG, foliageB, waterR, waterG, waterB]
function bbBiomeColors (id) {
  const cached = bbState.colorCache.get(id)
  if (cached) return cached
  const name = bbBiomeNameById[id]?.name
  const g = (name && bbTintMaps.grass.get(name)) || bbTintMaps.grassDef
  const f = (name && bbTintMaps.foliage.get(name)) || bbTintMaps.foliageDef
  const w = (name && bbTintMaps.water.get(name)) || bbTintMaps.waterDef
  const arr = new Float32Array([g[0], g[1], g[2], f[0], f[1], f[2], w[0], w[1], w[2]])
  bbState.colorCache.set(id, arr)
  return arr
}

// ============================================================================
// ЧАСТЬ 3. ТЕКСТУРЫ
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
  if (bbState.texGrass) return
  bbState.texGrass = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
  bbState.texFoliage = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
  bbState.texMulOpaque = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
  bbState.texMulWater = bbMakeDataTexture(MAP_SIZE, MAP_SIZE)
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
// ЧАСТЬ 4. GLSL-ПАТЧИ
// ============================================================================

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

const BB_LEGACY_VERTEX_DECL = [
  '// --- evs.biome-blend ---',
  'uniform sampler2D u_bbMulMap;',
  'uniform vec2 u_bbMapOrigin;',
  'uniform float u_bbMapSize;',
  'uniform float u_bbBlendEnable;'
].join('\n')

// Вставляется после "vColor = color;" в global vertex shader.
// a_origin + position = абсолютные мировые координаты вершины (до
// камеры-относительных преобразований u_originDelta/u_cameraOriginFrac).
// Серые (r==g==b) вершины — нетонированные блоки (цветы, факелы, лестницы,
// запечённое AO от [1,1,1]-тинта) — множитель к ним не применяется.
const BB_LEGACY_VERTEX_COMPUTE = [
  '    // --- evs.biome-blend: legacy tint ratio correction ---',
  '    if (u_bbBlendEnable > 0.5) {',
  '        vec2 bbW = (a_origin + position).xz;',
  '        vec2 bbUV = (bbW - u_bbMapOrigin) / u_bbMapSize;',
  '        if (bbUV.x >= 0.0 && bbUV.x < 1.0 && bbUV.y >= 0.0 && bbUV.y < 1.0) {',
  '            vec4 bbM = texelFetch(u_bbMulMap, ivec2(bbUV * u_bbMapSize), 0);',
  '            if (bbM.a > 0.5) {',
  '                float bbGrayDiff = abs(vColor.r - vColor.g) + abs(vColor.g - vColor.b);',
  '                float bbTinted = step(0.004, bbGrayDiff);',
  '                vColor *= mix(vec3(1.0), bbM.rgb, bbTinted);',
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

// Полная реплика палитры (цвета + категории) — для самопроверки и LUT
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
  return catOf
}

// ============================================================================
// ЧАСТЬ 5. ПАТЧИНГ МАТЕРИАЛОВ
// ============================================================================

function bbPatchCubeMaterial (mat) {
  try {
    const vs = String(mat.vertexShader || '')
    const fs = String(mat.fragmentShader || '')
    const vAnchor = 'vec3 facePos = BASE[faceId] + u * DU[faceId] + v * DV[faceId];'
    const fAnchor = 'vec3 tint = texelFetch(u_tintPalette, ivec2(v_tintIndex, 0), 0).rgb;'
    if (!vs.includes(vAnchor) || !fs.includes(fAnchor)) {
      bbWarn('cube shader anchors not found (renderer version changed?) — cube patch skipped')
      return false
    }
    const newVs = bbInsertBeforeMain(vs, BB_CUBE_VERTEX_DECL)
    if (!newVs) {
      bbWarn('cube vertex: main() not found — skip')
      return false
    }
    mat.vertexShader = newVs.replace(vAnchor, vAnchor + '\n' + BB_CUBE_VERTEX_COMPUTE)
    const newFs = bbInsertBeforeMain(fs, BB_CUBE_FRAGMENT_DECL)
    if (!newFs) {
      bbWarn('cube fragment: main() not found — skip')
      return false
    }
    mat.fragmentShader = newFs.replace(fAnchor, fAnchor + '\n    if (v_bbBlend > 0.5) tint = v_bbTint;')
    bbAddUniforms(mat, {
      u_bbGrassMap: { value: bbState.texGrass },
      u_bbFoliageMap: { value: bbState.texFoliage },
      u_bbTintCat: { value: bbState.texTintCat },
      u_bbMapOrigin: { value: bbState.sharedOriginUniform },
      u_bbMapSize: { value: MAP_SIZE },
      u_bbBlendEnable: { value: bbEnableValue() }
    })
    mat.needsUpdate = true
    const paletteOk = bbSelfCheckPalette(mat)
    if (!paletteOk) {
      // вернуть исходные шейдеры — безопаснее
      mat.vertexShader = vs
      mat.fragmentShader = fs
      mat.needsUpdate = true
      return false
    }
    bbState.matCube = mat
    bbLog('cube shader patched, biome blending active')
    return true
  } catch (e) {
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
    bbAddUniforms(mat, {
      u_bbMulMap: { value: kind === 'blend' ? bbState.texMulWater : bbState.texMulOpaque },
      u_bbMapOrigin: { value: bbState.sharedOriginUniform },
      u_bbMapSize: { value: MAP_SIZE },
      u_bbBlendEnable: { value: bbEnableValue() }
    })
    mat.needsUpdate = true
    if (kind === 'blend') bbState.matLegacyBlend = mat
    else bbState.matLegacyOpaque = mat
    bbLog('legacy shader patched (global buffer)')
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
// ЧАСТЬ 6. ПОСТРОЕНИЕ КАРТ СМЕШИВАНИЯ (CPU)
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

function bbColumnBiome (wx, wz) {
  const world = bbState.world
  if (!world) return -1
  try {
    const col = world.getColumnAt ? world.getColumnAt({ x: wx, y: 80, z: wz }) : null
    if (!col || typeof col.getBiome !== 'function') return -1
    const lx = ((wx % 16) + 16) % 16
    const lz = ((wz % 16) + 16) % 16
    for (const y of [80, 4, 0]) {
      try {
        const id = col.getBiome({ x: lx, y, z: lz })
        if (typeof id === 'number' && id >= 0) return id
      } catch (e) { /* пробуем другую высоту */ }
    }
  } catch (e) { /* чанк не загружен */ }
  return -1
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

function bbFinishRebuild (radius) {
  try {
    const ids = bbState.biomeIds
    const grassData = bbState.texGrass.image.data
    const foliageData = bbState.texFoliage.image.data
    const mulOpaqueData = bbState.texMulOpaque.image.data
    const mulWaterData = bbState.texMulWater.image.data
    const off = Math.floor(radius / 2)

    for (let row = 0; row < MAP_SIZE; row++) {
      for (let col = 0; col < MAP_SIZE; col++) {
        const t = row * MAP_SIZE + col
        const ownId = ids[t]
        let gR = 0; let gG = 0; let gB = 0
        let fR = 0; let fG = 0; let fB = 0
        let wR = 0; let wG = 0; let wB = 0
        let n = 0
        if (ownId >= 0) {
          if (off <= 0) {
            const c = bbBiomeColors(ownId)
            gR = c[0]; gG = c[1]; gB = c[2]
            fR = c[3]; fG = c[4]; fB = c[5]
            wR = c[6]; wG = c[7]; wB = c[8]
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
                gR += c[0]; gG += c[1]; gB += c[2]
                fR += c[3]; fG += c[4]; fB += c[5]
                wR += c[6]; wG += c[7]; wB += c[8]
                n++
              }
            }
          }
        }
        const t4 = t * 4
        if (n > 0) {
          const gr = gR / n; const gg = gG / n; const gb = gB / n
          const fr = fR / n; const fg = fG / n; const fb = fB / n
          const wr = wR / n; const wg = wG / n; const wb = wB / n
          // смешанные цвета (для cube-пути)
          grassData[t4] = Math.max(0, Math.min(255, Math.round(gr * 255)))
          grassData[t4 + 1] = Math.max(0, Math.min(255, Math.round(gg * 255)))
          grassData[t4 + 2] = Math.max(0, Math.min(255, Math.round(gb * 255)))
          grassData[t4 + 3] = 255
          foliageData[t4] = Math.max(0, Math.min(255, Math.round(fr * 255)))
          foliageData[t4 + 1] = Math.max(0, Math.min(255, Math.round(fg * 255)))
          foliageData[t4 + 2] = Math.max(0, Math.min(255, Math.round(fb * 255)))
          foliageData[t4 + 3] = 255
          // множители (для legacy-путей): blended / pure(свой биом)
          const own = bbBiomeColors(ownId)
          const writeMul = (data, blended, pure) => {
            for (let ch = 0; ch < 3; ch++) {
              const p = Math.max(0.02, pure[ch])
              const ratio = Math.max(0, Math.min(2, blended[ch] / p))
              data[t4 + ch] = Math.round(ratio * 127)
            }
            data[t4 + 3] = 255
          }
          writeMul(mulOpaqueData, [gr, gg, gb], [own[0], own[1], own[2]])
          writeMul(mulWaterData, [wr, wg, wb], [own[6], own[7], own[8]])
        } else {
          grassData[t4 + 3] = 0
          foliageData[t4 + 3] = 0
          mulOpaqueData[t4 + 3] = 0
          mulWaterData[t4 + 3] = 0
        }
      }
    }
    bbState.texGrass.needsUpdate = true
    bbState.texFoliage.needsUpdate = true
    bbState.texMulOpaque.needsUpdate = true
    bbState.texMulWater.needsUpdate = true
    bbApplySettingsToMaterials()
    if (!bbState.rebuildLoggedOnce) {
      bbLog(`blend maps built (center ${bbState.mapCenter.x},${bbState.mapCenter.z}, radius ${radius})`)
      bbState.rebuildLoggedOnce = true
    }
  } catch (e) {
    bbWarn('rebuild failed', e)
  } finally {
    bbState.rebuilding = false
  }
}

// Цикл обслуживания: триггеры перестроения + применение настроек
function bbStartMapLoop () {
  if (bbState.mapTimer) return
  bbState.mapTimer = setInterval(() => {
    try {
      if (bbState.deactivated || !bbState.world) return
      // смена настроек -> применить и перестроить
      const sig = `${bbEnabled()}|${bbRadius()}`
      if (sig !== bbLastSig) {
        bbLastSig = sig
        bbApplySettingsToMaterials()
        bbState.rebuildQueued = true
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
      if (bbState.matCube && bbState.matLegacyOpaque && bbState.matLegacyBlend) {
        clearInterval(bbState.pollTimer)
        bbState.pollTimer = null
        bbLog('active: cube shader patched, legacy materials: 2')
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
// ЧАСТЬ 7. ATTACH И ЭКСПОРТИРУЕМЫЕ ХУКИ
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
  if (!bbLoadTintModel()) {
    // повторим пару раз — loadedData точно выставляется при подключении бота
    let tries = 0
    const retry = setInterval(() => {
      tries++
      if (bbState.deactivated) { clearInterval(retry); return }
      if (bbLoadTintModel()) {
        clearInterval(retry)
        bbBeginBlending(wr)
      } else if (tries >= 10) {
        clearInterval(retry)
        bbWarn('loadedData.tints is not available — biome blending disabled (tints are required)')
      }
    }, 500)
    return
  }
  bbBeginBlending(wr)
}

function bbBeginBlending (wr) {
  try {
    const tints = (typeof window !== 'undefined' ? window.loadedData?.tints : null) ?? globalThis.loadedData?.tints
    bbState.catOf = bbBuildTintModelFull(tints)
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
// ЧАСТЬ 8. ВНЕШНИЙ API, КНОПКА actionsMain, СТРАХОВОЧНЫЕ ЦИКЛЫ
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
        entry.cycleRadius = bbCycleRadius
        bbState.actionsRegistered = true
      }
    }
    if (!bbState.attached) {
      const wr = globalThis.world
      if (wr && wr.chunkMeshManager) {
        bbLog('world renderer attached (via polling fallback)')
        bbStartAttach(wr)
      } else if (bbFallbackTicks === 30 && typeof window !== 'undefined' && window.appViewer?.backend) {
        bbWarn('renderer backend did not expose worldRenderer on this thread; ' +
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
      rebuild () { bbState.rebuildQueued = true }
    }
    window.biomeBlendApply = bbApply
  }
} catch (e) { /* ignore */ }

bbLog(`three.js backend loaded (${BB_VERSION})`)

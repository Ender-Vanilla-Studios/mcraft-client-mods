//@ts-check
/**
 * evs.biome-blend — плавное смешивание цветов воды, травы, высокой травы,
 * папоротников, лиан и листвы деревьев на границах биомов (как Biome Blend
 * в ванильном Minecraft / Sodium).
 *
 * Тип мода: threeJsBackend (в mcraft-repo.json: threeJsBackend: true, файл three.js).
 * Клиент minecraft-web-client вызывает экспортированную функцию worldReady(worldRenderer),
 * у worldRenderer есть sectionObjects (запись всех секций чанков), у каждой секции — mesh,
 * у геометрии меша — атрибут вершинных цветов attributes.color (Float32, RGB).
 *
 * Настройки читаются из глобального конфига клиента — того самого хранилища,
 * которое использует нативное API настроек модов mcraft-client-mods
 * (ключи mod-<имя-мода>-<ключ>, см. src/clientMods.ts getModSettingsProxy):
 *   window.options['mod-evsmc.biome-blend-enabled']        toggle, по умолчанию true
 *   window.options['mod-evsmc.biome-blend-blendRadius']    choice: '0' | '3x3' | '5x5' | '7x7', по умолчанию '5x5'
 */

'use strict'

const MOD_NAME = 'evs.biome-blend'
const MOD_PREFIX = 'mod-' + MOD_NAME + '-'
const KEY_ENABLED = MOD_PREFIX + 'enabled'
const KEY_BLEND_RADIUS = MOD_PREFIX + 'blendRadius'

const RADIUS_DEFAULT = '5x5'
const SECTION_SIZE = 16

// Таймер сканирования новых секций (не requestAnimationFrame — расчёт не ведётся каждый кадр)
let scanTimer = 0

// Смещения соседних секций для каждого радиуса: считаются один раз при загрузке мода
const buildNeighborOffsets = (radiusBlocks) => {
  const out = []
  const r = (radiusBlocks - 1) / 2
  for (let dz = -r; dz <= r; dz++) {
    for (let dx = -r; dx <= r; dx++) {
      // (0, 0) — сама секция, её смещать не нужно
      if (dx !== 0 || dz !== 0) {
        out.push(dx)
        out.push(dz)
      }
    }
  }
  return out
}

const NEIGHBOR_OFFSETS = {
  0: [],
  3: buildNeighborOffsets(3),
  5: buildNeighborOffsets(5),
  7: buildNeighborOffsets(7)
}

// --- настройки (глобальный конфиг клиента, нативное хранилище настроек модов) ---

const getGlobalOptions = () => {
  if (typeof globalThis.options !== 'undefined') return globalThis.options
  if (typeof globalThis.window !== 'undefined' && globalThis.window.options) return globalThis.window.options
  return null
}

const getEnabled = () => {
  const options = getGlobalOptions()
  if (!options) return true
  const value = options[KEY_ENABLED]
  return value === undefined ? true : !!value
}

const getBlendRadiusKey = () => {
  const options = getGlobalOptions()
  if (!options) return RADIUS_DEFAULT
  const value = options[KEY_BLEND_RADIUS]
  return value === undefined ? RADIUS_DEFAULT : String(value)
}

const parseBlendRadius = (key) => {
  if (key === '3x3') return 3
  if (key === '7x7') return 7
  if (key === '0') return 0
  return 5 // '5x5' и любое неизвестное значение — как в ваниле
}

// --- ядро блендинга ---

/**
 * Смешивает вершинные цвета одной секции с цветами соседних секций в радиусе.
 * Горячий цикл по вершинам не создаёт массивов и объектов — только скалярная арифметика.
 * Соседние меши и их цветовые атрибуты подготавливаются один раз перед циклом вершин.
 */
const processSection = (sectionObjects, sectionKey, radius, offsets) => {
  const sectionObject = sectionObjects[sectionKey]
  const mesh = sectionObject && sectionObject.mesh
  if (!mesh) return

  const geometry = mesh.geometry
  if (!geometry) return

  const colorAttribute = geometry.attributes.color
  if (!colorAttribute) return

  const count = colorAttribute.count
  if (count === 0) return

  // Кэширование: пропускать уже обработанные секции, если геометрия и радиус не менялись
  const geometryId = geometry.id
  const userData = mesh.userData
  if (userData.biomeBlendApplied === true &&
      userData.biomeBlendGeometryId === geometryId &&
      userData.biomeBlendRadius === radius) {
    return
  }

  const itemSize = colorAttribute.itemSize || 3
  const stride = itemSize
  const array = colorAttribute.array

  // Ключ секции — "x,y,z" (кратны 16), парсим без создания массивов
  const firstComma = sectionKey.indexOf(',')
  const secondComma = sectionKey.indexOf(',', firstComma + 1)
  const sx = Number(sectionKey.slice(0, firstComma))
  const sy = Number(sectionKey.slice(firstComma + 1, secondComma))
  const sz = Number(sectionKey.slice(secondComma + 1))

  // Соседние секции: подготовить вне цикла по вершинам
  const neighborArrays = []
  for (let oi = 0; oi < offsets.length; oi += 2) {
    const dx = offsets[oi]
    const dz = offsets[oi + 1]
    const neighborKey = (sx + dx * SECTION_SIZE) + ',' + sy + ',' + (sz + dz * SECTION_SIZE)
    const neighborSection = sectionObjects[neighborKey]
    const neighborMesh = neighborSection && neighborSection.mesh
    const neighborAttr = neighborMesh && neighborMesh.geometry && neighborMesh.geometry.attributes.color
    if (neighborAttr) neighborArrays.push(neighborAttr.array)
  }

  // Горячий цикл по вершинам: только Float32Array и скаляры
  for (let vi = 0, c = 0; vi < count; vi++, c += stride) {
    let sr = array[c]
    let sg = array[c + 1]
    let sb = array[c + 2]
    let n = 1

    for (let ni = 0; ni < neighborArrays.length; ni++) {
      const neighborArray = neighborArrays[ni]
      sr += neighborArray[c]
      sg += neighborArray[c + 1]
      sb += neighborArray[c + 2]
      n += 1
    }

    const inv = 1 / n
    array[c] = sr * inv
    array[c + 1] = sg * inv
    array[c + 2] = sb * inv
  }

  colorAttribute.needsUpdate = true
  userData.biomeBlendApplied = true
  userData.biomeBlendGeometryId = geometryId
  userData.biomeBlendRadius = radius
}

/**
 * Пройти по всем секциям мира и применить биом-блендинг к ещё не обработанным.
 */
const scanWorld = (worldRenderer) => {
  if (!worldRenderer) return

  const enabled = getEnabled()
  const radiusKey = getBlendRadiusKey()
  const radius = parseBlendRadius(radiusKey)
  const offsets = NEIGHBOR_OFFSETS[radius] !== undefined ? NEIGHBOR_OFFSETS[radius] : NEIGHBOR_OFFSETS[5]

  const sectionObjects = worldRenderer.sectionObjects
  if (!sectionObjects) return
  if (!enabled || radius === 0) return

  for (const sectionKey in sectionObjects) {
    try {
      processSection(sectionObjects, sectionKey, radius, offsets)
    } catch (err) {
      // одна секция не должна ломать остальные моды (callModsMethod пробрасывает ошибки дальше)
      console.warn(`[evs.biome-blend] error blending section ${sectionKey}:`, err)
    }
  }
}

/**
 * Хук загрузки мира threeJsBackend-מודов. Вызывается клиентом как worldReady(worldRenderer).
 */
export const worldReady = (world) => {
  const renderer = world || globalThis.world
  if (!renderer) return

  scanWorld(renderer)

  // Проверять новые секции по таймеру ('появление новых секций при перемещении игрока),
  // но не в цикле каждого кадра.
  if (scanTimer) clearInterval(scanTimer)
  scanTimer = setInterval(() => scanWorld(renderer), 400)
}

/**
 * Деактивация мода при отключении/удалении (клиент вызывает deactivate() на threeJsBackend-филь).
 */
export const deactivate = () => {
  if (scanTimer) {
    clearInterval(scanTimer)
    scanTimer = 0
  }
}

// 发布私有库存读取：定位某次发布的诊断地图，并区分「库存无登记」「文件缺失」
// 「摘要不符」三种缺图情形。所有路径都限定在 .release/<发布>/ 之内，绝不跨发布借用。
import { readFile, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

import { DiagnosticsError } from './errors.mjs'

export function releasesRoot(rootDir) {
  return join(rootDir, '.release')
}

export function releaseDir(rootDir, release) {
  return join(releasesRoot(rootDir), release)
}

export function diagnosticsDir(rootDir, release) {
  return join(releaseDir(rootDir, release), 'diagnostics')
}

export function publicDir(rootDir, release) {
  return join(releaseDir(rootDir, release), 'public')
}

export function mapNameForAsset(asset) {
  return `${asset}.map`
}

export function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function pathIsFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

export async function releaseExists(rootDir, release) {
  try {
    return (await stat(releaseDir(rootDir, release))).isDirectory()
  } catch {
    return false
  }
}

export function validAsset(asset) {
  return typeof asset === 'string' && /^assets\/[\w.-]+\.js$/.test(asset)
}

export async function readInventory(rootDir, release) {
  const path = join(diagnosticsDir(rootDir, release), 'inventory.json')
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new DiagnosticsError('RELEASE_INVENTORY_MISSING', `发布 ${release} 没有可用的诊断库存记录。`)
    }
    throw error
  }
  let inventory
  try {
    inventory = JSON.parse(raw)
  } catch {
    throw new DiagnosticsError('RELEASE_INVENTORY_INVALID', `发布 ${release} 的诊断库存记录无法解析。`)
  }
  if (!inventory || inventory.release !== release || !Array.isArray(inventory.files)) {
    throw new DiagnosticsError('RELEASE_INVENTORY_INVALID', `发布 ${release} 的诊断库存记录与发布编号不符。`)
  }
  return inventory
}

/** 在库存中查找该脚本的诊断地图条目；找不到返回 null。 */
export function locateMapEntry(inventory, asset) {
  const name = mapNameForAsset(asset)
  const item = inventory.files.find((file) => file.name === name && file.audience === 'diagnostics')
  return item ? { name, item } : null
}

/**
 * 读取某次发布、某个脚本的诊断地图。
 * 缺失时抛出带 code 的 DiagnosticsError，供补办流程识别「缺图」原因。
 */
export async function loadMap(rootDir, release, asset) {
  if (!validAsset(asset)) throw new DiagnosticsError('INVALID_ASSET', '脚本应为 assets 下的 .js 名称。')
  const inventory = await readInventory(rootDir, release)
  const located = locateMapEntry(inventory, asset)
  if (!located) {
    throw new DiagnosticsError('MAP_ENTRY_MISSING', '该发布编号没有对应的诊断映射。')
  }
  const directory = diagnosticsDir(rootDir, release)
  const path = join(directory, located.name)
  if (!path.startsWith(directory)) {
    throw new DiagnosticsError('RELEASE_INVENTORY_INVALID', '诊断映射路径越出私有库存。')
  }
  let bytes
  try {
    bytes = await readFile(path)
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new DiagnosticsError('MAP_FILE_MISSING', `私有库存登记了 ${asset} 的诊断地图，但地图文件缺失。`)
    }
    throw error
  }
  const sha256 = sha256Bytes(bytes)
  if (located.item.sha256 !== sha256) {
    throw new DiagnosticsError('MAP_HASH_MISMATCH', '诊断映射与本次发布记录不一致。')
  }
  return { inventory, item: located.item, name: located.name, path, bytes, sha256 }
}

/** 把地图写回私有库存并更新 inventory.json（补办恢复用）。 */
export async function installMap(rootDir, release, asset, bytes) {
  if (!validAsset(asset)) throw new DiagnosticsError('INVALID_ASSET', '脚本应为 assets 下的 .js 名称。')
  const inventory = await readInventory(rootDir, release)
  const directory = diagnosticsDir(rootDir, release)
  const name = mapNameForAsset(asset)
  const path = join(directory, name)
  const sha256 = sha256Bytes(bytes)
  const entry = { name, bytes: bytes.length, sha256, audience: 'diagnostics' }
  const files = inventory.files.filter((file) => file.name !== name)
  files.push(entry)
  await writeFileAtomic(path, bytes)
  // inventory.json 始终位于 diagnostics 根目录（地图名含 assets/ 子目录，不能用 dirname(path)）。
  await writeFileAtomic(join(directory, 'inventory.json'), `${JSON.stringify({ release, files }, null, 2)}\n`)
  return { name, path, sha256, entry }
}

export async function writeFileAtomic(path, data) {
  const { mkdir, rename, rm, writeFile } = await import('node:fs/promises')
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temp, data)
  try {
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

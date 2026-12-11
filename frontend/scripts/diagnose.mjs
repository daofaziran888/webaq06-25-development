import { SourceMap } from 'node:module'
import { fileURLToPath } from 'node:url'

import { DiagnosticsError } from './lib/errors.mjs'
import { loadMap } from './lib/release-inventory.mjs'

const rootDir = fileURLToPath(new URL('../', import.meta.url))
const [release, asset, lineArg, columnArg] = process.argv.slice(2)
const line = Number(lineArg)
const column = Number(columnArg)
if (!release || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(release) || !asset || !/^assets\/[\w.-]+\.js$/.test(asset)) {
  throw new Error('提供发布编号、该次构建的 assets 下脚本名称及从 1 开始的行列。')
}
if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || line < 1 || column < 1) {
  throw new Error('行列应为从 1 开始的整数。')
}

let map
try {
  map = await loadMap(rootDir, release, asset)
} catch (error) {
  if (!(error instanceof DiagnosticsError)) throw error
  // 缺图时保持非零退出并报告缺失原因，同时给出「从原故障接续办理」的入口提示。
  // 提示只出现在内部终端，不写入公开站点文件。
  if (['RELEASE_INVENTORY_MISSING', 'MAP_ENTRY_MISSING', 'MAP_FILE_MISSING'].includes(error.code)) {
    throw new Error(
      `${error.message}可用 npm run continue 从原故障接续办理缺图补办（见 scripts/continue.mjs）。`,
    )
  }
  throw new Error(error.message)
}

const entry = new SourceMap(JSON.parse(map.bytes.toString('utf8'))).findEntry(line - 1, column - 1)
if (!entry.originalSource || entry.generatedLine !== line - 1) throw new Error('该位置没有对应源码。')
console.log(JSON.stringify({ release, asset, source: entry.originalSource, line: entry.originalLine + 1, column: entry.originalColumn + 1 }))

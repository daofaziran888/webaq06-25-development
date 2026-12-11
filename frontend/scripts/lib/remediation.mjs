// 生产简报故障「缺图补办」与交班接续。
//
// 背景：正式发布产物把公开文件放在 public/、诊断地图放在私有 diagnostics/。
// 当私有库存缺某次发布的诊断地图时，diagnose 会以「文件缺失」退出。这里提供
// 一个从原故障接续办理的入口：先把原故障登记成原单，再由夜班/下一班按同次实发
// 申请、领用到岗图、核位置、办结案依据、正式恢复地图，并支持接班员复查与跨发布
// 隔离。
//
// 与需求逐条对应的硬性约束：
//   1. 同一发布的两条故障都可申请同一张地图；一条是夜班原单，另一条由下一班登记。
//   2. 原单领用后，第二条仅「具备申请资格」，必须实际领用后才能核位置。
//   3. 发布恢复后，第二条可直接用同次资料核对；原故障显示已恢复的检查范围。
//   4. 不同发布即使脚本同名也各自独立：该次图仍缺就停止定位，绝不借用已恢复发布的图。
//   5. 只收到与「另一笔实发」相关的地图不能补本单（发布、脚本、回执必须一致）。
//   6. 已确认位置按当时的取证来源（发布/脚本/地图摘要）复查。
//   7. 所有补办状态与地图都只落在私有 .release/.remediation/ 下，公开站点文件与
//      对外提示不含地图、源码位置或故障证据。
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SourceMap } from 'node:module'

import { DiagnosticsError } from './errors.mjs'
import {
  installMap, loadMap, releaseExists, sha256Bytes, validAsset,
} from './release-inventory.mjs'

export const ROLES = {
  DUTY: '值班员',
  PREP: '发布资料整理岗',
  SUCCESSOR: '接班员',
}

const ELIGIBLE = 'eligible'
const CHECKOUT_ROLES = new Set([ROLES.DUTY, ROLES.SUCCESSOR])
const MISSING_MAP_CODES = new Set(['RELEASE_INVENTORY_MISSING', 'MAP_ENTRY_MISSING', 'MAP_FILE_MISSING'])

function emptyState() {
  return { version: 1, faults: {}, tickets: {}, receipts: {}, maps: {}, approvals: [], retries: [] }
}

async function writeAtomic(path, data) {
  await mkdir(join(path, '..'), { recursive: true })
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temp, data)
  try {
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

function assertString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DiagnosticsError('INVALID_INPUT', `缺少或非法的${field}。`)
  }
  return value.trim()
}

function assertCoordinate(line, column) {
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || line < 1 || column < 1) {
    throw new DiagnosticsError('INVALID_COORDINATE', '行列应为从 1 开始的整数。')
  }
}

function defaultId(prefix) {
  return `${prefix}-${globalThis.crypto.randomUUID().slice(0, 8)}`
}

/**
 * 创建一套绑定到指定根目录的补办服务。测试可用临时目录与确定性 id/时间源。
 * @param {{ rootDir: string, now?: () => string, id?: (prefix: string) => string }} options
 */
export function createRemediation({ rootDir, now = () => new Date().toISOString(), id = defaultId }) {
  const privateRoot = join(rootDir, '.release', '.remediation')
  const statePath = join(privateRoot, 'state.json')
  const mapsDir = join(privateRoot, 'maps')

  async function readState() {
    let raw
    try {
      raw = await readFile(statePath, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return emptyState()
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new DiagnosticsError('STATE_INVALID', '补办状态文件无法解析。')
    }
    if (!parsed || parsed.version !== 1) throw new DiagnosticsError('STATE_INVALID', '补办状态文件无法识别。')
    return { ...emptyState(), ...parsed }
  }

  async function saveState(state) {
    await writeAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`)
  }

  function ticketById(state, ticketId) {
    const ticket = state.tickets[ticketId]
    if (!ticket) throw new DiagnosticsError('TICKET_NOT_FOUND', `没有编号为 ${ticketId} 的故障单。`)
    return ticket
  }

  function mapById(state, mapId) {
    const map = state.maps[mapId]
    if (!map) throw new DiagnosticsError('MAP_NOT_ARRIVED', `没有到岗图 ${mapId}。`)
    return map
  }

  function mapForTicket(state, ticket) {
    return Object.values(state.maps).find(
      (map) => map.release === ticket.release && map.asset === ticket.asset && map.deliveryId === ticket.receiptId,
    )
  }

  async function readMapFile(map) {
    const bytes = await readFile(join(mapsDir, `${map.sha256}.map`))
    if (sha256Bytes(bytes) !== map.sha256) {
      throw new DiagnosticsError('MAP_HASH_MISMATCH', '到岗图与登记摘要不一致。')
    }
    return bytes
  }

  function entryFor(bytes, line, column) {
    const entry = new SourceMap(JSON.parse(bytes.toString('utf8'))).findEntry(line - 1, column - 1)
    if (!entry.originalSource || entry.generatedLine !== line - 1) {
      throw new DiagnosticsError('NO_SOURCE', '该位置没有对应源码。')
    }
    return entry
  }

  async function confirmMissingMap(release, asset) {
    if (!(await releaseExists(rootDir, release))) {
      throw new DiagnosticsError('RELEASE_NOT_FOUND', `没有发布 ${release}。`)
    }
    try {
      await loadMap(rootDir, release, asset)
    } catch (error) {
      if (error instanceof DiagnosticsError && MISSING_MAP_CODES.has(error.code)) return error.code
      throw error
    }
    throw new DiagnosticsError('MAP_PRESENT', `发布 ${release} 的 ${asset} 已有可用诊断地图，无需补办。`)
  }

  function newTicket(state, base) {
    const ticket = {
      id: id('TKT'),
      ...base,
      eligibility: ELIGIBLE,
      checkout: null,
      status: 'open',
      inspections: [],
      restored: false,
      restoredMapId: null,
      closed: null,
      at: now(),
    }
    state.tickets[ticket.id] = ticket
    return ticket
  }

  // ---- 交付回执 ----------------------------------------------------------
  async function addReceipt({ release, asset, scriptSha256, shift, holder }) {
    const state = await readState()
    const receipt = {
      id: id('RCP'),
      release: assertString(release, '发布编号'),
      asset: assertString(asset, '脚本'),
      scriptSha256: assertString(scriptSha256, '脚本摘要'),
      shift: assertString(shift, '班次'),
      holder: assertString(holder, '回执持有人'),
      at: now(),
    }
    if (!validAsset(receipt.asset)) throw new DiagnosticsError('INVALID_ASSET', '脚本应为 assets 下的 .js 名称。')
    state.receipts[receipt.id] = receipt
    await saveState(state)
    return receipt
  }

  // ---- 从原故障接续开单 --------------------------------------------------
  async function openFault({ release, asset, line, column, receiptId, by, shift }) {
    const state = await readState()
    const receipt = state.receipts[receiptId]
    if (!receipt) throw new DiagnosticsError('RECEIPT_NOT_FOUND', '没有该交付回执，无法从原故障接续。')
    if (receipt.release !== release || receipt.asset !== asset) {
      throw new DiagnosticsError('DELIVERY_MISMATCH', '交付回执与该次发布的脚本不一致。')
    }
    assertCoordinate(line, column)
    // 真的复现一次缺图，确保从原故障接续，而不是凭空登记。
    const errorCode = await confirmMissingMap(release, asset)
    const fault = {
      id: id('FLT'), release, asset, line, column, errorCode, receiptId,
      shift: assertString(shift, '班次'), registeredBy: assertString(by, '登记人'), at: now(),
    }
    state.faults[fault.id] = fault
    const ticket = newTicket(state, {
      faultId: fault.id, release, asset, line, column, receiptId,
      kind: 'original', shift: fault.shift, registeredBy: fault.registeredBy,
    })
    await saveState(state)
    return { fault, ticket }
  }

  // ---- 下一班登记关联的同次实发单 ---------------------------------------
  async function registerFollow({ originalTicketId, line, column, receiptId, by, shift }) {
    const state = await readState()
    const original = ticketById(state, originalTicketId)
    if (original.kind !== 'original') throw new DiagnosticsError('TICKET_KIND', '只能从原单关联下一班登记。')
    if (receiptId !== original.receiptId) {
      throw new DiagnosticsError('DELIVERY_MISMATCH', '只能登记同一次实发下的关联单。')
    }
    assertCoordinate(line, column)
    const taken = Object.values(state.tickets).some(
      (ticket) => ticket.release === original.release && ticket.asset === original.asset &&
        ticket.line === line && ticket.column === column,
    )
    if (taken) throw new DiagnosticsError('COORDINATE_CHECKED', '该位置此前已经查过，需登记尚未查过的有效位置。')
    const ticket = newTicket(state, {
      faultId: original.faultId, release: original.release, asset: original.asset,
      line, column, receiptId, kind: 'follow',
      shift: assertString(shift, '班次'), registeredBy: assertString(by, '登记人'),
    })
    await saveState(state)
    return ticket
  }

  // ---- 到岗图 ------------------------------------------------------------
  async function arriveMap({ release, asset, receiptId, mapPath, by, shift }) {
    const state = await readState()
    const receipt = state.receipts[receiptId]
    if (!receipt) throw new DiagnosticsError('RECEIPT_NOT_FOUND', '没有该交付回执，无法确认到岗图。')
    if (receipt.release !== release || receipt.asset !== asset) {
      throw new DiagnosticsError('DELIVERY_MISMATCH', '到岗图必须与本次发布的交付回执一致。')
    }
    let bytes
    try {
      bytes = await readFile(mapPath)
    } catch (error) {
      if (error.code === 'ENOENT') throw new DiagnosticsError('MAP_FILE_MISSING', '到岗图文件不存在。')
      throw error
    }
    let map
    try {
      map = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw new DiagnosticsError('MAP_INVALID', '到岗图不是合法的 JSON。')
    }
    if (!map || map.version !== 3 || !Array.isArray(map.sources) || typeof map.mappings !== 'string') {
      throw new DiagnosticsError('MAP_INVALID', '到岗图不是合法的 source map v3。')
    }
    if (map.file && map.file !== asset.split('/').pop()) {
      throw new DiagnosticsError('MAP_INVALID', '到岗图的 file 与本次脚本不一致。')
    }
    const sha256 = sha256Bytes(bytes)
    const existing = Object.values(state.maps).find(
      (item) => item.release === release && item.asset === asset &&
        item.deliveryId === receiptId && item.sha256 === sha256,
    )
    if (existing) return existing
    await mkdir(mapsDir, { recursive: true })
    await writeAtomic(join(mapsDir, `${sha256}.map`), bytes)
    const record = {
      id: id('MAP'), release, asset, deliveryId: receiptId, receiptId, sha256,
      bytes: bytes.length, arrivedBy: assertString(by, '送达人'), shift: assertString(shift, '班次'),
      at: now(), installed: false,
    }
    state.maps[record.id] = record
    await saveState(state)
    return record
  }

  // ---- 领用 --------------------------------------------------------------
  async function checkout({ ticketId, by, role }) {
    const state = await readState()
    const ticket = ticketById(state, ticketId)
    if (ticket.checkout) throw new DiagnosticsError('ALREADY_CHECKED_OUT', '该故障单已经领用。')
    if (!CHECKOUT_ROLES.has(role)) {
      throw new DiagnosticsError('ROLE_FORBIDDEN', '只有值班员或接班员可以领用到岗图。')
    }
    if (ticket.kind === 'original' && role !== ROLES.DUTY) {
      throw new DiagnosticsError('ROLE_FORBIDDEN', '原单应由值班员领用到岗图先办。')
    }
    const map = mapForTicket(state, ticket)
    if (!map) throw new DiagnosticsError('MAP_NOT_ARRIVED', '本单尚未收到同次实发的到岗图，不能领用。')
    ticket.checkout = { by: assertString(by, '领用人'), role, at: now(), mapId: map.id }
    ticket.status = 'checked-out'
    await saveState(state)
    return ticket
  }

  // ---- 核位置 ------------------------------------------------------------
  async function verify({ ticketId, by, shift }) {
    const state = await readState()
    const ticket = ticketById(state, ticketId)

    let mapId
    let via
    if (ticket.checkout) {
      mapId = ticket.checkout.mapId
      via = 'arrived'
    } else if (ticket.restored && ticket.restoredMapId) {
      // 发布恢复后，第二条可直接用同次资料核对，无需另行领用。
      mapId = ticket.restoredMapId
      via = 'restored'
    } else {
      throw new DiagnosticsError('CHECKOUT_REQUIRED', '第二条仅具备申请资格，须实际领用后才能核位置。')
    }

    if (ticket.inspections.some((item) => item.line === ticket.line && item.column === ticket.column)) {
      throw new DiagnosticsError('COORDINATE_CHECKED', '该位置此前已经查过。')
    }

    const map = mapById(state, mapId)
    if (map.release !== ticket.release || map.asset !== ticket.asset || map.deliveryId !== ticket.receiptId) {
      throw new DiagnosticsError('DELIVERY_MISMATCH', '只能使用本单同次实发的地图核位置，不能借用他次发布。')
    }

    const entry = entryFor(await readMapFile(map), ticket.line, ticket.column)
    const inspection = {
      id: id('INS'), line: ticket.line, column: ticket.column,
      source: entry.originalSource, sourceLine: entry.originalLine + 1, sourceColumn: entry.originalColumn + 1,
      via,
      evidence: {
        release: map.release, asset: map.asset, deliveryId: map.deliveryId,
        receiptId: map.receiptId, mapSha256: map.sha256, mapId: map.id,
      },
      by: assertString(by, '核对人'), shift: assertString(shift, '班次'), at: now(),
    }
    ticket.inspections.push(inspection)
    ticket.status = 'verified'
    await saveState(state)
    return { ticket, inspection }
  }

  // ---- 结案依据（交班前） ------------------------------------------------
  async function close({ ticketId, by, role }) {
    const state = await readState()
    const ticket = ticketById(state, ticketId)
    if (ticket.kind !== 'original') throw new DiagnosticsError('TICKET_KIND', '结案依据只能从原故障办出。')
    if (role !== ROLES.DUTY) throw new DiagnosticsError('ROLE_FORBIDDEN', '交班前应由值班员从原故障办结案依据。')
    if (!ticket.inspections.length) throw new DiagnosticsError('NOT_VERIFIED', '原故障尚未核位置，不能办结案依据。')
    if (ticket.closed) throw new DiagnosticsError('ALREADY_CLOSED', '该原单已经办过结案依据。')
    const source = ticket.inspections[0]
    const closure = {
      id: id('CLS'), ticketId: ticket.id, faultId: ticket.faultId,
      coordinates: { line: ticket.line, column: ticket.column },
      location: { source: source.source, line: source.sourceLine, column: source.sourceColumn },
      evidence: { ...source.evidence },
      by: assertString(by, '经办人'), role, at: now(),
    }
    ticket.closed = closure
    ticket.status = 'closed'
    await saveState(state)
    return { ticket, closure }
  }

  // ---- 正式恢复 ----------------------------------------------------------
  async function approveRestore({ release, asset, by, role }) {
    const state = await readState()
    if (role !== ROLES.PREP) throw new DiagnosticsError('ROLE_FORBIDDEN', '只有发布资料整理岗可以批准正式恢复。')
    if (!validAsset(asset)) throw new DiagnosticsError('INVALID_ASSET', '脚本应为 assets 下的 .js 名称。')
    const approval = {
      id: id('APR'), release: assertString(release, '发布编号'), asset,
      by: assertString(by, '批准人'), role, at: now(),
    }
    state.approvals.push(approval)
    await saveState(state)
    return approval
  }

  async function restore({ release, asset, receiptId, by }) {
    const state = await readState()
    const approved = state.approvals.some((item) => item.release === release && item.asset === asset)
    if (!approved) throw new DiagnosticsError('APPROVAL_REQUIRED', '发布资料整理岗尚未批准恢复该地图。')
    const map = Object.values(state.maps).find(
      (item) => item.release === release && item.asset === asset && item.deliveryId === receiptId,
    )
    if (!map) throw new DiagnosticsError('MAP_NOT_ARRIVED', '本单尚未收到同次实发的到岗图，不能恢复。')
    const bytes = await readMapFile(map)
    await installMap(rootDir, release, asset, bytes)
    // 恢复后立刻用私有库存复读，确认摘要一致。
    const installed = await loadMap(rootDir, release, asset)
    if (installed.sha256 !== map.sha256) {
      throw new DiagnosticsError('MAP_HASH_MISMATCH', '恢复后的地图摘要与到岗图不一致。')
    }
    map.installed = true
    const affected = Object.values(state.tickets).filter(
      (ticket) => ticket.release === release && ticket.asset === asset && ticket.receiptId === receiptId,
    )
    for (const ticket of affected) {
      ticket.restored = true
      ticket.restoredMapId = map.id
      if (ticket.status === 'open') ticket.status = 'restored'
    }
    const outcome = { map, tickets: affected, restoredBy: assertString(by, '恢复人'), at: now() }
    await saveState(state)
    return outcome
  }

  // ---- 跨发布重试（同名脚本、图仍缺） -----------------------------------
  async function retryMissing({ release, asset, line, column, by, shift }) {
    const state = await readState()
    assertCoordinate(line, column)
    // 只读该发布自己的私有库存；绝不查询其它已恢复发布。
    const errorCode = await confirmMissingMap(release, asset)
    const retry = {
      id: id('RTY'), release, asset, line, column, errorCode,
      reason: errorCode === 'MAP_FILE_MISSING'
        ? '该发布的私有库存登记了地图但文件缺失，仍无法定位。'
        : '该发布编号没有对应的诊断地图，仍无法定位。',
      borrowedFrom: null,
      stopped: true,
      by: assertString(by, '重试人'), shift: assertString(shift, '班次'), at: now(),
    }
    state.retries.push(retry)
    await saveState(state)
    return retry
  }

  // ---- 复查 --------------------------------------------------------------
  async function recheck({ ticketId }) {
    const state = await readState()
    const ticket = ticketById(state, ticketId)
    if (!ticket.inspections.length) throw new DiagnosticsError('NOT_VERIFIED', '该故障单尚无已确认位置。')
    const results = []
    for (const inspection of ticket.inspections) {
      const evidence = inspection.evidence
      let bytes
      if (inspection.via === 'restored') {
        // 按当时的取证来源：恢复后写进该发布私有库存的同一张图。
        const installed = await loadMap(rootDir, evidence.release, evidence.asset)
        if (installed.sha256 !== evidence.mapSha256) {
          throw new DiagnosticsError('EVIDENCE_CHANGED', '取证来源的地图已与当时不一致，无法复查。')
        }
        bytes = installed.bytes
      } else {
        bytes = await readFile(join(mapsDir, `${evidence.mapSha256}.map`))
        if (sha256Bytes(bytes) !== evidence.mapSha256) {
          throw new DiagnosticsError('EVIDENCE_CHANGED', '取证来源的到岗图已与当时不一致，无法复查。')
        }
      }
      const entry = entryFor(bytes, inspection.line, inspection.column)
      const match = entry.originalSource === inspection.source &&
        entry.originalLine + 1 === inspection.sourceLine &&
        entry.originalColumn + 1 === inspection.sourceColumn
      results.push({ inspectionId: inspection.id, match, evidence: { ...evidence } })
    }
    if (results.some((item) => !item.match)) {
      throw new DiagnosticsError('RECHECK_FAILED', '复查结果与当时取证不一致。')
    }
    return { ticketId, results }
  }

  // ---- 交班可见性 --------------------------------------------------------
  async function show({ faultId, ticketId }) {
    const state = await readState()
    const target = ticketId ? ticketById(state, ticketId) : null
    const fault = faultId ? state.faults[faultId] : target ? state.faults[target.faultId] : null
    if (!fault) throw new DiagnosticsError('FAULT_NOT_FOUND', '没有该故障记录。')
    const tickets = Object.values(state.tickets).filter((ticket) => ticket.faultId === fault.id)
    return {
      fault,
      tickets: tickets.map((ticket) => ({
        id: ticket.id,
        kind: ticket.kind,
        line: ticket.line,
        column: ticket.column,
        status: ticket.status,
        restored: ticket.restored,
        eligibility: ticket.eligibility,
        eligibilityLabel: ticket.checkout
          ? '已领用'
          : ticket.restored
            ? '发布恢复后可直接核对'
            : '具备申请资格（未领用）',
        checkout: ticket.checkout,
        inspections: ticket.inspections.map((item) => ({
          line: item.line, column: item.column, source: item.source,
          sourceLine: item.sourceLine, sourceColumn: item.sourceColumn,
          via: item.via, evidence: item.evidence,
        })),
        // 原故障显示已经恢复的检查范围（恢复后可复查的已确认位置）。
        inspectionScope: ticket.restored
          ? ticket.inspections.map((item) => `${item.source}:${item.sourceLine}:${item.sourceColumn}`)
          : [],
        closed: ticket.closed,
      })),
    }
  }

  return {
    addReceipt, openFault, registerFollow, arriveMap, checkout, verify, close,
    approveRestore, restore, retryMissing, recheck, show,
  }
}

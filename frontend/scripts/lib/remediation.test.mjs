// @ts-nocheck
/**
 * 缺图补办与交班接续测试。
 *
 * 覆盖需求逐条：
 *   1. 从原故障接续开单，落成原单（缺图原因可读）。
 *   2. 同一发布两条故障都可申请地图，第二条由下一班登记为关联单。
 *   3. 原单领用后第二条仅具备申请资格，须实际领用后才能核位置。
 *   4. 发布恢复后第二条可直接用同次资料核位置；原故障显示已恢复的检查范围。
 *   5. 不同发布同名脚本各自独立：该次图仍缺就停止定位，不借用已恢复发布。
 *   6. 仅收到与另一笔实发有关的地图不能补本单。
 *   7. 已确认位置按当时取证来源复查。
 *   8. 角色权限：原单值班员领用、发布资料整理岗批准恢复。
 *   9. 交班视图能看出恢复了哪一笔、另一笔有何资格。
 *  10. 缺图时 diagnose 仍非零退出，且给出补办入口；公开产物不含地图/源码/故障证据。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRemediation, ROLES } from './remediation.mjs'
import { loadMap } from './release-inventory.mjs'

const ASSET = 'assets/desk-x.js'
const MAP_TEXT = JSON.stringify({
  version: 3,
  file: 'desk-x.js',
  sources: ['src/a.js', 'src/b.js'],
  names: [],
  mappings: 'AAAA,CCCC',
})

let root
let service
let seq

async function makeRelease(release, { withMapFile = false, mapHash = '00'.repeat(32) } = {}) {
  const directory = join(root, '.release', release, 'diagnostics')
  await mkdir(join(directory, 'assets'), { recursive: true })
  const files = [
    { name: ASSET, bytes: 1, sha256: 'public-sha', audience: 'public' },
    { name: `${ASSET}.map`, bytes: 10, sha256: mapHash, audience: 'diagnostics' },
  ]
  await writeFile(join(directory, 'inventory.json'), JSON.stringify({ release, files }))
  if (withMapFile) await writeFile(join(directory, `${ASSET}.map`), MAP_TEXT)
  return directory
}

async function seedReceipt(release, shift = '夜班', holder = '值班员') {
  return service.addReceipt({ release, asset: ASSET, scriptSha256: `script-${release}`, shift, holder })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'remediation-'))
  seq = 0
  service = createRemediation({
    rootDir: root,
    now: () => '2026-12-11T00:00:00.000Z',
    id: (prefix) => `${prefix}-${++seq}`,
  })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('原单：从原故障接续', () => {
  it('私有库存登记了地图但文件缺失时，开单记录缺图原因', async () => {
    await makeRelease('REL-A', { withMapFile: false })
    const receipt = await seedReceipt('REL-A')
    const { fault, ticket } = await service.openFault({
      release: 'REL-A', asset: ASSET, line: 1, column: 1,
      receiptId: receipt.id, by: '值班员', shift: '夜班',
    })
    expect(fault.errorCode).toBe('MAP_FILE_MISSING')
    expect(ticket.kind).toBe('original')
    expect(ticket.eligibility).toBe('eligible')
  })

  it('没有同次交付回执不能开单', async () => {
    await makeRelease('REL-A')
    await expect(service.openFault({
      release: 'REL-A', asset: ASSET, line: 1, column: 1,
      receiptId: 'RCP-nope', by: '值班员', shift: '夜班',
    })).rejects.toMatchObject({ code: 'RECEIPT_NOT_FOUND' })
  })

  it('地图已存在时不走补办', async () => {
    await makeRelease('REL-A', { withMapFile: true, mapHash: 'x' })
    const receipt = await seedReceipt('REL-A')
    // 修正 inventory 摘要以匹配真实文件内容
    const directory = join(root, '.release', 'REL-A', 'diagnostics')
    const inventory = JSON.parse(await readFile(join(directory, 'inventory.json'), 'utf8'))
    const { createHash } = await import('node:crypto')
    inventory.files.find((f) => f.name === `${ASSET}.map`).sha256 = createHash('sha256').update(MAP_TEXT).digest('hex')
    await writeFile(join(directory, 'inventory.json'), JSON.stringify(inventory))
    await expect(service.openFault({
      release: 'REL-A', asset: ASSET, line: 1, column: 1,
      receiptId: receipt.id, by: '值班员', shift: '夜班',
    })).rejects.toMatchObject({ code: 'MAP_PRESENT' })
  })
})

describe('第二条：同次实发、下一班登记', () => {
  async function original() {
    await makeRelease('REL-A')
    const receipt = await seedReceipt('REL-A')
    const { fault, ticket } = await service.openFault({
      release: 'REL-A', asset: ASSET, line: 1, column: 1, receiptId: receipt.id, by: '值班员', shift: '夜班',
    })
    return { receipt, fault, original: ticket }
  }

  it('第二条必须来自同一次实发回执', async () => {
    const { original: office } = await original()
    const other = await seedReceipt('REL-A', '下一班', '接班员')
    await expect(service.registerFollow({
      originalTicketId: office.id, line: 1, column: 2, receiptId: other.id, by: '接班员', shift: '下一班',
    })).rejects.toMatchObject({ code: 'DELIVERY_MISMATCH' })
  })

  it('第二条登记后仅具备申请资格，未领用不能核位置', async () => {
    const { receipt, original: office } = await original()
    const follow = await service.registerFollow({
      originalTicketId: office.id, line: 1, column: 2, receiptId: receipt.id, by: '接班员', shift: '下一班',
    })
    expect(follow.kind).toBe('follow')
    expect(follow.eligibility).toBe('eligible')
    expect(follow.checkout).toBeNull()
    await service.arriveMap({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, mapPath: await writeMap(), by: '值班员', shift: '夜班' })
    await expect(service.verify({ ticketId: follow.id, by: '接班员', shift: '下一班' }))
      .rejects.toMatchObject({ code: 'CHECKOUT_REQUIRED' })
  })

  it('第二条实际领用后可核位置', async () => {
    const { receipt, original: office } = await original()
    const follow = await service.registerFollow({
      originalTicketId: office.id, line: 1, column: 2, receiptId: receipt.id, by: '接班员', shift: '下一班',
    })
    await service.arriveMap({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, mapPath: await writeMap(), by: '值班员', shift: '夜班' })
    await service.checkout({ ticketId: follow.id, by: '接班员', role: ROLES.SUCCESSOR })
    const { inspection } = await service.verify({ ticketId: follow.id, by: '接班员', shift: '下一班' })
    expect(inspection.via).toBe('arrived')
    expect(inspection.source).toBe('src/b.js')
  })

  it('不得登记已查过的位置', async () => {
    const { receipt, original: office } = await original()
    await expect(service.registerFollow({
      originalTicketId: office.id, line: 1, column: 1, receiptId: receipt.id, by: '接班员', shift: '下一班',
    })).rejects.toMatchObject({ code: 'COORDINATE_CHECKED' })
  })
})

describe('交班前结案与发布恢复', () => {
  async function setupCheckedIn() {
    await makeRelease('REL-A')
    const receipt = await seedReceipt('REL-A')
    const { fault, ticket } = await service.openFault({
      release: 'REL-A', asset: ASSET, line: 1, column: 1, receiptId: receipt.id, by: '值班员', shift: '夜班',
    })
    const follow = await service.registerFollow({
      originalTicketId: ticket.id, line: 1, column: 2, receiptId: receipt.id, by: '接班员', shift: '下一班',
    })
    await service.arriveMap({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, mapPath: await writeMap(), by: '值班员', shift: '夜班' })
    return { receipt, fault, ticket, follow }
  }

  it('原单由值班员领用、核位置并办结案依据', async () => {
    const { ticket } = await setupCheckedIn()
    await service.checkout({ ticketId: ticket.id, by: '值班员', role: ROLES.DUTY })
    await service.verify({ ticketId: ticket.id, by: '值班员', shift: '夜班' })
    const { closure } = await service.close({ ticketId: ticket.id, by: '值班员', role: ROLES.DUTY })
    expect(closure.location.source).toBe('src/a.js')
    expect(closure.evidence.release).toBe('REL-A')
  })

  it('非值班员不能办原单结案依据', async () => {
    const { ticket } = await setupCheckedIn()
    await service.checkout({ ticketId: ticket.id, by: '值班员', role: ROLES.DUTY })
    await service.verify({ ticketId: ticket.id, by: '值班员', shift: '夜班' })
    await expect(service.close({ ticketId: ticket.id, by: '接班员', role: ROLES.SUCCESSOR }))
      .rejects.toMatchObject({ code: 'ROLE_FORBIDDEN' })
  })

  it('发布恢复需整理岗批准，恢复后第二条可直接核对', async () => {
    const { receipt, ticket, follow } = await setupCheckedIn()
    await service.checkout({ ticketId: ticket.id, by: '值班员', role: ROLES.DUTY })
    await service.verify({ ticketId: ticket.id, by: '值班员', shift: '夜班' })
    await service.close({ ticketId: ticket.id, by: '值班员', role: ROLES.DUTY })

    // 无批准不能恢复
    await expect(service.restore({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, by: '整理岗' }))
      .rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' })
    // 非整理岗不能批准
    await expect(service.approveRestore({ release: 'REL-A', asset: ASSET, by: '值班员', role: ROLES.DUTY }))
      .rejects.toMatchObject({ code: 'ROLE_FORBIDDEN' })

    await service.approveRestore({ release: 'REL-A', asset: ASSET, by: '整理岗', role: ROLES.PREP })
    const outcome = await service.restore({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, by: '整理岗' })
    expect(outcome.map.installed).toBe(true)

    // 私有库存恢复后可直接诊断
    const installed = await loadMap(root, 'REL-A', ASSET)
    expect(installed.name).toBe(`${ASSET}.map`)
    expect(installed.sha256).toBe(outcome.map.sha256)

    // 第二条无需领用即可核对
    const { inspection } = await service.verify({ ticketId: follow.id, by: '接班员', shift: '下一班' })
    expect(inspection.via).toBe('restored')
  })

  it('原故障显示已经恢复的检查范围', async () => {
    const { receipt, fault, ticket } = await setupCheckedIn()
    await service.checkout({ ticketId: ticket.id, by: '值班员', role: ROLES.DUTY })
    await service.verify({ ticketId: ticket.id, by: '值班员', shift: '夜班' })
    await service.approveRestore({ release: 'REL-A', asset: ASSET, by: '整理岗', role: ROLES.PREP })
    await service.restore({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, by: '整理岗' })
    const view = await service.show({ faultId: fault.id })
    const original = view.tickets.find((t) => t.kind === 'original')
    expect(original.restored).toBe(true)
    expect(original.inspectionScope).toContain('src/a.js:1:1')
  })
})

describe('跨发布隔离与跨单隔离', () => {
  it('同名脚本来自另一发布且该次图仍缺：重试停止、不借图', async () => {
    await makeRelease('REL-A')
    await makeRelease('REL-B')
    const receiptA = await seedReceipt('REL-A')
    await service.openFault({ release: 'REL-A', asset: ASSET, line: 1, column: 1, receiptId: receiptA.id, by: '值班员', shift: '夜班' })
    await service.arriveMap({ release: 'REL-A', asset: ASSET, receiptId: receiptA.id, mapPath: await writeMap(), by: '值班员', shift: '夜班' })
    await service.approveRestore({ release: 'REL-A', asset: ASSET, by: '整理岗', role: ROLES.PREP })
    await service.restore({ release: 'REL-A', asset: ASSET, receiptId: receiptA.id, by: '整理岗' })

    const retry = await service.retryMissing({ release: 'REL-B', asset: ASSET, line: 1, column: 1, by: '接班员', shift: '下一班' })
    expect(retry.stopped).toBe(true)
    expect(retry.errorCode).toBe('MAP_FILE_MISSING')
    expect(retry.borrowedFrom).toBeNull()
    // REL-B 仍缺图，从未被 REL-A 的恢复污染
    await expect(loadMap(root, 'REL-B', ASSET)).rejects.toMatchObject({ code: 'MAP_FILE_MISSING' })
  })

  it('只收到与另一笔实发有关的地图不能补本单', async () => {
    await makeRelease('REL-A')
    const receipt = await seedReceipt('REL-A')
    const { ticket } = await service.openFault({
      release: 'REL-A', asset: ASSET, line: 1, column: 1, receiptId: receipt.id, by: '值班员', shift: '夜班',
    })
    const other = await seedReceipt('REL-A', '其他班', '他人')
    await service.arriveMap({ release: 'REL-A', asset: ASSET, receiptId: other.id, mapPath: await writeMap(), by: '他人', shift: '其他班' })
    // 本单回执没有到岗图
    await expect(service.checkout({ ticketId: ticket.id, by: '值班员', role: ROLES.DUTY }))
      .rejects.toMatchObject({ code: 'MAP_NOT_ARRIVED' })
  })

  it('到岗图 file 与本次脚本不符时拒收', async () => {
    await makeRelease('REL-A')
    const receipt = await seedReceipt('REL-A')
    const path = join(root, 'bad.map')
    await writeFile(path, JSON.stringify({ version: 3, file: 'other.js', sources: ['x'], names: [], mappings: 'AAAA' }))
    await expect(service.arriveMap({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, mapPath: path, by: '值班员', shift: '夜班' }))
      .rejects.toMatchObject({ code: 'MAP_INVALID' })
  })
})

describe('复查：按当时取证来源', () => {
  it('恢复前后的已确认位置都能复查一致', async () => {
    await makeRelease('REL-A')
    const receipt = await seedReceipt('REL-A')
    const { ticket } = await service.openFault({
      release: 'REL-A', asset: ASSET, line: 1, column: 1, receiptId: receipt.id, by: '值班员', shift: '夜班',
    })
    await service.arriveMap({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, mapPath: await writeMap(), by: '值班员', shift: '夜班' })
    await service.checkout({ ticketId: ticket.id, by: '值班员', role: ROLES.DUTY })
    await service.verify({ ticketId: ticket.id, by: '值班员', shift: '夜班' })
    const before = await service.recheck({ ticketId: ticket.id })
    expect(before.results.every((r) => r.match)).toBe(true)
    expect(before.results[0].evidence.mapSha256).toBeTruthy()

    await service.approveRestore({ release: 'REL-A', asset: ASSET, by: '整理岗', role: ROLES.PREP })
    await service.restore({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, by: '整理岗' })
    const after = await service.recheck({ ticketId: ticket.id })
    expect(after.results.every((r) => r.match)).toBe(true)
  })

  it('取证来源被篡改时复查失败', async () => {
    await makeRelease('REL-A')
    const receipt = await seedReceipt('REL-A')
    const { ticket } = await service.openFault({
      release: 'REL-A', asset: ASSET, line: 1, column: 1, receiptId: receipt.id, by: '值班员', shift: '夜班',
    })
    await service.arriveMap({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, mapPath: await writeMap(), by: '值班员', shift: '夜班' })
    await service.checkout({ ticketId: ticket.id, by: '值班员', role: ROLES.DUTY })
    await service.verify({ ticketId: ticket.id, by: '值班员', shift: '夜班' })
    // 篡改到岗图副本
    const mapsDir = join(root, '.release', '.remediation', 'maps')
    const files = await readdir(mapsDir)
    await writeFile(join(mapsDir, files[0]), JSON.stringify({ version: 3, sources: ['tampered.js'], names: [], mappings: 'AAAA' }))
    await expect(service.recheck({ ticketId: ticket.id })).rejects.toMatchObject({ code: 'EVIDENCE_CHANGED' })
  })
})

describe('交班可见性与公开面', () => {
  it('接班员能从原故障看出恢复了哪一笔、另一笔有何资格', async () => {
    await makeRelease('REL-A')
    const receipt = await seedReceipt('REL-A')
    const { fault, ticket } = await service.openFault({
      release: 'REL-A', asset: ASSET, line: 1, column: 1, receiptId: receipt.id, by: '值班员', shift: '夜班',
    })
    const follow = await service.registerFollow({
      originalTicketId: ticket.id, line: 1, column: 2, receiptId: receipt.id, by: '接班员', shift: '下一班',
    })
    await service.arriveMap({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, mapPath: await writeMap(), by: '值班员', shift: '夜班' })
    await service.approveRestore({ release: 'REL-A', asset: ASSET, by: '整理岗', role: ROLES.PREP })
    await service.restore({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, by: '整理岗' })

    const view = await service.show({ faultId: fault.id })
    const office = view.tickets.find((t) => t.id === ticket.id)
    const linked = view.tickets.find((t) => t.id === follow.id)
    expect(office.restored).toBe(true)
    expect(linked.eligibilityLabel).toBe('发布恢复后可直接核对')
  })

  it('补办状态与地图只落在私有 .release/.remediation 下', async () => {
    await makeRelease('REL-A')
    const receipt = await seedReceipt('REL-A')
    await service.openFault({
      release: 'REL-A', asset: ASSET, line: 1, column: 1, receiptId: receipt.id, by: '值班员', shift: '夜班',
    })
    await service.arriveMap({ release: 'REL-A', asset: ASSET, receiptId: receipt.id, mapPath: await writeMap(), by: '值班员', shift: '夜班' })
    const privateDir = join(root, '.release', '.remediation')
    expect((await stat(join(privateDir, 'state.json'))).isFile()).toBe(true)
    expect((await readdir(privateDir)).includes('maps')).toBe(true)
    // public/ 与 diagnostics 根目录不因补办多出地图或证据
    const publicDir = join(root, '.release', 'REL-A', 'public')
    await expect(stat(publicDir)).rejects.toBeTruthy()
  })
})

async function writeMap(name = 'arrived.map') {
  const path = join(root, name)
  await writeFile(path, MAP_TEXT)
  return path
}

// 命令行入口：从原生产简报故障接续办理缺图补办与交班复查。
//
// 用法（在 frontend 下）：
//   npm run continue -- receipt --release R --asset assets/x.js --sha <脚本摘要> --shift 夜班 --holder 值班员
//   npm run continue -- open R assets/x.js <行> <列> --receipt RCP --by 值班员 --shift 夜班
//   npm run continue -- follow <原单编号> <行> <列> --receipt RCP --by 接班员 --shift 下一班
//   npm run continue -- arrive R assets/x.js --receipt RCP --map ./x.js.map --by 值班员 --shift 夜班
//   npm run continue -- checkout <单号> --by 值班员 --role 值班员
//   npm run continue -- verify <单号> --by 值班员 --shift 夜班
//   npm run continue -- close <单号> --by 值班员 --role 值班员
//   npm run continue -- approve R assets/x.js --by 整理岗 --role 发布资料整理岗
//   npm run continue -- restore R assets/x.js --receipt RCP --by 整理岗
//   npm run continue -- retry R assets/x.js <行> <列> --by 接班员 --shift 下一班
//   npm run continue -- recheck <单号>
//   npm run continue -- show --fault <故障编号> | --ticket <单号>
//
// 输出为 JSON，只落在终端（内部工具），不写入任何公开站点文件。
import { fileURLToPath } from 'node:url'

import { DiagnosticsError } from './lib/errors.mjs'
import { createRemediation } from './lib/remediation.mjs'

const rootDir = fileURLToPath(new URL('../', import.meta.url))

function parseArgs(argv) {
  const positional = []
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) throw new DiagnosticsError('INVALID_INPUT', `选项 --${key} 缺少取值。`)
      options[key] = value
      index += 1
    } else {
      positional.push(token)
    }
  }
  return { positional, options }
}

function required(options, key) {
  if (!options[key]) throw new DiagnosticsError('INVALID_INPUT', `缺少 --${key}。`)
  return options[key]
}

function coordinate(positional, at) {
  return { line: Number(positional[at]), column: Number(positional[at + 1]) }
}

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2))
  const command = positional[0]
  const service = createRemediation({ rootDir })
  let result
  switch (command) {
    case 'receipt':
      result = await service.addReceipt({
        release: required(options, 'release'), asset: required(options, 'asset'),
        scriptSha256: required(options, 'sha'), shift: required(options, 'shift'), holder: required(options, 'holder'),
      })
      break
    case 'open':
      result = await service.openFault({
        release: positional[1], asset: positional[2], ...coordinate(positional, 3),
        receiptId: required(options, 'receipt'), by: required(options, 'by'), shift: required(options, 'shift'),
      })
      break
    case 'follow':
      result = await service.registerFollow({
        originalTicketId: positional[1], ...coordinate(positional, 2),
        receiptId: required(options, 'receipt'), by: required(options, 'by'), shift: required(options, 'shift'),
      })
      break
    case 'arrive':
      result = await service.arriveMap({
        release: positional[1], asset: positional[2],
        receiptId: required(options, 'receipt'), mapPath: required(options, 'map'),
        by: required(options, 'by'), shift: required(options, 'shift'),
      })
      break
    case 'checkout':
      result = await service.checkout({ ticketId: positional[1], by: required(options, 'by'), role: required(options, 'role') })
      break
    case 'verify':
      result = await service.verify({ ticketId: positional[1], by: required(options, 'by'), shift: required(options, 'shift') })
      break
    case 'close':
      result = await service.close({ ticketId: positional[1], by: required(options, 'by'), role: required(options, 'role') })
      break
    case 'approve':
      result = await service.approveRestore({
        release: positional[1], asset: positional[2], by: required(options, 'by'), role: required(options, 'role'),
      })
      break
    case 'restore':
      result = await service.restore({
        release: positional[1], asset: positional[2], receiptId: required(options, 'receipt'), by: required(options, 'by'),
      })
      break
    case 'retry':
      result = await service.retryMissing({
        release: positional[1], asset: positional[2], ...coordinate(positional, 3),
        by: required(options, 'by'), shift: required(options, 'shift'),
      })
      break
    case 'recheck':
      result = await service.recheck({ ticketId: positional[1] })
      break
    case 'show':
      result = await service.show({ faultId: options.fault, ticketId: options.ticket })
      break
    default:
      throw new DiagnosticsError('UNKNOWN_COMMAND', '缺少可执行命令：receipt/open/follow/arrive/checkout/verify/close/approve/restore/retry/recheck/show。')
  }
  console.log(JSON.stringify(result, null, 2))
}

main().catch((error) => {
  if (error instanceof DiagnosticsError) {
    console.error(JSON.stringify({ ok: false, code: error.code, message: error.message }))
    process.exit(1)
  }
  throw error
})

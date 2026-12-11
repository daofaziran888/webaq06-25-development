// 诊断/补办流程使用的统一错误：带机器可读的 code，便于 CLI 输出与交接复核。
export class DiagnosticsError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DiagnosticsError'
    this.code = code
  }
}

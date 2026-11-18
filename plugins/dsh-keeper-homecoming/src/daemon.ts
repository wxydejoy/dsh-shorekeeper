/** 常驻读取进程的 Node 侧封装（协议见 scripts/reader.py）。
 *
 * 为什么值得为「读一个属性」维护一个长活子进程：
 * - 每轮起一次 `mijiaAPI get`：实测 ~2000ms（解释器启动 + 重建 api + 设备对象 + 0.5s 自带的 sleep_time）
 * - 常驻进程热读：实测 ~50ms
 * 回家问候的体感就卡在这里——轮询间隔要压到几秒，进程启动成本不能占主导。
 *
 * 失败一律回 null，**绝不回 false**：把「云抖了」当成「没人」，
 * 下一轮真有人就成了假的进屋事件，白白打一次招呼。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export interface DaemonLog {
  info(fmt: string, ...args: unknown[]): void
  warn(fmt: string, ...args: unknown[]): void
  debug(fmt: string, ...args: unknown[]): void
}

export interface DaemonReaderOptions {
  /** 装了 mijiaAPI 的 Python 解释器 */
  pythonPath: string
  /** 米家认证文件 */
  authPath: string
  /** reader.py 路径；默认取本包 scripts/reader.py */
  scriptPath?: string | undefined
  /** 单次读取超时（毫秒），超了就丢弃这次读并重建进程 */
  timeoutMs: number
  log?: DaemonLog | undefined
}

export interface DaemonReader {
  /** true=有人 false=无人 null=没读成 */
  read(did: string, prop: string): Promise<boolean | null>
  dispose(): void
}

interface Pending {
  resolve(value: boolean | null): void
  timer: NodeJS.Timeout
}

/** 米家属性值可能是 true/false、1/0、"1"/"0"；认不出的当没读到。 */
export function toOccupied(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value === 0 ? false : value === 1 ? true : null
  if (typeof value === 'string') {
    const token = value.trim().toLowerCase()
    if (token === '1' || token === 'true' || token === 'on') return true
    if (token === '0' || token === 'false' || token === 'off') return false
  }
  return null
}

export function defaultReaderScript(): string {
  return fileURLToPath(new URL('../scripts/reader.py', import.meta.url))
}

export function createDaemonReader(options: DaemonReaderOptions): DaemonReader {
  const scriptPath = options.scriptPath ?? defaultReaderScript()
  const timeoutMs = Math.max(500, options.timeoutMs)
  const log = options.log

  let child: ChildProcess | null = null
  let lines: Interface | null = null
  let pending: Pending[] = []
  /** 进程启动失败过：不再反复 spawn，交给调用方退回 CLI 读法 */
  let broken = false

  function settle(value: boolean | null): void {
    const next = pending.shift()
    if (!next) return
    clearTimeout(next.timer)
    next.resolve(value)
  }

  function drop(): void {
    const all = pending
    pending = []
    for (const item of all) {
      clearTimeout(item.timer)
      item.resolve(null)
    }
  }

  function start(): boolean {
    if (broken) return false
    try {
      child = spawn(options.pythonPath, [scriptPath, options.authPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      broken = true
      log?.warn(
        '读取进程启动失败，退回 CLI 读法：%s',
        error instanceof Error ? error.message : String(error),
      )
      return false
    }

    const proc = child
    proc.on('error', (error) => {
      broken = true
      log?.warn('读取进程出错：%s', error.message)
      drop()
    })
    proc.on('exit', (code) => {
      lines?.close()
      lines = null
      child = null
      if (code !== 0 && code !== null) log?.warn('读取进程退出（code=%d），下次读会重启', code)
      drop()
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim()
      if (text !== '') log?.debug('reader.py: %s', text.slice(0, 200))
    })
    if (proc.stdout) {
      lines = createInterface({ input: proc.stdout })
      lines.on('line', (line: string) => {
        const text = line.trim()
        if (text === '') return
        try {
          const msg = JSON.parse(text) as { ok?: boolean; value?: unknown; ready?: boolean }
          if (msg.ready === true) {
            log?.debug('读取进程就绪')
            return
          }
          settle(msg.ok === true ? toOccupied(msg.value) : null)
        } catch {
          settle(null)
        }
      })
    }
    proc.stdin?.on('error', () => {
      // 写入时对端已退：exit 回调会兜住，这里只吃掉 EPIPE 免得抛到顶层
    })
    return true
  }

  return {
    read(did: string, prop: string): Promise<boolean | null> {
      if (broken) return Promise.resolve(null)
      if (child === null && !start()) return Promise.resolve(null)
      const proc = child
      if (!proc || !proc.stdin?.writable) return Promise.resolve(null)
      const stdin = proc.stdin

      return new Promise<boolean | null>((resolve) => {
        const timer = setTimeout(() => {
          // 超时：这次算没读到，并把可能卡死的进程换掉
          const index = pending.findIndex((item) => item.timer === timer)
          if (index >= 0) pending.splice(index, 1)
          resolve(null)
          log?.warn('读设备超时（%dms），重建读取进程', timeoutMs)
          hardReset()
        }, timeoutMs)
        pending.push({ resolve, timer })
        try {
          stdin.write(JSON.stringify({ did, prop }) + '\n')
        } catch {
          settle(null)
        }
      })
    },

    dispose(): void {
      lines?.close()
      lines = null
      drop()
      child?.kill()
      child = null
    },
  }

  function hardReset(): void {
    const proc = child
    child = null
    lines?.close()
    lines = null
    drop()
    proc?.kill('SIGKILL')
  }
}

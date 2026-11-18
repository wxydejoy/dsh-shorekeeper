/** 读「家里有人吗」——起一个 mijiaAPI CLI 子进程问米家云。
 *
 * 为什么走 CLI 而不是在插件里直连小米云：CLI 已经处理好登录态刷新与属性名映射
 * （人在传感器有 occupancy-status / occupancy_status 两套写法），一次调用约 2 秒。
 * 每 60 秒一次的开销可以接受，而重新实现一遍签名/刷新逻辑不值得。
 *
 * 读失败一律回 null，**绝不回 false**：把「网络抖了」误判成「没人」，
 * 下一轮真有人时就会变成一次假的 0→1 转移，白白打一次招呼。
 */

import { execFile } from 'node:child_process'
import { createDaemonReader, type DaemonLog } from './daemon.ts'

export interface MijiaReaderOptions {
  cli: string
  authPath: string
  /** 表示有人的属性名，例如 occupancy-status */
  prop: string
  timeoutMs: number
}

export interface FastReaderOptions extends MijiaReaderOptions {
  /** 装了 mijiaAPI 的 Python 解释器（常驻读取进程用） */
  pythonPath: string
  /** reader.py 路径，留空取本包默认 */
  scriptPath?: string | undefined
  log?: DaemonLog | undefined
}

export interface OccupancyReader {
  /** true=有人 false=无人 null=没读成（调用方应当跳过本轮，不要更新状态机） */
  read(did: string): Promise<boolean | null>
  /** 释放常驻子进程（CLI 读法没有资源要放） */
  dispose?(): void
}

/** CLI 输出形如「小米人在传感器 (blt.3.1…) 的 occupancy-status 值为 1」。
 * 取最后一段数字/布尔；取不到返回 null。 */
export function parseCliValue(stdout: string): boolean | null {
  const text = stdout.trim()
  if (text === '') return null
  const tail = text.split(/值为\s*/u).pop() ?? ''
  const token = tail.trim().split(/\s+/u)[0] ?? ''
  if (/^(true|1|on)$/iu.test(token)) return true
  if (/^(false|0|off)$/iu.test(token)) return false
  return null
}

export function createOccupancyReader(options: MijiaReaderOptions): OccupancyReader {
  const args = (did: string): string[] => [
    '-p',
    options.authPath,
    'get',
    '--did',
    did,
    '--prop_name',
    options.prop,
  ]

  return {
    read(did: string): Promise<boolean | null> {
      return new Promise((resolve) => {
        execFile(
          options.cli,
          args(did),
          { timeout: options.timeoutMs, maxBuffer: 1 << 20 },
          (error, stdout) => {
            if (error) {
              resolve(null)
              return
            }
            resolve(parseCliValue(String(stdout)))
          },
        )
      })
    },
  }
}

/** 推荐路径：常驻进程热读（~50ms），出问题时退回 CLI（~2s，但绝不会没有读数）。
 *
 * 60 秒一轮的延迟压在「等你开口」这件事上最明显：人推门进来要等最多一分钟。
 * 把间隔压到几秒的前提是单次读足够便宜，所以默认走常驻进程。
 */
export function createFastReader(options: FastReaderOptions): OccupancyReader {
  const daemon = createDaemonReader({
    pythonPath: options.pythonPath,
    authPath: options.authPath,
    scriptPath: options.scriptPath,
    timeoutMs: options.timeoutMs,
    log: options.log,
  })
  const cli = createOccupancyReader(options)
  let daemonMisses = 0

  return {
    async read(did: string): Promise<boolean | null> {
      const fast = await daemon.read(did, options.prop)
      if (fast !== null) {
        daemonMisses = 0
        return fast
      }
      daemonMisses += 1
      // 单次没读到可能只是云抖；连续两次还不行，就用慢的那条路兜一次
      if (daemonMisses < 2) return null
      options.log?.debug('常驻读取连续失败，本次改走 CLI')
      const slow = await cli.read(did)
      if (slow !== null) daemonMisses = 0
      return slow
    },
    dispose(): void {
      daemon.dispose()
    },
  }
}

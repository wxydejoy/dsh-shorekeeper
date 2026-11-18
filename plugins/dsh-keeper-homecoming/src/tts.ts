/** 出声：把一句话送到 keeper-tts，`play:true` 让服务端在 Mac 喇叭上念。
 *
 * 不用 /v1/speak 的 play_only 异步接口，原因：问候只一句、20 来字，
 * /v1/audio/speech 同步返回时正好合成完毕（实测 0.4–1.2 秒），
 * 出错的 HTTP 状态也能当场看见。异步 202 会把失败吞掉。
 */

export interface GreeterOptions {
  baseUrl: string
  speed: number
  volume: number
  fetchImpl?: typeof fetch
  timeoutMs?: number
  log?: {
    info(fmt: string, ...args: unknown[]): void
    warn(fmt: string, ...args: unknown[]): void
  }
}

export interface SpeakResult {
  ok: boolean
  ms: number
  error: string | null
}

const SPEED_MIN = 0.7
const SPEED_MAX = 1.5

function clampSpeed(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, value))
}

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 45
  return Math.min(100, Math.max(0, Math.round(value)))
}

export class Greeter {
  private readonly baseUrl: string
  private readonly speed: number
  private readonly volume: number
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly log: GreeterOptions['log']

  constructor(options: GreeterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.speed = clampSpeed(options.speed)
    this.volume = clampVolume(options.volume)
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 60_000
    this.log = options.log
  }

  /** 说一句。返回 ok=false 时调用方不必重试——下一次回家是明天的事。 */
  async say(text: string): Promise<SpeakResult> {
    const started = Date.now()
    const spoken = text.trim()
    if (spoken === '') return { ok: false, ms: 0, error: '没有内容可说' }
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          input: spoken,
          response_format: 'wav',
          play: true,
          speed: this.speed,
          volume: this.volume,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      const ms = Date.now() - started
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        this.log?.warn('问候出声失败：HTTP %d %s', response.status, detail.slice(0, 200))
        return { ok: false, ms, error: `HTTP ${response.status}` }
      }
      // 不消费 body 会让连接挂在那儿，读掉丢掉
      await response.arrayBuffer().catch(() => undefined)
      this.log?.info('问候已出声：%s（%dms）', spoken, ms)
      return { ok: true, ms, error: null }
    } catch (error) {
      const ms = Date.now() - started
      const message = error instanceof Error ? error.message : String(error)
      this.log?.warn('问候出声失败：%s', message)
      return { ok: false, ms, error: message }
    }
  }

  /** 打断正在播的内容（面板「停一下」用）。 */
  async stop(): Promise<void> {
    try {
      await this.fetchImpl(`${this.baseUrl}/v1/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(2_000),
      })
    } catch {
      // 服务不在线时本地没有可停的东西，忽略
    }
  }
}

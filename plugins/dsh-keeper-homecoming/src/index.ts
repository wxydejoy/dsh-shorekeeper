/** dsh-keeper-homecoming —— 守岸人的回家问候。
 *
 * 背景（2026-11-18）：米家「工作日回家」自动化原来在做这件事，但它是固定文案
 * 「欢迎回家！今天过得开心吗？先好好休息一下吧」，而且触发源是**人在传感器的属性变化**
 * ——传感器在有人/无人之间抖一下就会重新触发，所以同一句话会反复念。
 *
 * 现在分工：
 * - 米家自动化只负责开电脑插座、开台灯（见 PATCHES 说明，使用者手动删掉里面的 TTS 动作）；
 * - 打招呼改由这里做：每 60 秒读一次人在传感器，只在「无人 → 有人」这个真转移上开口，
 *   限定时间窗（默认 18:00–24:00），当天最多一次，且话不重样。
 *
 * 出声走 keeper-tts 的 Mac 喇叭（她自己的克隆音色），不走小爱——小爱的嗓子是别人的。
 *
 * 状态必须落盘（~/.dsh/keeper-homecoming-state.json）：dsh 重启是日常动作，
 * 「今天打过招呼」和「上次读到有人」都只存内存的话，重启一次就会重打、或把一次进屋算成两次。
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Config, type HomecomingConfig } from './config.ts'
import { createFastReader, type OccupancyReader } from './mijia.ts'
import { pickGreeting, periodOf } from './lines.ts'
import { HomecomingState, defaultStatePath, inWindow, localDateKey } from './state.ts'
import { Greeter } from './tts.ts'

export const inject = ['tools']

export { Config }

const PERIOD_LABEL: Record<string, string> = {
  evening: '傍晚',
  night: '晚上',
  late: '深夜',
}

export interface HomecomingDeps {
  /** 读信号（测试可替换） */
  reader?: OccupancyReader
  /** 出声（测试可替换） */
  greeter?: Pick<Greeter, 'say' | 'stop'>
  /** 状态文件路径（测试用临时目录） */
  statePath?: string
  /** 时钟（测试注入） */
  clock?: () => Date
  /** 是否自动起定时器（测试传 false，只手动 tick） */
  autoStart?: boolean
}

export interface ApplyHandle {
  /** 手动跑一次轮询（测试与工具面用；正常由定时器驱动） */
  tick(now?: Date): Promise<{ greeted: boolean; line: string | null }>
}

/** 下一次轮询该等多久（秒）。
 *  只有「时间窗内 + 今天还没打过招呼」才值得快扫；其余时间慢扫，别整晚去问米家云端。 */
export function nextDelaySec(config: HomecomingConfig, now: Date, greetedToday: boolean): number {
  if (!config.enabled) return Math.max(1, config.idleTickSec)
  const waiting = inWindow(config.windowStart, config.windowEnd, now) && !greetedToday
  return Math.max(1, waiting ? config.tickSec : config.idleTickSec)
}

export function apply(
  ctx: Context,
  config: HomecomingConfig,
  deps: HomecomingDeps = {},
): ApplyHandle {
  const log = ctx.logger('keeper-homecoming')
  const clock = deps.clock ?? (() => new Date())
  const state = new HomecomingState(deps.statePath ?? defaultStatePath(), (message) => log.warn(message))
  const reader =
    deps.reader ??
    createFastReader({
      cli: config.mijiaCli,
      pythonPath: config.pythonPath,
      authPath: config.authPath,
      prop: config.occupancyProp,
      timeoutMs: config.readTimeoutMs,
      log,
    })
  const greeter =
    deps.greeter ??
    new Greeter({
      baseUrl: config.ttsBaseUrl,
      speed: config.speed,
      volume: config.volume,
      log,
    })

  /** 一次轮询。返回是否真的开口了（工具面/测试要看结果）。 */
  async function tickOnce(now: Date = clock()): Promise<{ greeted: boolean; line: string | null }> {
    if (!config.enabled) return { greeted: false, line: null }

    const occupied = await reader.read(config.occupancyDid)
    if (occupied === null) {
      // 读失败不动状态机：把网络抖动当成「没人」，下一轮就变成假的进屋
      log.debug('读人在传感器失败，本轮跳过')
      return { greeted: false, line: null }
    }

    const previous = state.lastOccupied
    state.setOccupied(occupied)

    if (!occupied) {
      // 记下「从什么时候开始没人」。人在传感器只盯局部区域，人在屋里走动也会短暂报无人，
      // 所以不能一读到无人就当出门了——要累计够 minAbsentMinutes 才算真的出去过。
      if (state.absentSince === null) state.setAbsentSince(now.getTime())
      return { greeted: false, line: null }
    }

    // 有人：取出无人起点并清掉（下一次离开重新计时）
    const absentSince = state.absentSince
    if (absentSince !== null) state.setAbsentSince(null)

    // 只有明确的「无人 → 有人」才算回家。
    // previous === null（进程刚起、还没读过）不触发：那时人已经在家了，不需要再招呼。
    if (previous !== false) return { greeted: false, line: null }

    // 离开不足 minAbsentMinutes：多半只是从书房走到厨房，不算回家
    if (absentSince === null) return { greeted: false, line: null }
    const absentMinutes = (now.getTime() - absentSince) / 60_000
    const required = Math.max(0, config.minAbsentMinutes)
    if (absentMinutes < required) {
      log.debug('离开只有 %.0f 分钟（< %d），不算回家', absentMinutes, required)
      return { greeted: false, line: null }
    }

    if (!inWindow(config.windowStart, config.windowEnd, now)) return { greeted: false, line: null }
    if (state.greetedToday(now)) return { greeted: false, line: null }
    if (state.inSilence(now, config.silenceMinutes)) return { greeted: false, line: null }

    const line = pickGreeting({ now, recent: state.recentLines })
    // 先落盘再出声：出声抛错也不能让下次重启重打一遍
    state.markGreeted(localDateKey(now), now.getTime(), line)
    log.info('检测到进屋（%s），招呼：%s', PERIOD_LABEL[periodOf(now)] ?? '晚上', line)
    const result = await greeter.say(line)
    if (!result.ok) log.warn('这句没说出去：%s', result.error ?? '未知错误')
    return { greeted: result.ok, line }
  }

  // ── 工具面 ──
  ctx.tools.register(
    defineTool({
      name: 'homecoming_status',
      description: '看回家问候的状态：时间窗、今天打过招呼没有、上次说了什么、当前读到的有人状态。',
      parameters: {},
      output: {
        schema: { type: 'json' },
        render: (_args, value) => {
          const v = (value ?? {}) as Record<string, unknown>
          const text = [
            `时间窗 ${v['windowStart']}–${v['windowEnd']}，开关 ${v['enabled'] ? '开' : '关'}`,
            `今天打过招呼：${v['greetedToday'] ? '是' : '不是'}`,
            `上次：${v['lastLine'] || '还没说过'}`,
            `最近读到：${v['lastOccupied'] === null ? '还没读过' : v['lastOccupied'] ? '有人' : '无人'}`,
          ]
          return [{ type: 'text', text: text.join('\n') }]
        },
      },
      async execute() {
        return {
          enabled: config.enabled,
          windowStart: config.windowStart,
          windowEnd: config.windowEnd,
          greetedToday: state.greetedToday(clock()),
          lastLine: state.lastLine,
          lastGreetAt: state.lastGreetAt,
          lastOccupied: state.lastOccupied,
          occurred: state.lastGreetDate,
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'homecoming_greet',
      description:
        '立刻让她说一句回家问候（试听/手动补一次）。不消耗「今天已打过招呼」的额度，也不会改信号状态机。',
      parameters: {
        // 可选参数就是省略 required（dsh-tools 只允许 required?: true）
        text: {
          type: 'string',
          description: '想让她说的原话；留空则按当前时间挑一句',
        },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => {
          const v = (value ?? {}) as { ok?: boolean; line?: string; ms?: number; error?: string | null }
          if (v.ok !== true) return [{ type: 'text', text: `没说出来：${v.error ?? '未知错误'}` }]
          return [{ type: 'text', text: `已出声（${v.ms ?? 0}ms）：${v.line ?? ''}` }]
        },
      },
      async execute(args: { text?: string }) {
        const now = clock()
        const line = (args.text ?? '').trim() || pickGreeting({ now, recent: state.recentLines })
        const result = await greeter.say(line)
        return { ok: result.ok, line, ms: result.ms, error: result.error }
      },
    }),
  )

  // 主循环：自己排下一次，而不是固定节拍。
  // 时间窗内几秒一扫（推门就开口），窗口外几十秒一扫（白天没必要耗米家云端）。
  let stopped = false
  let timer: NodeJS.Timeout | undefined

  function nextDelayMs(): number {
    const now = clock()
    return nextDelaySec(config, now, state.greetedToday(now)) * 1000
  }

  function schedule(): void {
    if (stopped) return
    timer = setTimeout(() => {
      tickOnce()
        .catch((error: unknown) => {
          log.warn('轮询出错：%s', error instanceof Error ? error.message : String(error))
        })
        .finally(() => {
          schedule()
        })
    }, nextDelayMs())
    timer.unref?.()
  }

  // 首次立刻读一次：dsh 常在晚上重启，重启后不能等满一分钟才知道人在不在家
  if (deps.autoStart !== false) {
    tickOnce().catch(() => {})
    schedule()
  }

  // dsh 重载/退出时把常驻读取进程收掉，别留孤儿进程
  ctx.effect(() => () => {
    stopped = true
    if (timer) clearTimeout(timer)
    reader.dispose?.()
  })

  log.info(
    'keeper-homecoming 就绪：窗口=%s–%s 信号=%s.%s 快扫=%ds 空闲=%ds 出声=Mac 喇叭(%s) 音量=%d 今天已打过=%s',
    config.windowStart,
    config.windowEnd,
    config.occupancyDid,
    config.occupancyProp,
    config.tickSec,
    config.idleTickSec,
    config.ttsBaseUrl,
    config.volume,
    String(state.greetedToday(clock())),
  )

  return { tick: tickOnce }
}

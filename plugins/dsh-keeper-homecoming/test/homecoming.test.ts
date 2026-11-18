/** 回家问候的判定逻辑测试。
 *
 * 重点盯住「不要重复」这一条——它是这个插件存在的理由：
 * 米家原来的自动化每次传感器抖动都念同一句，所以这里必须证明
 * ① 一次进屋只打一次 ② 一天只打一次 ③ 相邻两次的话不一样 ④ 读失败不能误判成进屋
 * ⑤ 在屋里走动不算进屋（人在传感器只盯局部区域）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, nextDelaySec, type ApplyHandle } from '../src/index.ts'
import type { HomecomingConfig } from '../src/config.ts'
import { inWindow, localDateKey } from '../src/state.ts'
import { pickGreeting } from '../src/lines.ts'
import { toOccupied } from '../src/daemon.ts'

function makeConfig(overrides: Partial<HomecomingConfig> = {}): HomecomingConfig {
  return {
    enabled: true,
    windowStart: '18:00',
    windowEnd: '24:00',
    occupancyDid: 'blt.3.1nukn6ag0c805',
    occupancyProp: 'occupancy-status',
    silenceMinutes: 360,
    minAbsentMinutes: 20,
    mijiaCli: '/nonexistent',
    pythonPath: '/nonexistent',
    authPath: '/nonexistent',
    readTimeoutMs: 1000,
    ttsBaseUrl: 'http://127.0.0.1:18100',
    speed: 0.95,
    volume: 45,
    tickSec: 5,
    idleTickSec: 60,
    ...overrides,
  }
}

/** 极简 ctx：只给插件用到的 logger、tools.register 与 effect。 */
function makeCtx() {
  const logs: string[] = []
  const disposers: (() => void)[] = []
  const record = (fmt: string, ...args: unknown[]): void => {
    logs.push([fmt, ...args].map((v) => String(v)).join(' '))
  }
  return {
    logs,
    disposers,
    logger: () => ({ info: record, warn: record, debug: record, error: record }),
    tools: { register: () => {} },
    effect: (fn: () => () => void) => {
      disposers.push(fn())
    },
  }
}

interface Harness {
  handle: ApplyHandle
  said: string[]
  /** 下一次读信号要返回什么 */
  next: (value: boolean | null) => void
  /** 时钟往前走若干分钟 */
  advance: (minutes: number) => void
  now: () => Date
}

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'homecoming-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function setup(options: { config?: Partial<HomecomingConfig>; start: Date }): Harness {
  const said: string[] = []
  let answer: boolean | null = null
  let now = new Date(options.start.getTime())
  const ctx = makeCtx()
  const handle = apply(ctx as never, makeConfig(options.config), {
    autoStart: false,
    clock: () => now,
    statePath: join(dir, 'state.json'),
    reader: { read: () => Promise.resolve(answer) },
    greeter: {
      say: (text: string) => {
        said.push(text)
        return Promise.resolve({ ok: true, ms: 10, error: null })
      },
      stop: () => Promise.resolve(),
    },
  })
  return {
    handle,
    said,
    next: (value) => {
      answer = value
    },
    advance: (minutes) => {
      now = new Date(now.getTime() + minutes * 60_000)
    },
    now: () => now,
  }
}

/** 固定时刻的时钟起点。 */
function atTime(hour: number, minute: number, day = 18): Date {
  return new Date(2026, 10, day, hour, minute, 0, 0)
}

/** 走完一次「出门又回来」：先无人，等够时长，再有人。 */
async function leaveAndReturn(h: Harness, absentMinutes = 40): Promise<{ greeted: boolean; line: string | null }> {
  h.next(false)
  await h.handle.tick()
  h.advance(absentMinutes)
  h.next(true)
  return h.handle.tick()
}

describe('inWindow', () => {
  it('18:00–24:00 内 17:59 之前不算', () => {
    expect(inWindow('18:00', '24:00', atTime(17, 59))).toBe(false)
    expect(inWindow('18:00', '24:00', atTime(18, 0))).toBe(true)
    expect(inWindow('18:00', '24:00', atTime(23, 59))).toBe(true)
    expect(inWindow('18:00', '24:00', atTime(0, 30))).toBe(false)
  })

  it('跨零点窗口（22:00–02:00）凌晨也算', () => {
    expect(inWindow('22:00', '02:00', atTime(23, 30))).toBe(true)
    expect(inWindow('22:00', '02:00', atTime(1, 30))).toBe(true)
    expect(inWindow('22:00', '02:00', atTime(12, 0))).toBe(false)
  })
})

describe('回家判定', () => {
  it('出门又回来（离开 40 分钟）：打一次招呼', async () => {
    const h = setup({ start: atTime(19, 10) })
    const result = await leaveAndReturn(h)
    expect(result.greeted).toBe(true)
    expect(h.said).toHaveLength(1)
    expect(result.line).toBe(h.said[0])
  })

  it('只离开 5 分钟（在屋里走动）：不算回家', async () => {
    const h = setup({ start: atTime(19, 10) })
    h.next(false)
    await h.handle.tick()
    h.advance(5)
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(false)
    expect(h.said).toHaveLength(0)
  })

  it('一直在家：只打一次，传感器抖动也不再打', async () => {
    const h = setup({ start: atTime(19, 10) })
    expect((await leaveAndReturn(h)).greeted).toBe(true)

    h.next(false)
    await h.handle.tick()
    h.advance(40)
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(false)
    expect(h.said).toHaveLength(1)
  })

  it('进程刚起就读到有人（没经历过无人）：不触发', async () => {
    const h = setup({ start: atTime(20, 0) })
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(false)
    expect(h.said).toHaveLength(0)
  })

  it('读失败（null）不能当成无人：之后有人也不触发假进屋', async () => {
    const h = setup({ start: atTime(19, 30) })
    h.next(true)
    await h.handle.tick() // 有人，记下
    h.next(null)
    await h.handle.tick() // 读失败，状态应保持「有人」
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(false)
    expect(h.said).toHaveLength(0)
  })

  it('白天回家（窗口外）：不打招呼，但状态照常更新', async () => {
    const h = setup({ start: atTime(15, 0) })
    expect((await leaveAndReturn(h)).greeted).toBe(false)

    // 傍晚再进屋时应该能打（白天的转移没占额度）
    const evening = setup({ start: atTime(19, 0) })
    expect((await leaveAndReturn(evening)).greeted).toBe(true)
  })

  it('开关关掉就完全不读、不说', async () => {
    const h = setup({ config: { enabled: false }, start: atTime(19, 0) })
    expect((await leaveAndReturn(h)).greeted).toBe(false)
    expect(h.said).toHaveLength(0)
  })

  it('23:50 打过，00:10 又进屋：静默期拦住（跨天不重复）', async () => {
    const h = setup({
      config: { windowStart: '22:00', windowEnd: '02:00' },
      start: atTime(23, 0, 18),
    })
    expect((await leaveAndReturn(h)).greeted).toBe(true)

    // 次日凌晨又出门又回来：日期变了，但静默期（6 小时）还没过
    h.advance(30) // 00:10 左右
    h.next(false)
    await h.handle.tick()
    h.advance(40)
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(false)
    expect(h.said).toHaveLength(1)
  })

  it('跨天：第二天晚上再进屋，可以再打一次，且话不一样', async () => {
    const first = setup({ start: atTime(19, 0, 18) })
    expect((await leaveAndReturn(first)).greeted).toBe(true)
    expect(first.said).toHaveLength(1)

    // 同一个状态目录、新的 apply 实例，模拟 dsh 第二天重启后继续跑
    const nextDay = setup({ start: atTime(19, 0, 19) })
    expect((await leaveAndReturn(nextDay)).greeted).toBe(true)
    expect(nextDay.said).toHaveLength(1)
    expect(nextDay.said[0]).not.toBe(first.said[0])
  })

  it('状态落盘：日期键写的是本地日期，不是 UTC', async () => {
    const h = setup({ start: atTime(23, 10, 18) })
    await leaveAndReturn(h)
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as {
      lastGreetDate: string
      lastLine: string
    }
    expect(saved.lastGreetDate).toBe(localDateKey(atTime(23, 10, 18)))
    expect(saved.lastLine).toBe(h.said[0])
  })

  it('dsh 重启后当天不再重打（状态从盘上读回来）', async () => {
    const first = setup({ start: atTime(19, 0, 18) })
    expect((await leaveAndReturn(first)).greeted).toBe(true)

    // 同一状态目录，模拟重启后再次出门回来
    const again = setup({ start: atTime(21, 0, 18) })
    again.next(true)
    await again.handle.tick() // 启动时人在家
    again.next(false)
    await again.handle.tick()
    again.advance(40)
    again.next(true)
    expect((await again.handle.tick()).greeted).toBe(false)
    expect(again.said).toHaveLength(0)
  })
})

describe('轮询节奏', () => {
  it('窗口内没打过招呼：快扫 5 秒', () => {
    expect(nextDelaySec(makeConfig(), atTime(19, 0), false)).toBe(5)
  })

  it('今天已经打过招呼：退回 60 秒，不再整晚高频问云端', () => {
    expect(nextDelaySec(makeConfig(), atTime(19, 30), true)).toBe(60)
  })

  it('窗口外（白天）：60 秒', () => {
    expect(nextDelaySec(makeConfig(), atTime(11, 0), false)).toBe(60)
  })

  it('关掉开关：60 秒，且不会因为窗口被拉快', () => {
    expect(nextDelaySec(makeConfig({ enabled: false }), atTime(19, 0), false)).toBe(60)
  })
})

describe('属性值归一', () => {
  it('米家的 1/0、true/false、"1"/"0" 都认得，怪值当没读到', () => {
    expect(toOccupied(1)).toBe(true)
    expect(toOccupied(0)).toBe(false)
    expect(toOccupied(true)).toBe(true)
    expect(toOccupied(false)).toBe(false)
    expect(toOccupied('1')).toBe(true)
    expect(toOccupied('off')).toBe(false)
    expect(toOccupied(null)).toBeNull()
    expect(toOccupied(2)).toBeNull()
    expect(toOccupied('unknown')).toBeNull()
  })
})

describe('话不重样', () => {
  it('连续 6 次都避开最近说过的句子', () => {
    const recent: string[] = []
    for (let i = 0; i < 6; i += 1) {
      const line = pickGreeting({ now: atTime(19, 0), recent })
      expect(recent).not.toContain(line)
      recent.push(line)
    }
  })

  it('池子耗尽后仍能给出句子（宁可重复也不哑火）', () => {
    const recent = Array.from({ length: 40 }, (_, i) => `炮制过的第${i}句`)
    expect(pickGreeting({ now: atTime(22, 30), recent }).length).toBeGreaterThan(0)
  })

  it('深夜和傍晚基本用不同池子', () => {
    const evening = new Set<string>()
    const late = new Set<string>()
    for (let i = 0; i < 40; i += 1) {
      evening.add(pickGreeting({ now: atTime(19, 0), recent: [] }))
      late.add(pickGreeting({ now: atTime(23, 30), recent: [] }))
    }
    const overlap = [...late].filter((line) => evening.has(line))
    // 只有那几句「任何时段都能说」的会重叠
    expect(overlap.length).toBeLessThanOrEqual(4)
  })
})

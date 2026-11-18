/** 回家问候的判定逻辑测试。
 *
 * 重点盯住「不要重复」这一条——它是这个插件存在的理由：
 * 米家原来的自动化每次传感器抖动都念同一句，所以这里必须证明
 * ① 一次进屋只打一次 ② 一天只打一次 ③ 相邻两次的话不一样 ④ 读失败不能误判成进屋。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, type ApplyHandle } from '../src/index.ts'
import type { HomecomingConfig } from '../src/config.ts'
import { inWindow, localDateKey } from '../src/state.ts'
import { pickGreeting } from '../src/lines.ts'

function makeConfig(overrides: Partial<HomecomingConfig> = {}): HomecomingConfig {
  return {
    enabled: true,
    windowStart: '18:00',
    windowEnd: '24:00',
    occupancyDid: 'blt.3.1nukn6ag0c805',
    occupancyProp: 'occupancy-status',
    silenceMinutes: 360,
    mijiaCli: '/nonexistent',
    authPath: '/nonexistent',
    readTimeoutMs: 1000,
    ttsBaseUrl: 'http://127.0.0.1:18100',
    speed: 0.95,
    volume: 45,
    tickSec: 60,
    ...overrides,
  }
}

/** 极简 ctx：只给插件用到的 logger 与 tools.register。 */
function makeCtx() {
  const logs: string[] = []
  const record = (fmt: string, ...args: unknown[]): void => {
    logs.push([fmt, ...args].map((v) => String(v)).join(' '))
  }
  return {
    logs,
    logger: () => ({ info: record, warn: record, debug: record, error: record }),
    tools: { register: () => {} },
  }
}

interface Harness {
  handle: ApplyHandle
  said: string[]
  /** 下一次读信号要返回什么；'flip' 表示按序列给 */
  next: (value: boolean | null) => void
}

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'homecoming-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function setup(options: {
  config?: Partial<HomecomingConfig>
  clock: () => Date
  /** 初始读到的值（第一次 tick 之前） */
}): Harness {
  const said: string[] = []
  let answer: boolean | null = null
  const ctx = makeCtx()
  const handle = apply(
    ctx as never,
    makeConfig(options.config),
    {
      autoStart: false,
      clock: options.clock,
      statePath: join(dir, 'state.json'),
      reader: {
        read: () => Promise.resolve(answer),
      },
      greeter: {
        say: (text: string) => {
          said.push(text)
          return Promise.resolve({ ok: true, ms: 10, error: null })
        },
        stop: () => Promise.resolve(),
      },
    },
  )
  return { handle, said, next: (value) => { answer = value } }
}

/** 固定时刻的时钟，可逐次推进。 */
function atTime(hour: number, minute: number, day = 18): Date {
  return new Date(2026, 10, day, hour, minute, 0, 0)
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
  it('无人 → 有人：打一次招呼', async () => {
    const h = setup({ clock: () => atTime(19, 10) })
    h.next(false)
    expect((await h.handle.tick()).greeted).toBe(false)
    h.next(true)
    const result = await h.handle.tick()
    expect(result.greeted).toBe(true)
    expect(h.said).toHaveLength(1)
    expect(result.line).toBe(h.said[0])
  })

  it('一直在家（连续几轮都有人）：只打一次', async () => {
    const h = setup({ clock: () => atTime(19, 10) })
    h.next(false)
    await h.handle.tick()
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(true)
    // 传感器抖动回无人再回有人：同一天也不再打
    h.next(false)
    await h.handle.tick()
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(false)
    expect(h.said).toHaveLength(1)
  })

  it('进程刚起就读到有人（没经历过无人）：不触发', async () => {
    const h = setup({ clock: () => atTime(20, 0) })
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(false)
    expect(h.said).toHaveLength(0)
  })

  it('读失败（null）不能被当成无人：之后有人也不触发假进屋', async () => {
    const h = setup({ clock: () => atTime(19, 30) })
    h.next(true)
    await h.handle.tick() // 有人，记下
    h.next(null)
    await h.handle.tick() // 读失败，状态应保持「有人」
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(false)
    expect(h.said).toHaveLength(0)
  })

  it('白天回家（窗口外）：不打招呼', async () => {
    const h = setup({ clock: () => atTime(15, 0) })
    h.next(false)
    await h.handle.tick()
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(false)
  })

  it('开关关掉就完全不读、不说', async () => {
    const h = setup({ config: { enabled: false }, clock: () => atTime(19, 0) })
    h.next(false)
    await h.handle.tick()
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(false)
    expect(h.said).toHaveLength(0)
  })

  it('23:50 打过，00:10 又进屋：静默期拦住（跨天不重复）', async () => {
    let now = atTime(23, 50, 18)
    const h = setup({
      config: { windowStart: '22:00', windowEnd: '02:00' },
      clock: () => now,
    })
    h.next(false)
    await h.handle.tick()
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(true)

    // 次日凌晨又进屋：日期已经变了，但静默期（6 小时）还没过
    now = atTime(0, 10, 19)
    h.next(false)
    await h.handle.tick()
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(false)
    expect(h.said).toHaveLength(1)
  })

  it('跨天：第二天晚上再进屋，可以再打一次', async () => {
    let now = atTime(19, 0, 18)
    const h = setup({ clock: () => now })
    h.next(false)
    await h.handle.tick()
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(true)

    now = atTime(19, 0, 19)
    h.next(false)
    await h.handle.tick()
    h.next(true)
    expect((await h.handle.tick()).greeted).toBe(true)
    expect(h.said).toHaveLength(2)
    expect(h.said[0]).not.toBe(h.said[1])
  })

  it('状态落盘：日期键写的是本地日期，不是 UTC', async () => {
    const h = setup({ clock: () => atTime(23, 30, 18) })
    h.next(false)
    await h.handle.tick()
    h.next(true)
    await h.handle.tick()
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as {
      lastGreetDate: string
      lastLine: string
    }
    expect(saved.lastGreetDate).toBe(localDateKey(atTime(23, 30, 18)))
    expect(saved.lastLine).toBe(h.said[0])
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

  it('深夜和傍晚用不同池子', () => {
    const evening = new Set<string>()
    const late = new Set<string>()
    for (let i = 0; i < 40; i += 1) {
      evening.add(pickGreeting({ now: atTime(19, 0), recent: [] }))
      late.add(pickGreeting({ now: atTime(23, 30), recent: [] }))
    }
    const overlap = [...late].filter((line) => evening.has(line))
    // 允许 ONLY 那几句任何时段都能说的（ANYTIME）
    expect(overlap.length).toBeLessThanOrEqual(4)
  })
})

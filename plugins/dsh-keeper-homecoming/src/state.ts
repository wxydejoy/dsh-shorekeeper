/** 回家问候的状态落盘（~/.dsh/keeper-homecoming-state.json）。
 *
 * 为什么必须落盘：dsh 重启是日常动作（改配置/装插件/kickstart 都算），而「今天已经
 * 打过招呼」和「上次读到的人在有无人」都不能只存内存——
 * 前者会让重启后再打一遍，后者会把一次正常的进屋误判成两次「无人→有人」。
 * keeper-watch 2026-11-16 已经在这上面吃过一次教训（同一条 PM2.5 一天发六遍）。
 */

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 本地时区的日期键 YYYY-MM-DD（不能用 toISOString：那是 UTC，晚八点后会串天）。 */
export function localDateKey(now: Date): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** HH:MM → 当日分钟数；'24:00' 视为 1440；格式不对回 null。 */
export function parseClock(value: string): number | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(value)
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (!Number.isFinite(h) || !Number.isFinite(min)) return null
  if (h === 24 && min === 0) return 24 * 60
  if (h > 23 || min > 59) return null
  return h * 60 + min
}

/** 当前时刻是否落在 [start, end) 窗口里。允许跨零点（22:00–02:00）。 */
export function inWindow(start: string, end: string, now: Date): boolean {
  const from = parseClock(start)
  const to = parseClock(end)
  if (from === null || to === null || from === to) return false
  const current = now.getHours() * 60 + now.getMinutes()
  if (from < to) return current >= from && current < to
  return current >= from || current < to
}

export interface HomecomingStateFile {
  version: 1
  /** 上一次读到「有人」还是「无人」；null = 还没读过 */
  lastOccupied: boolean | null
  /** 从什么时候开始读到的「无人」（ms）；有人时清空。用来算离开了多久 */
  absentSince: number | null
  /** 上次真的打过招呼的日期键 */
  lastGreetDate: string | null
  /** 上次真的打过招呼的时间戳（ms） */
  lastGreetAt: number | null
  /** 上次说的话（工具/面板查「刚说了什么」） */
  lastLine: string
  /** 最近说过的话，用来避免连续重复 */
  recentLines: string[]
}

export const DEFAULT_STATE: HomecomingStateFile = {
  version: 1,
  lastOccupied: null,
  absentSince: null,
  lastGreetDate: null,
  lastGreetAt: null,
  lastLine: '',
  recentLines: [],
}

export class HomecomingState {
  private readonly path: string
  private readonly warn: (message: string) => void
  private data: HomecomingStateFile

  constructor(path: string, warn?: (message: string) => void) {
    this.path = path
    this.warn = warn ?? (() => {})
    this.data = this.load()
  }

  private load(): HomecomingStateFile {
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<HomecomingStateFile>
      return {
        version: 1,
        lastOccupied: typeof raw.lastOccupied === 'boolean' ? raw.lastOccupied : null,
        absentSince: typeof raw.absentSince === 'number' ? raw.absentSince : null,
        lastGreetDate: typeof raw.lastGreetDate === 'string' ? raw.lastGreetDate : null,
        lastGreetAt: typeof raw.lastGreetAt === 'number' ? raw.lastGreetAt : null,
        lastLine: typeof raw.lastLine === 'string' ? raw.lastLine : '',
        recentLines: Array.isArray(raw.recentLines)
          ? raw.recentLines.filter((t): t is string => typeof t === 'string').slice(-8)
          : [],
      }
    } catch {
      return { ...DEFAULT_STATE, recentLines: [] }
    }
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const tmp = `${this.path}.tmp`
      writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', 'utf8')
      renameSync(tmp, this.path)
    } catch (error) {
      this.warn(`回家问候状态写盘失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  get lastOccupied(): boolean | null {
    return this.data.lastOccupied
  }

  /** 只更新「有人/无人」，不打日志不触发任何动作。 */
  setOccupied(value: boolean): void {
    if (this.data.lastOccupied === value) return
    this.data.lastOccupied = value
    this.persist()
  }

  /** 「无人」的起点：第一次读到无人时记下，期间不变；一旦有人就清空。 */
  get absentSince(): number | null {
    return this.data.absentSince
  }

  /** 记下/清空无人起点。返回是否落盘（值没变就不写）。 */
  setAbsentSince(at: number | null): void {
    if (this.data.absentSince === at) return
    this.data.absentSince = at
    this.persist()
  }

  get lastGreetDate(): string | null {
    return this.data.lastGreetDate
  }

  get lastGreetAt(): number | null {
    return this.data.lastGreetAt
  }

  get lastLine(): string {
    return this.data.lastLine
  }

  get recentLines(): readonly string[] {
    return this.data.recentLines
  }

  /** 今天是否已经打过招呼。 */
  greetedToday(now: Date): boolean {
    return this.data.lastGreetDate === localDateKey(now)
  }

  /** 距上次打招呼是否还没过静默期（兜住跨天边界：23:50 打过，00:10 不该再来一句）。 */
  inSilence(now: Date, silenceMinutes: number): boolean {
    if (this.data.lastGreetAt === null) return false
    const elapsedMin = (now.getTime() - this.data.lastGreetAt) / 60_000
    return elapsedMin < Math.max(0, silenceMinutes)
  }

  /** 记一次打招呼。先落盘再出声——出声抛错也不能让下次重启重打一遍。 */
  markGreeted(dateKey: string, at: number, line: string): void {
    this.data.lastGreetDate = dateKey
    this.data.lastGreetAt = at
    this.data.lastLine = line
    this.data.recentLines = [...this.data.recentLines.filter((t) => t !== line), line].slice(-8)
    this.persist()
  }
}

export function defaultStatePath(): string {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'keeper-homecoming-state.json')
}

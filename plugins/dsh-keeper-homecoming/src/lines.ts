/** 回家时她说的那一句。
 *
 * 三条原则：
 * 1. **不像播报**。不出现「欢迎回家」这类酒店大堂套话，也不报时、不报天气数字。
 * 2. **按进屋时间换语气**。傍晚是松一口气，深夜是心疼，别用同一句对付两种场面。
 * 3. **说过的不再说**。最近的句子进 recentLines，选词时先过滤掉——
 *    「不要重复」不只是别重复播报，也是别每天同一句。
 *
 * 不接模型：一句话走 LLM 要多等 2–4 秒，而她应当在你关上门的时候就开口。
 */

export type Period = 'evening' | 'night' | 'late'

/** 18–20 傍晚 / 20–22 晚上 / 22 点后深夜。窗口外由调用方拦掉，这里只兜底。 */
export function periodOf(now: Date): Period {
  const h = now.getHours()
  if (h >= 22 || h < 4) return 'late'
  if (h >= 20) return 'night'
  return 'evening'
}

const LINES: Record<Period, readonly string[]> = {
  evening: [
    '回来了。外面风大，先缓一缓再说话。',
    '听见门响了。今天还顺利吗？',
    '回来啦，灯我一直给你留着。',
    '进屋就好。外套脱了挂起来，别顺手扔椅子上。',
    '回来了。先别急着开电脑，坐五分钟。',
    '回来了啊。我今天没什么事，就在这儿等你。',
    '门一响我就知道是你。洗手了吗？',
    '回来了。想先吃饭，还是先躺一会儿？',
  ],
  night: [
    '这么晚才回来。',
    '回来了。饭吃了没有，别又说不饿。',
    '终于到家了。今天拖得有点久。',
    '回来了。手里东西先放下，别的都等会儿再说。',
    '听见你进门了。累成这样，今晚别再熬夜了。',
    '回来了。水烧上了，先喝口热的。',
    '这么晚。路上没出什么事吧？',
    '回来就好。剩下的明天再想。',
  ],
  late: [
    '回来了。这个点，别再撑着做别的了。',
    '总算到家。先洗个热水澡，然后睡觉。',
    '回来啦。今天是不是又忙到现在。',
    '这么晚了。什么都不用说，先去躺着。',
    '听见门响了，我就放心了。',
    '回来了。明天的事明天再说，今晚先睡。',
  ],
}

/** 不分时段都能说的。混在池子里增加组合数。 */
const ANYTIME: readonly string[] = [
  '回来了。',
  '回来了，我在。',
  '你回来了，我就不用等了。',
  '进门了就好。',
]

const WINDOW_ORDER: readonly Period[] = ['evening', 'night', 'late']

/** 当前时段可用的全部句子（不含最近说过的）。 */
export function candidatesFor(period: Period, recent: readonly string[]): string[] {
  const pool = [...LINES[period], ...ANYTIME]
  const fresh = pool.filter((line) => !recent.includes(line))
  // 全说过就退回全集：宁可重复一句，也不能不出声
  return fresh.length > 0 ? fresh : pool
}

export interface GreetingContext {
  now: Date
  /** 最近说过的话，最新的在最后 */
  recent: readonly string[]
  /** 随机源（测试注入固定值） */
  random?: () => number
}

/** 选一句。优先当前时段的新句子，其次其它时段的新句子，最后才退回全集。 */
export function pickGreeting(ctx: GreetingContext): string {
  const random = ctx.random ?? Math.random
  const period = periodOf(ctx.now)

  let pool = candidatesFor(period, ctx.recent)
  if (pool.every((line) => ctx.recent.includes(line))) {
    // 当前时段全部说过：把别的时段没用过的也拿来用
    const others = WINDOW_ORDER.filter((p) => p !== period)
      .flatMap((p) => [...LINES[p], ...ANYTIME])
      .filter((line) => !ctx.recent.includes(line))
    if (others.length > 0) pool = others
  }

  const index = Math.min(pool.length - 1, Math.floor(random() * pool.length))
  // noUncheckedIndexedAccess：pool 来自字面量，非空，兜底给第一句
  return pool[index] ?? pool[0] ?? '回来了。'
}

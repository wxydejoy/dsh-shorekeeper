/** dsh-keeper-homecoming Config（Schemastery）。
 *
 * 口径与 keeper-watch / keeper-news 对齐：主动开口要能一键关、要有时间窗。
 * 问候本身不过模型（模板 + 变量），所以没有 token 成本，响应也快。
 */

import Schema from '@deepseek-ai/schemastery'

export interface HomecomingConfig {
  /** 总开关 */
  enabled: boolean
  /** 时间窗起点 HH:MM，早于这个点进屋不算「晚上回来」 */
  windowStart: string
  /** 时间窗终点 HH:MM；'24:00' 表示到当天结束 */
  windowEnd: string
  /** 判定「有人」的信号设备 did（小米人在传感器） */
  occupancyDid: string
  /** 该设备表示「有人/无人」的属性名 */
  occupancyProp: string
  /** 同一天内两次问候的最小间隔（分钟）；24 小时制窗口内一天最多一次，这个值兜住跨天边界 */
  silenceMinutes: number
  /** 「无人→有人」要算作回家，之前必须无人满这么多分钟（分钟）。
   *  人在传感器只覆盖局部区域，人在屋里走动也会短暂报无人，这个门槛挡住那种假进屋。 */
  minAbsentMinutes: number
  /** mijiaAPI CLI 路径（常驻读取进程出错时的退路） */
  mijiaCli: string
  /** 装了 mijiaAPI 的 Python 解释器（常驻读取进程） */
  pythonPath: string
  /** 米家认证文件 */
  authPath: string
  /** 读设备超时（毫秒），米家云偶发慢，超了本轮跳过 */
  readTimeoutMs: number
  /** keeper-tts 地址（play:true 服务端在喇叭出声） */
  ttsBaseUrl: string
  /** 语速 0.5–2.0 */
  speed: number
  /** 采样增益 0–100（不动系统音量） */
  volume: number
  /** 快扫间隔（秒）：时间窗内、且当天还没打过招呼时用 */
  tickSec: number
  /** 其余时间的轮询间隔（秒）；白天和「今天已经打过招呼」之后都用它 */
  idleTickSec: number
}

export const Config = Schema.object({
  enabled: Schema.boolean().description('总开关').default(true),
  windowStart: Schema.string().description('时间窗起点 HH:MM').default('18:00'),
  windowEnd: Schema.string().description("时间窗终点 HH:MM；'24:00' = 到当天结束").default('24:00'),
  occupancyDid: Schema.string().description('人在传感器 did').default('blt.3.1nukn6ag0c805'),
  occupancyProp: Schema.string().description('表示有人的属性名').default('occupancy-status'),
  silenceMinutes: Schema.number().description('两次问候最小间隔（分钟）').default(360),
  minAbsentMinutes: Schema.number()
    .description('无人满多少分钟才算「出门回来」（挡人在屋里走动的假进屋）')
    .default(20),
  mijiaCli: Schema.string()
    .description('mijiaAPI CLI 路径（退路）')
    .default('/Users/weiekko/.local/share/mijia-api/venv/bin/mijiaAPI'),
  pythonPath: Schema.string()
    .description('装了 mijiaAPI 的 Python（常驻读取进程）')
    .default('/Users/weiekko/.local/share/mijia-api/venv/bin/python'),
  authPath: Schema.string()
    .description('米家认证文件')
    .default('/Users/weiekko/.config/mijia-api/auth.json'),
  readTimeoutMs: Schema.number().description('单次读设备超时（毫秒）').default(15_000),
  ttsBaseUrl: Schema.string().description('keeper-tts 地址').default('http://127.0.0.1:18100'),
  speed: Schema.number().description('语速 0.5–2.0').default(0.95),
  volume: Schema.number().description('音量 0–100（采样增益）').default(45),
  tickSec: Schema.number().description('快扫间隔秒（等到回家的这段时间）').default(5),
  idleTickSec: Schema.number().description('其余时间轮询间隔秒').default(60),
}) as Schema<HomecomingConfig>

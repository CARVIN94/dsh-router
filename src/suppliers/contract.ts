/**
 * 通用供应商契约 —— 供应商 js 只需 export 一个满足本契约的对象/类实例。
 *
 * 分工：
 *   - 通用能力（连接池排序/策略、模型启用/自定义、别名）由 dsh-router 核心
 *     SupplierConfigStore 统一管理，供应商 js 不需要实现。
 *   - 可插拔 js 模块只提供**差异化能力**：如何列模型/调上游/登录/签到等。
 *
 * 用户自定义供应商 js 放到 `~/.dsh/profiles/web/suppliers/*.js`，重启后自动加载。
 * 内置供应商与用户 js 同构（差异化能力驱动）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ChatRequest, ModelInfo, SupplierAccount } from '../router/types.ts'
import type { SupplierConfigStore } from '../supplier-config.ts'
import type { CredentialStore } from '../credential-store.ts'
import type { ProtocolId } from '../protocol/types.ts'

/** 供应商配置：loader 注入的运行时环境。 */
export interface SupplierEnv {
  /** 数据目录（state.json / keys.json 所在目录）。 */
  dataDir: string
  /** 日志。 */
  log: (msg: string) => void
  /** 通用配置存储（连接池/模型管理/别名/签到规则，核心统一管）。 */
  store: SupplierConfigStore
  /** 通用凭证存储（账号凭证，核心统一管）。 */
  credentials: CredentialStore
  /**
   * 迟到的失败上报（可选）——**只在响应已提交之后**才用。
   *
   * 流式请求一旦写出第一个字节就绑死（HTTP 语义），此时上游再报错已经换不了
   * 号、也改不了状态码。但「这个号坏了」这件事对**后续**请求仍然有价值：
   * 不报上来，它就会继续留在池里被轮转选中，每次都白撞一次同一个错误。
   *
   * 核心实现 = `pool.noteFailure(uid, model, state, message)`，按该状态的规则
   * 冷却。真实案例：TRAE 免费通道对某账号拒绝某模型时发 HTTP 200 +
   * 流内 `code=4008`，三个号里两个如此，选号一旦落到坏号就 2/3 请求直接失败
   * （2026-09-08 实测）——有了这条通道，坏号被冷一次就退出选号。
   *
   * 插件拿不到也不用兜底：不调用就退化成今天的行为，不影响正确性。
   */
  onLateFailure?: (uid: string, model: string, state: AccountState, message: string) => void
}

/**
 * 通用供应商工厂：一个 js 模块 export 它（或 default export 它），loader 调用得到实例。
 *
 * `source` 是**可选标签**，声明这个供应商是从哪儿来的。核心用它把 `/health` 的
 * `source` 报准（面板按它分「内置 / 插件」两组，面板和插件页都看这个值）。
 * 不声明 = `external`（独立安装的供应商插件的现状，一个字段都不用改）。
 *
 * `wire` 是**协议标签**（可选）：这个供应商的上游说哪种协议。缺省
 * `'chat'`（= OpenAI Chat Completions，今天所有供应商的现状，一个都不用改）。
 * 声明成别种时，核心在把 `req` 交给插件前把规范请求体翻成它的协议，
 * 并把它的响应流翻回规范形态 —— 插件看到的仍是「OpenAI SSE」，
 * 于是**契约不变、已有插件全都不动**。详见 `protocol/`。
 */
export type SupplierFactory = ((env: SupplierEnv) => SupplierModule) & {
  source?: 'builtin'
  wire?: ProtocolId
}

/**
 * 账户此刻的状态 —— 插件**解读**上游信号后的语义状态。
 *
 * 插件只报「现在怎么了」，不说「该怎么办」：冷却多久、要不要换号
 * 都是核心的策略，见 `AccountState` 各值的处置表（docs/suppliers.md）。
 *
 * 天花板：目前是固定枚举。若将来某供应商需要更细的语义，再加值而不是放宽成
 * 字符串——核心的策略表要能穷举。
 */
export type AccountState =
  | 'ok'            // 正常
  | 'rate_limit'    // 限流（429 类）
  | 'quota'         // 额度/权益不足
  | 'session_dead'  // 凭证彻底失效，必须重新登录才能恢复
  | 'unavailable'   // 上游不可用（404 / 服务下线）
  | 'transport'     // 网络/连接层失败（没拿到 HTTP 状态）
  | 'unknown'       // 说不清是什么错
  /**
   * 这个模型不属于本供应商（不是账号的失败，也不是上游故障）。
   * 核心据此**跳过整个供应商**换下一个，而不是记在账号头上——
   * 否则组合里每有一个别人家的模型，就会给无关账号攒一次错误，攒够阈值
   * 把它冷却掉（历史上正是这个坑）。
   */
  | 'no_such_model'
  /**
   * 请求本身不合法，被上游拒（参数错、图片格式不支持、tool_call 配对断裂…）。
   *
   * **不是账号的错**：冷号只会让好号白白失效，把一次「这条请求有问题」放大成
   * 「这个模型 30 秒内谁都别用」——组合里两条腿同时被冷就是这个机制
   * （2026-09-15 读图 11148 事故）。核心据此**不惩罚账号**。
   *
   * 但「不冷号」不等于「换号无益」：判定结果可以绑定在号上。2026-11-16 实测
   * （WorkBuddy 11128 渠道校验，horizon-one d5c3514）：同一份 body 在 k8661 上
   * 被拒，在 cb-7/cb-16/cb-11/cb-5/cb-14 上全部 200，被拒的号随后升级成 11140
   * 「账号被风控」。所以核心**继续走这条腿的下一个号**，只有整条腿的号都这样
   * 拒才放弃——一条腿判死等于把一个号的局部闸门放大成「这个模型谁都别用」。
   *
   * 与 `no_such_model` 的区别：那个是「模型不归我」，换号是同一个答案（核心
   * 直接判死整条腿）；这个是「请求我不认」，下一个号可能就认。
   */
  | 'bad_request'
  /** 上游按**账号**做了风控（WorkBuddy 的 11140），不是凭证失效。
   *
   *  与 `session_dead` 分开：同样是连接级冷却 + 换号，但时长更短（2 分钟）——
   *  风控多为误伤，短冷快速自愈。差别还在给用户看的那句话：凭证失效会让人去
   *  重新登录，而这里登录没用——同一 token 在别处还能用，被限制的是这个号的行为。 */
  | 'restricted'

/** 面板展示的账号此刻状态（插件只报它观察到的部分，冷却由核心叠加）。 */
export interface SupplierAccountNow {
  uid: string
  nickname?: string
  /**
   * 剩余额度。**拿不到就报 `-1`**，不是 0：
   * 插件刚重启（内存缓存空）、积分拉取失败、或压根不支持积分时都是 `-1`。
   * 核心据此保留上一次持久化下来的值 —— 报 0 会把缓存冲成 0（0 是真值
   * 「用完了」，核心分不清「拿到 0」和「没拿到」）。
   */
  credits: number
  /** 插件观察到的上游状态。 */
  state: AccountState
  /** 状态的人类可读补充（如上游错误串），可选。 */
  message?: string
}

/** 插件报的供应商状态（accounts 是「现在状态」，非核心加工后的面板态）。 */
export interface SupplierStatusNow {
  id: string
  name: string
  accounts: SupplierAccountNow[]
}

/** 一次上游调用的结果。 */
export type ChatOnceResult =
  /** 流式：插件已把上游协议转成 OpenAI SSE，核心只负责 pipe 到 res。 */
  | { ok: true; stream: ReadableStream<Uint8Array> }
  /** 非流式：核心写 JSON。 */
  | { ok: true; status: number; body: string }
  /**
   * 失败：核心据此做冷却/换号。
   * `resetAt` = 上游自己声明的重置时刻（epoch ms，可选）：限流类错误带它时
   * 核心冷却到该点，而不是指数退避——频率配额的重置是小时级的，5min 上限的
   * 退避只会到点回来再撞（2026-10-15 的 6004 事故：11 个号轮流被打冷）。
   */
  | { ok: false; state: AccountState; message: string; resetAt?: number }

/** 供应商模块 —— 契约（核心必须，差异化可选）。 */
export interface SupplierModule {
  /** 供应商唯一 id（小写字母数字 - _）。 */
  readonly id: string
  /** 显示名。 */
  readonly name: string
  /** 优先级：数字越小越优先（免费通道优先）。 */
  readonly priority?: number
  /** 图标（URL 或 SVG data URI），面板供应商卡片显示。可选。 */
  readonly icon?: string

  /**
   * 「添加 API key」弹窗的提示文案（HTML 未转义前是纯文本）。可选。
   * 缺省时前端用通用文案。供应商若走 `addApiKey` 且有自己的 key 获取方式，
   * 应提供它——否则所有供应商弹窗都显示同一句通用提示（如默认会写 OpenRouter）。
   */
  readonly apiKeyHint?: string

  // ---- 核心（必须） ----
  /** 报账号「现在状态」。冷却/错误累计由核心叠加，插件不算这些。 */
  status(): SupplierStatusNow
  /** 模型来源。`force=true` 时强制刷新来源（核心「获取模型」按钮调用）。 */
  listModels(force?: boolean): Promise<ModelInfo[]> | ModelInfo[]
  /**
   * 对**单个账号**调一次上游。插件不遍历账号、不管冷却、不写 res——
   * 选号/回退/健康判定全是核心的活。
   * 无账号供应商（如 opencode）传空 uid，忽略即可。
   *
   * `lv` 是推理等级（reasoning effort），`'auto'` 表示不显式下发；
   * 供应商各自决定怎么把 `lv` 映射到上游（OpenAI 兼容一般是
   * `reasoning_effort` 字段）。
   *
   * 失败原因通过返回值的 `message` 报（核心在测试模型时直接用它做诊断提示），
   * 插件不必自己存一份「上次失败」的状态。
   */
  chatOnce(uid: string, lv: string, req: ChatRequest): Promise<ChatOnceResult>
  dispose(): void

  // ---- 差异化能力（可选，按存在性暴露端点/UI） ----

  /** 生成登录链接（加账号）。有它才显示连接池（账号池）。 */
  generateLoginUrl?(): string | { ok: boolean; error?: string; loginUrl?: string } | Promise<string | { ok: boolean; error?: string; loginUrl?: string }>
  /** 回调完成登录。 */
  completeLogin?(callbackUrl: string): Promise<{ uid: string; nickname: string }>

  /** 添加 API key 账号（弹窗填名字+key，而非 URL 登录）。有它同样显示连接池。 */
  addApiKey?(input: { name: string; apiKey: string }): Promise<{ ok: boolean; error?: string; account?: { uid: string; nickname: string } }>
  /** 删除链接（清理凭证；内部能力）。 */
  removeLink?(uid: string): Promise<boolean>
  /** 轮询式登录标记：有它 → 面板隐藏「粘贴回调链接」步骤，登录后直接点完成（后台轮询）。 */
  pollLogin?(): boolean

  /** 单个链接签到。遍历所有链接 + 结果汇总是 dsh-router 核心的活,插件只管一个 uid。
   *  status: 'ok'(签到成功) / 'already'(今日已签到) / 'error'(失败)。 */
  checkinNow?(uid: string): Promise<{ ok: boolean; status: string; message?: string }>
}

/** 供应商账号（复用 router 类型，供 loader 包装）。 */
export type { SupplierAccount }

/**
 * `router.suppliers` 共享聚合表的取值：一个供应商工厂。
 *
 * 核心 provide 空表；**谁都可以往里 append** —— 内置供应商（core 自己的插件行）
 * 与独立安装的供应商插件走的是同一条通道、同一套契约，核心那边不区分内外，
 * 只看工厂上的 `source` 标签。
 */
export type SupplierRegistry = Record<string, SupplierFactory>

/**
 * 读当前 `router.suppliers` 表（同一 live 对象，可追加）——供应商行用它登记自己。
 *
 * 读法与 `ext/contract.ts` 的 `currentExts` 同一套（cordis 的 ctx 是 Proxy，
 * 未声明的服务直接 get 会抛，所以走 `get()` 兜底）。
 */
export function currentSuppliers(ctx: unknown): SupplierRegistry | undefined {
  const c = ctx as {
    get?: (key: string) => unknown
    router?: { suppliers?: SupplierRegistry }
  }
  return (c.get?.('router.suppliers') ?? c.router?.suppliers) as SupplierRegistry | undefined
}

/**
 * 把一个供应商工厂登记进 `router.suppliers`，并通知核心去装载它。
 *
 * 为什么自己 emit `internal/service`：核心靠这个事件发现「表里多了供应商」
 * （同 `router.ext` 的做法）。**幂等** —— 同一个 id 已经在表里就直接返回，
 * 不会把别人的登记顶掉（内置行与用户目录 js 同名时由核心按优先级裁决，
 * 这里不越权覆盖）。
 */
export function registerSupplierRow(ctx: Context, id: string, factory: SupplierFactory): void {
  ctx.inject(['router.suppliers'], (sctx) => {
    const table = currentSuppliers(sctx)
    if (table === undefined) return
    if (table[id] !== undefined) return
    table[id] = factory
    // 核心只 provide 空表、**不监听表的变更**（表里放的是工厂，实例化要它的
    // env），所以新增条目必须自己喊一声，否则核心只在启动时扫过一遍。
    ctx.emit('internal/service', 'router.suppliers', table)
  })
}

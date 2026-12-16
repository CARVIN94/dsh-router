/**
 * 供应商注册表 —— 持有加载的供应商 + 按能力暴露的通用端点。
 *
 * 通用能力（dsh-router 核心，所有供应商自动可用，js 无需实现）：
 *   GET    /suppliers/:id/models                  models + alias（listModels 合并启用状态）
 *   PATCH  /suppliers/:id/enabled                 {enabled} —— 供应商开关（关掉不参与路由）
 *   POST   /suppliers/:id/models/toggle           {id, enabled}
 *   POST   /suppliers/:id/models/add              {id}
 *   POST   /suppliers/:id/models/remove           {id}
 *   POST   /suppliers/:id/models/bulk             {enabled}
 *   POST   /suppliers/:id/alias                   {alias}
 *   GET    /suppliers/:id/pool/order              + POST {uids}
 *
 * 差异化能力（供应商 js 实现，按存在性注册；未实现返回 404）：
 *   POST   /suppliers/:id/models/fetch            拉取上游模型
 *   POST   /suppliers/:id/models/test             {id, uid?}（uid = 只测这个连接）
 *   POST   /suppliers/:id/login                   生成登录链接
 *   POST   /suppliers/:id/login/callback          {callbackUrl}
 *   POST   /suppliers/:id/links/remove            {uid}
 *   POST   /suppliers/:id/links/refresh           刷新链接池（积分，核心调 status() 等落地）
 *   POST   /suppliers/:id/checkin                 签到所有链接（核心遍历 + 汇总）
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readBodyLimited } from '../http-body.ts'
import type { Router } from '../router/index.ts'
import type { ModelWithEnabled, SupplierStatus } from '../router/types.ts'
import type { SupplierConfigStore } from '../supplier-config.ts'
import type { LoadedSupplier } from './loader.ts'

/** webServer 路由形状（与 index.ts 的 WebServerRoute 一致）。 */
export interface WebServerRoute {
  kind: 'prefix' | 'exact'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  /** 见核心 `WebServerRoute.auth`：供应商路由全是 `/router/api/*` 面板 API。 */
  auth?: 'anonymous' | 'required' | 'deny'
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/**
 * 包住会调插件的 handler：插件抛错时回 **JSON 500**，别让异常裸奔到 webServer。
 *
 * 为什么必须有这一层：webServer 的兜底是 `res.writeHead(400); res.end()`——**空
 * body**。面板拿到空 body，`response.json()` 抛 "Unexpected end of JSON input"，
 * 真实原因（上游 500 / token 失效…）全丢，用户只看到一句解析错误。
 *
 * 这条路径是插件契约「出错就抛」(docs/suppliers.md「模型统一策略」) 的下游：插件
 * 老实抛了，核心就得老实接住并说清楚。以前 `listModels` 静默吞错，所以从没暴露过
 * 这个缺口（traework 2026-10-10 「获取模型只有几个」修完才浮现）。
 */
function guard(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      await handler(req, res)
    } catch (err) {
      // headers 已发出就没法再改状态码了（writeJson 是原子的，这里基本不会发生）
      if (res.headersSent) {
        res.end()
        return
      }
      // body 不是合法 JSON 是客户端的事（400），不该报成核心 500。这些 handler 里
      // 唯一的 SyntaxError 来源就是 `JSON.parse(await readBody(req))`。
      // （改 guard 之前这种情况由 webServer 兜底成**空** 400，改后保住状态码又带上原因。）
      const status = err instanceof SyntaxError ? 400 : 500
      writeJson(res, status, { ok: false, error: (err as Error).message })
    }
  }
}

/**
 * 读请求体（带大小上限）。超限抛 `body_too_large`，由 `guard` 翻成 400。
 *
 * 实现在 {@link readBodyLimited}（全仓唯一一份）：**超限不掐连接** —— 掐了面板
 * 只能看到一次断连，而不是能读懂的响应。
 */
async function readBody(req: IncomingMessage, limit = 64 << 10): Promise<string> {
  const body = await readBodyLimited(req, limit)
  if (body === undefined) throw new Error('body_too_large')
  return body
}

function cap(set: Set<string>, key: string): boolean {
  return set.has(key)
}

/** 账号状态指纹（积分 + 健康），用于判断刷新是否落地。 */
function fingerprint(accounts: SupplierStatus['accounts']): string {
  return accounts.map((a) => `${a.uid}:${a.credits}:${a.cooling}`).join('|')
}

/**
 * 反复调插件已有的 status()，直到快照稳定再返回（是否有变化 = changed）。
 * 插件的积分刷新是 fire-and-forget（status() 内部异步拉），核心拿不到句柄，
 * 只能按指纹变化等它落地。天花板：缓存未过期时插件不会真拉上游，此时按钮
 * 退化为「重读一次状态」（冷却/禁用这类健康状态仍是 status() 实时算的）。
 * 升级路径：插件暴露可 await 的刷新能力，这里就不用轮询了。
 */
async function settleStatus(s: LoadedSupplier['supplier'], timeoutMs = 3000): Promise<boolean> {
  const first = fingerprint(s.status().accounts)
  const deadline = Date.now() + timeoutMs
  let last = first
  let stable = 0
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200))
    const now = fingerprint(s.status().accounts)
    stable = now === last ? stable + 1 : 0
    last = now
    if (stable >= 2) break // 连续两次没变 → 认为刷新已落地
  }
  return last !== first
}

function mod(s: LoadedSupplier): Record<string, unknown> {
  return (s.supplier as unknown as { __module?: Record<string, unknown> }).__module ?? {}
}

/** 为一个供应商生成端点（通用 + 差异化，返回 route 列表）。 */
export function supplierRoutes(base: string, loaded: LoadedSupplier, store: SupplierConfigStore, router: Router): WebServerRoute[] {
  const s = loaded.supplier
  const m = mod(loaded)
  const c = loaded.capabilities
  const p = `${base}/suppliers/${s.id}`
  const routes: WebServerRoute[] = []

  // ---- 通用: models（listModels 差异化 + 启用状态通用；核心统一缓存） ----
  routes.push({
    kind: 'exact',
    path: `${p}/models`,
    handler: guard(async (_req, res) => {
      const models = await router.modelsOf(s.id)
      writeJson(res, 200, { ok: true, alias: s.getAlias(), models })
    }),
  })

  // ---- 通用: 供应商开关 ----
  // 与扩展开关同构（用户对核心面板的操作，归核心持久化）。关掉 = 核心不把它接进
  // 路由：`Router` 的活跃集合里没有它，请求/模型列表/组合都看不到，而它自己仍留在
  // `/health` 与面板里 —— 否则关掉之后就找不回来，开关也失去了对象。
  routes.push({
    kind: 'exact',
    path: `${p}/enabled`,
    handler: async (req, res) => {
      let body: { enabled?: unknown }
      try {
        body = JSON.parse(await readBody(req)) as { enabled?: unknown }
      } catch {
        writeJson(res, 400, { ok: false, error: 'invalid JSON body' })
        return
      }
      if (typeof body.enabled !== 'boolean') {
        writeJson(res, 400, { ok: false, error: 'enabled must be a boolean' })
        return
      }
      store.setEnabled(s.id, body.enabled)
      router.invalidateModels(s.id)
      writeJson(res, 200, { ok: true, id: s.id, enabled: router.isEnabled(s.id) })
    },
  })

  // ---- 通用: alias ----
  routes.push({
    kind: 'exact',
    path: `${p}/alias`,
    handler: async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { alias?: string }
      const alias = body.alias ?? ''
      const clean = alias.trim()
      // 空 = 用供应商 id（默认值），合法；非空则校验字符集
      if (clean !== '' && !/^[A-Za-z0-9_-]+$/.test(clean)) {
        writeJson(res, 400, { ok: false, error: '前缀只能包含字母、数字、- 和 _' })
        return
      }
      const r = store.setAlias(s.id, clean)
      if (!r.ok) {
        writeJson(res, 400, { ok: false, error: `前缀已被供应商 ${JSON.stringify(r.conflictWith ?? '?')} 占用` })
        return
      }
      writeJson(res, 200, { ok: true })
    },
  })

  // ---- 通用: models/toggle ----
  routes.push({
    kind: 'exact',
    path: `${p}/models/toggle`,
    handler: guard(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { id?: string; enabled?: boolean }
      const cfg = store.get(s.id)
      const models = await router.modelsOf(s.id)
      if (!body.id || !models.some((mm) => mm.id === body.id)) {
        writeJson(res, 400, { ok: false, error: '模型不存在' })
        return
      }
      store.setModelEnabled(s.id, body.id, !!body.enabled)
      router.invalidateModels(s.id)
      writeJson(res, 200, { ok: true })
    }),
  })

  // ---- 通用: models/add（自定义模型） ----
  routes.push({
    kind: 'exact',
    path: `${p}/models/add`,
    handler: guard(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { id?: string }
      const id = (body.id ?? '').trim()
      if (id === '') {
        writeJson(res, 400, { ok: false, error: '模型 id 不能为空' })
        return
      }
      const models = await router.modelsOf(s.id)
      if (models.some((mm) => mm.id === id)) {
        writeJson(res, 400, { ok: false, error: `模型 ${id} 已存在` })
        return
      }
      store.addCustomModel(s.id, id)
      router.invalidateModels(s.id)
      writeJson(res, 200, { ok: true })
    }),
  })

  // ---- 通用: models/remove（自定义模型） ----
  routes.push({
    kind: 'exact',
    path: `${p}/models/remove`,
    handler: async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { id?: string }
      const cfg = store.get(s.id)
      if (!body.id || !cfg.custom.includes(body.id)) {
        writeJson(res, 400, { ok: false, error: `模型 ${body.id} 不是自定义模型` })
        return
      }
      store.removeCustomModel(s.id, body.id)
      router.invalidateModels(s.id)
      writeJson(res, 200, { ok: true })
    },
  })

  // ---- 通用: models/bulk ----
  routes.push({
    kind: 'exact',
    path: `${p}/models/bulk`,
    handler: guard(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { enabled?: boolean }
      const models = await router.modelsOf(s.id)
      store.setAllModelsEnabled(s.id, !!body.enabled, models.map((mm) => mm.id))
      router.invalidateModels(s.id)
      writeJson(res, 200, { ok: true })
    }),
  })

  // ---- 通用: pool/order ----
  routes.push({
    kind: 'exact',
    path: `${p}/pool/order`,
    handler: async (req, res) => {
      if (req.method === 'GET') {
        writeJson(res, 200, { ok: true, order: store.get(s.id).poolOrder })
        return
      }
      const body = JSON.parse(await readBody(req)) as { uids?: string[] }
      if (!Array.isArray(body.uids) || body.uids.some((u) => typeof u !== 'string')) {
        writeJson(res, 400, { ok: false, error: '顺序必须是 uid 数组' })
        return
      }
      store.setPoolOrder(s.id, body.uids)
      writeJson(res, 200, { ok: true })
    },
  })

  // ---- 通用 UI: 获取模型（= 强制刷新 + 核心缓存更新） ----
  routes.push({
    kind: 'exact',
    path: `${p}/models/fetch`,
    handler: guard(async (_req, res) => {
      const models = await router.modelsOf(s.id, true)
      writeJson(res, 200, { ok: true, models })
    }),
  })

  // ---- 通用: 测试模型（核心统一走 chatOnce 路径，账号池回退/冷却自动生效） ----
  routes.push({
    kind: 'exact',
    path: `${p}/models/test`,
    handler: async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { id?: string; uid?: string }
      // uid 缺省/空串 = 走账号池（与面板「测试」按钮同一条路径）；给了就只测它。
      const onlyUid = typeof body.uid === 'string' && body.uid !== '' ? body.uid : undefined
      const result = await router.testModel(s.id, body.id ?? '', onlyUid)
      writeJson(res, result.ok ? 200 : 400, result)
    },
  })

  // ---- 通用 UI: 添加链接（差异化实现 generateLoginUrl/completeLogin） ----
  routes.push({
    kind: 'exact',
    path: `${p}/login`,
    handler: async (_req, res) => {
      if (!cap(c, 'generateLoginUrl')) {
        writeJson(res, 400, { ok: false, error: '该供应商不支持添加链接' })
        return
      }
      const r = await (m.generateLoginUrl as () => string | { ok: boolean; error?: string; loginUrl?: string } | Promise<string | { ok: boolean; error?: string; loginUrl?: string }>).call(loaded.supplier)
      if (typeof r === 'string') writeJson(res, 200, { ok: true, loginUrl: r })
      else writeJson(res, r.ok === false ? 400 : 200, r)
    },
  })
  routes.push({
    kind: 'exact',
    path: `${p}/login/callback`,
    handler: async (req, res) => {
      if (!cap(c, 'completeLogin')) {
        writeJson(res, 400, { ok: false, error: '该供应商不支持添加链接' })
        return
      }
      const body = JSON.parse(await readBody(req)) as { callbackUrl?: string }
      try {
        const acct = await (m.completeLogin as (url: string) => Promise<{ uid: string; nickname: string }>).call(loaded.supplier, body.callbackUrl ?? '')
        writeJson(res, 200, { ok: true, account: acct })
      } catch (err) {
        writeJson(res, 400, { ok: false, error: (err as Error).message })
      }
    },
  })

  // ---- 通用 UI: 添加 API key 账号（差异化实现 addApiKey，弹窗填名字+key） ----
  routes.push({
    kind: 'exact',
    path: `${p}/links/add`,
    handler: async (req, res) => {
      if (!cap(c, 'addApiKey')) {
        writeJson(res, 400, { ok: false, error: '该供应商不支持添加 API key' })
        return
      }
      const body = JSON.parse(await readBody(req)) as { name?: string; apiKey?: string }
      try {
        const r = await (m.addApiKey as (input: { name: string; apiKey: string }) => Promise<{ ok: boolean; error?: string; account?: { uid: string; nickname: string } }>).call(loaded.supplier, {
          name: (body.name ?? '').trim(),
          apiKey: (body.apiKey ?? '').trim(),
        })
        writeJson(res, r.ok === false ? 400 : 200, r)
      } catch (err) {
        writeJson(res, 400, { ok: false, error: (err as Error).message })
      }
    },
  })

  // ---- 通用 UI: 删除链接（数据删除，核心统一；凭证清理由供应商内部 removeLink） ----
  routes.push({
    kind: 'exact',
    path: `${p}/links/remove`,
    handler: async (req, res) => {
      if (typeof s.removeLink !== 'function') {
        writeJson(res, 400, { ok: false, error: '该供应商不支持删除链接' })
        return
      }
      const body = JSON.parse(await readBody(req)) as { uid?: string }
      const uid = body.uid ?? ''
      const ok = await s.removeLink(uid)
      // 链接没了，它的积分缓存也得跟着走（不然删号再重登会顶着一个旧数字）
      if (ok) store.clearCredits(s.id, uid)
      writeJson(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: 'link not found' })
    },
  })

  // ---- 通用: 刷新链接池（积分 + 健康） ----
  // 刷新是核心的活，但只调插件已有的 status()——插件在 status() 里自带积分
  // 异步刷新（缓存过期才真拉上游），冷却/禁用（健康）也是 status() 实时算的。
  routes.push({
    kind: 'exact',
    path: `${p}/links/refresh`,
    handler: async (_req, res) => {
      try {
        const changed = await settleStatus(s)
        writeJson(res, 200, { ok: true, changed, accounts: s.status().accounts })
      } catch (err) {
        writeJson(res, 500, { ok: false, error: (err as Error).message })
      }
    },
  })

  if (cap(c, 'checkinNow')) {
    routes.push({
      kind: 'exact',
      path: `${p}/checkin`,
      handler: async (_req, res) => {
        // 签到 = 所有链接逐个签一次：checkinNow 是单账号能力，
        // 遍历与汇总是核心的活（插件不负责连接池顺序/范围）。
        // 禁用与否由插件自己判定（如 traework 返回 status:'disabled'），核心不替它筛。
        const checkinOne = m.checkinNow as
          ((uid: string) => Promise<{ ok: boolean; status: string; message?: string }>) | undefined
        if (!checkinOne) {
          writeJson(res, 400, { ok: false, error: '该供应商不支持签到' })
          return
        }
        type CheckinResult = { uid: string; ok: boolean; status: string; message?: string }
        const uids = s.status().accounts.map((a) => a.uid)
        const results: CheckinResult[] = []
        // 单个链接抛错不能带垮整批：记成 error 继续下一个
        for (const uid of uids) {
          try {
            results.push({ uid, ...(await checkinOne.call(loaded.supplier, uid)) })
          } catch (err) {
            results.push({ uid, ok: false, status: 'error', message: (err as Error).message })
          }
        }
        const succeeded = results.filter((r) => r.status === 'ok').length
        const already = results.filter((r) => r.status === 'already').length
        // 全部链接都成功（含已签）才算整体成功；有任一失败 → ok:false + HTTP 400，
        // 让面板把失败如实亮出来。别学旧逻辑「有成功就算 ok」——部分失败被
        // 当成整体成功，UI 会谎报「签到完成」（2026-09-02 实测踩到）。
        const failed = results.length - succeeded - already
        const ok = failed === 0 && results.length > 0
        const payload = { ok, total: uids.length, succeeded, already, failed, results }
        writeJson(res, ok ? 200 : 400, payload)
      },
    })
  }

  // 全部供应商端点是 `/router/api/*` 面板 API（same-origin，本就无宿主登录鉴权）。
  // DSH 0.3 起路由默认 `required`，不声明就在宿主准入层 401（issue #16）。
  // 统一在这里补：以后新增的通用路由不用记得各自写 auth。
  return routes.map((r) => ({ ...r, auth: 'anonymous' as const }))
}

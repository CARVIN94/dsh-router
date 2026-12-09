/**
 * 「这条扩展现在能不能用」的客户端读数 —— 一个极薄的共享状态。
 *
 * 为什么要有这一层：Pele 这条扩展的**开关在宿主**（`router.ext` 表 + 插件页那一行），
 * 而按钮长在客户端槽位里。客户端唯一的事实源就是核心的 `GET /router/api/ext`
 * —— 行被关掉时，那个扩展**根本不在表里**（loader 不 import 它），于是「不在表里」
 * 与「在表里但关着」都归结成同一个结论：不画按钮。
 *
 * ⚠️ **不把「拉失败」当成「关着」永久缓存**：宿主刚启动、或面板还没响应时拉一次
 * 失败很常见；缓存成 off 就等于这次会话永远没有按钮。所以读数带 10 秒 TTL ——
 * 每次有新代码块挂载时，超过 TTL 就重读一次；在 TTL 内复用上次结果，避免一屏
 * 二十个代码块打出二十个请求。
 */
import { ROUTER_API_BASE } from '../shared.ts'

/** 读数：`unknown` = 还没拉到（别画按钮，也别报错）。 */
export type PeleStatus = 'unknown' | 'on' | 'off'

/** 一次读数多久后可以重读（毫秒）。 */
const TTL_MS = 10_000

/** 扩展在 `router.ext` 表里的键（与 host 半边 `PELE_EXT_ID` 同一个字面量）。 */
const PELE_ID = 'pele'

let status: PeleStatus = 'unknown'
let readAt = 0
let inflight: Promise<void> | undefined
const listeners = new Set<() => void>()

function emit(): void {
  for (const fn of listeners) fn()
}

/** 拉一次 `GET /router/api/ext` 并更新读数（失败保留原读数，等下次重试）。 */
async function refresh(): Promise<void> {
  try {
    const res = await fetch(`${ROUTER_API_BASE}/ext`, { cache: 'no-store' })
    const data = await res.json() as { ok?: boolean; enhancers?: Array<{ id?: string; enabled?: boolean; ready?: boolean }> }
    const row = data.ok === true ? (data.enhancers ?? []).find((e) => e.id === PELE_ID) : undefined
    // 两个条件都要：`enabled` 是用户开没开，`ready` 是宿主能不能把脚本递出去。
    // 只认 enabled 会在「依赖没装上」时画一个点了就 500 的按钮。
    status = row?.enabled === true && row.ready === true ? 'on' : 'off'
  } catch {
    // 网络/宿主未就绪：保持原读数（可能是 unknown），TTL 过后再试
  }
  readAt = Date.now()
  emit()
}

/**
 * 取当前读数，并在必要时触发一次重读。
 *
 * @returns 同步读数（可能是 `unknown`）。
 */
export function peekPeleStatus(): PeleStatus {
  if (inflight === undefined && Date.now() - readAt > TTL_MS) {
    inflight = refresh().finally(() => { inflight = undefined })
  }
  return status
}

/** 订阅读数变化（`useSyncExternalStore` 用）。 */
export function subscribePeleStatus(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

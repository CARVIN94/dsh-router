/**
 * Client half of dsh-router.
 *
 * 挂载点是「设置 → 路由」（官方 `settings.section` 座位，图标走官方
 * `settings.section.icon` 槽位），不再是侧边栏 DOM 注入 + 中心栏劫持。
 * `slots` / `locale` 由宿主运行时提供（profile 的 node_modules 里
 * @deepseek-ai 是空的：这些包不入 node_modules，按 package.json 的
 * dsh.client.inject 声明即可）。
 *
 * 拿不到 slots 时（老宿主）回退到原来的中心栏面板。这套回退属于旧版兼容，
 * 与官方图标槽位无关，保留待定（不在图标迁移单元内）。
 */
import { mountRouterWorkspace } from './workspace-mount.tsx'
import { RouterSettingsSection } from './settings-section.tsx'
import { RouterComponentsSection } from './RouterComponentsSection.tsx'
import { SettingsNavIcon } from './SettingsNavIcon.tsx'
import { rewriteRouterModelHint } from './model-hint-copy.ts'
import { LastHitDock } from './LastHitDock.tsx'
import { PeleFence } from './pele-fence.tsx'
import './router.css'

/** 设置导航里这一页的显示名（`settings.section` 的 label）。 */
const SECTION_LABEL = '路由'

/**
 * 设置页这一节的 id。**图标注册必须用它**：宿主取图标时按
 * `renderSlot('settings.section.icon', ..., { only: row.id })` 过滤
 * （dsh-client-ui-settings-general/lib/client.js:310-315），注册 id 与
 * section id 不一致就永不渲染。收成一个常量，免得两处字面量漂移。
 */
const SECTION_ID = 'dsh-router'

/**
 * 必须声明：Cordis 的 ctx 是 Proxy，未声明就访问 `ctx.slots` 会直接抛
 * `cannot get property "slots" without inject`（实测错误，不是理论风险）——
 * 连 `ctx.slots === undefined` 这种防御性判断都跑不到，getter 先炸。
 */
export const inject: string[] = ['slots']

interface SlotsFace {
  inject: (key: string, cb: () => unknown) => () => void
  register: (reg: Record<string, unknown>, component: unknown) => unknown
}

interface Ctx {
  slots?: SlotsFace
  effect: (fn: () => (() => void) | void, label?: string) => void
}

/**
 * 挂载输入框底部的「最近命中」徽章：注册到官方 `conversation.composer.dock`
 * （kind: list, scope: session —— 即宿主 composer 卡片底部操作行
 * `.uV2eYG_dock` 里、原生上下文环旁边的位置）。
 * scope 为 session 时宿主给组件注入 `sessionId`，据此按**当前会话**取命中。
 * @returns 清理函数；宿主没给 slots 时为空操作
 */
function mountLastHitDock(ctx: Ctx): () => void {
  const slots = ctx.slots
  if (slots === undefined) return () => {}
  return slots.inject('conversation.composer.dock', () => slots.register({
    name: 'conversation.composer.dock',
    id: 'dsh-router-last-hit',
    order: 10,
  }, LastHitDock))
}

/** 挂载「设置 → 路由」页；拿不到 slots 时返回 undefined 表示跳过。 */
function mountSettingsSection(ctx: Ctx): (() => void) | undefined {
  const slots = ctx.slots
  if (slots === undefined) return undefined
  // order 10 = 与「模型」「远程访问」同值，靠注册顺序定先后，实测排成
  //   模型 → 路由 → 远程访问（正是要的位置）。
  // 排序规则（宿主实现）：priority ?? 0 优先，再 order ?? 0，数值升序，
  //   同值保持注册顺序。所以想插在两个同 order 的条目中间是做不到的——
  //   试过 9.99（跑到模型上面）、10.001/10.05/11（都跑到远程访问后面）。
  //   只能取同值，让注册顺序决定。
  return slots.inject('settings.section', () => slots.register({
    name: 'settings.section',
    id: SECTION_ID,
    order: 10,
    label: SECTION_LABEL,
  }, RouterSettingsSection))
}

/**
 * 给「路由」这一行挂官方图标（`settings.section.icon` 槽位，inline list）。
 *
 * 注册 id 必须逐字等于 section 的 id（见 {@link SECTION_ID}）。`label` 在
 * 这个槽位不显示，只作为注册元数据留一个可读名字。宿主无注册时保留默认齿轮，
 * 所以这里不需要任何 DOM 认领。
 */
function mountSettingsNavIcon(ctx: Ctx): (() => void) | undefined {
  const slots = ctx.slots
  if (slots === undefined) return undefined
  return slots.inject('settings.section.icon', () => slots.register({
    name: 'settings.section.icon',
    id: SECTION_ID,
    order: 10,
    label: SECTION_LABEL,
  }, SettingsNavIcon))
}

/**
 * 官方插件页（设置 → 插件）里 dsh-router-core 详情页的「路由组件」一节。
 *
 * 为什么走 `plugins.detail.section` 而不是官方那个「包含的组件」：后者的行由
 * 宿主从**本 bundle 自己的 cordis.patch.yml** 算出来，跨 bundle 没有注入通道，
 * 而子插件（codebuddy / ext-rtk …）必须保持各自独立安装。官方给的位置就是这一
 * 个槽位（渲染在原生行列表之后）。槽位不存在的老宿主上 `inject` 不会触发，
 * 自动不挂——不引入硬 client inject。
 */
function mountComponentsSection(ctx: Ctx): (() => void) | undefined {
  const slots = ctx.slots
  if (slots === undefined) return undefined
  return slots.inject('plugins.detail.section', () => slots.register({
    name: 'plugins.detail.section',
    id: 'dsh-router-components',
    order: 10,
  }, RouterComponentsSection))
}

/**
 * 对话里 mermaid 代码块的「渲染」按钮（官方 `conversation.chat.markdown.fence`
 * 槽位，`key: 'mermaid'` 只拦 mermaid 围栏）。
 *
 * 为什么 `order: 100`：这个槽位是 **hoc**（层层包裹，`order` 小的在外层）。
 * 宿主自带的 `diff` / `math` 两层用的是默认 0，跟它们抢同一层没有意义 ——
 * 我们是**最内层**（最贴近代码块），于是 `children` 就是宿主画好的完整代码块，
 * 拿到的是最终产物而不是半成品。
 *
 * 槽位不存在时（老宿主）`inject` 不触发 ⇒ 自动不挂，不引入硬 client inject。
 */
function mountPeleFence(ctx: Ctx): (() => void) | undefined {
  const slots = ctx.slots
  if (slots === undefined) return undefined
  return slots.inject('conversation.chat.markdown.fence', () => slots.register({
    name: 'conversation.chat.markdown.fence',
    key: 'mermaid',
    id: 'dsh-router-pele',
    order: 100,
  }, PeleFence))
}

export function apply(ctx: Ctx): void {
  // 「最近命中」徽章：走官方 conversation.composer.dock（scope: session → 组件
  // props 注入 sessionId，按当前会话取命中）。0.2.0 起这个座位无条件可用 ——
  // 0.1.5 那个「渲染位置不对」的老宿主已不支持，所以不再问核心拿支持位，
  // 启动期也就不用多一次 /health 往返。
  ctx.effect(() => mountLastHitDock(ctx), 'dsh-router: last-hit dock')
  const disposeSettings = mountSettingsSection(ctx)
  if (disposeSettings === undefined) {
    // 老宿主（无 slots）：回退到侧边栏入口 + 中心栏面板
    console.warn('[dsh-router] 宿主未提供 slots，回退到侧边栏面板')
    ctx.effect(() => mountRouterWorkspace(), 'dsh-router: routing system workspace')
    return
  }
  ctx.effect(() => disposeSettings, 'dsh-router: settings section')
  const disposeNavIcon = mountSettingsNavIcon(ctx)
  if (disposeNavIcon !== undefined) {
    ctx.effect(() => disposeNavIcon, 'dsh-router: settings nav icon')
  }
  const disposeComponents = mountComponentsSection(ctx)
  if (disposeComponents !== undefined) {
    ctx.effect(() => disposeComponents, 'dsh-router: plugin page components')
  }
  // mermaid 代码块的「渲染」按钮。扩展行关掉时组件自己会退回原代码块
  // （读数来自核心 `/ext`，见 pele-status.ts）—— 所以这里无条件挂。
  const disposePele = mountPeleFence(ctx)
  if (disposePele !== undefined) {
    ctx.effect(() => disposePele, 'dsh-router: pele fence')
  }
  // 设置-模型 里 Router 卡片的那句死路提示 → 正确说法（只能认领后就地改写）
  ctx.effect(() => rewriteRouterModelHint(), 'dsh-router: models provider hint copy')
}

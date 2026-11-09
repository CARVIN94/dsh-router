/**
 * 设置导航图标的注册形状闸门 —— 锁住宿主 `settings.section.icon` 的三条硬约束。
 *
 * 1. **id 必须逐字等于 section 的 id**。宿主取图标时按
 *    `renderSlot('settings.section.icon', …, { only: row.id })` 过滤
 *    （dsh-client-ui-settings-general 0.2.2-rc.1 `lib/client.js:310-315`），
 *    写错一个字符就是「静默不显示」—— 不抛错、不告警，只能靠闸门拦。
 * 2. 注册的组件必须**接受宿主给的 props**（`size` / `active`，契约
 *    `slots.d.ts:172-177`）并按 `size` 出图，不是写死 18px。
 * 3. 旧的 DOM 认领（给导航按钮打标记属性 + MutationObserver + CSS mask）必须
 *    **彻底不再被 apply 调用**。它当初能"生效"，删掉后若还有残留 effect，
 *    症状是新旧两套同时改图标。
 *
 * 这里是行为测试：用 fake `slots` / `ctx` 驱动**真的 `apply`**，断言它发出的
 * 注册调用与 effect 清单，而不是对源码做正则/字符串快照。TSX 与 CSS 由
 * `test-support/tsx-loader.mjs` 在 Node 侧转译加载。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register(new URL('./test-support/tsx-loader.mjs', import.meta.url).href)

/** 一次 `slots.register(reg, component)` 调用。 */
interface Registration {
  reg: Record<string, unknown>
  component: unknown
}

/** 记录 apply 与宿主槽位之间的全部往来。 */
interface Recorded {
  /** `slots.inject` 被请求过的槽位名，按调用顺序。 */
  injected: string[]
  /** 每次 `slots.register` 的实参。 */
  registrations: Registration[]
  /** `ctx.effect` 收到的标签，按调用顺序。 */
  effectLabels: string[]
}

interface FakeCtx {
  slots: {
    inject: (key: string, callback: () => unknown) => () => void
    register: (reg: Record<string, unknown>, component: unknown) => unknown
  }
  effect: (fn: () => unknown, label?: string) => void
}

/**
 * 造一个 fake ctx：`inject` 立刻回放宿主行为（调 callback），`register` 只记账
 * 并返回 dispose；`effect` **只记账不执行** —— 真实宿主在组件挂载时才跑 effect，
 * 而其中几条（如 `rewriteRouterModelHint`）要碰 `document`，纯 Node 下执行会炸。
 * 注册是否发生只取决于 apply 主体，与 effect 何时执行无关。
 */
function fakeCtx(): { ctx: FakeCtx; recorded: Recorded } {
  const recorded: Recorded = { injected: [], registrations: [], effectLabels: [] }
  const ctx: FakeCtx = {
    slots: {
      inject(key, callback) {
        recorded.injected.push(key)
        const dispose = callback()
        return typeof dispose === 'function' ? (dispose as () => void) : () => {}
      },
      register(reg, component) {
        recorded.registrations.push({ reg, component })
        return () => {}
      },
    },
    effect(fn, label) {
      recorded.effectLabels.push(label ?? '')
      void fn
    },
  }
  return { ctx, recorded }
}

/** 载入真实 `apply`（模块级副作用：注册加载钩子后首次 import 才转译）。 */
async function loadApply(): Promise<(ctx: FakeCtx) => void> {
  const module = await import('./index.tsx')
  return module.apply as (ctx: FakeCtx) => void
}

/** 按槽位名取注册，缺失即失败并给出全部已注册名（比 undefined 报错好查）。 */
function registrationFor(recorded: Recorded, slot: string): Registration {
  const found = recorded.registrations.find((item) => item.reg['name'] === slot)
  assert.ok(
    found !== undefined,
    `没有注册 ${slot}；实际注册了 ${JSON.stringify(recorded.registrations.map((r) => r.reg['name']))}`,
  )
  return found
}

test('图标走官方 settings.section.icon 槽位，id 与 section 逐字一致', async () => {
  const apply = await loadApply()
  const { ctx, recorded } = fakeCtx()
  apply(ctx)

  const section = registrationFor(recorded, 'settings.section')
  const icon = registrationFor(recorded, 'settings.section.icon')

  assert.equal(recorded.injected.includes('settings.section.icon'), true, '必须向宿主申请这个槽位')
  assert.equal(icon.reg['id'], section.reg['id'], 'id 不一致 ⇒ 宿主 only: row.id 过滤后永不渲染')
  assert.equal(icon.reg['id'], 'dsh-router', 'id 就是这个 section 的 id，不是猜的')
})

test('图标注册带可用的组件（不是占位真/空对象）', async () => {
  const apply = await loadApply()
  const { ctx, recorded } = fakeCtx()
  apply(ctx)

  const icon = registrationFor(recorded, 'settings.section.icon')
  assert.equal(typeof icon.component, 'function', '宿主把 component 当组件渲染，得是函数')
})

test('图标组件按宿主给的 size 出图，跟随 currentColor，不自带选中态', async () => {
  const { SettingsNavIcon } = await import('./SettingsNavIcon.tsx')
  const element = SettingsNavIcon({ size: 16, active: true }) as unknown as {
    type: unknown
    props: Record<string, unknown>
  }

  assert.equal(element.type, 'svg')
  assert.equal(element.props['width'], 16, '用宿主传的 size，不是写死 18')
  assert.equal(element.props['height'], 16)
  assert.equal(element.props['stroke'], 'currentColor', 'hover/active 配色交给宿主按钮')
  assert.equal(element.props['fill'], 'none')
  assert.equal(element.props['aria-hidden'], 'true', '纯装饰图标，别让读屏念两遍')
})

test('旧的 DOM 认领不再被调用：nav icon 只走官方槽位注册', async () => {
  const apply = await loadApply()
  const { ctx, recorded } = fakeCtx()
  apply(ctx)

  assert.deepEqual(
    recorded.effectLabels.filter((label) => /nav icon/i.test(label)),
    ['dsh-router: settings nav icon'],
    '只允许一条 nav icon effect —— 官方槽位注册那条',
  )
  // 新旧两套的 effect 标签都叫 nav icon，所以要判"它做的是什么"：
  // 官方槽位注册必然留下 settings.section.icon 的 register；旧 hack 只碰 DOM、
  // 不留任何注册 —— 上面两条断言合起来就排除了它。
  registrationFor(recorded, 'settings.section.icon')
})

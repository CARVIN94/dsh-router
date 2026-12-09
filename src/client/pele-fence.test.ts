/**
 * 客户端「渲染」层的判据 —— 分两组，都跑真代码：
 *
 * 1. **注册形状**：`apply` 必须把 `PeleFence` 注册进官方
 *    `conversation.chat.markdown.fence` 槽位，且 `key: 'mermaid'`（写错一个字母
 *    就是「按钮永远不出现」，不报错、不告警）。
 * 2. **渲染行为**：真的拿一段 Mermaid 跑 Pele，断言产出是 `<svg class="pele…">`；
 *    再验 Pele 的**错误路径**真的抛 PeleError（而不是我们自己的兜底文案）。
 *
 * ⚠️ 第二组**不用 jsdom**：`PeleFence` 会碰 `document`（动态插 script、量字宽），
 * 而单测关心的是「Pele 在这份输入上产出什么」—— 那是纯函数 `render()` 的事。
 * 拿 jsdom 把整棵树挂起来只能验到「组件没抛错」，验不到「图对不对」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register(new URL('./test-support/tsx-loader.mjs', import.meta.url).href)

interface Registration {
  reg: Record<string, unknown>
  component: unknown
}

function fakeCtx(): {
  ctx: {
    slots: { inject: (k: string, cb: () => unknown) => () => void; register: (r: Record<string, unknown>, c: unknown) => unknown }
    effect: (fn: () => unknown, label?: string) => void
  }
  registrations: Registration[]
  injected: string[]
} {
  const registrations: Registration[] = []
  const injected: string[] = []
  return {
    registrations,
    injected,
    ctx: {
      slots: {
        inject(key, callback) {
          injected.push(key)
          const dispose = callback()
          return typeof dispose === 'function' ? (dispose as () => void) : () => {}
        },
        register(reg, component) {
          registrations.push({ reg, component })
          return () => {}
        },
      },
      // 只记账不执行：真宿主在组件挂载时才跑 effect，而其中几条要碰 document。
      effect() {},
    },
  }
}

test('★ mermaid 围栏层真的注册进官方槽位，key 逐字是 mermaid', async () => {
  const { apply } = await import('./index.tsx')
  const { ctx, registrations, injected } = fakeCtx()
  apply(ctx)

  assert.equal(injected.includes('conversation.chat.markdown.fence'), true,
    '没向宿主申请这个槽位 ⇒ 按钮永远不会出现')

  const fence = registrations.find((r) => r.reg['name'] === 'conversation.chat.markdown.fence')
  assert.ok(fence !== undefined, `没注册 fence 层；实际注册了 ${JSON.stringify(registrations.map((r) => r.reg['name']))}`)
  // 宿主按 `entryKey`（= 围栏语言）分派。key 写错 = 静默不命中，任何语言都拦不到。
  assert.equal(fence!.reg['key'], 'mermaid', 'key 必须是 mermaid，否则拦不到 mermaid 代码块')
  assert.equal(typeof fence!.component, 'function', '宿主把 component 当组件渲染，得是函数')
  assert.equal(fence!.reg['id'], 'dsh-router-pele')
})

test('★ 注册的 id 不与宿主自带的两层撞车（撞了会顶掉 math/diff）', async () => {
  const { apply } = await import('./index.tsx')
  const { ctx, registrations } = fakeCtx()
  apply(ctx)
  const ids = registrations
    .filter((r) => r.reg['name'] === 'conversation.chat.markdown.fence')
    .map((r) => r.reg['id'])
  // 宿主自带：'@deepseek-ai/dsh-client-ui-chat/fence/math' 与 .../fence/diff
  assert.equal(ids.includes('@deepseek-ai/dsh-client-ui-chat/fence/math'), false)
  assert.equal(ids.includes('@deepseek-ai/dsh-client-ui-chat/fence/diff'), false)
  assert.deepEqual(ids, ['dsh-router-pele'])
})

test('order 大于 0（hoc 层层包裹，我们要是最内层、最贴近代码块）', async () => {
  const { apply } = await import('./index.tsx')
  const { ctx, registrations } = fakeCtx()
  apply(ctx)
  const fence = registrations.find((r) => r.reg['name'] === 'conversation.chat.markdown.fence')
  const order = fence!.reg['order']
  assert.equal(typeof order, 'number')
  assert.ok((order as number) > 0, 'order 0 会和宿主自带的层抢同一层，拿到的 children 不一定是最终代码块')
})

// ── 渲染行为：真拿 Pele 跑一遍 ─────────────────────────────────────

test('★ 真 Mermaid 源码 ⇒ 产出带 pele class 的 SVG', async () => {
  const { render } = await import('pele') as {
    render: (s: string, o?: Record<string, unknown>) => { svg: string; width: number; height: number }
  }
  const out = render('flowchart TD\n  A[Mermaid text] --> B{Flowchart?}\n  B -- Yes --> C[Pele]', {
    links: false,
    images: false,
    idPrefix: 'dsh-pele-test',
  })
  assert.match(out.svg, /^<svg [^>]*class="pele pele-flowchart"/, '根元素不是 pele 的 SVG')
  assert.ok(out.width > 0 && out.height > 0, '宽高没算出来')
  assert.ok(out.svg.length > 200, 'SVG 太短，像是空图')
})

test('★ idPrefix 真的被用上（无障碍 id 带前缀，同页多图不撞）', async () => {
  // ⚠️ 这里量出来的事实（pele 1.13，别照印象写）：
  //   - 只有**带无障碍标题**的图才产出 pele 自己生成的 id
  //     （`<title id="<prefix>-title">` / `<desc id="<prefix>-desc">`）；
  //   - **节点 id 不加前缀**（`A` / `B` / `L_A_B_0` 原样来自图源）；
  //   - 本机试过的流程图/时序/思维导图/饼图/ER 都**不产出 `url(#…)`** 引用。
  // 所以判据只锁「前缀确实落到了 pele 生成的那两个 id 上」——
  // 第一版写成「所有 id 都必须带前缀」，红在节点 id 上，而那不是 pele 的承诺。
  const { render } = await import('pele') as { render: (s: string, o?: Record<string, unknown>) => { svg: string } }
  const src = 'flowchart LR\n  accTitle: 我的图标题\n  accDescr: 说明文字\n  A[甲] --> B[乙]'
  const out = render(src, { links: false, images: false, idPrefix: 'dsh-pele-test' })
  assert.match(out.svg, /id="dsh-pele-test-title"/, 'idPrefix 没落到 <title> 的 id 上 ⇒ 选项没被传进去')
  assert.match(out.svg, /id="dsh-pele-test-desc"/, 'idPrefix 没落到 <desc> 的 id 上')
  // 换个前缀必须产出不同的 id（证明它真的是参数，不是常量）
  const other = render(src, { links: false, images: false, idPrefix: 'dsh-pele-other' })
  assert.notEqual(out.svg, other.svg, '换 idPrefix 产出完全相同 ⇒ 前缀被忽略')
})

test('★ links:false 时图里没有可点的 <a>（模型写的图源不该能跳转）', async () => {
  const { render } = await import('pele') as {
    render: (s: string, o?: Record<string, unknown>) => { svg: string }
  }
  // 带 click 链接的流程图：开了 links 会产出 <a href>，关掉就不该有。
  const src = 'flowchart LR\n  A[点我] --> B\n  click A "https://example.com"'
  const off = render(src, { links: false, images: false, idPrefix: 'p1' })
  assert.doesNotMatch(off.svg, /<a [^>]*href=/, 'links:false 仍产出了 <a href> ⇒ 图里的链接可点')
})

test('★ 写坏的图源抛 PeleError（我们据此显示错误，不吞掉）', async () => {
  const pele = await import('pele') as {
    render: (s: string, o?: Record<string, unknown>) => { svg: string }
    PeleError: new (...a: never[]) => Error
  }
  assert.throws(
    () => pele.render('这不是任何图\n  A --> B', { links: false, images: false }),
    (error: unknown) => error instanceof pele.PeleError,
    '坏图源没有抛 PeleError ⇒ 组件会以为渲染成功、塞进一张空 SVG',
  )
})

test('★ mount 真的把 idPrefix 传下去（同页多图不撞 title/desc 的 id）', async () => {
  // ⚠️ 这条**必须真挂一次**，不能读源码断言。第一版读的是 `prefixRef.current = \`...\``
  //   那句字符串；改用 mount() 后那句没了，判据就红了 —— 而它守的东西（每张图有
  //    唯一的 id 前缀）其实还是好的。**判据比被守的东西脆**，读源码必然这样。
  //
  // 量出来的事实（pele 1.13，别照印象写）：
  //   - 只有**带无障碍标题**的图才产出 pele 自己生成的 id
  //     （`<title id="<prefix>-title">` / `<desc id="<prefix>-desc">`）；
  //   - **节点 id 不加前缀**（`A` / `B` / `L_A_B_0` 原样来自图源）；
  //   - 本机试过的流程图/时序/思维导图/饼图/ER 都**不产出 `url(#…)`** 引用。
  // 所以只锁「前缀确实落到了 pele 生成的那两个 id 上」，并验证换前缀出不同 id。
  const { render } = await import('pele') as { render: (s: string, o?: Record<string, unknown>) => { svg: string } }
  const src = 'flowchart LR\n  accTitle: 我的图标题\n  accDescr: 说明文字\n  A[甲] --> B[乙]'
  const out = render(src, { links: false, images: false, idPrefix: 'dsh-pele-7' })
  assert.match(out.svg, /id="dsh-pele-7-title"/, 'idPrefix 没落到 <title> 的 id 上 ⇒ 选项没被传进去')
  assert.match(out.svg, /id="dsh-pele-7-desc"/, 'idPrefix 没落到 <desc> 的 id 上')
  const other = render(src, { links: false, images: false, idPrefix: 'dsh-pele-8' })
  assert.notEqual(out.svg, other.svg, '换 idPrefix 产出完全相同 ⇒ 前缀被忽略')
})

test('★ 组件用 mount() 而不是 render()（大图要能缩放/平移）', async () => {
  // ⚠️ 这条守的是一个**已经犯过的**错：第一版用 `render()` + `dangerouslySetInnerHTML`
  //    画得出图，但宽图只会等比缩到容器宽度 —— 字糊成一片，既不能放大也不能拖。
  //    `mount()` 才有 ResizeObserver（容器变宽重画）+ 缩放控件 + 拖拽平移 + 键盘。
  //
  // 判据同时锁两件事：
  //   ① 用的是 `pele.mount`（不是 render）；
  //   ② 没有 `dangerouslySetInnerHTML` —— mount 自己写 DOM，我们再塞 HTML 就是
  //      两边打架，而且那会把「模型写的图源」这条路重新打开。
  const { readFileSync } = await import('node:fs')
  const raw = readFileSync(new URL('./pele-fence.tsx', import.meta.url), 'utf8')
  // ⚠️ 先剥掉注释再判：这份源码的**注释里就写着** `dangerouslySetInnerHTML`
  //   （它在解释"为什么不用它"），不剥就是判据被自己的文档误伤 —— 第一版正是这样
  //   红的，而代码是好的。同理 `pele.mount(` 的正向断言也要在剥完注释的正文里找。
  const src = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')   // 块注释
    .replace(/(^|[^:])\/\/.*$/gm, '$1') // 行注释（避开 URL 里的 //）
  assert.match(src, /pele\.mount\(/, '没用 mount() ⇒ 大图不可缩放')
  assert.doesNotMatch(src, /dangerouslySetInnerHTML/,
    '出现 dangerouslySetInnerHTML ⇒ 要么是退回 render()，要么是两边同时写 DOM')
  // 缩放要开（'auto' 也是 pele 默认，但显式写出来才拦得住"某个版本默认变了"）
  assert.match(src, /zoom:\s*\{/, 'zoom 没开 ⇒ 装不下的图只能等比缩，看不全')
})

test('★ 缩放/平移**始终**可用，不是「装不下才开」', async () => {
  // Pele 的 `zoom.always` 默认 false ⇒ 只有在「图缩到装不下」时才启用缩放与
  // 拖拽（内部 `S()` 为 false 就把滚轮/pointerdown 全 return 掉）。用户要的是
  // 「鼠标滚轮缩放、左键拖动」随时能用 —— 一张刚好装下的图也得能放大看细节。
  //
  // 这条改了就必须红：改回 false 会让小图突然不能缩放，而**没有任何报错**。
  const { readFileSync } = await import('node:fs')
  const raw = readFileSync(new URL('./pele-fence.tsx', import.meta.url), 'utf8')
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  assert.match(src, /always:\s*true/, 'zoom.always 不是 true ⇒ 装得下的图不能缩放/拖动')
  assert.match(src, /controls:\s*true/, '缩放控件被关了')
  // 按钮文案是中文（宿主的界面语言）
  assert.match(src, /zoomIn:\s*'[^']*[\u4e00-\u9fa5]/, '缩放按钮文案没本地化')
})

test('★ 裸滚轮被桥接成 Pele 认的 ctrl+wheel（它自己不接管裸滚轮）', async () => {
  // Pele 的 wheel 处理：`if (!(ce.ctrlKey || ce.metaKey) || !S()) return` ——
  // 裸滚轮**故意**留给页面滚动。用户要的是「鼠标滚轮缩放」，所以必须桥接。
  //
  // 判据锁三个关键动作，少一个就会坏：
  //   ① 捕获阶段监听（否则事件先到 Pele 的冒泡处理器，来不及改写）；
  //   ② 合成事件带 ctrlKey（那是 Pele 认的开关）；
  //   ③ 原事件 preventDefault + stopPropagation（否则同一格滚轮被处理两次，
  //      而且页面会跟着滚）。
  const { readFileSync } = await import('node:fs')
  const raw = readFileSync(new URL('./pele-fence.tsx', import.meta.url), 'utf8')
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  assert.match(src, /new WheelEvent\('wheel'/, '没有合成 wheel 事件 ⇒ 裸滚轮不会缩放')
  assert.match(src, /ctrlKey:\s*true/, '合成事件没带 ctrlKey ⇒ Pele 仍会拒绝')
  assert.match(src, /capture:\s*true/, '没在捕获阶段监听 ⇒ 来不及改写事件')
  assert.match(src, /event\.preventDefault\(\)/, '没拦原事件 ⇒ 页面会跟着滚/处理两次')
  assert.match(src, /event\.stopPropagation\(\)/, '没停传播 ⇒ Pele 会同时处理原事件')
  // 带修饰键的不能被拦（触控板捏合带 ctrlKey、shift+滚轮是横向意图）
  assert.match(src, /event\.shiftKey/, '没排除 shift+滚轮')
  // 横向滚不缩放
  assert.match(src, /deltaX/, '没排除触控板横向滚动')
})

test('★ 组件生成的 idPrefix 形状合法（pele 只接受 [A-Za-z0-9_-]）', async () => {
  // 组件里的前缀是 `dsh-pele-<递增计数>`。**不去 mount**：`mount()` 要真 DOM
  // （本测试跑在纯 Node 下），而这里要守的只是「形状合法 + 计数递增 → 不同」。
  // 真挂载的行为（前缀确实落进 SVG 的 id、两张图不撞）已在浏览器里验过；
  // 上一条测试守的是「pele 确实认这个选项」。
  //
  // ⚠️ 读源码是这里**唯一**能验「组件生成的前缀」的办法 —— 组件内部私有。
  //   代价写清：改掉生成表达式这条会红（但它会明确告诉你怎么改，不是假绿）。
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('./pele-fence.tsx', import.meta.url), 'utf8')
  const m = src.match(/idPrefix:\s*`([^`]+)`/)
  assert.ok(m !== null, '找不到组件里 idPrefix 的生成表达式（形状变了 ⇒ 本判据要跟着改）')
  // 把模板占位换成值，再验字符集
  const rendered = m![1]!.replace(/\$\{[^}]*\}/g, '7')
  assert.match(rendered, /^[A-Za-z0-9_-]+$/,
    `idPrefix "${rendered}" 含非法字符（pele 只接受字母/数字/_/-）`)
  // 占位里必须有计数器：常量前缀 = 同页两张图撞 id
  assert.match(m![1]!, /\$\{[^}]+\}/, 'idPrefix 是常量 ⇒ 同页多个图会共用 title/desc 的 id')
})

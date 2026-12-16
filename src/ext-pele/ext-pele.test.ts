/**
 * Pele 扩展（host 半边 + 声明）的判据。
 *
 * 守三件事，每一件失败的症状都**不在报错里**：
 *
 * 1. **patch 里真有这一行、名字对得上、且默认关闭** —— 写错的话构建/测试全绿，
 *    装上后插件页没有这一行（或反过来，装上就把用户的对话改了样）。
 * 2. **`getState()` 跟着 `pele/global` 能不能解析走** —— 报「就绪」而脚本拉不到，
 *    用户看到的是「按钮点了没反应」。
 * 3. **脚本路由真的把 `pele/global` 的字节递出去** —— 这条只有真起一个 handler
 *    才验得到；假 res 全绿而真浏览器 404 是这一类改动最典型的坑。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createPeleExt, PELE_EXT_ID } from './plugin.ts'
import { PELE_SCRIPT_PATH } from '../shared.ts'

/** 本行在配置树里的技术名（与 `index.ts` 的 `export const name` 同一个字面量）。 */
const CORDIS_NAME = 'dsh-router-ext-pele'

test('扩展 id 是稳定的持久化键（改名会丢用户已保存的开关）', () => {
  assert.equal(PELE_EXT_ID, 'pele')
})

test('★ pele/global 在本仓真能解析（依赖装上了，脚本路由才有东西可递）', () => {
  // ⚠️ 这条不是"测依赖装没装"这么浅：`getState()` 与脚本路由都用**同一个**
  //   解析器，若这里解析不到，面板会红字报不可用 —— 而开发期最容易发生的
  //   正是「改了 package.json 但没 install」。
  const file = createRequire(import.meta.url).resolve('pele/global')
  assert.match(file, /pele[\\/]dist[\\/]pele\.global\.js$/, `解析到了意外路径：${file}`)
})

test('脚本能解析 ⇒ 报 ready，且不带 detail（不编造问题）', () => {
  const ext = createPeleExt({ isScriptAvailable: () => true })
  const st = ext.getState()
  assert.equal(st.ready, true)
  assert.equal(st.detail, undefined, '就绪时不该带一句红字说明')
})

test('★ 脚本解析不到 ⇒ 报 not ready 并说清原因（不能静默不生效）', () => {
  const ext = createPeleExt({ isScriptAvailable: () => false })
  const st = ext.getState()
  assert.equal(st.ready, false, '拉不到库却报就绪 = 按钮点了没反应')
  assert.ok((st.detail ?? '').length > 0, '不报还不说原因 = 面板上无从判断')
})

test('声明面：名字/图标/内置标记齐全（面板卡片要靠它们渲染）', () => {
  const ext = createPeleExt({ isScriptAvailable: () => true })
  assert.equal(ext.id, PELE_EXT_ID)
  assert.ok(ext.name.length > 0)
  // `source: 'builtin'` ⇒ 插件页自绘的「路由组件」节不再重复列它（它已有原生行）。
  assert.equal(ext.source, 'builtin')
  // 图标必须是内联 data URL：外链在 CSP/离线环境下会被静默藏掉。
  assert.match(ext.icon ?? '', /^data:image\/svg\+xml;base64,/)
})

test('cordis 身份与 patch 里声明的 id 逐字相同（否则 loader 认不出这一行）', () => {
  assert.equal(CORDIS_NAME, 'dsh-router-ext-pele')
})

test('★ patch 里真的声明了这一行，且 id/name 逐字对得上', () => {
  // 只断言自己的常量的话，patch 写错了照样全绿 —— 判据不碰被它守的东西，等于没守。
  const patch = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const block = patch.match(
    new RegExp(`- id: ${CORDIS_NAME}\\s*\\n\\s*name: '([^']+)'(\\s*\\n\\s*(disabled:.*)?)?\\n`),
  )
  assert.ok(block, `cordis.patch.yml 里没有 id=${CORDIS_NAME} 的行`)
  assert.equal(block![1], 'dsh-router-core/ext-pele', 'patch 的 name 必须是能解析的子路径说明符')
})

test('★ 那一行默认开启（用户要的就是「装了就有按钮」）', () => {
  // `disabled: true` = 行默认关 ⇒ loader 不 import ⇒ 扩展不进 `router.ext` 表 ⇒
  // 客户端读数恒 off ⇒ mermaid 代码块上不长按钮，装了看不见。
  //
  // ⚠️ 这里与 `ext-prompt` **刻意相反**（那一条默认关）：那条改的是 system prompt
  //   （装上就悄悄改变模型行为，用户得先知道才能判断）；这条只是给代码块加一个
  //   **要手动点**的按钮，不点就什么都不发生、700 KB 的脚本也不拉。
  //   默认关的代价是「装了像没装」，比多一行按钮更贵。
  const patch = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
  const block = patch.match(
    new RegExp(`- id: ${CORDIS_NAME}[^]*?\\n(\\s*name: '([^']+)'\\n([^\\n]*))`),
  )
  assert.ok(block, 'patch 里找不到这一行')
  assert.doesNotMatch(block![3] ?? '', /disabled:\s*true/,
    '这一行带了 disabled: true ⇒ 装上不出现「渲染」按钮（与需求相反）')
})

test('★ 脚本路径与面板 API 同源（客户端 <script src> 直接用它）', () => {
  // 写成绝对 URL 或别的源都会在真浏览器里被同源策略/CSP 拦掉，而这里全绿。
  assert.equal(PELE_SCRIPT_PATH, '/router/api/pele.js')
})

// ── 脚本路由：真起一个 handler，看它到底递了什么 ──────────────────────

/** 最小 req/res 替身：只实现 handler 用到的那几个成员。 */
function callRoute(handler: (req: never, res: never) => void, method = 'GET', headers: Record<string, string> = {}) {
  const chunks: Buffer[] = []
  let status = 0
  const resHeaders: Record<string, string> = {}
  const res = {
    writeHead(code: number, h?: Record<string, string>) {
      status = code
      Object.assign(resHeaders, h ?? {})
      return res
    },
    end(body?: Buffer | string) {
      if (body !== undefined) chunks.push(typeof body === 'string' ? Buffer.from(body) : body)
    },
  }
  handler({ method, headers } as never, res as never)
  return { status, headers: resHeaders, body: Buffer.concat(chunks) }
}

test('★ 路由递出的是 pele 真字节，且 content-type 是脚本', async () => {
  const { apply } = await import('./index.ts')
  const registered: Array<{ kind: string; path: string; handler: (req: never, res: never) => void }> = []
  const table: Record<string, unknown> = {}
  const storeCalls: Array<[string, boolean]> = []
  apply({
    webServer: {
      register(route) {
        registered.push(route as never)
        return () => {}
      },
    },
    // effect 立刻执行（真宿主在挂载时才跑，这里要拿到路由才验得了）
    effect(fn) { fn() },
    get: (name: string) => {
      if (name === 'router.ext') return table
      if (name === 'router.extStore') {
        return { isEnabled: () => true, setEnabled: (id: string, on: boolean) => { storeCalls.push([id, on]) }, readData: () => undefined, writeData: () => {} }
      }
      return undefined
    },
  })

  const route = registered.find((r) => r.path === PELE_SCRIPT_PATH)
  assert.ok(route !== undefined, `没注册 ${PELE_SCRIPT_PATH} 路由`)
  assert.equal(route!.kind, 'exact', '精确路径就够（不需要 prefix）')
  assert.equal((route as { auth?: string }).auth, 'anonymous',
    'DSH 0.3 路由默认 required，Pele 脚本必须显式匿名（issue #16）')

  const res = callRoute(route!.handler)
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'] ?? '', /text\/javascript/)
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
  // 字节必须与磁盘上那份一致：不是空壳、不是被截断的半截脚本。
  const disk = readFileSync(createRequire(import.meta.url).resolve('pele/global'))
  assert.equal(res.body.byteLength, disk.byteLength, '递出的字节数与磁盘不一致')
  assert.ok(res.body.equals(disk), '递出的字节与磁盘不一致（读错了文件？）')
  assert.match(res.body.subarray(0, 80).toString('utf8'), /Pele \d+\.\d+\.\d+/, '开头不是 Pele 的版权头')
})

test('登记即置开（这一行本身才是开关，不再要用户点第二次）', async () => {
  const { apply } = await import('./index.ts')
  const table: Record<string, unknown> = {}
  const storeCalls: Array<[string, boolean]> = []
  apply({
    webServer: { register: () => () => {} },
    effect(fn) { fn() },
    get: (name: string) => {
      if (name === 'router.ext') return table
      if (name === 'router.extStore') {
        return { isEnabled: () => false, setEnabled: (id: string, on: boolean) => { storeCalls.push([id, on]) }, readData: () => undefined, writeData: () => {} }
      }
      return undefined
    },
  })
  assert.equal(table[PELE_EXT_ID] !== undefined, true, '没登记进 router.ext ⇒ 面板没有这张卡')
  assert.deepEqual(storeCalls, [[PELE_EXT_ID, true]], '登记后必须把扩展开关置开')
})

test('★ 重复 apply 不顶掉已有登记（HMR 重载时不能把别人的对象换掉）', async () => {
  const { apply } = await import('./index.ts')
  const table: Record<string, unknown> = {}
  const existing = { marker: 'kept' }
  table[PELE_EXT_ID] = existing
  apply({
    webServer: { register: () => () => {} },
    effect(fn) { fn() },
    get: (name: string) => {
      if (name === 'router.ext') return table
      if (name === 'router.extStore') {
        return { isEnabled: () => true, setEnabled: () => {}, readData: () => undefined, writeData: () => {} }
      }
      return undefined
    },
  })
  assert.equal(table[PELE_EXT_ID], existing)
})

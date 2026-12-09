/**
 * `node --test` 的 TSX/CSS 加载钩子（仅测试用，不进 bundle）。
 *
 * 为什么需要：Node 的类型剥离只认 `.ts`，`.tsx` 与 `.css` 直接 `import` 会抛
 * `Unknown file extension`。而 `apply(ctx)` 所在的 `index.tsx` 会连带拉进一堆
 * `.tsx` 组件和 `router.css`，所以想**真的跑一遍 apply** 就必须先把这两类文件
 * 转成 ESM。
 *
 * 做法：
 *   - `.tsx` 用 vite 暴露的 OXC 转译器（`transformWithOxc`）—— 与 `vite build`
 *     编译 client bundle 用的是同一套 JSX 语义，不是另造的近似实现；
 *   - `.css` 换成一个空模块（测试不关心样式；CSS 自身由 check-css.mjs 把关）；
 *   - 其余裸包名换成"万能桩"：按导入方实际用到的具名导入逐个导出同名的
 *     any-proxy。宿主侧 `@deepseek-ai/*` 在 profile 的 node_modules 里是空的，
 *     真解析会失败；本测试只关心**注册形状**，组件树具体长什么样不相关。
 *
 * `register()` 仍标着 deprecated（同步版 `registerHooks` 装不下异步转译），
 * 于是测试输出里会多一条 DEP0205 警告 —— 噪声，不是失败。
 */
import { transformWithOxc } from 'vite'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const CSS_STUB = 'stub:css'

/** 某个父模块从 `spec` 里实际导入了哪些具名成员。 */
async function namedImportsOf(parentURL, spec) {
  if (!parentURL?.startsWith('file:')) return []
  const src = await readFile(fileURLToPath(parentURL), 'utf8')
  const names = new Set()
  // `[^}]*` 会跨行，多行 import 也能抠出来
  const re = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g
  for (const match of src.matchAll(re)) {
    if (match[2] !== spec) continue
    for (const raw of match[1].split(',')) {
      const name = raw.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim()
      if (name !== '') names.add(name)
    }
  }
  return [...names]
}

/** 一个"什么都能当"的值：可调用、可构造、任意属性还是自己。 */
const ANY_PROXY = [
  'const any = new Proxy(function () {}, {',
  '  get: (t, p) => p === Symbol.toPrimitive ? () => "" : p === "then" ? undefined : any,',
  '  apply: () => any,',
  '  construct: () => any,',
  '})',
].join('\n')

/**
 * 必须**用真包**的裸模块名（其余一律走万能桩）。
 *
 * - `react` / `react/*`：图标组件会走 `react/jsx-runtime` 产出真元素，桩掉就验不到形状；
 * - `pele`：渲染判据要拿真库跑一段真 Mermaid（桩掉只能验到「调用发生」，
 *   验不到「图对不对」）。它是纯 ESM、无 native 依赖，Node 直接能加载。
 */
const REAL_PACKAGES = new Set(['react', 'pele'])

export async function resolve(spec, context, next) {
  if (spec.endsWith('.css')) return { url: CSS_STUB, shortCircuit: true }
  // react / pele 必须用真的（见 REAL_PACKAGES）
  if (spec === 'react' || spec.startsWith('react/') || spec === 'pele' || spec.startsWith('pele/')) {
    return next(spec, context)
  }
  const bare = !spec.startsWith('.') && !spec.startsWith('node:') &&
    !spec.startsWith('/') && !spec.startsWith('file:') && !spec.startsWith('stub:')
  if (bare) {
    const names = await namedImportsOf(context.parentURL, spec)
    return { url: 'stub:' + encodeURIComponent(names.join(',')), shortCircuit: true }
  }
  return next(spec, context)
}

export async function load(url, context, next) {
  if (url === CSS_STUB) {
    return { format: 'module', source: 'export default {}', shortCircuit: true }
  }
  if (url.startsWith('stub:')) {
    const names = new Set(decodeURIComponent(url.slice(5)).split(',').filter(Boolean))
    for (const name of ['jsx', 'jsxs', 'jsxDEV', 'Fragment']) names.add(name)
    const source = [
      ANY_PROXY,
      'export default any',
      ...[...names].map((name) => `export const ${name} = any`),
    ].join('\n')
    return { format: 'module', source, shortCircuit: true }
  }
  if (url.endsWith('.tsx')) {
    const source = await readFile(fileURLToPath(url), 'utf8')
    const out = await transformWithOxc(source, url, {
      lang: 'tsx',
      jsx: { runtime: 'automatic' },
      target: 'esnext',
    })
    return { format: 'module', source: out.code, shortCircuit: true }
  }
  return next(url, context)
}

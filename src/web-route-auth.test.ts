/**
 * 路由准入回归（issue #16）：DSH 0.3 起 `webServer.register` 默认 `auth: 'required'`，
 * 不声明匿名就在宿主准入层直接 401，连 dsh-router 自己的 `KeysStore` 门禁都到不了。
 *
 * 所以核心注册的每条路由都必须显式带 `auth: 'anonymous'`。这里用假 ctx 真跑
 * `apply()`，把真正递给宿主 `webServer.register` 的路由对象截下来断言 ——
 * 源码 grep 只能证明「写了字」，证明不了「注册时真的带上了」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply } from './index.ts'

type CapturedRoute = {
  kind: string
  path: string
  handler: unknown
  auth?: string
}

test('★ apply 注册的每条路由都显式声明 auth: anonymous（0.3 默认 required）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshr-route-auth-'))
  // host-version 探测读 profile/node_modules/@deepseek-ai/dsh/package.json
  const pkgDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh', version: '0.3.0-rc.2' }))

  const routes: CapturedRoute[] = []
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    baseUrl: pathToFileURL(dir).href + '/',
    get: () => undefined,
    on: () => () => {},
    provide: () => {},
    emit: () => {},
    inject: () => {},
    effect: (fn: () => void | (() => void)) => { fn() },
    webServer: {
      register(route: CapturedRoute) {
        routes.push(route)
        return () => {}
      },
    },
  }
  apply(ctx as never)

  assert.ok(routes.length > 0, 'apply 应当注册了路由')
  const missing = routes.filter((r) => r.auth !== 'anonymous').map((r) => r.path)
  assert.deepEqual(missing, [],
    `这些路由没有声明 auth: 'anonymous'，在 DSH 0.3 上会默认 required 而 401：${missing.join(', ')}`)

  const health = routes.find((r) => r.path === '/router/api/health')
  assert.ok(health !== undefined, '/router/api/health 应已注册')
  assert.equal(health!.auth, 'anonymous')
  const models = routes.find((r) => r.path === '/v1/models')
  assert.ok(models !== undefined, '/v1/models 应已注册')
  assert.equal(models!.auth, 'anonymous', '/v1/* 自己由 KeysStore 守门，宿主层必须放行')
  const gemini = routes.find((r) => r.path === '/v1beta/models')
  assert.ok(gemini !== undefined && gemini.kind === 'prefix', 'Gemini prefix 路由应已注册')
  assert.equal(gemini!.auth, 'anonymous')
})

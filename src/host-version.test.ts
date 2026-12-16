/**
 * 宿主版本探测测试 —— 锁死那条**版本地板**（>= 0.2.0）。
 *
 * 这条判据现在只有一个用途：**在老宿主上出声**。兼容分叉（三处 `>= 0.1.7`）随
 * 0.2.0 单面编写一起删掉了，所以本测试守的是「低于地板会被判为不支持 → apply 时
 * 打警告」这条报警链，而不是某个功能开关。
 *
 * 地板抬到 0.2.0 的那一刻，0.1.7 从「支持」翻成「不支持」——这条断言就是那次
 * 翻面的记录：谁想再加回 0.1.x 兼容，本测试会先红。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { detectHostVersion, isHostSupported } from './host-version.ts'

/** 造一个「装了指定版本 dsh」的临时 profile，返回它的 file: URL。 */
function profileWithDsh(version: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'dshr-hostver-'))
  if (version !== null) {
    const pkgDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh', version }))
  }
  return pathToFileURL(dir).href + '/'
}

test('读得到版本：detectHostVersion 返回 profile 里装的 dsh 版本', () => {
  assert.equal(detectHostVersion(profileWithDsh('0.1.7-rc.2')), '0.1.7-rc.2')
  assert.equal(detectHostVersion(profileWithDsh('0.2.0-rc.1')), '0.2.0-rc.1')
})

test('地板：>= 0.2.0 才算支持（预发布标识忽略，按前导数字比）', () => {
  for (const v of ['0.2.0-rc.1', '0.2.0', '0.2.1', '1.0.0']) {
    assert.equal(isHostSupported(profileWithDsh(v)), true, v)
  }
})

test('地板之下（0.1.5/0.1.6/0.1.7）判为不支持 —— 会打警告而不是静默走错路径', () => {
  for (const v of ['0.1.5-rc.3', '0.1.6-alpha.2', '0.1.7-rc.2', '0.1.4']) {
    assert.equal(isHostSupported(profileWithDsh(v)), false, v)
  }
})

test('读不到版本 → 判为不支持（无法确认也值得说一声），且不抛', () => {
  // `createRequire(...).resolve` 除了从 profile 向上找，还会走 NODE_PATH 等全局路径
  // （本机启动环境把 NODE_PATH 指到了 DSH store，空 profile 会解析到真实宿主版本）。
  // 「确实读不到」只能在**没有 NODE_PATH 的子进程**里验：Module 的全局搜索路径在进程
  // 启动时就定了，测试进程里临时删 env 不生效。
  const empty = profileWithDsh(null)
  const bad = profileWithDsh('not-a-version')
  const moduleUrl = new URL('./host-version.ts', import.meta.url).href
  const script = `const m = await import(${JSON.stringify(moduleUrl)});` +
    `console.log(JSON.stringify({` +
    `emptyVersion: m.detectHostVersion(${JSON.stringify(empty)}),` +
    `emptySupported: m.isHostSupported(${JSON.stringify(empty)}),` +
    `badSupported: m.isHostSupported(${JSON.stringify(bad)}),` +
    `missingBaseUrlThrew: (() => { try { m.isHostSupported(undefined); return false } catch { return true } })(),` +
    `}))`
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.NODE_PATH
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8' })
  const result = JSON.parse(out) as {
    emptyVersion: string | undefined
    emptySupported: boolean
    badSupported: boolean
    missingBaseUrlThrew: boolean
  }
  assert.equal(result.emptyVersion, undefined)
  assert.equal(result.emptySupported, false)
  assert.equal(result.badSupported, false)
  // baseUrl 缺失（冷启动/单测）→ 回落 ~/.dsh/profiles/web，不抛
  assert.equal(result.missingBaseUrlThrew, false)
  assert.doesNotThrow(() => isHostSupported(undefined))
})

/**
 * 宿主兼容性预检的「门票」——锁死 peerDependencies 里的 DSH 版本范围。
 *
 * DSH 0.3 起（0.4 同样）在启动前跑 `evaluatePluginCompatibility`：不读代码，
 * 只读 package.json，凡是 `@deepseek-ai/dsh` 或 `@deepseek-ai/dsh-*` 的 peer
 * 范围不满足**当前宿主版本**（`semver.satisfies(..., { includePrerelease: true })`），
 * 就把该配置行置为 disabled，`dsh plugin` 安装/更新也会直接拒绝。现象是「装上了、
 * 面板没有、路由不注册」，日志里只有一行 stderr 警告，很容易当成插件坏了。
 *
 * 0.4.0-rc.1 的接口（`webServer.register` 的 `auth`、`llm.register*`、slots、
 * `systemPrompt.section`）都与 0.3 兼容，代码不需要分叉；唯一要改的就是这张门票。
 * 这里按宿主规则复算一遍，防止以后升级 DSH 时又漏改声明。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

interface Version {
  nums: readonly [number, number, number]
  pre: readonly string[]
}

function parseVersion(raw: string): Version | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(raw.trim())
  if (m === null) return undefined
  return {
    nums: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] === undefined ? [] : m[4].split('.'),
  }
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    if (a.nums[i] !== b.nums[i]) return a.nums[i]! - b.nums[i]!
  }
  // 没有预发布标识的版本比同数字的预发布版大；标识逐段比较（数字段按数值比）。
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) return Number(x) - Number(y)
    if (nx !== ny) return nx ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

/**
 * 只覆盖本插件声明的形状：`^0.x.y[-pre]`（用 `||` 连接）。
 * `^0.4.0-rc.1` 展开为 `>=0.4.0-rc.1 <0.5.0-0`；宿主的 includePrerelease
 * 允许同 major.minor.patch 的预发布版进入范围，否则范围里只有稳定版。
 */
function satisfies(version: string, range: string): boolean {
  const v = parseVersion(version)
  if (v === undefined) return false
  return range.split('||').some((part) => {
    const m = /^\^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(part.trim())
    if (m === null) return false
    const low = parseVersion(`${m[1]}.${m[2]}.${m[3]}${m[4] === undefined ? '' : `-${m[4]}`}`)!
    const major = Number(m[1])
    const minor = Number(m[2])
    const highRaw = major > 0 ? `${major + 1}.0.0-0` : `0.${minor + 1}.0-0`
    const high = parseVersion(highRaw)!
    if (compare(v, low) < 0 || compare(v, high) >= 0) return false
    if (v.pre.length === 0) return true
    // semver 的 includePrerelease：预发布版只允许落在「同数字段」的比较器上。
    return low.pre.length > 0
      && v.nums[0] === low.nums[0] && v.nums[1] === low.nums[1] && v.nums[2] === low.nums[2]
  })
}

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  peerDependencies?: Record<string, string>
}

/** 宿主判定会看的 peer：只有 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-*`。 */
const dshPeers = Object.entries(manifest.peerDependencies ?? {})
  .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))

test('每个 dsh peer 都声明了本插件真正用到的宿主包', () => {
  assert.deepEqual(dshPeers.map(([name]) => name).sort(), [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-settings',
    '@deepseek-ai/dsh-system-prompt',
  ])
})

test('每个 dsh peer 都覆盖 DSH 0.4.0-rc.1（否则宿主预检会静默禁用整包）', () => {
  for (const [name, range] of dshPeers) {
    assert.equal(satisfies('0.4.0-rc.1', range), true, `${name}: ${range}`)
  }
})

test('兼容性判定自身：范围形状、预发布与 0.x 天花板', () => {
  assert.equal(satisfies('0.4.0-rc.1', '^0.2.0-rc.2 || ^0.3.0-rc.2'), false)
  assert.equal(satisfies('0.4.0-rc.1', '^0.2.0-rc.2 || ^0.3.0-rc.2 || ^0.4.0-rc.1'), true)
  assert.equal(satisfies('0.4.0', '^0.4.0-rc.1'), true)
  assert.equal(satisfies('0.4.1', '^0.4.0-rc.1'), true)
  assert.equal(satisfies('0.5.0-rc.1', '^0.4.0-rc.1'), false)
  assert.equal(satisfies('0.4.0-rc.0', '^0.4.0-rc.1'), false)
})

/**
 * /v1/models 目录 → /v1/chat/completions 直调的端到端判据。
 *
 * 目录里出现的 id 必须能**原样**当 req.model 用：用别名反查供应商、精准命中，
 * 而不是让「发现模型 → 使用模型」在第一步就 503。判据只看真实调用次数、
 * 插件收到的模型名与响应状态，不看源码文本或 JSON 快照。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import { Router } from './index.ts'
import type { ModelInfo } from './types.ts'
import { AccountPool } from './account-pool.ts'
import type { AccountPool as Pool } from './account-pool.ts'
import type { ChatOnceResult, SupplierAccountNow, SupplierStatusNow } from '../suppliers/contract.ts'

interface Spy {
  calls: number
  seen: string[]
  s: {
    id: string
    name: string
    priority: number
    pool: Pool
    status: () => SupplierStatusNow
    listModels: () => Promise<ModelInfo[]>
    modelsWithEnabled: () => Promise<Array<ModelInfo & { enabled: boolean }>>
    getAlias: () => string
    customModelIds: () => string[]
    accounts: () => SupplierAccountNow[]
    chatOnce: (uid: string, lv: string, req: { rawBody: string }) => Promise<ChatOnceResult>
    dispose: () => void
  }
}

/** 带探针的供应商：自定义模型是裸 id，插件按自己的 alias 剥第一段后认模型。 */
function spy(id: string, alias: string, custom: string): Spy {
  let calls = 0
  const seen: string[] = []
  return {
    get calls() { return calls },
    seen,
    s: {
      id, name: id, priority: 0, pool: new AccountPool(),
      status: () => ({ id, name: id, accounts: [{ uid: `${id}-u1`, credits: 0, state: 'ok' }] }),
      listModels: async () => [],
      modelsWithEnabled: async () => [],
      getAlias: () => alias,
      customModelIds: () => [custom],
      accounts: () => [{ uid: `${id}-u1`, credits: 0, state: 'ok' }],
      chatOnce: async (_uid, _lv, req) => {
        calls += 1
        const m = (JSON.parse(req.rawBody) as { model?: string }).model ?? ''
        seen.push(m) // 核心原样传全名；剥前缀是插件自己的事
        const base = m.startsWith(`${alias}/`) ? m.slice(alias.length + 1) : m
        if (base !== custom) return { ok: false, state: 'no_such_model', message: `unknown model ${m}` }
        return { ok: true, status: 200, body: '{"ok":1}' }
      },
      dispose: () => {},
    },
  }
}

function add(router: Router, s: unknown): void {
  router.add(s as Parameters<Router['add']>[0])
}

/** 记录写出的状态码与 body（503 全灭与成功响应都在这里分得开）。 */
function fakeRes(): { res: ServerResponse; state: { status: number; body: string } } {
  const state = { status: 0, body: '' }
  const res = {
    writeHead(code: number): unknown { state.status = code; return undefined },
    end(b?: Uint8Array | string): unknown {
      if (b !== undefined) state.body += typeof b === 'string' ? b : new TextDecoder().decode(b)
      return undefined
    },
    write(): boolean { return true },
    once(): unknown { return undefined },
    removeListener(): unknown { return undefined },
    destroy(): unknown { return undefined },
  } as unknown as ServerResponse
  return { res, state }
}

function reqWith(model: string) {
  return { model, stream: false, rawBody: JSON.stringify({ model, messages: [] }) }
}

test('★ 目录里的自定义模型 id 原样直调：精准命中目标供应商，不是 503', async () => {
  const router = new Router('')
  const a = spy('supA', 'aaa', 'a-custom')
  const b = spy('supB', 'bbb', 'b-custom')
  add(router, a.s); add(router, b.s)

  const models = await router.listModels()
  // 目录只能给 alias/model 全名：裸 id 与组合存储格式都不能漏给客户端
  assert.equal(models.some((m) => m.id === 'b-custom'), false, '裸 id 不该进目录')
  assert.equal(models.some((m) => m.id.includes(',')), false, '组合存储格式不该进目录')
  const picked = models.find((m) => m.id === 'bbb/b-custom')?.id
  assert.equal(picked, 'bbb/b-custom', '目录必须给出 alias/model 全名')

  const { res, state } = fakeRes()
  await router.chatCompletions(reqWith(picked!), res)

  assert.equal(state.status, 200, `目录给的 id 直调不该失败（实际 ${state.status} ${state.body}）`)
  assert.notEqual(state.status, 503, '不能是「所有供应商不可用」')
  assert.equal(b.calls, 1, '目标供应商被调用一次')
  assert.equal(a.calls, 0, '别名唯一，不该误命中别的供应商')
  assert.deepEqual(b.seen, ['bbb/b-custom'], '核心原样把 alias/model 全名交给插件')
})

/**
 * 全灭出口的语义 —— 「为什么失败」必须在错误消息与状态码里说得清。
 *
 * 三件事各自对应一个真实会坏的点：
 *
 *   1. **503 必须带原因**（issue #14 的用户看到的只有一句
 *      `combo "deepseek": all models unavailable`）。他分不清是额度用完、
 *      冷却中，还是模型名写错 —— 于是既不知道该等、还是该改配置。
 *   2. **状态码说性质**。不可路由的名字与「请求被上游拒」是确定性失败
 *      （重发一万次同一个答案），只有「账号都在冷却/额度用完」才是 503。
 *      把所有失败压成 503 = 让客户端白等白重试（horizon-one 427a3f0 的判据：
 *      重试永远不会成功的东西不该说成「暂不可用」）。
 *   3. **`bad_request` 换号、不换模型、不冷号**。一个号拒收不代表下一个号
 *      也拒 —— WorkBuddy 11128 的实测（horizon-one d5c3514）：同一份 body 在
 *      k8661 上被拒，在 cb-7/cb-16/cb-11/cb-5/cb-14 上全部 200。旧行为把一条
 *      腿判死，等于把一个号的局部闸门放大成「这个模型谁都别用」——issue #14
 *      的组合全灭正是这条链的终点。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import { Router } from './index.ts'
import type { ModelInfo } from './types.ts'
import { AccountPool } from './account-pool.ts'
import type { AccountPool as Pool } from './account-pool.ts'
import type { AccountState, ChatOnceResult, SupplierAccountNow, SupplierStatusNow } from '../suppliers/contract.ts'
import { outboundSink } from '../protocol/entry.ts'

/** 记录写出的状态行与 body（判定「客户端最后拿到什么」的唯一依据）。 */
function captureRes(): { res: ServerResponse; status: () => number; body: () => string } {
  let status = 0
  let body = ''
  const text = (b: unknown): string =>
    b instanceof Uint8Array ? new TextDecoder().decode(b) : String(b)
  const res = {
    writeHead(code: number): unknown { status = code; return undefined },
    write(chunk?: unknown): boolean { if (chunk !== undefined) body += text(chunk); return true },
    end(chunk?: unknown): unknown { if (chunk !== undefined) body += text(chunk); return undefined },
    once(): unknown { return undefined },
    removeListener(): unknown { return undefined },
    destroy(): unknown { return undefined },
  } as unknown as ServerResponse
  return { res, status: () => status, body: () => body }
}

interface Fake {
  s: {
    id: string
    name: string
    priority: number
    pool: Pool
    status: () => SupplierStatusNow
    listModels: () => Promise<ModelInfo[]>
    getAlias: () => string
    accounts: () => SupplierAccountNow[]
    chatOnce: (uid: string, lv: string, req: { rawBody: string }) => Promise<ChatOnceResult>
    dispose: () => void
  }
}

/**
 * 假供应商：账号池内容与 chatOnce 行为都由调用方给。
 *
 * `accounts: []` 造无账号供应商（走另一条失败分支：它没有池，只有一次上游调用）。
 */
function supplier(id: string, uids: string[], chatOnce: Fake['s']['chatOnce'], alias = id): Fake {
  const accounts: SupplierAccountNow[] = uids.map((uid) => ({ uid, credits: 0, state: 'ok' as const }))
  return {
    s: {
      id, name: id, priority: 0, pool: new AccountPool(id),
      status: () => ({ id, name: id, accounts }),
      listModels: async () => [],
      getAlias: () => alias,
      accounts: () => accounts,
      chatOnce,
      dispose: () => {},
    },
  }
}

function reqWith(model: string): { model: string; stream: boolean; rawBody: string } {
  return { model, stream: false, rawBody: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }) }
}

/** 永远以同一个状态失败的 chatOnce。 */
function always(state: AccountState, message: string): Fake['s']['chatOnce'] {
  return async () => ({ ok: false, state, message })
}

/* ------------------------------------------------------------------ */
/* 1. 503 必须带原因                                                  */
/* ------------------------------------------------------------------ */

test('组合全灭：消息里带出每条腿的真实失败，不是一句 all models unavailable', async () => {
  const router = new Router('')
  // 两条腿，两种完全不同的失败：一条额度用完、一条限流。用户要能一眼分开。
  router.add(supplier('alpha', ['a1'], always('quota', 'Your requests have exceeded the quota.')).s as never)
  router.add(supplier('beta', ['b1'], always('rate_limit', '429 Too Many Requests')).s as never)
  assert.equal(router.createCombo('mix', ['alpha,m1', 'beta,m2']).ok, true)

  const cap = captureRes()
  await router.chatCompletions(reqWith('mix'), cap.res)

  assert.equal(cap.status(), 503, '账号都在冷却/额度用完 → 503（等一会儿可能就好）')
  const body = JSON.parse(cap.body()) as { error: { message: string; code: string } }
  assert.equal(body.error.code, 'no_healthy_supplier', '503 的信封 code 不变（adapter 认的正是这一对）')
  assert.match(body.error.message, /alpha,m1/, '第一条腿要点名')
  assert.match(body.error.message, /beta,m2/, '第二条腿要点名')
  assert.match(body.error.message, /quota/, '额度用完要写出来')
  assert.match(body.error.message, /exceeded the quota/, '上游原话要带出来（用户能据此判断要不要充值）')
  assert.match(body.error.message, /rate_limit/, '限流要写出来（等一会儿就好，与额度用完不同）')
})

test('单供应商全灭：带出账号池自己的判断（都在冷却/额度用完），不是一句 all accounts unavailable', async () => {
  const router = new Router('')
  router.add(supplier('alpha', ['a1'], always('quota', 'no quota left')).s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('alpha/m1'), cap.res)

  assert.equal(cap.status(), 503)
  const body = JSON.parse(cap.body()) as { error: { message: string } }
  assert.match(body.error.message, /alpha\/m1/, '要说是哪个模型')
  assert.match(body.error.message, /quota|no quota left/, `要说真因，实际：${body.error.message}`)
})

test('★ 一个号都没选出来（插件报额度用完/凭证失效）时，消息要说「都在冷却或不可用」', async () => {
  // 这条路径与上一条不同：pick() 直接返回 undefined，一次 chatOnce 都没发生，
  // trace 里自然没有任何上游原话。不补一句账号池的判断，用户看到的就只有
  // `all accounts unavailable` —— 又一次「说不出原因」。
  const router = new Router('')
  const blocked = supplier('alpha', [], always('quota', 'unused'))
  blocked.s.accounts = () => [{ uid: 'broke', credits: 0, state: 'quota' }]
  blocked.s.status = () => ({ id: 'alpha', name: 'alpha', accounts: blocked.s.accounts() })
  router.add(blocked.s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('alpha/m1'), cap.res)

  assert.equal(cap.status(), 503, '额度用完的号一个都选不出来 → 503（等充值/等冷却）')
  const body = JSON.parse(cap.body()) as { error: { message: string } }
  assert.match(body.error.message, /冷却|不可用/, `要说明「没有可选的号」，实际：${body.error.message}`)
})

test('无账号供应商全灭：同样带出上游原话，不是空原因', async () => {
  const router = new Router('')
  router.add(supplier('free', [], always('unavailable', 'service offline')).s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('free/m1'), cap.res)

  assert.equal(cap.status(), 503, '上游服务下线 = 稍后再试')
  assert.match(JSON.parse(cap.body()).error.message, /service offline/)
})

/* ------------------------------------------------------------------ */
/* 2. 确定性失败给 400，不给 503                                      */
/* ------------------------------------------------------------------ */

test('★ 缺供应商前缀的裸模型名 → 400 invalid_model（不是 503）', async () => {
  const router = new Router('')
  router.add(supplier('alpha', ['a1'], always('quota', 'x')).s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('m1'), cap.res)

  assert.equal(cap.status(), 400, '模型名不可路由，重发永远不会成功——503 会让客户端白等白重试')
  const body = JSON.parse(cap.body()) as { error: { code: string; message: string } }
  assert.equal(body.error.code, 'invalid_model')
  assert.match(body.error.message, /缺供应商前缀/, '要说清该怎么改')
})

test('★ 组合里的供应商不存在 / 已关闭 → 400 invalid_model，并点名是哪一个', async () => {
  const router = new Router('')
  router.add(supplier('alpha', ['a1'], always('quota', 'x')).s as never)
  assert.equal(router.createCombo('ghosty', ['ghost,m1']).ok, true)

  const cap = captureRes()
  await router.chatCompletions(reqWith('ghosty'), cap.res)

  assert.equal(cap.status(), 400)
  const body = JSON.parse(cap.body()) as { error: { code: string; message: string } }
  assert.equal(body.error.code, 'invalid_model')
  assert.match(body.error.message, /ghost/, '要点名不存在的供应商')
  assert.match(body.error.message, /不存在/, '「不存在」与「已关闭」要分开说')
})

test('★ 两条腿都报上游 400：客户端拿到 4xx + 上游原话，不是 503（issue #14 的形状）', async () => {
  // 用户实际遇到的那一串：Codex 的 /v1/responses 请求体里 messages 混进 null，
  // 每个供应商都用 bad_request 拒收。旧行为：逐腿判死 → 503 all models unavailable，
  // 用户以为是服务坏了，去反复重试 / 找额度问题，而真因是他自己请求体的形状。
  const router = new Router('')
  router.add(supplier('alpha', ['a1'], always('bad_request', 'messages[2] is null')).s as never)
  router.add(supplier('beta', ['b1'], always('bad_request', 'invalid payload: null item')).s as never)
  assert.equal(router.createCombo('deepseek', ['alpha,m1', 'beta,m1']).ok, true)

  const cap = captureRes()
  await router.chatCompletions(reqWith('deepseek'), cap.res)

  assert.notEqual(cap.status(), 503, '同一个非法请求体，重试永远不会成功——503 在撒谎')
  assert.equal(cap.status(), 400, '请求本身被上游拒 → 4xx')
  const body = JSON.parse(cap.body()) as { error: { code: string; message: string } }
  assert.equal(body.error.code, 'invalid_request', 'code 要与状态码一致，且能表达「请求的问题」')
  assert.match(body.error.message, /messages\[2\] is null/, `上游原话必须带出来（用户才能自救），实际：${body.error.message}`)
  assert.match(body.error.message, /alpha,m1/, '第一条腿点名')
  assert.match(body.error.message, /beta,m1/, '第二条腿点名')
})

test('混合失败时确定性失败优先：一条腿在冷却、一条腿说请求非法 → 400 而不是 503', async () => {
  // 若按「最后一条腿」或「任一腿可用即 503」的懒办法，用户会被 503 挡住，
  // 永远看不到「你的请求体是坏的」这句唯一能让他自救的话。
  const router = new Router('')
  router.add(supplier('alpha', ['a1'], always('rate_limit', '429')).s as never)
  router.add(supplier('beta', ['b1'], always('bad_request', 'messages[2] is null')).s as never)
  assert.equal(router.createCombo('mixed', ['alpha,m1', 'beta,m1']).ok, true)

  const cap = captureRes()
  await router.chatCompletions(reqWith('mixed'), cap.res)

  assert.equal(cap.status(), 400)
  assert.equal((JSON.parse(cap.body()) as { error: { code: string } }).error.code, 'invalid_request')
  assert.match(JSON.parse(cap.body()).error.message, /messages\[2\] is null/)
  assert.match(JSON.parse(cap.body()).error.message, /429/, '另一条腿的原因也要留着（不是只留结论）')
})

test('★ 顺序反过来也一样：确定性失败的腿在前面，最后一条腿在冷却 → 仍是 400', async () => {
  // 判据必须是「这一批失败里有没有确定性失败」，不是「最后一条腿怎么说」。
  // 按最后一条腿决定的话，同一个坏请求体在某些组合顺序下会被说成 503，
  // 用户于是被引去等冷却，而真因一直躺在第一条腿的消息里。
  const router = new Router('')
  router.add(supplier('alpha', ['a1'], always('bad_request', 'messages[2] is null')).s as never)
  router.add(supplier('beta', ['b1'], always('quota', 'no credits left')).s as never)
  assert.equal(router.createCombo('mixed2', ['alpha,m1', 'beta,m1']).ok, true)

  const cap = captureRes()
  await router.chatCompletions(reqWith('mixed2'), cap.res)

  assert.equal(cap.status(), 400, `确定性失败压在「暂不可用」前面（实际 ${cap.status()}）`)
  assert.equal((JSON.parse(cap.body()) as { error: { code: string } }).error.code, 'invalid_request')
  assert.match(JSON.parse(cap.body()).error.message, /no credits left/, '后一条腿的原因仍要留着')
})

test('no_such_model 也是确定性失败 → 400 invalid_model，不是 503', async () => {
  const router = new Router('')
  router.add(supplier('alpha', ['a1'], always('no_such_model', 'unknown model "m1"')).s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('alpha/m1'), cap.res)

  assert.equal(cap.status(), 400, '这个供应商不服务这个模型名 = 改配置就好，不是「稍后重试」')
  assert.equal((JSON.parse(cap.body()) as { error: { code: string } }).error.code, 'invalid_model')
})

/* ------------------------------------------------------------------ */
/* 3. bad_request 换号、不冷号、不判死整条腿                          */
/* ------------------------------------------------------------------ */

test('★ bad_request 换下一个号：同一个号拒收，下一个号正常服务（不判死整条腿）', async () => {
  const router = new Router('')
  const seen: string[] = []
  router.add(supplier('alpha', ['refuser', 'server'], async (uid) => {
    seen.push(uid)
    if (uid === 'refuser') return { ok: false, state: 'bad_request', message: '11128 channel reject' }
    return { ok: true, status: 200, body: '{"choices":[{"message":{"content":"served"}}]}' }
  }).s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('alpha/m1'), cap.res)

  assert.equal(cap.status(), 200, `第二个号必须有机会服务（实际 ${cap.status()} ${cap.body()}）`)
  assert.deepEqual(seen, ['refuser', 'server'], '拒收的号试过之后要轮到下一个号')
  assert.match(cap.body(), /served/)
})

test('★ bad_request 不冷号：拒收过的号对下一个请求仍然可用', async () => {
  // 请求级语义：状态说的是请求，不是账号健康。冷掉健康号 = 下一个请求少一个号可用。
  const router = new Router('')
  const seen: string[] = []
  router.add(supplier('alpha', ['a1'], async (uid) => {
    seen.push(uid)
    return { ok: false, state: 'bad_request', message: '11128 channel reject' }
  }).s as never)

  await router.chatCompletions(reqWith('alpha/m1'), captureRes().res)
  await router.chatCompletions(reqWith('alpha/m1'), captureRes().res)

  assert.deepEqual(seen, ['a1', 'a1'], '同一个号第二次仍要被选中（没被冷掉）')
})

test('bad_request 的 noteFailure 不退化：既不冷却也不计数', async () => {
  const router = new Router('')
  const pool = new AccountPool('alpha')
  router.add({
    ...supplier('alpha', ['a1'], async () => ({ ok: false, state: 'bad_request', message: 'reject' })).s,
    pool,
  } as never)

  await router.chatCompletions(reqWith('alpha/m1'), captureRes().res)

  const [acc] = pool.decorate([{ uid: 'a1', credits: 0, state: 'ok' }], 'a1')
  assert.equal(acc?.cooling, false, '请求级拒绝不许把号标成冷却')
  assert.equal(acc?.err_count, 0, '也不许计数（攒够阈值会冷号）')
})

test('no_such_model 保持整条腿判死：换号是白打上游', async () => {
  const router = new Router('')
  const seen: string[] = []
  router.add(supplier('alpha', ['a1', 'a2', 'a3'], async (uid) => {
    seen.push(uid)
    return { ok: false, state: 'no_such_model', message: 'unknown model "m1"' }
  }).s as never)

  await router.chatCompletions(reqWith('alpha/m1'), captureRes().res)

  assert.deepEqual(seen, ['a1'], '「这个供应商没这个模型」对每个号都是同一个答案，试第二个纯属白打')
})

test('bad_request 之后预算耗尽：失败性质不被改写成 transport（400 不能变成 503）', async () => {
  // 首字节预算到点的收尾以前无条件把 lastError 覆盖成 first-byte budget exhausted，
  // 那会把「请求被上游拒」说成「上游停摆」——两个完全不同的下一步动作。
  //
  // 预算取 100ms、每次调用耗 60ms：**至少有一个号试过并说了 bad_request**，之后
  // 预算才耗尽。这是有意的——若预算在任何号被试之前就到点，我们手里一条证据
  // 都没有，那时说「稍后重试」（503）才是诚实的，那条路径另有一条判据守着。
  const router = new Router('', undefined, undefined, { firstByteBudgetMs: 100 })
  const seen: string[] = []
  router.add(supplier('alpha', ['a1', 'a2', 'a3', 'a4'], async (uid) => {
    seen.push(uid)
    await new Promise((r) => setTimeout(r, 60))
    return { ok: false, state: 'bad_request', message: 'messages[2] is null' }
  }).s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('alpha/m1'), cap.res)

  assert.ok(seen.length >= 1, '前提：至少一个号试过（否则这条判据测的是另一条路径）')
  assert.ok(seen.length < 4, `前提：预算在中途耗尽，没试完全部号（实际试了 ${seen.length} 个）`)
  assert.equal(cap.status(), 400, `预算耗尽只说明「不再试剩下的号」，不改变失败性质（实际 ${cap.status()}）`)
  assert.match(JSON.parse(cap.body()).error.message, /messages\[2\] is null/, '上游原话要留住')
})

test('预算在任何号被试之前就耗尽 → 一条证据都没有，这时只能是 503（不许猜成 400）', async () => {
  // 与上一条互为对照面：手里没有上游的任何答案时，替它断言「你的请求体非法」
  // 就是假话。这条路径存在的意义是让上一条的断言不至于靠「先试过一个号」这个
  // 隐含前提偷偷成立。
  const router = new Router('', undefined, undefined, { firstByteBudgetMs: 0 })
  const seen: string[] = []
  router.add(supplier('alpha', ['a1'], async (uid) => {
    seen.push(uid)
    return { ok: false, state: 'bad_request', message: 'never reached' }
  }).s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('alpha/m1'), cap.res)

  assert.deepEqual(seen, [], '前提：预算为 0，一个号都没试')
  assert.equal(cap.status(), 503, '没有证据 = 「说不清」，不是「请求非法」')
})

/* ------------------------------------------------------------------ */
/* 4. 端到端：Router → 协议出口 → 客户端最终拿到的字节                */
/* ------------------------------------------------------------------ */

/**
 * 客户端是 Codex（`/v1/responses`）时的形状。
 *
 * 这条判据必须端到端跑：issue #14 的错误就是**在这条链的最后一跳**被换掉的
 * ——Router 写对了 503 + `no_healthy_supplier`，`entry.ts` 的翻译层把它盖成
 * 502 + `upstream_error`。只测 Router 或只测翻译层都抓不住。
 */
test('★ 端到端（/v1/responses）：两条腿都报上游 400 → 客户端拿到 4xx + 上游原话，不是 503', async () => {
  const router = new Router('')
  router.add(supplier('alpha', ['a1'], always('bad_request', 'messages[2] is null')).s as never)
  router.add(supplier('beta', ['b1'], always('bad_request', 'invalid payload: null item')).s as never)
  assert.equal(router.createCombo('deepseek', ['alpha,m1', 'beta,m2']).ok, true)

  const cap = captureRes()
  const sink = outboundSink('responses', 'deepseek', cap.res)
  await router.chatCompletions(reqWith('deepseek'), cap.res, sink)

  assert.notEqual(cap.status(), 503, 'issue #14 的原症状：用户被一句 all models unavailable 挡住')
  assert.equal(cap.status(), 400, '同一个非法请求体重发一万次都不会成功，属于调用方的错')
  const body = JSON.parse(cap.body()) as { error: { code: string; message: string } }
  assert.equal(body.error.code, 'invalid_request', 'code 不许在出口被换成 upstream_error')
  assert.match(body.error.message, /messages\[2\] is null/, '上游原话必须送到客户端（用户据此改请求体）')
  assert.match(body.error.message, /invalid payload: null item/, '另一条腿的原话也要在（不是只留一条）')
})

test('★ 端到端（/v1/responses）：账号都在冷却 → 客户端拿到 503 + no_healthy_supplier + 原因', async () => {
  const router = new Router('')
  router.add(supplier('alpha', ['a1'], always('quota', 'no credits left')).s as never)

  const cap = captureRes()
  const sink = outboundSink('responses', 'alpha/m1', cap.res)
  await router.chatCompletions(reqWith('alpha/m1'), cap.res, sink)

  assert.equal(cap.status(), 503, '等一会儿可能就好 → 503（这一条是唯一该用 503 的）')
  const body = JSON.parse(cap.body()) as { error: { code: string; message: string } }
  assert.equal(body.error.code, 'no_healthy_supplier', 'STATUS 与 code 必须同时到客户端')
  assert.match(body.error.message, /no credits left/, '原因要到客户端，否则用户只能猜')
})

test('空组合（一个模型都没有）→ 400 invalid_model：这是配置问题，不是服务故障', async () => {
  // 走的是「一条腿都没试过」的分支。按「没有失败 = 说不清 = 503」的懒办法，
  // 用户会看着一个空组合去等冷却；实际是他自己没往组合里加模型。
  const router = new Router('')
  router.add(supplier('alpha', ['a1'], always('quota', 'x')).s as never)
  ;(router as unknown as { customCombos: Array<{ id: string; name: string; models: string[] }> })
    .customCombos.push({ id: 'empty', name: 'empty', models: [] })

  const cap = captureRes()
  await router.chatCompletions(reqWith('empty'), cap.res)

  assert.equal(cap.status(), 400)
  assert.equal((JSON.parse(cap.body()) as { error: { code: string } }).error.code, 'invalid_model')
  assert.match(JSON.parse(cap.body()).error.message, /没有任何模型/)
})

/* ------------------------------------------------------------------ */
/* 5. 一条腿内多个号给出不同答案时，结论与原因都不许被最后一个号带走   */
/* ------------------------------------------------------------------ */

test('★ 腿内一个号拒收、另一个号额度用完 → 不能断言「你的请求体是坏的」', async () => {
  // bad_request 的判定可以绑定在号上（WorkBuddy 11128 实测）：a1 被自己的渠道闸
  // 挡住，a2 根本没读到 body 就因额度出局，这两件事合起来**不能**证明请求体非法。
  // 结论只能是「稍后可能好」（503），但 a1 的原话必须留在消息里当线索。
  const router = new Router('')
  router.add(supplier('alpha', ['a1', 'a2'], async (uid) => uid === 'a1'
    ? { ok: false, state: 'bad_request', message: 'channel reject 11128' }
    : { ok: false, state: 'quota', message: 'no credits left' }).s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('alpha/m1'), cap.res)

  assert.equal(cap.status(), 503, '「一个号拒收」不等于「请求非法」，别替上游下结论')
  const message = (JSON.parse(cap.body()) as { error: { message: string } }).error.message
  assert.match(message, /channel reject 11128/, 'a1 的原话仍要留着（那是唯一能查下去的线索）')
  assert.match(message, /no credits left/, 'a2 的原因也要在（不是只留最后一个）')
})

test('★ 腿内每个号都拒收同一个请求体 → 400 invalid_request（这是 issue #14 的形状）', async () => {
  const router = new Router('')
  router.add(supplier('alpha', ['a1', 'a2'], async (uid) =>
    ({ ok: false, state: 'bad_request', message: `messages[2] is null (${uid})` })).s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('alpha/m1'), cap.res)

  assert.equal(cap.status(), 400, '整条腿的号都拒收 → 就是请求体的问题，重发永远不会成功')
  const message = (JSON.parse(cap.body()) as { error: { message: string } }).error.message
  assert.match(message, /a1/, '每个号的原话都要在（才能看出是同一个原因）')
  assert.match(message, /a2/, '第二个号的也要在')
  assert.match(message, /messages\[2\] is null/)
})

test('★ bad_request 换号成功：前面的拒收不进最终结论（请求成功就不提失败）', async () => {
  const router = new Router('')
  router.add(supplier('alpha', ['a1', 'a2'], async (uid) => uid === 'a1'
    ? { ok: false, state: 'bad_request', message: 'channel reject' }
    : { ok: true, status: 200, body: '{"choices":[{"message":{"content":"ok"}}]}' }).s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('alpha/m1'), cap.res)

  assert.equal(cap.status(), 200)
  assert.doesNotMatch(cap.body(), /channel reject/, '成功的响应里不该出现中间那次失败')
})

test('★ 顺序敏感：先用完额度的号、后被拒 → 仍不能断言请求非法（结论不跟最后一个号走）', async () => {
  // 与「a1 拒收、a2 额度用完」是同一件事的另一种顺序，结论必须相同 —— 若按
  // 「最后一个号怎么说」收口，这一条会变成 400，而同一条请求换个号的排列顺序
  // 就换一个状态码，那是最难查的一类不一致。
  const router = new Router('')
  router.add(supplier('alpha', ['a1', 'a2'], async (uid) => uid === 'a1'
    ? { ok: false, state: 'quota', message: 'no credits left' }
    : { ok: false, state: 'bad_request', message: 'channel reject 11128' }).s as never)

  const cap = captureRes()
  await router.chatCompletions(reqWith('alpha/m1'), cap.res)

  assert.equal(cap.status(), 503, '没读到 body 的号也出局了，不能替上游断言请求非法')
  const message = (JSON.parse(cap.body()) as { error: { message: string } }).error.message
  assert.match(message, /no credits left/, '两个号的原因都要在')
  assert.match(message, /channel reject 11128/, '顺序不该让某条原因消失')
})

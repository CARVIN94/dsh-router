/**
 * 错误信封在**出境**这一层不许被改写。
 *
 * 事故（GitHub issue CARVIN94/dsh-router#14）：Codex 发 `/v1/responses`，客户端
 * 收到的是 `{"error":{"message":"combo \"deepseek\": all models unavailable",
 * "code":"upstream_error"}}` —— 而 Router 写出去的 code 是
 * `no_healthy_supplier`。`errBody` 把它换成了写死的 `upstream_error`，顺带
 * 把 503 一起盖成 502。两个后果：
 *
 *   - 用户与 `llm/adapter.ts` 的 `isDeterministicRouterError`（只认
 *     503 + `no_healthy_supplier`）都读不到「这是确定性失败，别重试」；
 *   - 4xx 类确定性失败（`invalid_request` / `invalid_model`）在跨界后看起来
 *     与「上游抽风」一模一样，用户照着 502/503 反复重试，而重试永远不会成功。
 *
 * 判据只认「客户端最终拿到的字节」，不认中间实现。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { outboundSink } from './entry.ts'
import type { ProtocolId } from './types.ts'

const enc = new TextEncoder()

function captureRes(): {
  res: Record<string, unknown>
  status: () => number
  body: () => string
} {
  let status = 0
  const chunks: string[] = []
  const text = (b: unknown): string =>
    typeof b === 'string' ? b : b instanceof Uint8Array ? new TextDecoder().decode(b) : String(b)
  const self: Record<string, unknown> = {
    writeHead(code: number): unknown { status = code; return self },
    flushHeaders(): void {},
    write(b: unknown): boolean { chunks.push(text(b)); return true },
    end(b?: unknown): void { if (b !== undefined) chunks.push(text(b)) },
    on(): unknown { return self },
    once(): unknown { return self },
    removeListener(): void {},
    destroy(): void {},
  }
  return { res: self, status: () => status, body: () => chunks.join('') }
}

/** 按 Router 的真实写法（head + 一次 end）走一遍非 chat 出口。 */
function viaSink(protocol: ProtocolId, status: number, envelope: unknown): { status: number; body: string } {
  const cap = captureRes()
  const sink = outboundSink(protocol, 'test-model', cap.res as never)
  sink.head?.(status, { 'content-type': 'application/json; charset=utf-8' })
  sink.write(enc.encode(JSON.stringify(envelope)))
  sink.end()
  return { status: cap.status(), body: cap.body() }
}

const NO_HEALTHY = { error: { message: 'combo "deepseek": all models unavailable (deepseek,m1: quota: no credits)', type: 'api_error', code: 'no_healthy_supplier' } }
const INVALID_REQUEST = { error: { message: 'combo "deepseek": all models unavailable (deepseek,m1: bad_request: messages[2] is null)', type: 'api_error', code: 'invalid_request' } }

test('★ responses 出口：503 + no_healthy_supplier 原样到客户端（状态码与 code 都不许被换）', () => {
  const out = viaSink('responses', 503, NO_HEALTHY)

  assert.equal(out.status, 503, 'Router 已经决定了 503，翻译层不许改成 502')
  const body = JSON.parse(out.body) as { error: { code: string; message: string } }
  assert.equal(body.error.code, 'no_healthy_supplier', 'code 被抹掉就是 issue #14 的复现')
  assert.match(body.error.message, /quota/, '原因要一起过去')
})

test('★ responses 出口：400 + invalid_request 的 code 也保留（与 503 必须可区分）', () => {
  // 两者在跨界后若长得一样，客户端就没法区分「等一会儿」与「改请求」——
  // 而 issue #14 的根因正是用户被引导去重试一个永远不会成功的请求。
  const out = viaSink('responses', 400, INVALID_REQUEST)

  assert.equal(out.status, 400, '确定性失败不许变成 503')
  const body = JSON.parse(out.body) as { error: { code: string; message: string } }
  assert.equal(body.error.code, 'invalid_request')
  assert.match(body.error.message, /messages\[2\] is null/, '上游原话必须到客户端')
})

test('chat 协议走同一层时也保留 code（不是只有 responses 特殊）', () => {
  const out = viaSink('chat', 503, NO_HEALTHY)
  assert.equal(out.status, 503)
  assert.equal((JSON.parse(out.body) as { error: { code: string } }).error.code, 'no_healthy_supplier')
})

test('Gemini 出口：error.code 镜像真实状态码，不是写死的 502', () => {
  const out = viaSink('gemini', 503, NO_HEALTHY)
  const body = JSON.parse(out.body) as { error: { code: number; status: string } }
  assert.equal(body.error.code, 503, 'Gemini 客户端把 error.code 当 HTTP 状态读，写死 502 就是假话')
  assert.equal(body.error.status, 'UNAVAILABLE')
})

test('Gemini 出口：400 说 INVALID_ARGUMENT（不是 UNAVAILABLE —— 那会让它重试）', () => {
  const out = viaSink('gemini', 400, INVALID_REQUEST)
  const body = JSON.parse(out.body) as { error: { code: number; status: string } }
  assert.equal(body.error.code, 400)
  assert.equal(body.error.status, 'INVALID_ARGUMENT')
})

test('Anthropic 出口：形状是 {type:error}，状态码原样透传', () => {
  const out = viaSink('anthropic', 503, NO_HEALTHY)
  assert.equal(out.status, 503)
  const body = JSON.parse(out.body) as { type: string; error: { message: string } }
  assert.equal(body.type, 'error')
  assert.match(body.error.message, /quota/)
})

test('★ Anthropic 出口：400 给 invalid_request_error（Claude Code 据此放弃重试）', () => {
  // 写死 api_error 的后果很具体：Claude Code 把 api_error 当成可重试的上游故障，
  // 对一条永远不会成功的请求反复退避重发；invalid_request_error 才会让它把
  // 错误原样抛给用户。
  const out = viaSink('anthropic', 400, INVALID_REQUEST)
  assert.equal(out.status, 400)
  const body = JSON.parse(out.body) as { error: { type: string; message: string } }
  assert.equal(body.error.type, 'invalid_request_error')
  assert.match(body.error.message, /messages\[2\] is null/)
})

test('Anthropic 出口：503 仍是 api_error（不是 overloaded_error——那是「上游过载」的语义）', () => {
  // 「号都在冷却/没额度」不是供应商过载：说成 overloaded_error 会让用户去查上游，
  // 而该做的是等冷却或充值。可重试性由 HTTP 503 表达。
  const out = viaSink('anthropic', 503, NO_HEALTHY)
  const body = JSON.parse(out.body) as { error: { type: string } }
  assert.equal(body.error.type, 'api_error')
})

test('★ 404/401/403/429 各自的 Anthropic error.type（不是一律 api_error）', () => {
  const cases: Array<[number, string]> = [
    [401, 'authentication_error'],
    [403, 'permission_error'],
    [404, 'not_found_error'],
    [429, 'rate_limit_error'],
  ]
  for (const [status, want] of cases) {
    const out = viaSink('anthropic', status, { error: { message: 'x', code: 'boom' } })
    assert.equal(out.status, status, `${status} 状态行要透传`)
    assert.equal((JSON.parse(out.body) as { error: { type: string } }).error.type, want, `HTTP ${status}`)
  }
})

test('兜底：上游 200 却给了 error body（没有可沿用的状态码）时才归 502 + upstream_error', () => {
  const out = viaSink('responses', 200, { error: { message: 'upstream hiccup', type: 'api_error' } })
  assert.equal(out.status, 502, '没有状态可沿用时这才该是 502')
  const body = JSON.parse(out.body) as { error: { code: string; message: string } }
  assert.equal(body.error.code, 'upstream_error', '没有 code 的兜底才用 upstream_error')
  assert.equal(body.error.message, 'upstream hiccup')
})

/* ------------------------------------------------------------------ */
/* 闭环：Router 写的状态行必须原样到客户端（head 与 finishJson 只提交一次） */
/* ------------------------------------------------------------------ */

/**
 * `outboundSink.head()` 在 `code !== 200` 时**立刻**提交状态行，`end()` 里
 * `finishJson` 又会 `sendHead` 一次（`headSent` 已 true 被挡掉）。这条双提交
 * 路径是「503 变成 502」最可能发生的地方：只要 finishJson 用**自己算的**状态码
 * 而不是 head 记下来的那个，客户端拿到的就是后者。
 *
 * 所以两条方向都必须钉住，只测一条会让反向的那半继续错着（issue #14 里正是
 * 503 被换成 502 之后，客户端连「要不要重试」都判断不了）。
 */
test('★ 闭环 400：Router 写 400 invalid_model → 客户端拿到 400 且 code=invalid_model', () => {
  const out = viaSink('responses', 400, {
    error: { message: 'model "m1" 缺供应商前缀（应为 supplierId,modelId）', type: 'api_error', code: 'invalid_model' },
  })
  assert.equal(out.status, 400, 'head 提交的 400 不许被 finishJson 改成 502')
  const body = JSON.parse(out.body) as { error: { code: string; message: string } }
  assert.equal(body.error.code, 'invalid_model')
  assert.match(body.error.message, /缺供应商前缀/)
})

test('★ 闭环 503：Router 写 503 no_healthy_supplier → 客户端拿到 503 且 code=no_healthy_supplier', () => {
  const out = viaSink('responses', 503, NO_HEALTHY)
  assert.equal(out.status, 503, 'head 提交的 503 不许被 finishJson 改成 502')
  assert.equal((JSON.parse(out.body) as { error: { code: string } }).error.code, 'no_healthy_supplier')
})

test('★ 闭环（Gemini）：503 的 error.code 也是 503，不是 502', () => {
  const out = viaSink('gemini', 503, NO_HEALTHY)
  assert.equal(out.status, 503)
  assert.equal((JSON.parse(out.body) as { error: { code: number } }).error.code, 503)
})

test('★ 闭环（Anthropic）：400 的状态行与 error.type 一致（400 ↔ invalid_request_error）', () => {
  const out = viaSink('anthropic', 400, INVALID_REQUEST)
  assert.equal(out.status, 400)
  assert.equal((JSON.parse(out.body) as { error: { type: string } }).error.type, 'invalid_request_error')
})

test('流式下 head 只来一次（写作 head + head 的路径不许提交两个状态行）', () => {
  // 端到端路径：Router 的 400/503 是 head + end 一起写的；再叠加一层翻译只需
  // **一个**状态行。真 res 上二次 writeHead 会抛 ERR_HTTP_HEADERS_SENT 并被
  // 宿主吞成 500——比状态码写错更难查。
  const cap = captureRes()
  let heads = 0
  const res = cap.res as Record<string, unknown>
  const rawWriteHead = res.writeHead as (code: number) => unknown
  res.writeHead = (code: number): unknown => { heads += 1; return rawWriteHead(code) }
  const sink = outboundSink('responses', 'm', cap.res as never)
  sink.head?.(400, { 'content-type': 'application/json; charset=utf-8' })
  sink.write(enc.encode(JSON.stringify(INVALID_REQUEST)))
  sink.end()
  assert.equal(heads, 1, '状态行只能提交一次')
  assert.equal(cap.status(), 400)
})

/**
 * 请求体上限的回归测试 —— 锁死「超限不能掐连接，要给得出 413」。
 *
 * 为什么值得单独立一条：这个 bug 在生产上表现为
 * `dsh-router upstream call failed: fetch failed`，一句**完全没有信息量**的
 * 传输错误。真正的原因（请求体超过上限）被 `req.destroy()` 淹掉了，排查时
 * 只能靠抓包猜。所以这里用**真实 HTTP**（不是假 req 对象）断言两件事：
 *
 *   1. 超限时客户端拿到的是 413 + `request_too_large`，**不是**断连；
 *   2. 没超限时 body 原样读出来（别把正常路径改坏）。
 *
 * 假 req 测不出这个：`destroy()` 的伤害发生在真实 socket 上，一个只实现
 * `on()` 的桩会静默通过 —— 那正是它能活到线上的原因。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { readBodyLimited } from './http-body.ts'

/** 起一个只做「读 body → 回 200/413」的服务器，返回它的端口与关闭函数。 */
async function serve(limit: number): Promise<{ port: number; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void readBodyLimited(req, limit).then((body) => {
      if (body === undefined) {
        res.writeHead(413, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'request body too large', code: 'request_too_large' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object', '服务器应已监听')
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('超限：客户端拿到 413 而不是断连（旧实现这里是 ECONNRESET）', async () => {
  const { port, close } = await serve(1024)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      body: 'x'.repeat(64 * 1024),
    })
    assert.equal(res.status, 413)
    const payload = (await res.json()) as { error?: { code?: string } }
    assert.equal(payload.error?.code, 'request_too_large')
  } finally {
    await close()
  }
})

test('未超限：body 原样读出（UTF-8 多字节不被截断）', async () => {
  const { port, close } = await serve(1024)
  try {
    const text = '请求体原样返回 ✓'
    const res = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: text })
    assert.equal(res.status, 200)
    assert.equal(await res.text(), text)
  } finally {
    await close()
  }
})

test('恰好等于上限：算通过（边界是 size > limit，不是 >=）', async () => {
  const limit = 4096
  const { port, close } = await serve(limit)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: 'y'.repeat(limit) })
    assert.equal(res.status, 200)
  } finally {
    await close()
  }
})

test('超限一个字节：算超限', async () => {
  const limit = 4096
  const { port, close } = await serve(limit)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: 'y'.repeat(limit + 1) })
    assert.equal(res.status, 413)
  } finally {
    await close()
  }
})

/**
 * 请求体图片预算（`capRequestImages`）的契约测试。
 *
 * 它守的是一条**可用性**底线：长会话的历史截图会让请求体单调增长，撞上 /v1
 * 的 body 上限就整轮失败。宁可把最老的几张图换成占位文本（有损但可用），
 * 也不能让整个 turn 挂掉。
 *
 * 三条不能破的规矩：
 *   1. 没超预算时**一个字节都不改**（别为了保险先把图删了）；
 *   2. 超预算时**从最老的开始删**，最新的保留（那才是模型当下要看的）；
 *   3. 只动 `image_url`，文本 / tool_calls 一概不碰。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_REQUEST_BODY_BYTES, capRequestImages } from './adapter.ts'

/** 造一个约 `kb` KB 的 data URI 图片 part（模拟 base64 内联的历史截图）。 */
function imagePart(kb: number): Record<string, unknown> {
  return { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + 'A'.repeat(kb * 1024) } }
}

/** 造一段带 N 张图的对话：每张图各占一条 user 消息，附带可辨认的文本。 */
function conversation(count: number, kbPerImage: number): { model: string; messages: Array<Record<string, unknown>>; stream: boolean } {
  const messages: Array<Record<string, unknown>> = []
  for (let i = 0; i < count; i += 1) {
    messages.push({ role: 'user', content: [{ type: 'text', text: 'screenshot ' + String(i) }, imagePart(kbPerImage)] })
  }
  return { model: 'm', messages, stream: true }
}

/** 数一数还剩几张真图片。 */
function imageCount(body: Record<string, unknown>): number {
  return (JSON.stringify(body.messages).match(/"type":"image_url"/g) ?? []).length
}

/** 某一条消息里的文本（各 text part 用空格连起来）。 */
function textAt(body: Record<string, unknown>, index: number): string {
  const message = (body.messages as Array<{ content: Array<{ type: string; text?: string }> }>)[index]
  assert.ok(message !== undefined, `消息 #${String(index)} 应当存在`)
  return message.content.filter((p) => p.type === 'text').map((p) => p.text ?? '').join(' ')
}

/** 某一条消息里是否还留着真图片。 */
function hasImageAt(body: Record<string, unknown>, index: number): boolean {
  const message = (body.messages as Array<{ content: Array<{ type: string }> }>)[index]
  assert.ok(message !== undefined, `消息 #${String(index)} 应当存在`)
  return message.content.some((p) => p.type === 'image_url')
}

test('未超预算：请求体原样返回（一个字节都不改）', () => {
  const body = conversation(4, 50)
  const before = JSON.stringify(body)
  const logs: string[] = []
  capRequestImages(body, (m) => logs.push(m))
  assert.equal(JSON.stringify(body), before, '没超预算就不该动任何东西')
  assert.equal(logs.length, 0, '没发生替换就不该有日志')
})

test('超预算：从最老的开始换成占位文本，最新的保留', () => {
  // 40 张 × 200KB ≈ 7.8MB，明显超过 6MB 预算
  const body = conversation(40, 200)
  assert.ok(JSON.stringify(body).length > MAX_REQUEST_BODY_BYTES, '前置条件：应当超预算')

  const logs: string[] = []
  capRequestImages(body, (m) => logs.push(m))

  assert.ok(JSON.stringify(body).length <= MAX_REQUEST_BODY_BYTES, '替换后应当落回预算内')
  assert.ok(imageCount(body) > 0, '不能全删光 —— 最新的图必须留着')
  assert.ok(imageCount(body) < 40, '应当确实删掉了若干张')

  assert.match(textAt(body, 0), /image omitted/, '最老的那张应当被换成占位文本')
  assert.ok(!hasImageAt(body, 0), '最老那条消息里不该再有图')
  assert.match(textAt(body, 39), /screenshot 39/, '最新那条消息的原文不能被破坏')
  assert.ok(hasImageAt(body, 39), '最新的图必须保留')

  assert.equal(logs.length, 1, '一次请求只应该打一条汇总日志')
  assert.match(logs[0] ?? '', /最老的 \d+ 张图片/)
})

test('占位文本留下可追溯的指纹，且不会重复膨胀', () => {
  const body = conversation(40, 200)
  capRequestImages(body)
  const first = JSON.stringify(body).length
  // 再跑一次不应继续删图（已经落回预算内）
  capRequestImages(body)
  assert.equal(JSON.stringify(body).length, first, '已经落回预算就不该二次替换')
  assert.match(textAt(body, 0), /attachment A{32}/, '占位文本应带上可追溯的尾部片段')
})

test('纯文本超预算：不改动、不抛错（交给上层 413）', () => {
  const body: Record<string, unknown> = {
    model: 'm',
    messages: [{ role: 'user', content: 'z'.repeat(MAX_REQUEST_BODY_BYTES + 1024) }],
  }
  const before = JSON.stringify(body)
  capRequestImages(body)
  assert.equal(JSON.stringify(body).length, before.length, '没有图片时不该改动，也不该抛错')
})

test('只动 image_url：assistant 的 tool_calls 与 tool 消息原样保留', () => {
  const body: Record<string, unknown> = {
    model: 'm',
    messages: [
      // 单张就 7MB，必然超预算 —— 这一条要验的是「超预算后只动图，不动别的」。
      { role: 'user', content: [{ type: 'text', text: 'keep me' }, imagePart(7000)] },
      { role: 'assistant', content: 'plan', tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'tool output' },
    ],
  }
  const assistantBefore = JSON.stringify((body.messages as Array<Record<string, unknown>>)[1])
  const toolBefore = JSON.stringify((body.messages as Array<Record<string, unknown>>)[2])

  capRequestImages(body)

  assert.equal(JSON.stringify((body.messages as Array<Record<string, unknown>>)[1]), assistantBefore, 'assistant/tool_calls 不该被改')
  assert.equal(JSON.stringify((body.messages as Array<Record<string, unknown>>)[2]), toolBefore, 'tool 消息不该被改')
  // 文本块原样保留，只是后面多了个占位块
  assert.match(textAt(body, 0), /^keep me /, '原文本必须还在最前面')
  assert.match(textAt(body, 0), /image omitted/, '被挤掉的图应换成占位文本')
})

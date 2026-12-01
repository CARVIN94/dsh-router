/**
 * 请求体的读取与上限 —— 全仓唯一实现。
 *
 * 为什么单独成一个模块：这段逻辑原本在**三个地方各抄了一份**
 * （`index.ts` 的 /v1 入口、`protocol/entry.ts` 的三协议入口、
 * `suppliers/registry.ts` 的面板 API），三份都是同一个错误写法：
 * 超过上限就 `req.destroy()`。于是同一个 bug 在三个入口上同时存在，
 * 修的时候也得三处一起改 —— 而这正是它可以被单独测的原因：抽出来后
 * 才有一个可注入的边界去断言「超限不应该掐连接」。
 *
 * ## 为什么超限不能 destroy
 *
 * `req.destroy()` 直接把 TCP 连接拆掉。客户端那头的 `fetch` 只能拿到
 * `TypeError: fetch failed`（底层 ECONNRESET / UND_ERR_SOCKET），
 * **看不到** 413，也看不到 `request_too_large` —— 于是「请求体太大」这个
 * 明确、可修的事实，在日志里退化成一句无从查证的传输错误。
 *
 * 正确做法是**把剩下的 body 读干净（丢弃）**，让响应能正常写完、连接优雅关闭。
 * 读干净还有第二个作用：客户端还在写请求体时若收到 RST，某些 HTTP 栈会把
 * 这次失败报成写失败而不是读失败，更难定位。
 *
 * ## 这不是理论问题
 *
 * `/v1/chat/completions` 的请求体里，历史图片每轮都被重新 base64 内联一遍，
 * 大小随会话长度单调增长。computer-use 之类不停截图的会话，几十轮就会撞上
 * 原来的 8 MiB：表现为「聊久了必然挂、新开会话又能跑」——新会话的累积量从零
 * 开始，所以看起来「重启就好」。
 */
import type { IncomingMessage } from 'node:http'

/**
 * 读一个请求体，超过 `limit` 字节返回 `undefined`（**不是**抛错，也不掐连接）。
 *
 * 调用方负责把 `undefined` 翻成自己协议的「太大」响应：/v1 用 413 +
 * `request_too_large`，面板 API 用 400/413 都行 —— 关键是**能写出响应**。
 *
 * @param req 入站请求。
 * @param limit 允许的最大字节数。
 * @returns UTF-8 请求体；超限时 `undefined`。
 */
export function readBodyLimited(req: IncomingMessage, limit: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let exceeded = false
    req.on('data', (chunk: Buffer) => {
      // 超限后**继续读**、只是不再攒：把 body 读完连接才能正常收尾。
      if (exceeded) return
      size += chunk.length
      if (size > limit) {
        exceeded = true
        // 已经攒的那些没必要留着，让 GC 早点回收大块。
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      resolve(exceeded ? undefined : Buffer.concat(chunks).toString('utf8'))
    })
    // 读过程中出错（连接被掐、aborted）同样按「没有 body」处理：
    // 调用方本来就要给出错误响应，再抛一层只会变成 500。
    req.on('error', () => resolve(undefined))
  })
}

/**
 * 入站协议的四个入口 —— 把四种协议的请求翻成规范请求、交给 Router，
 * 再把 Router 的响应翻回客户端说的协议。
 *
 * ════════════════════════════════════════════════════════════════════
 * 为什么 Router 不认识协议，翻译却全在这
 * ════════════════════════════════════════════════════════════════════
 * Router 的核心职责是「选号/冷却/回退/记账」，它不该知道世界上有几种协议。
 * 所以这里只做三件与协议有关的事：认路径、翻请求体、翻响应体。剩下全部
 * 委托给 `Router.chatCompletions` —— 于是四种协议**自动**获得账号池、
 * 组合回退、首字节预算、断流补帧、用量统计，一个都不用重写。
 *
 * 挂载点见 `src/index.ts` 的 `route(...)` 调用处；新增第五种协议只改
 * 这里 + `protocol/` 下加一个模块，`src/index.ts` 只多一行 route。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readBodyLimited } from '../http-body.ts'
import { codecOf } from './index.ts'
import { SseSplitter } from './sse.ts'
import { StreamState } from './stream.ts'
import type { JsonObject, ProtocolId } from './types.ts'
import { obj, str } from './types.ts'

/** 一次入站请求解析后的结果。 */
export interface InboundRequest {
  /** 规范请求体（Chat Completions 形状）。 */
  body: JsonObject
  /** 客户端要的流式。 */
  stream: boolean
  /** 模型名（已从路径或请求体取出）。 */
  model: string
  /** 推理等级；缺省 'auto'。 */
  lv: string
  /** 客户端协议。 */
  protocol: ProtocolId
}

/**
 * 读请求体 + 按协议翻成规范请求。
 *
 * 模型名从哪来因协议而异：Chat/Anthropic/Responses 在 body 的 `model`，
 * Gemini 在 URL 路径（`:generateContent` 之前那段）—— 由 `modelFromPath`
 * 调用方先解析好传进来。
 */
export async function parseInbound(
  req: IncomingMessage,
  protocol: ProtocolId,
  opts: {
    limitBytes: number
    modelFromPath?: string
    lvFromBody?: (body: JsonObject) => string
    /**
     * 路径里已声明的流式意图。
     *
     * Gemini 是唯一把「流不流式」放在 **URL 路径**（`:streamGenerateContent`
     * vs `:generateContent`）而不是 body 里的协议。不认它，Gemini 的流式请求
     * 会被当成非流式处理 —— 客户端拿到一整个 JSON，而它按 SSE 解析 ⇒ 空响应
     * （2026-10-21 在 3080 实测）。
     *
     * `undefined` = 路径没说，看 body；`true/false` = 路径已明确，body 不算数。
     */
    streamFromPath?: boolean
  },
): Promise<InboundRequest | { error: string; status: number }> {
  const raw = await readBody(req, opts.limitBytes)
  if (raw === undefined) return { error: 'request body too large', status: 413 }
  let body: JsonObject
  try {
    body = JSON.parse(raw) as JsonObject
  } catch {
    return { error: 'invalid JSON body', status: 400 }
  }
  const codec = codecOf(protocol)
  // 路径里的模型名优先：Gemini 只在路径里给，body 里没有 model 字段
  const model = opts.modelFromPath ?? str(body.model) ?? ''
  const stream = opts.streamFromPath ?? (body.stream === true)
  const canonical = codec.toChat(body, { model, stream })
  // 流式标志由**入口**说了算（路径 > body），协议模块不擅自改
  canonical.stream = stream
  canonical.model = model
  const lv = opts.lvFromBody?.(body) ?? 'auto'
  return { body: canonical, stream, model, lv, protocol }
}

/**
 * 一段上游字节像不像 SSE。
 *
 * 只在 content-type **没有**任何提示时才用（流式路径的 `head` 可能一次都不来）。
 * 判据是「第一段非空白内容是否 SSE 行」，不是「包含 data:」—— 后者会让一个
 * 错误 JSON（`{"error":"data: bad"}`）被误判成流。
 */
function looksLikeSse(text: string): boolean {
  const head = text.replace(/^\s+/, '')
  return head.startsWith('data:') || head.startsWith('event:') || head.startsWith(':')
}

/** 上游字节 → 文本（逐字节流式解码，跨 chunk 的多字节字符不会被打断）。 */
const decoder = new TextDecoder()

/** 文本 → 字节。 */
const encoder = new TextEncoder()

/**
 * 给 Router 的**非 chat 出口**：收集 OpenAI 形态的响应，翻译成客户端协议。
 *
 * ════════════════════════════════════════════════════════════════════
 * 两条路径分开处理，因为时序完全不同
 * ════════════════════════════════════════════════════════════════════
 *  非流式：Router 一次 `head(200) + end(json)`。整份 JSON 已在手里，
 *          `decodeJson` → `encodeJson` 一个来回就完。
 *  流式：  Router 分很多次 `write(bytes)`，且**第一个字节前可能失败换号**。
 *          不能等收齐再翻（那就没有流式了）；每收到一段就翻一段。
 *
 * 流式那条为什么插一层 sink 而不是让 Router 直接写翻译后的字节：Router 的
 * `writeChatResult` 里有一整套「客户端断开就取消上游流」「断流补 `[DONE]`」
 * 的逻辑，那些必须继续对真实的 `res` 生效。sink 只是**转发的中继**：
 * 它翻译字节、写给真正的 res；断开时调用方取消本层（见 index.ts 挂载处），
 * Router 那侧的取消链路原样传到上游。
 */
export function outboundSink(protocol: ProtocolId, model: string, res: ServerResponse): ResponseSinkLike {
  const codec = codecOf(protocol)
  let headSent = false
  /** 流式：转码器（收到第一段 SSE 时初始化，跨 write 保持分帧状态）。 */
  let translator: ChunkTranslator | undefined
  /** 非流式：攒起来的 JSON（`undefined` = 还没收到过 body）。 */
  let jsonBuf: string | undefined
  let status = 200
  /**
   * 上游给的 content-type —— **判断流还是 JSON 只看它**，不看内容。
   *
   * 早先靠 `text.startsWith('data:')` 猜：那是错的。非流式 JSON body 里如果
   * 有以 `data:` 开头的字符串值（错误信息里带 "data: ..."）、或者上游先发一段
   * 空白，就会被误判成 SSE，然后 JSON 被当帧喂给翻译器 —— 客户端拿到一个
   * 空流而不是错误信息。content-type 是 Router/上游**明确给出的**事实。
   */
  let contentType = ''

  const sendHead = (code: number, contentType: string): void => {
    if (headSent) return
    headSent = true
    res.writeHead(code, { 'Content-Type': contentType, 'Cache-Control': 'no-store' })
    if (typeof (res as { flushHeaders?: () => void }).flushHeaders === 'function') {
      ;(res as { flushHeaders: () => void }).flushHeaders()
    }
  }

  return {
    head(code, headers) {
      status = code
      const ct = headers['content-type'] ?? headers['Content-Type'] ?? ''
      if (ct !== '') contentType = ct.toLowerCase()
      // 错误响应（503/400）的形状是协议无关的 OpenAI error，而每种协议的
      // error 形状不同。只把 Content-Type 记住，真正的形状翻译在 end() 里做
      // （那时才知道是流内 error 还是 HTTP 错误）。
      if (code !== 200) {
        // 立刻提交：错误没有 body 可等（Router 的错误路径是 head + end 一起）
        sendHead(code, ct !== '' ? ct : 'application/json; charset=utf-8')
      }
    },
    write(bytes) {
      const text = decoder.decode(bytes, { stream: true })
      if (text === '') return
      // 判定顺序：
      //   1. content-type 说是 SSE → 流
      //   2. content-type 说是 JSON → 攒着
      //   3. 两者都没说（流式路径 head 可能一次都不来）→ 看首字节
      if (translator === undefined && (contentType.includes('text/event-stream') || (contentType === '' && looksLikeSse(text)))) {
        translator = new ChunkTranslator(new StreamState('chat', protocol, model))
      }
      if (translator !== undefined) {
        const frames = translator.push(text)
        // **即使这一批没有可发的帧，也要先把响应头提交掉**（带一个零长度
        // 的写入会让 Router 立刻认为「已写第一个字节」）。
        //
        // 为什么：Gemini 的 functionCall 攒到流末才发，纯工具调用轮次在收尾前
        // **一个字节都没有**。Router 看到 wroteAny=false 就判这次失败、
        // 换号重试 —— 于是整条请求在上游成功的情况下被反复重放，客户端侧表现
        // 为挂死（2026-10-22 实测）。响应头一旦提交，Router 就知道这条腿成了。
        if (frames.length > 0) {
          sendHead(200, 'text/event-stream')
          res.write(encoder.encode(frames.join('')))
        } else if (!headSent) {
          sendHead(200, 'text/event-stream')
        }
        return
      }
      jsonBuf = (jsonBuf ?? '') + text
    },
    end() {
      const tailChunk = decoder.decode()
      if (tailChunk !== '') {
        if (translator !== undefined) {
          const frames = translator.push(tailChunk)
          if (frames.length > 0) res.write(encoder.encode(frames.join('')))
        } else {
          jsonBuf = (jsonBuf ?? '') + tailChunk
        }
      }
      if (jsonBuf !== undefined && jsonBuf !== '') {
        finishJson(codec, protocol, model, res, sendHead, status, jsonBuf)
        return
      }
      if (translator !== undefined) {
        // 流式收尾：finish + usage + endFrames
        const tail = translator.end()
        if (tail.length > 0) {
          sendHead(200, 'text/event-stream')
          res.write(encoder.encode(tail.join('')))
        }
        // 判据用「尾巴有没有内容」而不是 headSent：纯工具调用的流在收尾前
        // **一个字节都没写过**（Gemini 的 functionCall 攒到流末才发），此时
        // headSent 仍是 false —— 照旧条件会走 finishEmptyStream，把刚写出去的
        // 真实工具调用又用一个「upstream closed」的错误流盖掉，而且那两个
        // writeHead 会打架（2026-10-22 实测：Gemini 流式工具调用整体挂死）。
        if (headSent) res.end()
        else finishEmptyStream(codec, protocol, model, res, sendHead)
        return
      }
      finishEmptyStream(codec, protocol, model, res, sendHead)
    },
  }
}

/** Router 的 ResponseSink 形状（本地声明，避免 protocol → router 的循环依赖）。 */
export interface ResponseSinkLike {
  head?: (status: number, headers: Record<string, string>) => void
  write: (bytes: Uint8Array) => void
  end: () => void
}

/* ------------------------------------------------------------------ */
/* 收尾的三种情形                                                     */
/* ------------------------------------------------------------------ */

/**
 * 非流式：整份 JSON 翻译后写出。
 *
 * ⚠️ 方向在这里：Router 吐的是 **OpenAI Chat** 形态（`choices[0].message`），
 * 而客户端要的是 `protocol` 说的形态。所以**解码用 chat codec、编码用客户端
 * codec** —— 曾经两处都用客户端的 codec，于是 Chat JSON 被当成 Anthropic
 * body 解（`choices` 字段根本不存在），客户端拿到一个 content 为空的回复。
 */
function finishJson(
  clientCodec: ReturnType<typeof codecOf>,
  protocol: ProtocolId,
  model: string,
  res: ServerResponse,
  sendHead: (code: number, contentType: string) => void,
  status: number,
  jsonBuf: string,
): void {
  let parsed: JsonObject
  try {
    parsed = JSON.parse(jsonBuf) as JsonObject
  } catch {
    // 上游给的不是 JSON（罕见的纯文本错误）→ 原样透传，别把它翻成 200
    sendHead(status, 'application/json; charset=utf-8')
    res.end(jsonBuf)
    return
  }
  const events = codecOf('chat').decodeJson(parsed)
  const err = events.find((e) => e.type === 'error')
  if (err !== undefined && err.type === 'error') {
    // 错误信封里的 code 属于**写出它的人**（本进程 Router，或上游自己）。
    // 翻译成客户端协议外壳时必须把它带过去：Router 用 `no_healthy_supplier`
    // 与 `invalid_model` / `invalid_request` 区分「等一会儿再试」和「改请求/改
    // 配置」，抹成写死的 `upstream_error` 就等于在最后一层把语义换掉——issue
    // #14 里 Codex 收到的正是被换掉的那个 code。
    const code = str(obj(parsed.error)?.code)
    // 状态码同理：head 已经提交过的就用它（Router 的 503 不能被这里改成 502）。
    // 只有「上游 200 但 body 是个错误」这种没状态可沿用的情形才归 502——那是
    // 网关视角的「上游给了不该给的东西」。
    const httpStatus = status >= 400 ? status : 502
    sendHead(httpStatus, 'application/json; charset=utf-8')
    res.end(JSON.stringify(errBody(protocol, err.message, code, httpStatus)))
    return
  }
  const body = clientCodec.encodeJson(events, { model, stream: false })
  sendHead(status, 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

/**
 * 流式但一个内容帧都没翻译出来（上游刚连上就断 / 首字节超时前就失败）。
 *
 * 给客户端一个**协议合法的空流**，别让 HTTP 连接裸断：客户端会把「没有响应」
 * 当成网络故障重试，而「上游没答」才是事实——用协议的 error 收尾说出来。
 */
function finishEmptyStream(
  codec: ReturnType<typeof codecOf>,
  protocol: ProtocolId,
  model: string,
  res: ServerResponse,
  sendHead: (code: number, contentType: string) => void,
): void {
  const ctx = { model, stream: true, finish: 'error' as const }
  const frames = [
    ...codec.startFrames(ctx),
    ...codec.encodeFrame({ type: 'error', message: 'upstream closed before any content' }),
    ...codec.encodeFrame({ type: 'finish', reason: 'error' }),
    ...codec.endFrames(ctx),
  ]
  sendHead(200, 'text/event-stream')
  res.end(new TextEncoder().encode(frames.join('')))
}

/**
 * 每种协议的 error body 形状。
 *
 * `code` 是写出这个错误的一方给的语义（`no_healthy_supplier` /
 * `invalid_model` / `invalid_request`），必须**原样保留**进客户端协议的外壳：
 * 客户端与网关的重试策略都按它判断「这次失败重发有没有意义」。只有根本没给
 * code 的兜底（如上游自己吐了 200 + error body）才用 `upstream_error`。
 *
 * `status` 同理：Gemini 的 `error.code` 是 HTTP 状态码的镜像，必须给真实
 * 状态（503 就是 503），不能写死 502——否则客户端看到的 code 与响应行不一致。
 *
 * **Anthropic 外壳的 `error.type` 按状态码映射**，不写死 `api_error`：Claude
 * Code 的退避策略读的正是它——`invalid_request_error` 会被判成「改请求才能好」
 * 而直接放弃（400 的确定性失败本该如此），`rate_limit_error` 才会进入退避重试。
 * 把 400 写成 `api_error` 会让它对一条永远不会成功的请求反复重试。
 *
 * 503（`no_healthy_supplier`）仍写 `api_error`：Anthropic 有 `overloaded_error`
 * 且客户端会对它退避，那个语义是「上游过载」；我们这里是「号都在冷却/没额度」，
 * 用 `overloaded_error` 会让用户以为供应商挂了、去查上游。真正的可重试性由
 * HTTP 503 表达，`error.message` 里写着具体原因。
 */
function errBody(protocol: ProtocolId, message: string, code?: string, status = 502): unknown {
  if (protocol === 'anthropic') {
    return { type: 'error', error: { type: anthropicErrorType(status), message } }
  }
  if (protocol === 'gemini') {
    const grpcStatus = status === 400 ? 'INVALID_ARGUMENT'
      : status === 429 ? 'RESOURCE_EXHAUSTED'
      : 'UNAVAILABLE'
    return { error: { code: status, message, status: grpcStatus } }
  }
  return { error: { message, type: 'api_error', code: code ?? 'upstream_error' } }
}

/** HTTP 状态 → Anthropic 的 `error.type`（与 `index.ts` 的 `errBodyFor` 同一套）。 */
function anthropicErrorType(status: number): string {
  if (status === 400) return 'invalid_request_error'
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 429) return 'rate_limit_error'
  return 'api_error'
}

/* ------------------------------------------------------------------ */
/* 分帧（字符串版）                                                   */
/* ------------------------------------------------------------------ */

/**
 * 一段上游 OpenAI SSE 文本的转码器 —— **有状态**。
 *
 * 上游一帧被拆在两个 TCP 段里是常态（Router 按拿到的字节原样转交），所以
 * 分帧缓冲必须跨 `write()` 调用存活。这里用 `sse.ts` 的 `SseSplitter`（它内部
 * 留着半个帧）而不是每次现切 —— 早先每次现切会把不完整帧当完整帧解析，
 * 表现是「文本丢一半、工具参数截断」，而 HTTP 200，客户端看不到任何错误。
 *
 * 生命周期与 sink 一致：一个请求一个实例。
 */
export class ChunkTranslator {
  private readonly splitter = new SseSplitter()
  private readonly state: StreamState

  constructor(state: StreamState) {
    this.state = state
  }

  /** 喂一段文本，返回可写给客户端的帧。 */
  push(text: string): string[] {
    return this.emit(this.splitter.push(new TextEncoder().encode(text)))
  }

  /** 流结束：冲刷残留帧（上游不发尾空行是有的），返回收尾帧。 */
  end(): string[] {
    return [...this.emit(this.splitter.end()), ...this.state.finishStream()]
  }

  private emit(frames: Array<{ event: string; data: string }>): string[] {
    const out: string[] = []
    for (const f of frames) {
      if (f.data === '' || f.data === '[DONE]') continue
      out.push(...this.state.translateFrame(f.data, f.event))
    }
    return out
  }
}

/**
 * 单次调用版：把一段**完整**的 SSE 文本转成客户端帧。
 *
 * 只适合「手里已经有一整段完整数据」的场合（测试、非流式上游误发了 SSE）。
 * 真正的流式路径必须用 `ChunkTranslator` 保持跨段状态。
 */
export function translateChunk(state: StreamState, text: string): string[] {
  const t = new ChunkTranslator(state)
  return [...t.push(text), ...t.end()]
}

/* ------------------------------------------------------------------ */
/* 小工具                                                             */
/* ------------------------------------------------------------------ */

/**
 * 读请求体（带大小上限）。超限返回 undefined —— `parseInbound` 据此给出 413。
 *
 * 实现在 {@link readBodyLimited}（全仓唯一一份）：**超限不掐连接**，否则客户端
 * 只看到 `fetch failed`，拿不到 413 与 `request_too_large`。
 */
const readBody = readBodyLimited

/**
 * 从 Gemini 的 URL 路径里取模型名。
 *
 * 形如 `/v1beta/models/<model>:generateContent`（或 `:streamGenerateContent`），
 * `<model>` 本身可以含斜杠，所以取 `models/` 之后到最后一个 `:` 之前那段。
 *
 * **必须先切掉 query**：Gemini CLI 默认带 `?alt=sse`，不切的话 `$` 锚点匹配
 * 不上，模型名变空 —— 表现为「404 model not found」而不是参数错误，很难查。
 * 顺便支持 `/v1beta/models/<model>` 这种带版本号但无方法的形态（走 GET 列表时
 * 会撞上，这里取不到 `/` 就是取不到，返回 undefined 让上层报 400）。
 */
export function geminiModelFromPath(pathname: string): string | undefined {
  const path = pathname.split('?')[0] ?? ''
  const m = /\/models\/(.+?):(?:streamGenerateContent|generateContent|countTokens)$/.exec(path)
  return m?.[1]
}

/**
 * Gemini 的流式意图在**路径尾部**：`:streamGenerateContent` 是流式、
 * `:generateContent` 是非流式。返回 `undefined` 表示路径没表态（不是 Gemini
 * 形态，或路径不可识别），交给 body 的 `stream` 决定。
 *
 * 为什么不能只看 body：Gemini 的请求体里**没有** `stream` 字段 —— 它的官方
 * 契约就是靠 URL 区分两种方法。不认这个，流式请求会被当成非流式，客户端按
 * SSE 解析一整个 JSON ⇒ 空响应（2026-10-21 在 3080 实测到）。
 */
export function geminiStreamFromPath(pathname: string): boolean | undefined {
  const path = pathname.split('?')[0] ?? ''
  if (/:streamGenerateContent$/.test(path)) return true
  if (/:generateContent$/.test(path)) return false
  return undefined
}

/**
 * 从请求体取推理等级（各协议字段名不同）。
 *
 * 只认「明确说了要多少思考」的形态，其余一律 'auto'：把「有这个字段」当成
 * 「要高档推理」会让所有带 thinking 块的请求都按 high 走，费用与延迟都变。
 */
export function lvOf(body: JsonObject, protocol: ProtocolId): string {
  const direct = str(body.reasoning_effort)
  if (direct !== undefined) return direct
  const effort = str(body.reasoning) ?? str(body.effort)
  if (effort !== undefined) return effort
  // Gemini：generationConfig.thinkingConfig.thinkingBudget 是数字档位
  const budget = body.generationConfig
  if (budget !== undefined) {
    const tb = (budget as { thinkingConfig?: { thinkingBudget?: unknown } }).thinkingConfig?.thinkingBudget
    if (typeof tb === 'number' && tb > 0) return 'high'
  }
  // Anthropic：thinking.budget_tokens
  const thinking = body.thinking
  if (thinking !== undefined) {
    const tb = (thinking as { budget_tokens?: unknown }).budget_tokens
    if (typeof tb === 'number' && tb > 0) return 'high'
  }
  void protocol
  return 'auto'
}

/**
 * OpenAI Responses 协议（Codex 用的是它）。
 *
 * ════════════════════════════════════════════════════════════════════
 * 与 Chat Completions 的关键差异
 * ════════════════════════════════════════════════════════════════════
 *  请求  `input` 是**消息数组**（与 messages 同构）而不是 messages 本身
 *        `instructions` 替代 `system` 消息
 *        `max_output_tokens` 替代 `max_tokens`
 *        `tools` 项是扁平的 `{type:'function', name, parameters}`，
 *        没有 `function` 这一层包装
 *  响应  事件名带语义：`response.output_text.delta` / `response.function_call_arguments.delta`
 *        / `response.reasoning_summary_text.delta`，全部带 `sequence_number`
 *        收尾是 `response.completed`（带完整 response 对象），不是 finish_reason
 *
 * 丢弃（明确不做）：
 *   - `previous_response_id` / `store`：服务端会话态。我们的供应商契约是
 *     无状态的（`chatOnce` 一次一请求），转发过去只会拿到错误。
 *   - `reasoning.effort` 之外的 `reasoning.summary`：摘要粒度由上游定，
 *     我们只透传 reasoning 增量。
 *   - `include` / `text.format`（结构化输出）：跨协议没有对应物。
 */
import {
  type ChatEvent,
  type CodecContext,
  type CodecSession,
  type JsonObject,
  type ProtocolCodec,
  arr,
  finishOf,
  num,
  obj,
  str,
} from './types.ts'
import { dataFrame, eventFrame } from './sse.ts'

/**
 * message item 的 id（一条流里只有一个。
 *
 * Responses 的 SSE 是**条目生命周期**，不是扁平的 delta 流：客户端按
 * `output_index` 追条目，delta 落不到已开启的条目上就丢。文本回复的 item 恒为
 * index 0、每条响应至多一个，所以常量 id 就够 —— 不需要会话态，两条并发流也
 * 不会撞（每条响应自带自己的 item 命名空间）。
 */
const MESSAGE_ITEM_ID = 'msg_0'

/**
 * message item 的 `output_index`：恒为 0。
 *
 * `startFrames` 无条件开它（每条流都有一个 message 条目），所以 0 只能属于它。
 */
const MESSAGE_OUTPUT_INDEX = 0

/**
 * 工具条目的 `output_index`：**由分配决定，不由 Chat 的 `tool_calls[].index` 决定**。
 *
 * 为什么不能用 `1 + chatIndex`：`output` 是**按 output_index 索引**的稠密数组，
 * 而 Chat 的 index 只有在 OpenAI 原生路径上才连续。跨协议来的规范事件、或上游
 * 自己跳号（`tool_calls[{index:0}, {index:2}]`）时，`1 + chatIndex` 会直接制造
 * 空洞 —— 稀疏赋值在 JSON 里就是 `null`，客户端遍历取 `.type` 时崩在它上面。
 *
 * 所以编号按「这条流第几个**开过**的工具条目」分配（0 被 message 条目占着，
 * 见 `MESSAGE_OUTPUT_INDEX`）：第一个工具条目拿 1、第二个拿 2……天然稠密，
 * 且位置恒等于 output_index。
 */
function toolOutputIndex(session: CodecSession | undefined, chatIndex: number): number {
  return MESSAGE_OUTPUT_INDEX + 1 + toolSlot(session, chatIndex)
}

/**
 * 工具条目的 `item.id`。
 *
 * Responses 里 `item.id` 是**条目**的 id、`call_id` 是**模型给的调用** id，两者不是
 * 一个东西：`response.function_call_arguments.delta` 用 `item_id` 关联到条目。
 * 所以条目 id 必须是稳定且与 delta 一致的那个，上游给的调用 id 只能进 `call_id`
 * —— 混用会让参数增量找不到条目。
 *
 * 用**分配到的** output_index 而不是 chatIndex：跨协议时两者并不相等，而
 * `item_id` 要与 `output_index` 指向同一个条目。
 */
function toolItemID(outputIndex: number): string {
  return `fc_${outputIndex}`
}

/** 一条 Responses 编码流的会话态（`createSession` 建，随流丢弃）。 */
interface ResponsesSession {
  /**
   * 已发出的 `response.output_text.delta` 拼起来 —— 也就是整段可见文本。
   *
   * 为什么编码器要攒它：Responses 的 done 事件带的是**整段文本**（不是增量），
   * 而 `endFrames` 只拿得到 ctx（模型/用量/结束原因），拿不到流过的字。
   * 会话是「一条流一个」（`stream.ts` 的 `StreamState` 构造时建一个），
   * 放这里既跨帧又不串流。
   */
  text: string
  /**
   * 这条流开过的工具条目：Chat 的 `tool_calls[].index` → 分配到的**槽位**
   * （0 起，`output_index = 槽位 + 1`，因为 0 归 message 条目）。
   *
   * 用 Map 而不是「复用 chatIndex」：Chat 的 index 跨协议时不保证连续，
   * 而 `output` 必须是稠密数组，编号只能按**开过的顺序**分配。
   * 同一个 chatIndex 再次出现（跨帧重复的 `tool-start`）必须复用同一个槽位，
   * 否则同一个工具会开出两个条目。
   */
  toolOrder: Map<number, number>
  /**
   * 槽位 → 上游给的 `call_id`。
   *
   * 为什么要存：`response.completed.output` 里的 `function_call.call_id` 必须与
   * 流内 `output_item.added` 发出的那个**是同一个值** —— 客户端拿
   * `function_call_output.call_id` 回来对账时两边要能对上。现编一个
   * `call_<n>` 会让对账失败，与「item.id / item_id 不一致」是同一个病。
   */
  callIds: Map<number, string>
}

/** 从会话里取 Responses 的会话态（没有就 undefined —— 非流式/单帧转换就是这样）。 */
function sessionOf(session: CodecSession | undefined): ResponsesSession | undefined {
  const st = session?.state
  return st instanceof Object && 'text' in st ? (st as ResponsesSession) : undefined
}

/**
 * 取（必要时**分配**）某个 chatIndex 的工具槽位。
 *
 * 分配式而不是换算式：槽位按「第几个开过的工具条目」发，保证
 * `output_index` 天然稠密（见 `toolOutputIndex`）。
 *
 * 之所以 `tool-args` 也要能分配：有的上游第一帧就只给参数不给名字，而
 * `decodeToolCalls` 只在有 name/id 时才发 `tool-start` —— 于是参数增量可能
 * **先于**条目出现。那时也得给出稳定编号，否则这一帧落不到任何条目上。
 *
 * 没有 session 时（单帧转换、非流式）退回按 chatIndex 换算：没有流内状态可
 * 分配，但**同一帧路径上 `tool-start` 与 `tool-args` 必须得到同一个号**，
 * 所以两条路都走这一个函数，不许各自算。
 */
function toolSlot(session: CodecSession | undefined, chatIndex: number): number {
  const st = sessionOf(session)
  if (st === undefined) return chatIndex
  const existing = st.toolOrder.get(chatIndex)
  if (existing !== undefined) return existing
  const slot = st.toolOrder.size
  st.toolOrder.set(chatIndex, slot)
  return slot
}

/**
 * 这个 chatIndex 的条目**是否已经开启过**。
 *
 * 用来决定 `output_item.added` 该不该发：`tool-args` 先到时会自己开条目，
 * 随后真正的 `tool-start`（带名字）就只补 delta、不再开第二个条目 ——
 * 同一个 output_index 开两次会被客户端当成两个条目。
 */
function toolSlotOpened(session: CodecSession | undefined, chatIndex: number): boolean {
  return sessionOf(session)?.toolOrder.has(chatIndex) === true
}

/**
 * 某个工具槽位的 `call_id` —— **唯一来源**。
 *
 * 流内的 `output_item.added` 与 `response.completed.output` 都必须走这里：
 * 两处各算一次就会出现「流里是上游给的 c1、收尾里是编出来的 call_1」，
 * 客户端拿 `function_call_output.call_id` 回来对账时对不上。
 *
 * 上游没给 id 时（参数先到的路径、或上游本就没发 id）用一个确定的占位
 * `call_<outputIndex>`：同一个槽位每次都得到同一个值。
 */
function callIdOf(session: CodecSession | undefined, slot: number, upstreamID: string | undefined): string {
  const st = sessionOf(session)
  const remembered = st?.callIds.get(slot)
  // 上游这次给了就以它为准（它才是真值）；没给就复用之前记下的，再没有就编一个
  if (upstreamID !== undefined) {
    st?.callIds.set(slot, upstreamID)
    return upstreamID
  }
  if (remembered !== undefined) return remembered
  const fallback = `call_${MESSAGE_OUTPUT_INDEX + 1 + slot}`
  st?.callIds.set(slot, fallback)
  return fallback
}

/** 开一个工具条目（`output_item.added`）。 */
function openToolItemFrame(
  session: CodecSession | undefined,
  slot: number,
  id: string | undefined,
  name: string,
): string {
  const outputIndex = MESSAGE_OUTPUT_INDEX + 1 + slot
  return eventFrame(
    'response.output_item.added',
    JSON.stringify({
      type: 'response.output_item.added',
      output_index: outputIndex,
      item: {
        type: 'function_call',
        // item.id 是**条目** id，用分配到的槽位，必须与 delta 帧的 item_id 一致
        id: toolItemID(outputIndex),
        // call_id 是模型给的调用 id —— 与 completed.output 走同一个来源
        call_id: callIdOf(session, slot, id),
        name,
        arguments: '',
      },
    }),
  )
}

/**
 * 这条流工具条目的槽位，**按分配顺序**（= 输出顺序）。
 *
 * 必须从 `toolOrder` 的 value 排序取，而不是拿 key（chatIndex）：key 是上游的
 * 编号，跨协议时既不连续也不代表顺序；槽位才是 output_index 的依据。
 */
function toolSlotsOf(session: CodecSession | undefined): number[] {
  const st = sessionOf(session)
  if (st === undefined) return []
  return [...st.toolOrder.values()].sort((a, b) => a - b)
}

export const responsesCodec: ProtocolCodec = {
  id: 'responses',

  /**
   * 一条流的编码会话。
   *
   * **必须实现**：`endFrames` 要在流末发出带**整段文本**的
   * `response.content_part.done` / `response.output_item.done`，而它拿不到流过的字
   * —— 文本只能在这里攒（见 `encodeFrame` 的 `text` 分支）。不实现的话 done 帧
   * 永远发不出去，客户端会把 item 一直挂在 in_progress。
   */
  createSession() {
    return { state: { text: '', toolOrder: new Map(), callIds: new Map() } as ResponsesSession }
  },

  /** Responses 请求 → Chat Completions 请求。 */
  toChat(body, ctx) {
    const out: JsonObject = { ...body }
    delete out.input
    delete out.instructions
    delete out.tools
    delete out.max_output_tokens
    delete out.previous_response_id
    delete out.store
    delete out.include
    delete out.reasoning

    const messages: unknown[] = []
    const instructions = str(body.instructions)
    if (instructions !== undefined) messages.push({ role: 'system', content: instructions })
    /*
     * **必须过滤 undefined**，不能直接 push。
     *
     * `inputItem` 对不认识的条目（Codex 每轮都会重放的 `reasoning`、
     * `item_reference`、`web_search_call`）返回 undefined —— 「不认识就是不认识」，
     * 那是正确的。但把 undefined 推进数组会变成 JSON 的 `null`，规范请求里就有了
     * `messages:[...,null,...]`：上游一律 400，而本仓把 `bad_request` 判成整条腿
     * 失败，组合逐腿全灭，客户端只看到 `all models unavailable`
     * （GitHub issue CARVIN94/dsh-router#14 的真实报错）。
     *
     * 也**不**能给它补一个空 content 的消息：那会把一个不存在的消息变成一条真空
     * 消息，上游照样会拒。丢弃是这个方向上唯一安全的选择。
     */
    for (const m of arr(body.input) ?? []) {
      const msg = inputItem(m)
      if (msg !== undefined) messages.push(msg)
    }
    out.messages = messages
    if (body.max_output_tokens !== undefined) out.max_tokens = body.max_output_tokens
    if (body.temperature !== undefined) out.temperature = body.temperature
    if (body.top_p !== undefined) out.top_p = body.top_p
    const tools = convertTools(body.tools)
    if (tools.length > 0) out.tools = tools
    if (ctx.stream) out.stream = true
    return out
  },

  /** Chat Completions 请求 → Responses 请求。 */
  fromChat(body, ctx) {
    const out: JsonObject = { ...body }
    delete out.messages
    delete out.tools
    delete out.stream
    delete out.max_tokens

    const input: unknown[] = []
    const instructions: string[] = []
    for (const m of arr(body.messages) ?? []) {
      const msg = obj(m)
      if (msg === undefined) continue
      const role = str(msg.role)
      if (role === 'system' || role === 'developer') {
        const t = contentText(msg.content)
        if (t !== '') instructions.push(t)
        continue
      }
      // tool 角色 → `function_call_output`：Chat 把工具结果放在 role:'tool'，
      // Responses 放在一个独立的 input 项里。丢了它上游会以为「工具从没被调用过」，
      // 于是重复发起同一个调用 —— 表现为无限工具循环。
      if (role === 'tool') {
        input.push({
          type: 'function_call_output',
          call_id: str(msg.tool_call_id) ?? '',
          output: contentText(msg.content),
        })
        continue
      }
      const text = contentText(msg.content)
      // 文本永远是 message 项（空文本就不造一个空 message）
      if (text !== '') {
        input.push({
          type: 'message',
          role: role === 'assistant' ? 'assistant' : 'user',
          content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
        })
      }
      // assistant 的 tool_calls → 每个一个 `function_call` 项（Responses 没有
      // 嵌套的 tool_calls，是平铺的独立项）。
      if (role === 'assistant') {
        for (const tc of arr(msg.tool_calls) ?? []) {
          const call = obj(tc)
          const fn = obj(call?.function)
          if (call === undefined || fn === undefined) continue
          const name = str(fn.name)
          if (name === undefined) continue
          input.push({
            type: 'function_call',
            call_id: str(call.id) ?? '',
            name,
            arguments: str(fn.arguments) ?? '{}',
          })
        }
      }
    }
    if (instructions.length > 0) out.instructions = instructions.join('\n\n')
    out.input = input
    if (body.max_tokens !== undefined) out.max_output_tokens = body.max_tokens
    const tools = (body.tools as unknown[] | undefined)?.map(chatToolToResponses).filter((t) => t !== undefined)
    if (tools !== undefined && tools.length > 0) out.tools = tools
    if (ctx.stream) out.stream = true
    return out
  },

  /* ---------------- 响应侧：Responses SSE → ChatEvent ---------------- */

  decodeFrame(frame, event) {
    let payload: JsonObject
    try {
      payload = JSON.parse(frame) as JsonObject
    } catch {
      return []
    }
    switch (event) {
      case 'response.output_text.delta': {
        const delta = str(payload.delta)
        return delta === undefined ? [] : [{ type: 'text', text: delta }]
      }
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta': {
        const delta = str(payload.delta)
        return delta === undefined ? [] : [{ type: 'reasoning', text: delta }]
      }
      case 'response.function_call_arguments.delta': {
        const delta = str(payload.delta)
        if (delta === undefined || delta === '') return []
        // output_index 是「这一轮里第几个输出项」，与函数名无关；用 item_id 映射
        // 成连续 index 的活儿在 decode 层做不了（无状态），故这里直接用
        // output_index，由调方保证它与 tool-start 用的是同一套编号。
        return [{ type: 'tool-args', index: num(payload.output_index) ?? 0, delta }]
      }
      case 'response.output_item.added':
        return outputItemEvents(payload)
      case 'response.completed':
        return completedEvents(payload)
      case 'response.failed':
      case 'error': {
        const err = obj(obj(payload.response)?.error) ?? obj(payload.error)
        const message = str(err?.message) ?? str(payload.message) ?? 'upstream error'
        return [{ type: 'error', message }]
      }
      default:
        return []
    }
  },

  /* ---------------- 响应侧：ChatEvent → Responses SSE ---------------- */

  encodeFrame(event, session) {
    switch (event.type) {
      case 'text': {
        // 攒进会话：done 事件要带整段文本（见 createSession 的注释）。
        // 会话是「一条流一个」，所以并发流不会互相串。
        const st = sessionOf(session)
        if (st !== undefined) st.text += event.text
        return [
          eventFrame(
            'response.output_text.delta',
            JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: event.text }),
          ),
        ]
      }
      /*
       * reasoning 增量：**故意不开 reasoning 条目**，也不发占位。
       *
       * 与文本 delta 的处境同形（delta 落不到已开启的条目上），但两者代价不对称：
       *  - 文本条目是**内容主体**，缺它整轮答案是空的，且它天然恒为 index 0、
       *    每条响应至多一个 —— 编号是常量，没有跨帧协调成本。
       *  - reasoning 条目在 `output` 里的位置**与文本、工具共享同一个编号空间**，
       *    而它与文本是**交错到达**的（实测：想→答→想→答）。一旦给它开条目，
       *    就必须在整条流里维护「下一个可用 index」的计数器，并让文本/工具的
       *    index 也由它分配（否则又回到互相抢号），同时 `content_part.added/done`
       *    还要对 reasoning 条目换一种 part 类型 —— 改动面远大于收益。
       *
       * 收益侧没有证据：Codex 的核心诉求是**最终答案**落在条目上（issue #14
       * 的空白答案就是这条），reasoning 摘要是可丢弃的旁支；参考实现
       * （horizon-one `responses.go` 的 EventReasoning）同样只发裸 delta、
       * 不开条目，真机没有对应故障报告。
       *
       * 结论：保持现状，风险写进报告由项目主人裁决。**不能**只为了让帧看起来
       * 完整而塞一个不会被客户端认领的占位条目。
       */
      case 'reasoning':
        return [
          eventFrame(
            'response.reasoning_summary_text.delta',
            JSON.stringify({ type: 'response.reasoning_summary_text.delta', output_index: 0, delta: event.text }),
          ),
        ]
      case 'tool-start': {
        // 分配（或复用）这个 chatIndex 的槽位
        const opened = toolSlotOpened(session, event.index)
        const slot = toolSlot(session, event.index)
        // **先把上游给的 call_id 记下来**，即使这一帧不发条目也要记：
        // 参数先到的路径里槽位已经被开过，但上游真 id 是在这里才到达的，
        // 收尾的 `completed.output` 必须用它，而不是早先编的占位。
        callIdOf(session, slot, event.id)
        // 槽位已由先到的 tool-args 开过：不再重复发 output_item.added
        // （同一个 output_index 开两次，客户端会当成两个条目）。
        if (opened) return []
        return [openToolItemFrame(session, slot, event.id, event.name ?? '')]
      }
      case 'tool-args': {
        // 参数可能**先于**名字到达：`decodeToolCalls` 只在有 name/id 时才发
        // `tool-start`，有的上游第一帧就只给参数。那时这一帧自己开条目 ——
        // 否则参数落到一个从没开启的 output_index 上，客户端丢弃它，
        // 整次工具调用的参数就永远拼不完整（与 issue #14 同一失败类别）。
        const opened = toolSlotOpened(session, event.index)
        const slot = toolSlot(session, event.index)
        const outputIndex = MESSAGE_OUTPUT_INDEX + 1 + slot
        const delta = eventFrame(
          'response.function_call_arguments.delta',
          JSON.stringify({
            type: 'response.function_call_arguments.delta',
            item_id: toolItemID(outputIndex),
            output_index: outputIndex,
            delta: event.delta,
          }),
        )
        if (opened) return [delta]
        return [openToolItemFrame(session, slot, undefined, ''), delta]
      }
      case 'usage':
        return [] // usage 只在 response.completed 里给，见 endFrames
      case 'error':
        return [
          eventFrame(
            'error',
            JSON.stringify({ type: 'error', code: 'server_error', message: event.message }),
          ),
        ]
      case 'finish':
        return [] // 收尾在 response.completed，由 endFrames 负责
    }
  },

  /**
   * 流开始的三帧 —— **开启条目生命周期**，不是只发一个信封。
   *
   * Responses 的 SSE 是**条目生命周期**：客户端按 `output_index` 追条目，
   * 一个 delta 落不到已开启的条目上就被**丢弃**。所以顺序是
   *
   *     response.created
   *     response.output_item.added     ← item 0 是一个 message
   *     response.content_part.added    ← 该 message 有一个 output_text 槽
   *     …response.output_text.delta…
   *
   * 只发 `response.created` 然后直接发 delta 是协议里不存在的顺序：
   * Codex 报 `OutputTextDelta without active item`，每个 delta 被丢，
   * 答案空白而 token 照花（GitHub issue CARVIN94/dsh-router#14，
   * 用户 2026-11-19 实测）。三帧开启是协议本来就要求的，缺的那一对是 bug。
   */
  startFrames() {
    return [
      eventFrame(
        'response.created',
        JSON.stringify({ type: 'response.created', response: { id: `resp_${Date.now().toString(36)}`, status: 'in_progress', output: [] } }),
      ),
      eventFrame(
        'response.output_item.added',
        JSON.stringify({
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'message', id: MESSAGE_ITEM_ID, status: 'in_progress', role: 'assistant', content: [] },
        }),
      ),
      eventFrame(
        'response.content_part.added',
        JSON.stringify({
          type: 'response.content_part.added',
          item_id: MESSAGE_ITEM_ID,
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        }),
      ),
    ]
  },

  /**
   * 流结束帧。
   *
   * **关闭与开启对称**：`startFrames` 开了 item + content_part，这里就要先关它们、
   * 再发 `response.completed`：
   *
   *     response.content_part.done   ← 带**整段文本**
   *     response.output_item.done    ← 带**整段文本**
   *     response.completed           ← status/usage 在这里（Codex 靠它判结束）
   *
   * 两个 done 带的是整段文本而不是增量 —— 这正是文本要攒进会话的原因。
   *
   * **空流不发 done**：没有任何 delta 时没有条目需要关闭，发出去反而让客户端
   * 以为收到一个空回复。那时只发 `response.completed`。
   */
  endFrames(ctx, session) {
    const completed = completedFrame(ctx.model, ctx.stream ? ctx.usage : undefined, ctx.finish, toolSlotsOf(session), session)
    const text = sessionOf(session)?.text ?? ''
    if (text === '') return [completed]
    return [
      eventFrame(
        'response.content_part.done',
        JSON.stringify({
          type: 'response.content_part.done',
          item_id: MESSAGE_ITEM_ID,
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text, annotations: [] },
        }),
      ),
      eventFrame(
        'response.output_item.done',
        JSON.stringify({
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            type: 'message',
            id: MESSAGE_ITEM_ID,
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text, annotations: [] }],
          },
        }),
      ),
      completed,
    ]
  },

  /**
   * 非流式响应体 → 规范事件。
   *
   * 非流式 Responses body 形状：`{output:[{type:'message',content:[{type:'output_text',text}]}
   * |{type:'function_call',name,arguments}], status, usage:{input_tokens,output_tokens}}`。
   * 与流式的 `response.output_item.added` / `response.completed` 共用同一组
   * item→事件 映射，见 `outputItemEvents`。
   */
  decodeJson(body) {
    const out: ChatEvent[] = []
    let index = 0
    let text = ''
    for (const item of arr(body.output) ?? []) {
      const it = obj(item)
      if (it === undefined) continue
      if (it.type === 'message') {
        for (const p of arr(it.content) ?? []) {
          const t = str(obj(p)?.text)
          if (t !== undefined) text += t
        }
        continue
      }
      if (it.type === 'function_call') {
        out.push({ type: 'tool-start', index, name: str(it.name) ?? '' })
        out.push({ type: 'tool-args', index, delta: str(it.arguments) ?? '' })
        index += 1
        continue
      }
      if (it.type === 'reasoning') {
        for (const s of arr(it.summary) ?? []) {
          const t = str(obj(s)?.text)
          if (t !== undefined) out.push({ type: 'reasoning', text: t })
        }
      }
    }
    if (text !== '') out.unshift({ type: 'text', text })
    const usage = obj(body.usage)
    if (usage !== undefined) {
      out.push({
        type: 'usage',
        promptTokens: num(usage.input_tokens) ?? 0,
        completionTokens: num(usage.output_tokens) ?? 0,
        cachedTokens: num(obj(usage.input_tokens_details)?.cached_tokens) ?? 0,
      })
    }
    const status = str(body.status)
    if (status === 'incomplete') out.push({ type: 'finish', reason: 'length' })
    else if (status === 'failed') out.push({ type: 'finish', reason: 'error' })
    else out.push({ type: 'finish', reason: 'stop' })
    return out
  },

  /** 规范事件 → 非流式 body。 */
  encodeJson(events, ctx) {
    const output: JsonObject[] = []
    let status = 'completed'
    let usage = { input: 0, output: 0 }
    for (const ev of events) {
      switch (ev.type) {
        case 'text':
          if (output.length > 0 && output[output.length - 1]?.type === 'message') {
            const c = (output[output.length - 1] as JsonObject).content as JsonObject[]
            if (c.length > 0 && c[c.length - 1]?.type === 'output_text') {
              ;(c[c.length - 1] as JsonObject).text += ev.text
              break
            }
            c.push({ type: 'output_text', text: ev.text })
            break
          }
          output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ev.text }] })
          break
        case 'reasoning': {
          const last = output[output.length - 1]
          if (last?.type === 'reasoning') {
            ;((last.summary as JsonObject[])[0] as JsonObject).text += ev.text
          } else {
            output.push({ type: 'reasoning', summary: [{ type: 'summary_text', text: ev.text }] })
          }
          break
        }
        case 'tool-start':
          output.push({ type: 'function_call', id: ev.id ?? `fc_${ev.index}`, call_id: ev.id ?? `call_${ev.index}`, name: ev.name ?? '', arguments: '' })
          break
        case 'tool-args': {
          const last = output[output.length - 1]
          if (last?.type === 'function_call') last.arguments += ev.delta
          break
        }
        case 'finish':
          if (ev.reason === 'length') status = 'incomplete'
          else if (ev.reason === 'error') status = 'failed'
          break
        case 'usage': usage = { input: ev.promptTokens, output: ev.completionTokens }; break
        case 'error': break
      }
    }
    return {
      id: `resp_${Date.now().toString(36)}`,
      object: 'response',
      status,
      model: ctx.model,
      output,
      usage: { input_tokens: usage.input, output_tokens: usage.output, total_tokens: usage.input + usage.output },
    }
  },
}

/* ------------------------------------------------------------------ */
/* 请求侧实现                                                         */
/* ------------------------------------------------------------------ */

/**
 * Responses 的 input 项 → Chat message。
 *
 * **不认识的条目返回 undefined，由调用方丢弃**（`toChat` 里过滤）。
 * 这是 Responses 与 Chat 的固有差异：Responses 的 `input` 是一个**条目**列表，
 * 混着消息、函数调用、以及纯服务端的记账条目（`reasoning` / `item_reference` /
 * `web_search_call`）；Chat 的 `messages` 只有消息。没有对应物的条目必须消失，
 * 而不是变成一个占位 —— 占位（null 或空 content 消息）会让上游 400。
 * 参考实现对同一个函数也是 `return nil`，由调用方过滤。
 */
function inputItem(item: unknown): JsonObject | undefined {
  const it = obj(item)
  if (it === undefined) return undefined
  const type = str(it.type)
  // 消息形态
  if (type === 'message' || type === undefined) {
    const role = str(it.role) ?? 'user'
    const content = it.content
    if (typeof content === 'string') return { role, content }
    const text: string[] = []
    for (const p of arr(content) ?? []) {
      const part = obj(p)
      const t = part === undefined ? undefined : (str(part.text) ?? str(part.output_text))
      if (t !== undefined) text.push(t)
    }
    return { role, content: text.join('\n\n') }
  }
  // function_call 形态（模型上一轮发起的调用）
  if (type === 'function_call') {
    return {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: str(it.call_id) ?? str(it.id) ?? '',
        type: 'function',
        function: { name: str(it.name) ?? '', arguments: str(it.arguments) ?? '' },
      }],
    }
  }
  // function_call_output 形态（用户回传的工具结果）
  if (type === 'function_call_output') {
    return { role: 'tool', tool_call_id: str(it.call_id) ?? '', content: str(it.output) ?? '' }
  }
  return undefined
}

/** Chat 的 content（字符串或 parts）→ 纯文本。 */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  const parts: string[] = []
  for (const p of arr(content) ?? []) {
    const t = str(obj(p)?.text)
    if (t !== undefined) parts.push(t)
  }
  return parts.join('\n\n')
}

/** Chat tools → Responses tools（扁平形态）。 */
function convertTools(tools: unknown): JsonObject[] {
  const out: JsonObject[] = []
  for (const t of arr(tools) ?? []) {
    // Responses 的 tools 是扁平的；兼容被中间层包过一层的输入
    const tool = obj(t)
    const fn = tool === undefined ? undefined : (obj(tool.function) ?? tool)
    if (fn === undefined) continue
    const name = str(fn.name)
    if (name === undefined) continue
    out.push({
      type: 'function',
      // Chat 的具名工具是 `{type:'function', function:{...}}`，规范形态就是
      // Chat 形态 —— 所以这里必须**恢复包装**，否则跨协议往返时工具被丢掉
      // （Responses 上游能接受扁平形态，但 Router 只认 Chat 形态）。
      function: {
        name,
        description: str(fn.description) ?? '',
        parameters: obj(fn.parameters) ?? { type: 'object', properties: {} },
      },
    })
  }
  return out
}

/**
 * Chat tool → Responses tool（`fromChat` 方向）。Responses 的 tools 是**扁平**的
 * `{ type:'function', name, description, parameters }`，而 Chat 的具名工具多包了
 * 一层 `function`。不解包的话 `tool.name` 恒为 undefined，工具被静默全部丢掉。
 */
function chatToolToResponses(t: unknown): JsonObject | undefined {
  const tool = obj(t)
  if (tool === undefined) return undefined
  const fn = obj(tool.function) ?? tool
  const name = str(fn.name)
  if (name === undefined) return undefined
  return {
    type: 'function',
    name,
    description: str(fn.description) ?? '',
    parameters: obj(fn.parameters) ?? { type: 'object', properties: {} },
  }
}

/* ------------------------------------------------------------------ */
/* 响应侧实现                                                         */
/* ------------------------------------------------------------------ */

/** `response.output_item.added`：函数调用项给出名字。 */
function outputItemEvents(payload: JsonObject): ChatEvent[] {
  const item = obj(payload.item)
  if (item === undefined || item.type !== 'function_call') return []
  return [{
    type: 'tool-start',
    index: num(payload.output_index) ?? 0,
    ...(str(item.id) === undefined ? {} : { id: str(item.id) }),
    name: str(item.name) ?? '',
  }]
}

/** `response.completed`：收尾 + 用量都在这帧。 */
function completedEvents(payload: JsonObject): ChatEvent[] {
  const response = obj(payload.response)
  const out: ChatEvent[] = []
  const usage = obj(response?.usage)
  if (usage !== undefined) {
    out.push({
      type: 'usage',
      promptTokens: num(usage.input_tokens) ?? 0,
      completionTokens: num(usage.output_tokens) ?? 0,
      cachedTokens: num(obj(usage.input_tokens_details)?.cached_tokens) ?? 0,
    })
  }
  const status = str(response?.status)
  if (status === 'failed') {
    out.push({ type: 'finish', reason: 'error' })
  } else if (status === 'incomplete') {
    // `incomplete_details.reason` 只可能是 `max_output_tokens` / `content_filter`。
    // 别看 `status` 本身：`incomplete` 不等于截断，content_filter 也是 incomplete。
    out.push({ type: 'finish', reason: finishOf(str(obj(response?.incomplete_details)?.reason)) })
  } else {
    // `status:'completed'` 本身**不带**收尾原因（Responses 没有 finish_reason
    // 字段），真原因是 output 里有没有 function_call：有就是 tool-calls。
    // 读不到 output 时按 stop —— 这是 Responses 语义上的「正常说完」。
    out.push({ type: 'finish', reason: outputHasToolCall(response?.output) ? 'tool-calls' : 'stop' })
  }
  return out
}

/** `response.output` 里有没有 `function_call` 项。 */
function outputHasToolCall(output: unknown): boolean {
  for (const item of Array.isArray(output) ? output : []) {
    if (obj(item)?.type === 'function_call') return true
  }
  return false
}

/**
 * 纯文本轮的 `response.completed.output`：只有那个 message 条目，带最终文本。
 *
 * 与 done 帧同一套判断：**没有任何 delta 时给空数组**。那时确实没有产出过内容，
 * 报一个空 message 条目反而等于宣称「模型回了一个空回复」。
 */
function messageOnlyOutput(text: string): JsonObject[] {
  if (text === '') return []
  return [{
    type: 'message',
    id: MESSAGE_ITEM_ID,
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  }]
}

/**
 * `response.completed.output`：按 `output_index` 摆放的**稠密**条目数组。
 *
 * 两条约束同时成立：
 *  - `output` 是按 `output_index` 索引的数组，所以条目必须落在与流内
 *    `response.output_item.added` **相同**的位置（message 占 0、工具从 1 起，
 *    见 `toolOutputIndex`）。错位等于客户端按 index 找不到条目。
 *  - 数组必须**稠密**：真实 API 的 `output` 是条目数组，客户端会直接遍历取
 *    `.type` —— 塞 `null` 会让它崩在访问属性上。所以位置 0 放我们**确实开过**
 *    的那个 message 条目（`startFrames` 每条流都开），而不是占位空值。
 *
 * 一个工具条目都没有时（上游给了 `finish_reason:'tool_calls'` 却没发工具帧），
 * 仍然放一个工具项 —— `completedEvents` 与客户端都靠 `output` 里有没有
 * `function_call` 判断「这轮是调工具还是说完」，空数组会被读成 `stop`。
 *
 * `call_id` 取自会话里存下的**上游真值**（`callIdOf`），不在这里现编：
 * 客户端拿 `function_call_output.call_id` 回来对账时，两边必须是同一个值。
 * message 条目的 `content` 填**整段文本** —— 真实 Responses 的
 * `completed.output` 里 message 就带最终文本，只读这里的客户端否则看到空回复。
 */
function completedOutput(session: CodecSession | undefined, toolSlots: number[], text: string): JsonObject[] {
  // 位置 0 是 message 条目；工具条目紧接其后，**按槽位顺序 push**。
  // push 而不是按下标赋值：槽位本身已经是 0,1,2,… 连续的，push 保证数组
  // 永远稠密、`output[k]` 的位置恒等于 output_index。
  const out: JsonObject[] = [
    {
      type: 'message',
      id: MESSAGE_ITEM_ID,
      status: 'completed',
      role: 'assistant',
      // 文本已经在会话里（done 帧用的就是它），这里只读一份，不再攒第二份
      content: [{ type: 'output_text', text, annotations: [] }],
    },
  ]
  // 上游说 tool-calls 却一帧工具都没发（断流/上游异常）：仍要放一个工具条目，
  // 否则 `completedEvents` 与客户端读 `output` 判不出「这轮是调工具」。
  const slots = toolSlots.length > 0 ? toolSlots : [0]
  for (const slot of slots) {
    out.push({
      type: 'function_call',
      // 与 `output_item.added` / `function_call_arguments.delta` 同一个条目 id
      id: toolItemID(MESSAGE_OUTPUT_INDEX + 1 + slot),
      // 与流内 output_item.added 走同一个来源，不再现编
      call_id: callIdOf(session, slot, undefined),
      name: '',
      arguments: '',
    })
  }
  return out
}

/**
 * 拼 `response.completed` 帧（收尾时由调用方带用量与收尾原因调）。
 *
 * `output` 里要写 `function_call` 占位项（当 finish 是 tool-calls 时）——
 * Responses 没有 finish_reason 字段，客户端（以及我们自己的 `completedEvents`）
 * 只能靠 `output` 里有没有 function_call 判断「这轮是调工具还是说完」。
 * 少了这条，工具轮在往返后会被认成普通结束。
 *
 * `toolSlots` 是这条流工具条目分配到的槽位（0,1,2,… 按开过的顺序）。**必须传**：
 * `output` 是按 `output_index` 索引的数组，占位项要落在与流内
 * `response.output_item.added` **相同**的位置上；否则客户端按 index 找不到条目
 * （位置 0 被 message 条目占着，见 `toolOutputIndex`）。
 */
export function completedFrame(
  model: string,
  usage?: { promptTokens: number; completionTokens: number; cachedTokens?: number },
  finish?: string,
  toolSlots: number[] = [],
  /**
   * 会话（可选）：有它就能取到流内**上游真给的** `call_id` 与整段文本。
   * 不传时（单帧转换/非流式）退回确定性的占位，形状仍然合法。
   */
  session?: CodecSession,
): string {
  const response: JsonObject = {
    id: `resp_${Date.now().toString(36)}`,
    object: 'response',
    // 收尾原因映射到 Responses 的终态：长度截断 → incomplete，其余 completed。
    // 没有 `error` 分支：流内错误走 `error` 事件，不会走到收尾帧。
    status: finish === 'length' ? 'incomplete' : 'completed',
    model,
    output: finish === 'tool-calls'
      ? completedOutput(session, toolSlots, sessionOf(session)?.text ?? '')
      : messageOnlyOutput(sessionOf(session)?.text ?? ''),
  }
  if (finish === 'length') response.incomplete_details = { reason: 'max_output_tokens' }
  if (usage !== undefined) {
    response.usage = {
      input_tokens: usage.promptTokens,
      output_tokens: usage.completionTokens,
      total_tokens: usage.promptTokens + usage.completionTokens,
      ...(usage.cachedTokens !== undefined && usage.cachedTokens > 0
        ? { input_tokens_details: { cached_tokens: usage.cachedTokens } }
        : {}),
    }
  }
  return eventFrame('response.completed', JSON.stringify({ type: 'response.completed', response }))
}

/** Responses 的 usage 帧（若调用方要单独发）。 */
export function usageFrame(event: Extract<ChatEvent, { type: 'usage' }>): string {
  return dataFrame(JSON.stringify({ type: 'response.completed', response: { usage: event } }))
}

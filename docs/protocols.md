# 协议矩阵

dsh-router 的对外面不止 OpenAI Chat Completions。四种协议**双向互转**:

| 协议 | 入口 | 客户端 |
| --- | --- | --- |
| `chat` | `POST /v1/chat/completions` | OpenAI SDK / Cline / DSH 设置-模型 |
| `anthropic` | `POST /v1/messages` | Claude Code |
| `responses` | `POST /v1/responses` | Codex |
| `gemini` | `POST /v1beta/models/<model>:generateContent`<br>`POST /v1beta/models/<model>:streamGenerateContent` | Gemini CLI |

## 为什么是「一个规范形态」而不是 12 条翻译路径

四种协议两两互转是 4×3 = 12 条路径,逐条实现必然长出一打互相不一致的版本。
收敛成「全部先转成规范形态、再从规范形态转出去」之后:

```
外来请求 ──decode──┐                ┌──encode── 外来响应
                   ├─ 规范形态 ────┤
供应商请求 ◀─encode─┘                └─decode──▶ 供应商响应
```

只需要 N 个协议模块(N=4),而不是 N² 条路径;加第五种协议只是再加一个模块,
已有路径一行不改。

**规范形态选 OpenAI Chat Completions(请求体)+ 一组扁平事件(响应流)**,
不是随便挑的:供应商契约(`suppliers/contract.ts` 的 `chatOnce`)今天就是
「吃 Chat Completions 请求体、吐 OpenAI SSE」。选别的形态等于把每个已装供应商
插件都改一遍。

## 模块

| 文件 | 职责 |
| --- | --- |
| `types.ts` | `ProtocolId`、`ChatEvent`、`ProtocolCodec` 契约、`finishOf` 对照表、不可信 JSON 取值工具 |
| `sse.ts` | 只做分帧(跨 chunk 缓冲)/拆 `event:`+`data:`/拼帧,**不懂任何协议语义** |
| `chat.ts` | 规范形态本身:编解码是恒等变换,外加事件映射(四种协议的共享脊柱) |
| `anthropic.ts` | `message_start` / `content_block_*` / `message_delta` / `message_stop` |
| `responses.ts` | `response.created` / `output_item.added` / `function_call_arguments.delta` / `response.completed` |
| `gemini.ts` | `contents` / `parts` / `functionDeclarations` / `usageMetadata` |
| `index.ts` | **静态**注册表(刻意不做运行时发现:四种协议是编译期就知道的集合) |
| `stream.ts` | `StreamState`(一次流的有状态累加)+ `translateStream`(接字节流) |
| `entry.ts` | 四个入站入口的薄壳:认路径、翻请求体、套响应流 |

## 三条设计约束

### 1. 核心不认识协议

`Router` 的职责是「选号/冷却/回退/记账」,它不该知道世界上有几种协议。
`protocol/entry.ts` 只做三件与协议有关的事:认路径、翻请求体、翻响应体,剩下
全部委托给 `Router.chatCompletions` —— 于是四种协议**自动**获得账号池、组合
回退、首字节预算、断流补帧、用量统计,一个都不用重写。

响应侧因为 `chatCompletions` 直接往 `res` 写 SSE,所以传一个 `ResponseSink`
进去:非 chat 协议用 `outboundSink` 中继翻译,而它只是转发器 —— Router 那套
「客户端断开就取消上游流」的逻辑监听的是**真实 res 的 close**,照旧生效。

### 2. 翻译层是纯函数,分帧状态按请求隔离

`toChat` / `fromChat` / `decodeFrame` / `encodeFrame` / `encodeJson` /
`decodeJson` 都不碰账号池、不碰 `res`,可以单测。

需要跨帧记忆的部分(usage 分散在多帧、工具名先于参数、收尾帧要在流末补)
放在 **`StreamState` / `ChunkTranslator`**,一个请求一个实例。早先 Gemini 的
工具名映射放在模块级 Map 上靠「记得调 reset」来防串名 —— 那是错的:并发两条流
各自的 `ls` 会抢同一个 index。现在由 `ProtocolCodec.createSession()` 在请求
边界建一份,随流结束丢弃。

### 3. 丢东西要写明,不要猜

规范形态只覆盖**能表达的部分**。各家私有的、没有对应概念的东西在跨协议时
会被**丢掉**,不是被翻译 —— 每条丢弃都在对应模块注释里点名:

- Anthropic 的 `cache_control`(Chat 的缓存是上游自动的,硬造一个 `prompt_cache_key` 是猜)
- Anthropic 的 `thinking.budget_tokens`(只保留为 reasoning 增量)
- Anthropic 的 `mcp_servers` / `container` / `context_management`(客户端侧特性)
- Responses 的 `previous_response_id` / `store`(我们的供应商契约是无状态的)
- Responses 的 `input` 里没有 Chat 对应物的**条目**(`reasoning` / `item_reference` /
  `web_search_call`…)：直接丢弃,**不许变成占位**(见下)
- Responses 的 `include` / `text.format`(跨协议没有对应物)
- Gemini 的 `safetySettings`

**丢弃与占位的区别是 issue #14 的根因**。`toChat` 早先把 `inputItem()` 的返回值
无条件 `push` 进 `messages`,而不认识的条目返回 `undefined` —— 一条 Codex 请求
(带过思考,于是每轮重放 `reasoning` 条目)转出来是 `messages:[…,null,…]`,
上游一律 400,组合逐腿全灭,客户端只看到 `all models unavailable`。补一个「空
content 消息」也救不了:那只是把 null 换成一个上游同样会拒的形状。**没有对应物
的条目必须消失。**

## 各协议的坑

### 工具调用:三种编码

| 协议 | 工具调用形态 |
| --- | --- |
| Chat | `tool_calls[].function.arguments` 是 **JSON 字符串增量** |
| Anthropic | `content_block_start` 给 `name`,后续 `input_json_delta.partial_json` 给增量 |
| Responses | `output_item.added` 给 `name`,后续 `function_call_arguments.delta` 给增量 |
| Gemini | `functionCall` 的 `args` 是**整块对象**,没有增量形态 |

Gemini 是唯一「名字和参数不同帧、参数还不可分」的:名字在 `functionCall.name`
里,而规范形态的 `tool-args` 不带名字。所以 `gemini.ts` 需要 index↔name 映射,
靠 `createSession()` 保证只在一条流内有效。

### Responses 的流是**条目生命周期**,不是扁平 delta 流

这是 Codex 接上来之后最容易踩的一个坑(issue #14):`response.output_text.delta`
的每一帧都带 `output_index`,客户端按它把增量落到**已开启的条目**上;落不到就
**丢**,不报错。所以只发 `response.created` 再发 delta 是协议里不存在的顺序 ——
Codex 记 `OutputTextDelta without active item`,每个 delta 被丢,**答案空白而
token 照花**。

正确的开/闭是对称的:

```
response.created
response.output_item.added      ← item 0 是 message
response.content_part.added     ← 该 message 有一个 output_text 槽
…response.output_text.delta…
response.content_part.done      ← 带**整段**文本
response.output_item.done       ← 带**整段**文本
response.completed              ← status / usage 在这里
```

四条规矩,每条都对应一次真实的坏:

1. **done 带整段文本,不是增量** → 文本必须攒进 `createSession()` 的会话态
   (一条流一个,`StreamState` 建)。不实现 `createSession` 这份状态根本拿不到,
   两个 done 永远发不出去(参考实现第一版就是这么错的)。
2. **空流不发 done** → 没有任何 delta 时没有条目要关,发了会让客户端以为收到
   一个空回复。空流只发 `created` + `completed`。
3. **编号只有一个来源**。message 条目占 `output_index: 0`(`startFrames` 每条流
   都开它),工具条目**按开过的顺序**从 1 起编号 —— 不能直接用 Chat 的
   `tool_calls[].index`:那个只在 OpenAI 原生路径上连续,跨协议来的规范事件不保证,
  跳号会让 `response.completed.output` 变成稀疏数组,序列化时中间是 `null`,
   客户端遍历取 `.type` 就崩。编号分配收在 `toolSlot()` 一个函数里,
   `output_item.added` / `function_call_arguments.delta` / `completed.output`
   三处共用。
4. **`item.id` 与 `call_id` 不是一个东西**。`item.id`(`fc_<slot>`)是条目的身份,
   delta 帧的 `item_id` 靠它关联,三处必须同一个值;`call_id` 是**模型给的调用 id**,
   客户端拿 `function_call_output.call_id` 回来对账。把上游给的 id 塞进 `item.id`,
   参数增量就落到虚空 —— 与第 3 条同属「引用落不到条目上」这一类失败。

`reasoning` 的 delta (`response.reasoning_summary_text.delta`) 目前**不开条目**。
它与文本是交错到达的(想→答→想→答),给它开条目就要在整条流里维护一个「下一个
可用 index」的分配器并让文本/工具也走它,改动面远大于收益;而 reasoning 摘要是
可丢弃的旁支,丢了不影响最终答案。**知道这是残留风险,别当成已解决。**

### 收尾:四种词汇

| 协议 | 「说完了」怎么表达 |
| --- | --- |
| Chat | `finish_reason: "stop"` + `data: [DONE]` |
| Anthropic | `message_delta.stop_reason` + 独立的 `message_stop` **事件** |
| Responses | `response.completed`,里面 `status: "completed" | "incomplete"` |
| Gemini | 同帧的 `finishReason: "STOP" | "MAX_TOKENS"` |

`encodeFrame(finish)` 只发**原因那一帧**,`endFrames()` 发**终止帧**。
两处都发会出现两个 `message_stop`,Anthropic 客户端会把后一个当成新一轮开始。

### 用量:分散在不同帧

Anthropic 把输入用量放 `message_start`、输出放 `message_delta`;其余协议
最后一帧才给。`StreamState` 的 `mergeUsage` 用**字段级 max**合并(与
`router/usage-tokens.ts` 的 `mergeUsage` 同规则)—— 覆盖会让后一帧把前面的
输入清零。

## 接线与语义上的七个坑（真宿主实测踩出来的）

编解码器全绿、端点却不通 —— 这几条都属于**接线**而非翻译，症状离根因很远。

### 1. prefix 路由不能带尾斜杠

宿主 `Table.match()` 的判据是

```js
pathname === prefix || pathname.startsWith(prefix + '/')
```

注册 `'/v1beta/models/'` 会让它去比 `'/v1beta/models//'`，**永不匹配** →
落到宿主兜底，表现为 GET `404` / POST `405`。正确写法是不带尾斜杠的
`'/v1beta/models'`。

### 2. `chatCompletions` 造了 sink 却没用它

`const out = sink === undefined ? res : sinkRes(sink)` 造完之后，方法体内仍
一律写 `res` ⇒ 非 chat 客户端收到的还是 OpenAI 形态。`wiring.test.ts` 现在
**静态扫这一段**：方法体内除签名与 `out` 定义行外，出现任何 `res` 就红。

### 3. 入站的 tools 方向搞反了

Anthropic 工具是扁平的 `{name, description, input_schema}`，Chat 要
`{type:'function', function:{name, parameters}}`。`toChat` 的 `convertTools`
一度读的是 `tool.function.*`（出站方向的形状）⇒ **Claude Code 的所有工具被
静默丢光**，模型回答「我没有这个工具」。出站方向当时有判据，入站一条都没有。

### 4. 流式标志在 Gemini 的 URL 里，不在 body 里

Gemini 的官方契约是靠路径区分：`:streamGenerateContent` / `:generateContent`，
请求体里**没有** `stream` 字段。只看 `body.stream` 会把流式请求当非流式，
客户端按 SSE 解析一整个 JSON ⇒ 空响应。`parseInbound` 现在接受
`streamFromPath`（路径优先于 body）。

### 5. 收尾帧的顺序按协议分治，不能统一

`StreamState.finishStream()` 原本固定发 `finish → usage → endFrames`。这对
Anthropic/Responses 是对的（收尾帧在最后），对 Gemini 是**致命**的：

Gemini 没有参数增量形态，`functionCall` 必须攒到流末才发（见下一条），而
`finishReason` 是「本轮说完了」的标记 —— 客户端看到它就收尾。若 `finishReason`
先出，随后补发的 `functionCall` 被丢掉，表现为「工具永远调不动」。

所以 `gemini.encodeFrame(finish)` 返回空，`finishReason` 改由 `endFrames` 在
补发完 `functionCall` **之后**发出。判据直接断言
`indexOf('functionCall') < indexOf('finishReason')`。

### 6. 收尾帧的用量不能单独发

Anthropic 的 `message_delta` 是**收尾帧**：`stop_reason` 与 `output_tokens`
必须同帧。先发 finish（带占位 `output_tokens: 0`）再发 usage，会让流尾出现
两个 `message_delta`，客户端取第一个就把用量读成 0。

修法是给 `CodecSession` 加一个 `usage` 槽位，`finishStream` 派生一份带当前
用量的会话来编收尾帧。注意 `createSession` 是**可选**的（只有 Gemini 实现它），
所以派生时不能因 `encodeSession === undefined` 就跳过 —— 跳过等于用量永远送不进去。

### 7. 纯工具调用流在收尾前一个字节都没有

`outboundSink.end()` 曾经用 `headSent` 判断「要不要给个空流兜底」。但 Gemini
的 `functionCall` 攒到流末才发 ⇒ **纯工具调用轮次在收尾前没写过任何字节**，
`headSent` 是 false，于是收尾帧写完之后又被 `finishEmptyStream` 覆盖，两次
`writeHead` 打架，连接被掐断（2026-10-22 实测：请求 4.5 秒后 000）。

判据必须改成「尾巴有没有内容」，而不是「之前有没有写过」。

## 测试

三条线,缺一不可:

- **`protocol.test.ts`** —— 编解码器两两往返(纯函数、无 IO)。基础 + 回归,
  每条回归对应一个真实修掉的 bug(含**入站**的 tools 方向)。
- **`wire-e2e.test.ts`** —— 从 `outboundSink` 到真实字节。守的是接线:状态行、
  content-type、内容、收尾四件事同时搬对。
- **`wiring.test.ts`** —— 守**接线本身**:prefix 尾斜杠、`chatCompletions` 里
  有没有绕过 sink、四条入站路由是否都注册、Gemini 路径的流式意图与模型名是否
  真接进了 `parseInbound`、以及 Anthropic 收尾帧是否只发一次且带真用量。

- **`error-envelope.test.ts`** —— 错误**出口**:Router 写的 `error.code` 与状态码
  经过协议翻译后必须**原样到客户端**(`no_healthy_supplier` / `invalid_model` /
  `invalid_request` 三者不许被换成写死的 `upstream_error`,503 不许被换成 502),
  以及 Gemini 的 `error.code` / Anthropic 的 `error.type` 与真实状态码一致。

为什么都要:编解码器正确 ≠ 接线正确。`finishJson` 曾经把 Router 写的
**Chat 形态**用**客户端 codec** 去解(`choices` 字段根本不存在)—— 编解码器
各自都是对的,但客户端拿到 200 + 空内容。静默错,只有端到端能抓到。上面五条
接线坑则说明:**光有端到端也不够**,接线错误会让端到端测不到(路由根本没命中)。

最后一条(`error-envelope`)是 issue #14 补的:Router 侧写对了 503 +
`no_healthy_supplier`,**翻译层在最后一跳把 code 换成 `upstream_error`**,
于是 Codex 拿到的错误既说不出原因、也没有可据此判断「该不该重试」的语义。
只测 Router 或只测翻译层都抓不住这种错 —— 它必须端到端。


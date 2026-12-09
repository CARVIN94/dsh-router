# 扩展插件开发

扩展插件是**独立的 DSH 插件(npm 包)**,只提供**差异化能力**。已有的三家:

| 扩展 | 拦截面 | 形态 |
| --- | --- | --- |
| `dsh-router-ext-rtk` | `tools/execute` —— 改写 bash 命令 | 独立 npm 包 |
| `分层提示词`(`ext-prompt`) | `system-prompt/assemble` —— 注入/过滤段落 | **随核心分发**(行) |
| `Pele 渲染`(`ext-pele`) | **不拦任何宿主面** —— 只往对话里的 mermaid 代码块长一个按钮 | **随核心分发**(行) |

装好后出现在「设置 → 路由 → 扩展」,**开关不在那里** —— 启停的唯一入口是
官方插件页「设置 → 插件 → dsh-router-core」详情页的「路由组件」一节;面板这一页只列
已启用的扩展。**总开关**在这一层只读;但扩展自报的**子开关**(见下「子开关」一节)
在这一层可点。

⚠️ **随核心分发的两家不出现在「路由组件」一节**:它们是 core 自己 patch 里的**行**,
已经在插件页原生的「包含的组件」里各占一行、自带宿主管的开关 —— 与内置供应商同一条
纪律(见 `ExtControl.source` 的注释)。

⚠️ **`Pele 渲染` 是个反例,值得单独说**:它**完全不碰 host 的拦截面**,只在
`router.ext` 表里登记一张卡片,真正的功能全在客户端槽位
`conversation.chat.markdown.fence` 里。所以「扩展插件 = 挂 tools/execute」不是契约,
只是 RTK 那一家的做法 —— 契约只要求 `id` / `name` / `getState()`,别的都是自由的。

**dsh-router 核心只做管理面,不做拦截。** 扩展插件自己挂监听、自己裁决、自己短路
(2026-09 重构,见下)。

数据目录是 `<profile>/data/`,**不跟进程 cwd 跑**——从任何目录启动 `dsh web`
读到的都是同一份配置(见 `src/data-dir.ts`)。

参考实现:[dsh-router-ext-rtk](https://github.com/CARVIN94/dsh-router-ext-rtk)
(把命令改写成 `rtk <cmd>` 压缩输出)。

## 子开关:一个扩展里有几件独立的事

有些扩展的「开/关」不是一件事而是**几件独立的事** —— 例如 `分层提示词` 的
准则分类,每条都该能单独关。硬塞进一个总开关 = 要么全给、要么全不给。

扩展可在 `RouterExt` 上声明 `controls`(子开关列表)与 `setControl`(改一个):

```ts
export function createPromptExt(deps): RouterExt {
  return {
    id: 'prompt',
    // ... name / description / source / getState
    controls: PROMPT_CATEGORIES.map((c) => ({
      id: c.id, title: c.title,
      body: c.body,                       // ← 原文:面板点标题就能读
      on: resolve(c.id),
    })),
    setControl: (controlId, on) => { /* 写进 data 抽屉;返回 false = 失败 */ },
  }
}
```

面板:扩展详情页(设置 → 路由 → 扩展 → 点开卡片)逐条渲染,走同一个
`PATCH /router/api/ext`,body 是 `{ id, controlId, on }`。

⚠️ **`controls[].body` 要给原文**,不只是标题。不给的话用户是在**盲切** ——
只看到「结构」「交付」这样的名字,不知道这一条到底写了什么,也无从判断该不该
关掉它。面板用原生 `<details>` 折叠展示(默认收起,点标题展开),**开关留在收起
态也可见** —— 不能要求先展开才关得掉。

⚠️ 三条约定:

1. **落盘形状归扩展,核心不代劳。** 核心只把 `{controlId, on}` 递进来并如实回传
   成功/失败 —— 它**不认识** `data.categories` 长什么样。核心一旦代写,就会变成
   「认识所有扩展私有数据格式」的地方。
2. **总开关关 ⇒ 子开关一并失效,但不清零。** 面板显示为**禁用**而不是隐藏
   (隐藏会让用户以为它们不存在),重新打开总开关就恢复原样。
3. **`control.id` 是持久化键**,改名会让用户已保存的选择丢失 —— 同 `ExtId`。

⚠️ **不适用于外部插件包(暂时)**:`controls` 的读写经 `dsh-router-core/client`
才能到达外部 bundle,而该入口不导出这些能力。要让外部扩展用上,需要给它加一条
真正的导出路径。这是已知的升级路径。

## 分工:管理归核心,执行归插件

| | 谁负责 |
|---|---|
| 持有 `router.ext` 注册表(发现) | 核心 |
| 面板渲染、开关交互、`/router/api/ext` | 核心 |
| **开关状态 + 插件数据落盘**(`router.extStore` → `<dataDir>/ext.json`) | **核心** |
| 开启自检(不可用时拒绝开启,插件页那一面的开关禁用) | 核心 |
| **挂 `tools/execute` 拦截** | **插件** |
| **按 enabled / ready 裁决、命中则短路执行** | **插件** |
| **怎么改写一条命令** | **插件**(私有,不在契约里) |
| **自己是否可用**(`getState().ready`) | **插件** |

**插件不自己 file IO。** 落盘位置由核心用 `dataDirOf(ctx.baseUrl)` 锚定,插件经
`router.extStore` service 读写(`isEnabled` / `setEnabled` / `readData` / `writeData`),
同一文件、同一次原子写。插件无状态。

### 为什么拦截从核心挪到插件

`tools/execute` 是任何插件都能自己挂的 around-dispatch waterfall(插件 ctx 不在 agent
scope 下就能收到全部派发)。核心代挂在**只有一个消费者**时是纯亏损:为留 40 行委派
逻辑,付了共享表 + inject 广播 + 契约两处同步的代价。核心归位成管理面后,扩展插件与
dsh-router 只在**注册表 + 存储**两处耦合。

> ponytail: 天花板 —— 核心代挂原本顺带解决「多个扩展插件各自挂监听会互相踩 / 顺序
> 不可控」。这个保护现在没了。目前只有 rtk 一家消费,无所谓;**第二家 ext 出现时要
> 重新收敛顺序**(升级路径:核心暴露一个按顺序委派的共享工具方法,而不是收回拦截)。

## 契约

注册到 `router.ext` 表的对象是**纯声明 + 状态**:

```ts
interface RouterExt {
  readonly id: string            // 唯一 id(注册键,如 'rtk')
  readonly name: string          // 面板显示名(如 'RTK')
  readonly description?: string  // 面板内容区说明
  readonly icon?: string         // 卡片/详情图标 URL
  readonly source?: 'builtin'    // 标了 = 随核心分发(见下);不标 = 独立插件

  // ↓ 以下 7 个全是**可选**的子开关能力。不实现 =「一个总开关的扩展」,
  //   面板只显示总开关、不渲染子开关列表。权威定义见 src/ext/contract.ts。
  readonly controls?: ExtControl[]   // 子开关列表。⚠️ 必须每次读都重算(getter);
                                     //    做成构造时的数组快照 ⇒ 改完文本刷新面板
                                     //    拿到的还是旧值(2026-09-29 实测踩过)
  setControl?(id: string, on: boolean): boolean               // 开关一个。false = 失败,核心回 400 且不写盘
  setControlText?(id: string, patch: {title?, body?}): boolean // 改文本(部分更新,未出现的字段保持原样)
  setControlOrder?(ids: string[]): boolean                   // 拖动排序(改的是列表本身,不是某一条)
  addCustomControl?(title: string, body: string): string | null // 新增自建条目,返回新 id;失败 null
  removeCustomControl?(id: string): boolean                   // 删。只该允许删自建的
  resetControlText?(id: string): boolean                      // 还原文本。自建条目无「自带内容」,应返 false

  getState(): ExtState           // 运行时事实
  dispose?(): void
}

// 只报「运行时事实」,不报开关
interface ExtState {
  ready: boolean    // 运行时是否就绪;false 时即使开启也不生效
  detail?: string   // 不就绪时的说明,面板红字显示
}
```

**没有 `rewrite`。** 怎么改命令是插件的实现细节,核心不感知、不调用。

> 子开关的**落盘形状归扩展所有**:本仓是 `data.categories[id]` 存开关、
> `data.text[id]` 存文本,**两个键分开**(开关是"开不开",文本是"写成什么样",
> 混在一个键里改标题会顺手碰到开关状态)。核心只把 `{controlId, on}` 递进来、
> 如实回传成功/失败,**不代写** —— 否则核心会变成「认识所有扩展私有数据格式」的地方。

**`source: 'builtin'`** 标的是「随核心分发」。这类扩展同时是插件页原生「包含的组件」
里的**一行**(自带宿主管的开关,关一行 = loader 不 import 它),因此插件页那个自绘的
「路由组件」节**只列独立安装的扩展**,不把它们重复列一遍。判定只认这一个字段,没有别的
连带影响。

插件经 `router.extStore` 读写(核心 provide):

```ts
interface ExtStoreService {
  isEnabled(id: string): boolean
  setEnabled(id: string, enabled: boolean): void
  readData<T = unknown>(id: string): T | undefined   // 插件自己的数据抽屉
  writeData(id: string, value: unknown): void
}
```

落盘形状(`<dataDir>/ext.json`):

```json
{ "rtk": { "enabled": true, "data": { "...插件自己的东西..." } } }
```

**插件没有 `setEnabled` 的职责,也不自己存开关。** 开关由核心持久化(默认关),
插件是被调用方:自己问 `isEnabled`、自己按 ready 裁决。

### `getState()`:只报运行时事实

- `ready: true` 才能生效;`false` 表示运行时不可用(如没装 rtk)。核心据此:
  - 插件页的开关**禁用**,点不开
  - 即使绕过界面直连 API 开启,核心也**拒 409** 并带上 `detail`
  - 面板「扩展」页用红字显示 `detail`
- **不报 `enabled`** —— 开关在核心
- 建议在插件**启动时**就探测一次(而不是等第一次拦截),让面板首屏就有状态

> 旧版本插件曾自己把开关写在 `enhance.json`。现在核心读 `ext.json`,
> 历史上开着的会在首次启动时自动迁移过去(旧文件保留不删)。

## 注册:共享聚合表

cordis 每个 service name 只允许一个插件 `provide`,所以扩展插件**不要自己
`provide('router.ext')`** —— 核心已持有空表,插件 `inject` 等它出现后追加进同一个
live 对象,再广播一次 `internal/service` 触发核心重扫。**与加载顺序无关**。

```ts
import type { Context } from '@deepseek-ai/cordis'
import { currentExts, currentExtStore } from './contract.ts'

export const name = 'my-ext'

export function apply(ctx: Context): void {
  ctx.inject(['router.ext'], (sctx) => {
    const exts = currentExts(sctx)
    if (!exts) return undefined
    if (exts['my-ext']) return undefined // 已注册

    const ext = createMyExt()
    exts['my-ext'] = ext
    ctx.emit('internal/service', 'router.ext', exts)

    // 执行面:自己挂拦截。开关问核心存储,ready 问自己。
    const store = currentExtStore(sctx)
    const unmount = mountMyIntercept(ctx, () => store?.isEnabled('my-ext') === true, () => ext.getState().ready)

    return () => {          // 卸载清理
      unmount()
      ext.dispose?.()
      delete exts['my-ext']
    }
  })
}
```

`currentExts` / `currentExtStore` 帮你从 context 取服务(`ctx.get(...)` 或 `ctx.router.*`)。
契约在扩展包里**自含一份副本**(不能 import dsh-router 的 src,否则安装期要拉整个
路由核心)——改契约必须**两处同步**,鸭子类型,tsc 抓不到跨仓漂移。

## 插件包结构

最小结构(照 `dsh-router-ext-rtk`):

```
src/
  index.ts       插件入口,经 router.ext 注册 + 自挂拦截
  intercept.ts   拦截实现(挂 tools/execute、裁决、短路)—— 无状态,不存开关
  rtk.ts         扩展器实现(改写 + 探活)—— 无状态
  contract.ts    router.ext 契约副本(与核心同步)
  *.test.ts      测试
package.json     需声明 dsh.bundle.patch,否则不会被加入 profile bundles
cordis.patch.yml
tsdown.config.ts
```

> 插件**不需要数据目录**:开关与数据在核心的 `<dataDir>/ext.json`,
> 经 `router.extStore` 读写。别自己开文件。

`package.json` 关键项:

```json
{
  "main": "lib/index.js",
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "peerDependencies": { "@deepseek-ai/cordis": "^4.0.4" }
}
```

## 自挂拦截:两个坑(原在核心,现归插件,必须守住)

### `ctx.tools.get(name)` 必须带 agent scope

bash 工具注册在 **agent scope** 里,查工具必须传 `exec.agent`:

```ts
tools.get('bash', exec.agent)  // ✅
tools.get('bash')              // ❌ 只查全局视图,查不到 → 静默走原样,从不改写
```

症状极具迷惑性:wrapper 被触发、command 是正常字符串、开关 enabled + ready 齐全,
但从不改写。这条知识原先在核心一处,现在每个自挂拦截的插件各守一份 —— 抄漏了就是
「开关全开但从不生效」(已在 `dsh-router-ext-rtk/src/intercept.ts` 文件头 + 测试锁定)。

### 改写发生在一次已授权的调用内

核心改为插件自挂后语义不变:`tools/execute` 拦截时 sandbox 审批 / guard 等前置已在
该调用的 prepare 阶段完成。改写只是换命令字符串,**不绕过任何审批**。

## 自检与降级:失败一律放行

扩展器是**增强**,不是门禁。任何一步出问题都必须退回原样执行:

- 命令不是非空字符串 → 放行
- 开关未开 / 插件未就绪 → 放行
- 不命中改写 → 放行
- 拿不到 bash 工具 → 放行
- 执行抛错 → 转成 error envelope,不向外抛

命令**永不因扩展而失败**。

## 验证

判定代理是否真的生效(以 RTK 为例):

```bash
# 1) 看 API:扩展器 enabled / ready 是否都为 true
curl -s http://127.0.0.1:3080/router/api/ext   # 端口 = 宿主页端口(面板可见),非 3080 的通道要换

# 2) 跑一条有等价改写的命令,看输出是否变成压缩格式
ls                 # 被改写时是 rtk 树形格式,不是原生列表

# 3) rtk 自己的统计(rtk rewrite 查询本身不计入)
rtk gain
```

`tools/execute` 是 scope-filtered 事件,但只要插件 context 不在某个 agent scope 下
(`scopeOf(ctx) === undefined`),就能收到所有 agent 的派发——这是 hook 插件的常规用法。

## 加载顺序

核心 `apply` 里同步 `ctx.provide('router.ext', {})` 与 `ctx.provide('router.extStore', ...)`,
扩展插件 `inject` 等它。所以:

- 先装核心、后装插件 → `provide` 时插件的 `inject` 回调被触发
- 先装插件、后装核心 → 插件 `inject` 挂起,核心 `provide` 后触发

两条路径都能注册成功,顺序无关。拦截在 `inject` 回调内挂起(注册 → 拦截),所以存储
就绪前不会有半开的拦截窗口。卸载时插件的清理函数从表里删掉自己的键并注销监听。

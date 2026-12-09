/**
 * 「Mermaid 代码块 → 一键 Pele 渲染」的客户端组件。
 *
 * 挂载点是官方槽位 `conversation.chat.markdown.fence`（kind: hoc，按 `key` 分派
 * 语言）。注册 `key: 'mermaid'` ⇒ **只拦 mermaid 代码块**，别家的 fence（`diff`
 * / `math` / `ts`…）一个像素都不动。宿主给的 props 里：
 *   - `code` —— 围栏正文（去掉结尾换行）；
 *   - `streaming` —— 所在文档还在流式输出（此时 `code` 还会变）；
 *   - `children` —— **宿主已渲染好的普通代码块**（带复制按钮、行号、高亮）。
 *
 * 所以「切换」是天然的：不渲染时原样吐 `children`，点了才换成图。原代码块
 * 从不被我们自己重画 —— 那是宿主的活，抄一份必然与它漂移。
 *
 * ## 用 `mount()` 而不是 `render()` + innerHTML
 *
 * 第一版是 `render()` 拿 SVG 字符串再 `dangerouslySetInnerHTML`。它画得出图，但
 * **宽图没救**：SVG 自带 `max-width:100%` 只会等比缩到容器宽度，一张 2000px 宽的
 * 流程图在 600px 的栏里字全糊，而且没有任何交互 —— 既不能放大看细节，也不能拖。
 *
 * `mount()` 一次解决全部:
 *   - 它自己挂 **ResizeObserver**，容器宽度变了（开关侧栏、折叠/展开回合、
 *     窗口缩放）就按新宽度重画，不用我们转发尺寸；
 *   - 缩放/平移**始终可用**（`zoom.always: true`，见 MOUNT_OPTIONS）：右上角
 *     ±/重置三个按钮，滚轮在指针处缩放，**左键拖动平移**，双击放大/复位，
 *     聚焦后 `+` `-` `0` 与方向键可用；
 *   - 错误**画在容器里**（`textContent`，不碰 HTML），还带「上一张图变暗」的过渡；
 *   - 我们因此**不再需要任何 `dangerouslySetInnerHTML`** —— 图与错误都由 Pele 写
 *     DOM，模型写的图源从不进我们的 HTML。
 *
 * ⚠️ 滚轮要**裸的**也能缩放，但 Pele 只认 ⌘/Ctrl+滚轮 ⇒ 见 {@link bridgePlainWheel}。
 *
 * ⚠️ **容器必须是 React 不渲染子节点的空 div**：`mount()` 会往里写 SVG 和缩放
 * 控件（还会给容器自己加 `position:relative`）。React 若同时管它的 children，
 * 两边会互相覆盖。
 *
 * ## 为什么按钮是「渲染」而不是默认就渲染
 *
 * 用户的场景是「对话里有 Mermaid，想看图」而不是「每个 Mermaid 都自动画」。
 * 默认自动画有两个硬问题：① 一条写坏的图会把整段对话顶成错误；② 流式输出
 * 期间每来一个字就重画一次，700 KB 的库 + 解析会把长回复拖慢。⇒ 显式点一次。
 *
 * ## 为什么脚本按需拉
 *
 * pele 712 KB（gzip ~230 KB）。扩展可能被关掉，打开的人也不一定每条对话都有图。
 * 第一次点「渲染」才 `<script src>` 拉（host 路由递 `pele/global` 原字节），
 * 之后 `window.pele` 常驻，再点不重下。多个代码块同时点由 {@link loadPele} 去重。
 *
 * ## 安全
 *
 * Pele 转义图内文字、不产出脚本/事件处理器，它的产出仍是**从模型输出派生**的
 * 内容，所以：① `links: false, images: false` —— 图里的链接点不动、图片不发起
 * 网络请求；② 错误信息由 Pele 用 `textContent` 写（见上）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { PELE_SCRIPT_PATH } from '../shared.ts'
import { peekPeleStatus, subscribePeleStatus } from './pele-status.ts'

/** `Zoom` 的最小可见面（pele 的 `zoom.d.ts`）。 */
interface PeleZoom {
  readonly scale: number
  readonly fit: number
  reset(): void
}

/** `Mounted` 的最小可见面。 */
interface PeleMounted {
  readonly result: { svg: string; width: number; height: number } | undefined
  readonly error: unknown
  readonly zoom: PeleZoom | undefined
  update(text: string, options?: PeleMountOptions): void
  refresh(): void
  destroy(): void
}

/** `MountOptions` 的最小可见面。 */
interface PeleMountOptions {
  links?: boolean
  images?: boolean
  idPrefix?: string
  maxScale?: number
  zoom?: boolean | 'auto' | { always?: boolean; maxScale?: number; controls?: boolean; labels?: Record<string, string> }
  onRender?: (result: unknown) => void
  onError?: (error: unknown) => void
}

/** `window.pele` 的最小可见面（pele 1.13 的 `pele/global` 导出）。 */
interface PeleGlobal {
  mount: (element: HTMLElement, text: string, options?: PeleMountOptions) => PeleMounted
}

declare global {
  interface Window { pele?: PeleGlobal }
}

/**
 * 全局脚本装载的去重表。
 *
 * 为什么按「有没有已就绪的全局」而不是一个布尔：HMR/页面重载后 `window.pele`
 * 可能已经在了，而模块变量会归零 —— 以 DOM/全局的事实为准，不靠我们记。
 */
let loading: Promise<PeleGlobal> | undefined

/**
 * 确保 `window.pele` 可用。
 *
 * @returns 就绪的 pele 全局对象。
 * @throws 脚本装载失败时抛出（调用方把消息显示在工具条上，不静默）。
 */
function loadPele(): Promise<PeleGlobal> {
  const ready = window.pele
  if (ready !== undefined && typeof ready.mount === 'function') return Promise.resolve(ready)
  if (loading !== undefined) return loading
  loading = new Promise<PeleGlobal>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = PELE_SCRIPT_PATH
    script.async = true
    script.onload = () => {
      const pele = window.pele
      if (pele !== undefined && typeof pele.mount === 'function') resolve(pele)
      else reject(new Error('pele 脚本加载完了，但 window.pele 不存在'))
    }
    script.onerror = () => {
      // 让下一次点「渲染」能重试：不缓存失败。
      loading = undefined
      reject(new Error(`拉取 pele 脚本失败（${PELE_SCRIPT_PATH}）`))
    }
    document.head.append(script)
  })
  return loading
}

/** 每个图的 `idPrefix` 必须唯一且只含 `[A-Za-z0-9_-]`（pele 用它给生成的 id 加前缀）。 */
let idCounter = 0

/**
 * `mount()` 的选项。只在一个地方定义，免得两处漂移。
 *
 * ⚠️ **`maxScale` / `labels` 在 `zoom` 对象里，不在顶层**（实测 pele 1.13：
 *    `mount` 把 `options.zoom` 若为对象就**原样**交给缩放层 `zoomWith(container,
 *    zoomObj, false)`；顶层的 `maxScale` 不被读取）。第一版把两者写在顶层，
 *    类型检查拦不住（我把它声明成可选），表现是「放大到 3x 就停」+「按钮还是
 *    英文」—— 都能用，所以都不会报错。
 */
const MOUNT_OPTIONS = {
  // 图里的链接点不动、图片不发起网络请求（模型写的图源不该产生副作用）。
  links: false,
  images: false,
  // 缩到装不下时自动开缩放（'auto' 也是 Pele 的默认值，写出来是为了它可读）。
  zoom: {
    // ⚠️ **`always: true` 是刻意的**：Pele 默认只在「图缩到装不下」时才启用
    // 缩放/平移（`always: false` ⇒ `S()` 为 false ⇒ 滚轮与拖拽全被拒）。
    // 用户要的是「滚轮缩放、左键拖动」随时可用，不管这张图当前装不装得下 ——
    // 一张刚好装下的图也该能放大看细节。代价是缩放按钮常显（不藏起来，
    // 反而更好发现）。
    always: true,
    // 默认 3x。大图 fit 后可能只有 0.2x，6x natural 才够看清文字细节。
    maxScale: 6,
    controls: true,
    // 按钮的无障碍名/提示。宿主界面是中文，用英文默认值会不搭。
    labels: { zoomIn: '放大', zoomOut: '缩小', reset: '适应宽度' },
  },
} satisfies PeleMountOptions

/** 宿主注入的 fence props（只声明用到的；完整契约见 ui-chat 的 slots.d.ts）。 */
interface PeleFenceProps {
  /** 围栏正文（去掉结尾换行）。 */
  code: string
  /** 所在文档仍在流式输出 ⇒ `code` 还会变。 */
  streaming: boolean
  /** 宿主已渲染好的普通代码块。 */
  children?: ReactNode
}

/** 视图：代码块 / 图。 */
type View = 'code' | 'svg'

/**
 * 让**裸滚轮**也能缩放（Pele 只认 ⌘/Ctrl + 滚轮）。
 *
 * Pele 的 wheel 处理第一行就是 `if (!(ce.ctrlKey || ce.metaKey) || !S()) return` ——
 * 它故意不接管裸滚轮，好让页面照常滚动（不然鼠标停在一张图上就滚不动对话，
 * 那在聊天流里很难受）。用户要的是「鼠标滚轮缩放」，所以这里把裸滚轮
 * **改写成带 `ctrlKey` 的等价事件**再派发回去：缩放数学、指针锚点、限位全都
 * 还是 Pele 自己那套，我们只补一个它不接受的修饰键。
 *
 * 为什么改事件而不是自己算：自己算就得复刻 Pele 的 `H(scale, clientX, clientY)`
 * —— 缩放中心、`maxScale` 夹取、`fit` 下限、`viewBox` 平移全在它内部，复刻一遍
 * 必然随版本漂移。
 *
 * ⚠️ 三条边界：
 *   1. **捕获阶段**监听（Pele 在冒泡阶段绑在容器上），且 `stopPropagation` 掉
 *      原事件 —— 否则同一格滚轮会被处理两次（一次我们的合成事件、一次原事件）。
 *      Pele 的 ctrl 分支会 `preventDefault`，所以页面不会跟着滚。
 *   2. **合成事件是 untrusted 的**（`isTrusted: false`），Pele 不检查它，但它只在
 *      我们派发的那一刻同步执行 —— 见下面 `dispatchEvent` 的注释。
 *   3. **⌘/Ctrl/Shift/Alt 已经按着的不拦**：那是用户明确的意图（比如触控板
 *      捏合会带 ctrlKey、或者他们想缩放整页），交给浏览器/Pele 原样处理。
 *
 * @param host - Pele 挂载的那个容器。
 * @returns 卸载函数（`mount().destroy()` 后由调用方执行）。
 */
function bridgePlainWheel(host: HTMLElement): () => void {
  const onWheel = (event: WheelEvent): void => {
    // 带修饰键的不碰：`ctrlKey` 是 Pele 的"请缩放"，其余是浏览器手势/用户意图。
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    // 横向滚（触控板横扫）不是缩放意图。
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
    const synthetic = new WheelEvent('wheel', {
      deltaY: event.deltaY,
      deltaX: event.deltaX,
      deltaMode: event.deltaMode,
      // ⚠️ 关键：补上 Pele 认的那个修饰键。
      ctrlKey: true,
      clientX: event.clientX,
      clientY: event.clientY,
      bubbles: true,
      cancelable: true,
    })
    // 原事件必须废掉：我们接下来自己派发一个等价的。
    event.preventDefault()
    event.stopPropagation()
    // `dispatchEvent` 是**同步**的 —— Pele 的处理函数会在这一行返回前跑完，
    // 所以不需要等下一帧，也不会有事件乱序。
    event.currentTarget?.dispatchEvent(synthetic)
  }
  host.addEventListener('wheel', onWheel, { capture: true, passive: false })
  return () => { host.removeEventListener('wheel', onWheel, { capture: true }) }
}

/**
 * mermaid 围栏的 HOC 层：不渲染时原样返回宿主的代码块，点了才换成图。
 *
 * @param props - 宿主注入的围栏信息与内层代码块。
 * @returns 代码块或已挂载的图。
 */
export function PeleFence({ code, streaming, children }: PeleFenceProps): ReactNode {
  // 开关读数来自核心的 `/ext`（扩展行不在表里 = 关）。手写订阅：只有两个状态位，
  // 不值得多引一个钩子依赖。
  const [enabled, setEnabled] = useState(() => peekPeleStatus() === 'on')
  useEffect(() => {
    setEnabled(peekPeleStatus() === 'on')
    return subscribePeleStatus(() => { setEnabled(peekPeleStatus() === 'on') })
  }, [])

  const [view, setView] = useState<View>('code')
  const [failure, setFailure] = useState<string | null>(null)
  /** 由 Pele 独占的容器（React 不渲染它的 children，见文件头）。 */
  const hostRef = useRef<HTMLDivElement | null>(null)

  // 流式期间 `code` 一直在变：已画的图会过期，直接退回代码块（不追着重画，
  // 那会把整段回复拖慢）。用户想看最新的，等流完了再点一次。
  useEffect(() => {
    if (streaming && view === 'svg') {
      setView('code')
      setFailure(null)
    }
  }, [streaming, view])

  // 挂载/卸载 Pele。依赖 view 与 code：切到图、或图源变了（理论上流式中已退回，
  // 这里兜住非流式下的内容更新）都重挂一次。
  useEffect(() => {
    if (view !== 'svg') return
    const el = hostRef.current
    if (el === null) return
    let cancelled = false
    let mounted: PeleMounted | undefined
    // 滚轮桥接先挂：它只依赖容器，不依赖 pele 是否已装载完（容器里的 SVG 是
    // pele 后写的，但 wheel 是从容器冒泡上来的，捕获阶段一定能收到）。
    const unbridge = bridgePlainWheel(el)
    idCounter += 1
    // `mount()` 不抛：画不出来时它把错误写进容器并回调 onError。
    void loadPele()
      .then((pele) => {
        if (cancelled) return
        mounted = pele.mount(el, code, {
          ...MOUNT_OPTIONS,
          idPrefix: `dsh-pele-${idCounter}`,
          onError: (error: unknown) => {
            if (cancelled) return
            setFailure(error instanceof Error ? error.message : String(error))
          },
        })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setFailure(error instanceof Error ? error.message : String(error))
      })
    return () => {
      // 先置 cancelled 再 destroy：异步装载回来时会看到它并跳过 mount。
      cancelled = true
      unbridge()
      mounted?.destroy()
    }
  }, [view, code])

  const render = useCallback(() => {
    setFailure(null)
    setView('svg')
  }, [])

  const back = useCallback(() => {
    setFailure(null)
    setView('code')
  }, [])

  if (!enabled) return <>{children}</>

  if (view === 'code') {
    return (
      <div className="dshr-peleBlock">
        <div className="dshr-peleBar">
          <button
            type="button"
            className="dshr-peleBtn"
            onClick={render}
            disabled={streaming}
            title={streaming ? '还在输出中，等这段写完再渲染' : '用 Pele 把这段 Mermaid 画成图（可缩放、可拖动）'}
          >
            渲染
          </button>
          {streaming && <span className="dshr-peleHint">输出中…</span>}
        </div>
        {children}
      </div>
    )
  }

  return (
    <div className="dshr-peleBlock">
      <div className="dshr-peleBar">
        <button type="button" className="dshr-peleBtn" onClick={back}>返回代码</button>
        {failure !== null
          ? <span className="dshr-peleHint dshr-peleFail">渲染失败</span>
          // 裸滚轮由 bridgePlainWheel 桥接给 Pele（它自己只认 ⌘/Ctrl+滚轮），
          // 所以这里能直接写「滚轮缩放」。
          : <span className="dshr-peleHint">滚轮缩放 · 左键拖动 · 双击放大</span>}
      </div>
      {/*
        这个 div 的 children 由 Pele 独占（SVG + 缩放控件），React 只给它一个
        容器和 ref —— 别往里加 JSX，会两边互相覆盖。
      */}
      <div ref={hostRef} className="dshr-peleSurface dshr-peleViewport" />
    </div>
  )
}

/**
 * Pele 扩展的 **host 半边** —— 只做两件事：登记进 `router.ext`、把 Pele 的浏览器
 * 脚本从磁盘递出去。
 *
 * 为什么渲染不在这一半：Pele 是**浏览器库**（要 canvas 量字宽、要 DOM 插 SVG），
 * 而「渲染」按钮长在对话里的代码块上 —— 那是客户端槽位
 * `conversation.chat.markdown.fence` 的地盘。所以真正的渲染在
 * `src/client/pele-fence.tsx`，这里只负责「让它拿得到库」。
 *
 * ⚠️ **不把 pele 打进 client bundle**：它 712 KB（gzip ~230 KB），而这条扩展
 * 默认关闭。打进主 bundle = 每个用户都为一个关着的功能付首屏代价。改成
 * host 路由按需发一次（`GET /router/api/pele.js`），客户端点「渲染」时才拉。
 *
 * ⚠️ **脚本从磁盘现读，不内联进 host bundle**：`pele/global` 是 UMD 风格的经典
 * 脚本（挂 `window.pele`），tsdown 把它当依赖打进来会得到一个 700 KB 的
 * `lib/ext-pele/index.js`，而且那份字节还得自己保证与 npm 包一致。走
 * `createRequire().resolve('pele/global')` 拿真文件，版本跟着 package.json 的
 * 依赖走 —— 升级 pele 只需改一行版本号。
 */
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { PELE_SCRIPT_PATH } from '../shared.ts'
import { createPeleExt, PELE_EXT_ID } from './plugin.ts'
import { currentExts, currentExtStore, type RouterExtService } from '../ext/contract.ts'

/** cordis 插件身份（配置树里这一行的技术名；显示名走同目录的 locale）。 */
export const name = 'dsh-router-ext-pele'

/** 本行的 service 依赖（与 ext-prompt 同一条纪律：导出数组，不手动 inject）。 */
export const inject = ['webServer', 'router.ext', 'router.extStore']

/** 本行用到的 webServer 最小面（与核心同款鸭子声明）。 */
interface WebServerFace {
  register: (route: {
    kind: 'prefix' | 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
    /** 见核心 `WebServerRoute.auth`：DSH 0.3 起路由默认 `required`，不声明就 401。 */
    auth?: 'anonymous' | 'required' | 'deny'
  }) => () => void
}

/**
 * 解析 `pele/global` 的真实路径。
 *
 * 用 `createRequire(import.meta.url)`：产物是 `lib/ext-pele/index.js`，Node 从
 * 那里向上找 `node_modules`，解析到的就是本包**实际安装**的那份 pele —— 与
 * `package.json` 的依赖声明天然一致，不手拼路径。
 *
 * @returns 绝对路径；解析不到（没装 / 包结构变了）返回 undefined。
 */
function resolvePeleScript(): string | undefined {
  try {
    return createRequire(import.meta.url).resolve('pele/global')
  } catch {
    return undefined
  }
}

/**
 * 递一次 Pele 脚本。
 *
 * 头三件的理由：
 *   - `content-type: text/javascript` —— 浏览器按经典脚本执行（它会写
 *     `window.pele`），类型不对会被 nosniff 拦掉；
 *   - `cache-control: no-cache` + `etag` —— 同一个版本重复点「渲染」不该重下
 *     700 KB；而升级 pele 后 mtime/size 变了，etag 自然失效，不会喂旧字节；
 *   - `x-content-type-options: nosniff` —— 与宿主发资源时同款。
 *
 * ⚠️ 路径**每次请求现解析**（不在这里闭包住一个字符串）：boot 时 pele 没装、
 * 之后才装上的话，闭包住的 `''` 会让路由永远 500，而 `getState()` 已经报就绪
 * —— 面板说能用、点了没反应。现解析让「装上就生效」，与 `getState()` 同一判据。
 *
 * @param resolveFile - 现取 pele 脚本绝对路径的解析器。
 */
function servePeleScript(resolveFile: () => string | undefined): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' })
      res.end()
      return
    }
    const file = resolveFile()
    if (file === undefined) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('pele is not installed (cannot resolve "pele/global")')
      return
    }
    let stat
    try {
      stat = statSync(file)
    } catch {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('pele script disappeared from disk')
      return
    }
    const etag = `"${stat.size.toString(16)}-${stat.mtimeMs.toString(36)}"`
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag })
      res.end()
      return
    }
    let body: Buffer
    try {
      body = readFileSync(file)
    } catch {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('pele script is unreadable')
      return
    }
    res.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      'content-length': String(body.byteLength),
      'cache-control': 'no-cache',
      etag,
      'x-content-type-options': 'nosniff',
    })
    res.end(req.method === 'HEAD' ? undefined : body)
  }
}

/**
 * 登记扩展 + 挂脚本路由。
 *
 * 此刻 `ctx.webServer` / `router.ext` / `router.extStore` **必定已就绪**（见
 * `inject`），所以下面直接用，不再二次判空。
 */
export function apply(ctx: {
  webServer: WebServerFace
  effect: (fn: () => () => void, label?: string) => void
  get: (name: string) => unknown
}): void {
  const table = currentExts(ctx as never) as RouterExtService | undefined
  const store = currentExtStore(ctx as never)
  if (table === undefined) return
  if (table[PELE_EXT_ID] !== undefined) return // 幂等：不顶掉已有登记

  table[PELE_EXT_ID] = createPeleExt({ isScriptAvailable: () => resolvePeleScript() !== undefined })
  // 与分层提示词同一条纪律：这一行本身才是「开不开」的开关，登记即置开 ——
  // 否则用户开了行还得再点一次面板开关，两级开关说同一件事。
  store?.setEnabled(PELE_EXT_ID, true)

  ctx.effect(() => {
    const disposeRoute = ctx.webServer.register({
      kind: 'exact',
      path: PELE_SCRIPT_PATH,
      handler: servePeleScript(resolvePeleScript),
      // 纯静态脚本资源：客户端点「渲染」时 `<script src>` 拉取，不带宿主登录态。
      // DSH 0.3 默认 required 会让这里 401（issue #16）；anonymous 仍受 Connection 来源检查。
      auth: 'anonymous',
    })
    return () => {
      disposeRoute()
      if (table !== undefined) delete table[PELE_EXT_ID]
    }
  }, 'dsh-router-ext-pele: script route')
}

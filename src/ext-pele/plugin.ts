/**
 * Pele 扩展在 `router.ext` 表里的**声明**（面板看到的那张卡片）。
 *
 * 它**不挂任何监听、不改写任何东西** —— 真正的渲染在客户端槽位里
 * （`src/client/pele-fence.tsx`）。这里只回答两件面板要问的事：
 * 「我叫什么」和「我此刻能不能用」。
 *
 * 与 `rtk` 那类扩展的区别：那家挂 `tools/execute` 改写工具调用；本扩展只往
 * 对话里的代码块上长一个按钮。名字同族是因为都在 `router.ext` 这张表里，
 * 拦截面完全不重叠。
 */
import type { RouterExt } from '../ext/contract.ts'
import { PELE_LOGO_URL } from './logo.ts'

/** 扩展开关表里的注册键。 */
export const PELE_EXT_ID = 'pele'

/** 卡片标题（与 locale/zh.json 的 `meta.title` 同一个名字，两处都要一致）。 */
export const PELE_TITLE = 'Pele 渲染'

/**
 * 构造这个扩展器。
 *
 * `getState()` 报**唯一的真实就绪条件**：`pele/global` 这个脚本解析得到吗。
 * 解析不到 ⇒ 客户端点了「渲染」也拉不到库（host 路由会 500）⇒ 必须红字报出，
 * 而不是让按钮点下去毫无反应。
 *
 * @param deps.isScriptAvailable - 现算 `pele/global` 是否可解析（不缓存：装完
 *   pele 就该立刻可用，缓存会把「后来装上的」判成永远不可用）。
 */
export function createPeleExt(deps: { isScriptAvailable: () => boolean }): RouterExt {
  return {
    id: PELE_EXT_ID,
    name: PELE_TITLE,
    // 面板卡片 / 详情页头部的 44px 圆角位。SVG base64 内联 ⇒ 离线可用、
    // 不依赖外链、不受 CSP 的 img-src 限制。
    icon: PELE_LOGO_URL,
    description: '把对话里的 Mermaid 代码块画成 SVG（pele.run）',
    // 随核心分发 ⇒ 插件页的原生「包含的组件」里有它一行，自绘节里不再重复列。
    source: 'builtin' as const,
    getState: () =>
      deps.isScriptAvailable()
        ? { ready: true }
        : { ready: false, detail: '找不到 pele/global —— 依赖没装上（pnpm add pele）' },
  }
}

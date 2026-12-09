/**
 * Pele 扩展的图标 —— 一张深色圆角瓦片，以本地 base64 内联（离线可用）。
 *
 * 为什么这样画：它做的事是「把 Mermaid 源码画成图」⇒ 图形 = 左边一块源码方块
 * 经折线连到右边一块实心图形块（源码 → 图）。不用火山（Pele 是火神）也不贴
 * Mermaid 的商标图：那两样都让人以为「这是 Mermaid 的入口」，而这里做的是
 * **换一个渲染器**。
 *
 * ⚠️ **单色 + 深底**（与 RTK / 分层提示词 logo 同款处理）：`.dshr-providerIcon`
 * 只给圆角与尺寸、**不给底色**，所以底色必须由本图自带 ⇒ 深浅两套主题下都成立。
 * 右侧那块用 `--pele-critical` 的默认红（`#E45756`），与 Pele 的调色板一致。
 *
 * ⚠️ **base64 必须由 `logo.svg` 生成**（`base64 -w0 logo.svg`）。手编 base64 解
 * 出来是乱码，而客户端的 `onError` 会把加载失败的图**静默藏掉**、退回默认图标
 * —— 看起来「正常」、实际图标根本没换。编造的常量不会报错，这是它最险的地方。
 */
export const PELE_LOGO_URL =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+CiAgPHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTYiIGZpbGw9IiMxNzE4MUQiLz4KICA8ZyBmaWxsPSJub25lIiBzdHJva2U9IiNFREVERUIiIHN0cm9rZS13aWR0aD0iMi42IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiPgogICAgPHJlY3QgeD0iOSIgeT0iMTIiIHdpZHRoPSIxOCIgaGVpZ2h0PSIxMiIgcng9IjMiLz4KICAgIDxwYXRoIGQ9Ik0yNyAxOGg2djIyaDYiLz4KICA8L2c+CiAgPHJlY3QgeD0iMzkiIHk9IjM0IiB3aWR0aD0iMTYiIGhlaWdodD0iMTIiIHJ4PSIzIiBmaWxsPSIjRTQ1NzU2Ii8+Cjwvc3ZnPgo='

/**
 * 分层提示词扩展（`router.ext` 侧的实现）—— 声明与状态都在这里。
 *
 * **不挂任何监听、不改写任何东西**，唯一作用是让用户在官方插件页里看到一张
 * 卡片、能开关它，并把协作准则注册成一段 system prompt。
 *
 * 与 `rtk` / `jev` 那类扩展的区别要写清楚：那两家挂 `tools/execute`
 * 改写**工具调用**；本扩展只往 **system prompt** 加一段。名字同族是因为
 * 都在 `router.ext` 这张表里，拦截面不重叠。
 *
 * 复用 `router.ext` 通道只为拿到**发现 + 开关**两件事，真正的注入在 `mount.ts`。
 */
import type { ExtStoreService, RouterExt } from '../ext/contract.ts'
import { PROMPT_CATEGORIES, PROMPT_TITLE } from './content.ts'
import { PROMPT_LOGO_URL } from './logo.ts'
import { effectiveText, resolveCategories, resolveEnabledCategories, type PromptExtData } from './render.ts'
import {
  OWN_SECTION_NAME,
  disabledSectionNames,
  groupLabelOf,
  sectionControlId,
  sectionNameOf,
  sectionTitleOf,
  type SectionEntry,
} from './sections.ts'

/** 从对象里去掉某个键（不改原对象）。`writeData` 是整块替换 ⇒ 删一个键要重写。 */
function omit<T extends Record<string, unknown>>(obj: T, key: string): Partial<T> {
  const out = { ...obj } as Record<string, unknown>
  delete out[key]
  return out as Partial<T>
}

/** 扩展开关表里的注册键。 */
export const EXT_PROMPT_ID = 'prompt'

/**
 * 构造这个扩展器。
 *
 * `getState()` 报**唯一的真实就绪条件**：`ctx.systemPrompt` 不可用时无处注入
 * （section 是唯一的注入通道），此时必须红字报出，而不是静默不生效 ——
 * 判据能变红比"看起来一直开着"有用。
 *
 * @param deps.store - `router.extStore`（读写分类开关的落盘数据块）。缺省时
 *   `controls` 报全部默认、`setControl` 恒 false —— 那样面板显示可点但点了
 *   没反应，**比不显示更坏**。
 */
export function createPromptExt(deps: {
  isSystemPromptReady: () => boolean
  store?: ExtStoreService
  /**
   * 当前已装配的段落清单（最近一次 `assemble` 的快照，来自 waterfall 缓存）。
   *
   * ⚠️ **必选，不给缺省**：缺省成 `() => []` 的话，`index.ts` 忘接这个参数
   * 就是"段清单恒空"的静默失效（面板无段、过滤不生效，但一切照常跑）——
   * 让类型红比让它静默强。**空清单是合法值**（还没预热完/宿主一段都没有），
   * 与"没接线"的区分靠这里不给缺省，不靠运行时猜。
   */
  getSections: () => SectionEntry[]
}): RouterExt {
  const store = deps.store
  /**
   * 读落盘数据。**没有记录时返回空对象而不是 undefined**。
   *
   * ⚠️ 2026-09-30 实测修的真 bug：`<dataDir>/ext.json` 里 `prompt` 只有
   * `{enabled:true}`（**用户没改过任何东西** ⇒ 没有 `data` 键），
   * 而我原先把 `data === undefined` 当成"存储不可用"直接 `return null/false`
   * ⇒ 「添加准则」永远报 `title and body are required`，
   * 而 title/body 明明都传了 —— 报错信息还指向错误的字段，排查成本极高。
   *
   * ⇒ 「没记录」与「记录为空」**必须同义**：都当作"从空白开始"。
   * 真正该拒的是 **store 本身不存在**（扩展没挂上），那个在下面单独判。
   */
  const readData = (): PromptExtData => store?.readData<PromptExtData>(EXT_PROMPT_ID) ?? {}
  return {
    id: EXT_PROMPT_ID,
    name: '分层提示词',
    // 图标（面板卡片 / 详情页头部的 44px 圆角位）。SVG base64 内联 ⇒ 离线可用、
    // 不依赖外链、不受 CSP 的 img-src 限制。源文件在 `logo.svg`，base64 由它生成。
    icon: PROMPT_LOGO_URL,
    description: PROMPT_TITLE,
    // ⚠️ `description` = 整段的**标题**（不是一句自我介绍）。2026-09-29 两次调整：
    //   先是删掉它（详情页逐条列清单，「拆成 14 个分类」是纯冗余）；
    //   后又加回来、但只放**标题** `[准则 v5]`，并让详情页把它渲染在**最上面** ——
    //   逐条清单之前先说清「这是什么」，比任何自我介绍都直接。
    //   ⚠️ **不再内插分类数量**（`${PROMPT_CATEGORIES.length}` 会与真实数量漂移）。
    //
    //   插件页「包含的组件」那一行仍然有**另一句**说明（来自 `locale/zh.json`，
    //   宿主读的）—— 两者不是同一处，别混：那一行回答「不开它行不行」，
    //   这里回答「它是什么」。
    //
    // 随核心分发 -> 插件页的原生「包含的组件」里有它一行，自绘节里不再重复列。
    source: 'builtin' as const,
    // ⚠️ 每次 `controls` 被读都现算（不缓存）：用户在面板点一下立刻要看到新状态，
    //   而核心每次 GET /ext 都重新取一次。缓存会显示"点了没反应"。
    /**
     * ⚠️ **用 getter，每次读都重算**（2026-09-29 实测修的 bug）。
     *   原来写的是 `PROMPT_CATEGORIES.map(...)` —— 那个 map 在
     *   `createPromptExt()` 调用时就跑完了，是个**快照**。于是编辑落盘后：
     *   prompt 变了（渲染层每次现算），但面板再读 `controls` 拿到的还是**旧标题**
     *   ⇒ 用户看到「保存了、又变回去了」。而我当时的注释还写着"现算不缓存"——
     *   **注释与事实不符，比没注释更坏**。
     *
     * getter 让「面板显示的」与「prompt 里的」永远来自同一次 `readData()`。
     */
    get controls() {
      const data = readData()
      const on = resolveEnabledCategories(true, data)
      // ⚠️ 走 `resolveCategories`（内置 + 自建 + 排序），不是内置常量 ——
      //   否则自建条目与拖动排序**只停在面板上**，不进 prompt。
      const categories = resolveCategories(data).map((c) => {
        const t = effectiveText(c.id, data?.text?.[c.id], c)
        return {
          id: c.id,
          title: t.title,
          // ⚠️ **带上原文**：不给出原文的话用户是在**盲切** —— 只看到「结构」「交付」
          //   这样的名字，不知道这一条到底写了什么，也无从判断该不该关掉它。
          //   「看内容 → 决定开关」这个动作必须能一处完成。
          body: t.body,
          editable: true,
          // ⚠️ **显式布尔，不靠缺省**：面板要靠 `custom === true` 决定
          //   给「删除」还是「还原」，`undefined`（字段缺失）会让"内置"变成
          //   "不知道是哪种" ⇒ 落到错误的按钮上（2026-09-30 实测现象）。
          // `custom` ⇒ 可删（自建）；`overridden` ⇒ 「还原」可点（改过内置）。
          custom: c.custom,
          overridden: c.overridden,
          on: on.has(c.id),
          // ⚠️ 准则**不标 group**：页头 `description` 已经是它的组头（+「添加」按钮），
          //   再标一组就是同一件事显示两处（反查重复）。无组 = 平铺，行为不变。
        }
      })
      // ② 宿主段落条目 —— 面板按 `group` 分节；`sortable: false` 不给拖
      //   （排序落盘不认段 id，拖了也是假交互）；`editable: true` ⇒ 与准则同一条
      //   「修改」通道（第二层原本只能开关，用户点名要能改宿主自带的那部分）。
      const off = disabledSectionNames(data)
      const sectionText = data.sectionText ?? {}
      const sections = deps.getSections()
        // 防御过滤：自己的准则段恒不列（清单源已排除，这里再拦一道 ——
        // 列了它就是"同一件事的第二个开关"，两处状态必然漂移）。
        .filter((s) => s.name !== OWN_SECTION_NAME)
        .map((s) => {
        const override = sectionText[s.name]
        const overridden = override !== undefined
        // ⚠️ 面板显示**生效中的**标题与正文（含覆盖），不是宿主原文：用户改完必须
        //   看到自己改的那版，否则「保存了又变回去」——与分类 `effectiveText` 同一条纪律。
        const body = override?.body !== undefined && override.body !== '' ? override.body : s.text
        return {
        id: sectionControlId(s.name),
        // 标题去掉组前缀（组名给了语境）：组「工具说明」下的 `write`，
        // 比孤零零的 `tool:write` 好读；完整名放 `detail`（报问题时可指认）。
        // 用户改过的标题优先 —— 同样是"面板显示 = 生效值"。
        title: override?.title ?? sectionTitleOf(s.name),
        on: !off.has(s.name),
        detail: s.name,
        // ⚠️ 空原文要**说清是空的**，不能给空串（2026-10-21 真机实测）：
        //   `deployment:persona-prefix` / `persona-suffix` 的 provider 在未配置
        //   人设时返回 ""，面板上就是一条没有正文的行 —— 用户只能盲切。
        //   这不是"忘了给原文"，是这一段此刻**确实没内容**，说清楚才谈得上判断。
        body: body === '' ? '（此段当前为空）' : body,
        group: groupLabelOf(s.name),
        sortable: false,
        // 段**不能删**（它不是我们的条目）：`custom: false` ⇒ 弹窗给「还原」不给「删除」。
        custom: false,
        overridden,
        editable: true,
        }
      })
      return [...categories, ...sections]
    },
    setControl: (controlId, on) => {
      if (!store) return false
      // ---- 段落开关（`sec:` 前缀）：写 `data.sections`，与分类开关分键 ----
      const secName = sectionNameOf(controlId)
      if (secName !== null) {
        // 只认**当前清单里**的段（清单 = 装配事实），且永远不关自己那段
        // （它已有总开关 + 分类开关，再给一个入口就是同一件事的两个开关）。
        if (secName === OWN_SECTION_NAME) return false
        if (!deps.getSections().some((s) => s.name === secName)) return false
        const data = readData()
        const sections = { ...(data.sections ?? {}) }
        if (on) delete sections[secName]
        else sections[secName] = false
        const next: PromptExtData = { ...data }
        // 只存覆盖值（见 `PromptExtData.sections`）：全开时不留空对象键。
        if (Object.keys(sections).length > 0) next.sections = sections
        else delete next.sections
        store.writeData(EXT_PROMPT_ID, next)
        return true
      }
      // ---- 分类开关（原路径）----
      // ⚠️ **只改这一个键，不重写整块**：整块重写会顺手把 data 抽屉里的其它字段
      //   抹掉（`store.test.ts` 有一条「置开关不能把 data 冲掉」的同款纪律）。
      const data = readData()
      // ⚠️ 用**合成列表**（内置 + 自建）而不是 `PROMPT_CATEGORIES`：
      //   自建条目的 id 根本不在内置常量里 ⇒ 切它的开关恒被拒，
      //   报 `unknown controlId`（2026-09-30 实测：用户看到"自定义的开关控制报错"）。
      const known = resolveCategories(data).some((c) => c.id === controlId)
      if (!known) return false
      store.writeData(EXT_PROMPT_ID, { ...data, categories: { ...data.categories, [controlId]: on } })
      return true
    },
    // ⚠️ **只存覆盖值，不存全文**（见 PromptExtData.text）：没改过的分类不出现在
    //   落盘里 ⇒ 内置内容仍是唯一事实源，升级内置文案时它们会跟着更新。
    //   存全文的话，用户改一个字就永久冻结整段，之后内置更新对它们完全失效。
    setControlText: (controlId, patch) => {
      if (!store) return false
      // ⚠️ **空串直接拒绝**（返回 false ⇒ 核心回 400）：空标题会让这一行没名字，
      //   空正文会让规则凭空消失 —— 两者都像"被关了"而不是"被改坏了"。
      if (patch.title !== undefined && patch.title.trim() === '') return false
      if (patch.body !== undefined && patch.body.trim() === '') return false
      const data = readData()
      // ---- 段落文本（`sec:` 前缀）：写 `data.sectionText`，与分类覆盖分键 ----
      // ⚠️ 段落**允许改标题**，但它只是面板上的**显示名** —— 落盘键、开关、
      //   装配过滤一律用 `secName`（段名），`detail` 里保留宿主原名供指认。
      //   不给改标题的话，「修改」弹窗（标题+正文一起提交）对段落恒回 400，
      //   而报的是 `unknown controlId` —— 用户根本猜不到"是标题不能改"。
      const secName = sectionNameOf(controlId)
      if (secName !== null) {
        if (secName === OWN_SECTION_NAME) return false
        // 只认**当前清单里**的段（清单 = 装配事实）：旧版宿主留下的名字写进去
        // 永远不会生效，面板还会显示一条"改过了"的假状态。
        if (!deps.getSections().some((s) => s.name === secName)) return false
        const prev = data.sectionText?.[secName] ?? {}
        store.writeData(EXT_PROMPT_ID, {
          ...data,
          // ⚠️ **只并这一个键**：writeData 是整块替换，漏一个键就是丢一份数据。
          sectionText: { ...data.sectionText, [secName]: { ...prev, ...patch } },
        })
        return true
      }
      // ⚠️ 用**合成列表**（内置 + 自建）而不是 `PROMPT_CATEGORIES`：
      //   自建条目的 id 根本不在内置常量里 ⇒ 切它的开关恒被拒，
      //   报 `unknown controlId`（2026-09-30 实测：用户看到"自定义的开关控制报错"）。
      const known = resolveCategories(data).some((c) => c.id === controlId)
      if (!known) return false
      // ⚠️ **只并这一个键**：writeData 是整块替换，漏一个键就是丢一份数据
      //   （`store.test.ts` 有同款纪律：置开关不能把 data 冲掉）。
      const prev = data.text?.[controlId] ?? {}
      store.writeData(EXT_PROMPT_ID, {
        ...data,
        text: { ...data.text, [controlId]: { ...prev, ...patch } },
      })
      return true
    },
    /** 改顺序（拖动）。落盘 id 列表；未知/重复 id 由 `resolveCategories` 兜住。 */
    setControlOrder: (ids) => {
      if (!store) return false
      const data = readData()
      const known = new Set(resolveCategories(data).map((c) => c.id))
      // ⚠️ 只接受**当前存在**的 id：脏数据（手改 ext.json / 别的扩展写的）会
      //   让顺序里出现幽灵条目，而渲染时会静默忽略它 ⇒ 面板上「存了但没生效」。
      const next = [...new Set(ids)].filter((id) => known.has(id))
      store.writeData(EXT_PROMPT_ID, { ...data, order: next })
      return true
    },
    /** 新增一条自定义准则。id 由**扩展**生成（`cu-<n>`），避免前端编 id 撞内置。 */
    addCustomControl: (title, body) => {
      if (!store) return null
      if (typeof title !== 'string' || title.trim() === '') return null
      if (typeof body !== 'string' || body.trim() === '') return null
      const data = readData()
      const custom = Array.isArray(data.custom) ? [...data.custom] : []
      // ⚠️ **id 必须避开内置**：撞了会让两条同 id，`resolveCategories` 的
      //   `byId` Map 只留一条 ⇒ 另一条凭空消失（且不报错）。
      const used = new Set([...PROMPT_CATEGORIES.map((c) => c.id), ...custom.map((c) => c.id)])
      let n = custom.length + 1
      while (used.has(`cu-${n}`)) n++
      const id = `cu-${n}`
      custom.push({ id, title: title.trim(), body: body.trim(), defaultOn: true })
      store.writeData(EXT_PROMPT_ID, { ...data, custom })
      return id // ⚠️ 返回新 id：面板据此高亮/滚到新条目
    },
    /**
     * 删一条 —— **只允许自定义**。
     *
     * ⚠️ 内置条目返回 false（→ 核心回 400）：它是**代码的一部分**，
     *   删掉就意味着下一次发版它又回来了；用户对内置的处置手段是**关开关**
     *   与**还原文本**，不是删除。
     */
    removeCustomControl: (controlId) => {
      if (!store) return false
      const data = readData()
      const custom = Array.isArray(data.custom) ? data.custom : []
      if (!custom.some((c) => c.id === controlId)) return false
      store.writeData(EXT_PROMPT_ID, {
        ...data,
        custom: custom.filter((c) => c.id !== controlId),
        // 顺带清掉它的开关与覆盖，否则留下孤儿数据
        ...(data.categories ? { categories: omit(data.categories, controlId) } : {}),
        ...(data.text ? { text: omit(data.text, controlId) } : {}),
        ...(data.order ? { order: data.order.filter((id) => id !== controlId) } : {}),
      })
      return true
    },
    /**
     * 还原一条的文本（丢掉覆盖，回到内置）。
     *
     * ⚠️ 自定义条目返回 false —— 它**没有"内置版本"**可回退；
     *   它的对应手段是「删除」。
     *
     * 段落（`sec:`）的"内置版本"是**宿主此刻给的原文**，不是代码里的常量 ——
     * 所以还原 = 删掉我们存的覆盖，让 waterfall 原样放行。
     */
    resetControlText: (controlId) => {
      if (!store) return false
      const data = readData()
      const secName = sectionNameOf(controlId)
      if (secName !== null) {
        if (secName === OWN_SECTION_NAME) return false
        if (data.sectionText?.[secName] === undefined) return false // 没改过，无需写盘
        store.writeData(EXT_PROMPT_ID, { ...data, sectionText: omit(data.sectionText, secName) })
        return true
      }
      // ⚠️ 这里**刻意只用内置常量**：还原的语义是"回到内置内容"，
      //   自建条目**没有内置版本**可回退（它的对应手段是删除）。
      if (!PROMPT_CATEGORIES.some((c) => c.id === controlId)) return false
      if (data.text?.[controlId] === undefined) return false // 没改过，无需写盘
      store.writeData(EXT_PROMPT_ID, { ...data, text: omit(data.text, controlId) })
      return true
    },
    getState: () =>
      deps.isSystemPromptReady()
        ? { ready: true }
        : { ready: false, detail: 'ctx.systemPrompt 不可用 —— 本扩展无处注入' },
  }
}

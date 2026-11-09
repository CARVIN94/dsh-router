/**
 * 系统提示词**段落级**总控的纯逻辑与清单缓存 —— 把整体系统提示词拆成
 * 每一段（`harness:identity`、`tool:write`、`plan:policy` …），面板分组列出、
 * 逐段开关，关掉的段在装配时被过滤掉（`index.ts` 的 waterfall）。
 *
 * ════════════════════════════════════════════════════════════════════
 * 清单从哪来：`assemble()` 的真实产物，不写死宿主段名表
 * ════════════════════════════════════════════════════════════════════
 * 段名只有个别是宿主导出常量（`harness:identity`、`deployment:persona-*`），
 * 其余（`tool:*`、`mcp:*`、第三方插件段）都埋在各自插件里 —— 写死清单必然漂移。
 * 装配 waterfall（`system-prompt/assemble`）每轮都携带**全量已排序段落**，
 * 顺路缓存一份就是面板的事实源；apply 时预热一次 assemble，没开始对话也有清单。
 *
 * ⚠️ 清单是**最近一次装配的快照**（近似）：`assemble()` 不带 scope 时只含
 * global 段，真实对话是 agent scope；且多会话并发时缓存归"最后一次装配"。
 * 面板展示可接受，**开关判定不受影响** —— 过滤按段名，名字缺席时无害跳过。
 *
 * ════════════════════════════════════════════════════════════════════
 * 开关的生效面：waterfall 删段，不碰别人的注册
 * ════════════════════════════════════════════════════════════════════
 * 宿主没有"禁用别人的段"的 API。两条路里选了 waterfall：`assemble()` 的
 * 监听器返回值是权威结果（宿主源码 `return transformed`，complete 段除外），
 * 删掉的段不会被恢复。同名覆盖（scoped section 返回 `''`）只适合"顶掉某一个
 * 已知名字"，对同层自己注册的段还会 throw —— 删段才是对全部段通用的开关。
 */
import type { PromptExtData } from './render.ts'

/** 面板控制条 id 的段前缀（**传输层编码**；落盘用裸段名，不带前缀）。 */
export const SECTION_CONTROL_PREFIX = 'sec:'

/**
 * 自己的准则段：**不进清单、不被过滤**。
 *
 * 它已有独立的开关体系（扩展总开关 + 14 个分类开关）——再列一条"段开关"
 * 就是同一件事的第二个开关，两边状态会漂移；过滤它还会让分类开关看起来
 * 失效（段没了，分类怎么切都看不到效果）。
 */
export const OWN_SECTION_NAME = 'dsh-router-ext-prompt:guideline'

/**
 * 段名前缀 → 面板分组名。**未知前缀原样当组名**（不硬编全部前缀）：
 * 宿主还会加新段（`web:`、`structured:`…），映射漏了顶多组名不雅，
 * 条目照常列出照常开关 —— 映射表漂移不允许变成"段消失"。
 */
/**
 * 段名前缀 → 面板分组名。
 *
 * ⚠️ 键是**段名的第一段**（冒号前），不是"看起来像"的前缀。2026-10-21 实测
 * 真宿主（3081，23 条 controls / 9 段）纠正过两处脑补：
 *   - `harness:source`（运行时上下文里 Harness 检出的位置）第一段是 `harness`，
 *     按前缀映射会被并入「开场身份」—— 而它不是身份，是运行环境说明；
 *   - `app:web-surface`（Web GUI 说明）第一段是 `app`，与"界面与交付"无关。
 * 所以 `harness` 刻意**不映射**：`harness:identity` 是身份、`harness:source` 不是，
 * 靠第一段分不开 —— 让它们各自留下真实前缀（`harness` / `app`）比归错组诚实。
 * `ui:` 才是界面与交付那一组（`ui:deliverable-file-references`）。
 *
 * 映射漏了或故意不映射的前缀，组名**原样显示前缀**、条目照常能列能开关 ——
 * 映射表漂移不允许变成"段消失"。
 */
const GROUP_LABELS: Record<string, string> = {
  deployment: '部署人设',
  plan: '计划模式',
  team: '团队',
  tool: '工具说明',
  mcp: 'MCP 服务',
  context: '运行上下文',
  ui: '界面与交付',
}

/**
 * 无冒号段名的映射（宿主有几个段名整名不带冒号）。
 *
 * `harness:identity` 才是开场身份，它带冒号走前缀表；这里只收无冒号的整名。
 */
const WHOLE_NAME_LABELS: Record<string, string> = {
  'mcp-resource-servers': 'MCP 资源',
}

/** 一条已装配的段（面板清单用）。 */
export interface SectionEntry {
  /** 段注册名（稳定；也是开关的落盘键）。 */
  name: string
  /** 面板副行显示的原文（装配时 provider 现算的结果，**未做 `{{变量}}` 插值**）。 */
  text: string
}

/** `controlId`（`sec:…`）→ 段名；非段条目返回 null。 */
export function sectionNameOf(controlId: string): string | null {
  return controlId.startsWith(SECTION_CONTROL_PREFIX) ? controlId.slice(SECTION_CONTROL_PREFIX.length) : null
}

/** 段名 → 面板控制条 id。 */
export function sectionControlId(name: string): string {
  return SECTION_CONTROL_PREFIX + name
}

/**
 * 段名的分组名。
 *
 * 查表顺序：**整名**（无冒号段名，如 `mcp-resource-servers`）→ **第一段前缀**
 * （`tool:write` → `tool`）。两级都查不到 ⇒ 有冒号时用第一段原样当组名、
 * 无冒号归「其他」。
 */
export function groupLabelOf(name: string): string {
  const whole = WHOLE_NAME_LABELS[name]
  if (whole !== undefined) return whole
  const i = name.indexOf(':')
  if (i < 0) return '其他'
  const head = name.slice(0, i)
  return GROUP_LABELS[head] ?? head
}

/** 面板条目标题：去掉组前缀的部分（`tool:write` → `write`；无冒号 = 全名）。 */
export function sectionTitleOf(name: string): string {
  const i = name.indexOf(':')
  return i >= 0 ? name.slice(i + 1) : name
}

/**
 * 当前被关掉的段名集合。**只认显式 `false`** —— 缺项是"没碰过"（默认开），
 * 与 `resolveEnabledCategories` 对 `undefined` 的处置同一纪律。
 */
export function disabledSectionNames(data: PromptExtData | undefined): Set<string> {
  const out = new Set<string>()
  const saved = data?.sections
  if (!saved) return out
  for (const [name, on] of Object.entries(saved)) if (on === false) out.add(name)
  return out
}

/**
 * 段落文本覆盖：`{ [段名]: { title?, body? } }`，**只存改过的段**。
 *
 * 与分类的 `text` **分开一个键**（不是复用）：
 *   - 键空间不同 —— 分类 id 是 `identity`/`cu-1`，段名是 `tool:write`/`plan:policy`，
 *     撞不上，但**混在一个字典里会让"删分类"顺手删掉同名段**（`omit` 按 key 删）；
 *   - 语义不同 —— 分类是"本插件的准则"，段是"宿主/别的插件注册的内容"，
 *     升级时前者的内置版本在 `content.ts`、后者在宿主包里，还原的基准不一样。
 *
 * ⚠️ 只存覆盖值（同分类的纪律）：没改过的段不出现在这里 ⇒ 宿主升级时它跟着更新。
 *   存全文的话用户改一个字就永久冻结宿主那一整段，之后宿主修文档对他完全失效。
 */
export type SectionTextOverrides = Record<string, { title?: string; body?: string }>

/**
 * 过滤掉关闭的段、换掉改过的段正文（保序）。自己那段**恒放行**（见 `OWN_SECTION_NAME`）。
 *
 * ⚠️ 名字不在清单里的关闭项 / 覆盖项静默跳过：宿主段随版本增删，旧数据里的名字
 * 失效是正常生命周期，报错只会把面板变成红字噪音。
 */
export function filterSections<T extends { name: string; text: string }>(
  sections: readonly T[],
  off: ReadonlySet<string>,
  overrides?: SectionTextOverrides,
): T[] {
  const out: T[] = []
  for (const s of sections) {
    // ⚠️ 条件是 `===` **或** 没被关 —— 我第一版写成 `!== OWN && !off.has(...)`，
    //   把"是自己的段"当成了排除条件：结果是**准则段每次都被删掉**，而
    //   tool:write 这些反倒留着。方向写反不会抛错，只会让面板看起来全开、
    //   prompt 里准则凭空消失（本条判据就是靠两个方向同时断言抓出来的）。
    if (s.name === OWN_SECTION_NAME) {
      // 自己那段也**不吃覆盖**：它的正文由 `content.ts` 的分类开关拼出来，
      // 在这里再盖一层就是同一段文本的两个事实源。
      out.push(s)
      continue
    }
    // ⚠️ 清单外的关闭项静默跳过：宿主段随版本增删，旧数据里的名字失效是正常
    //   生命周期，报错只会把面板变成红字噪音。
    if (off.has(s.name)) continue
    const body = overrides?.[s.name]?.body
    out.push(body !== undefined && body !== '' && body !== s.text ? { ...s, text: body } : s)
  }
  return out
}

/**
 * 段清单缓存：waterfall 监听器是**唯一写入者**（装配路径顺路喂），
 * 面板 controls getter 只读。分组与排序都在读取端做 —— 缓存保持
 * 装配原序（`assemble` 已按 order/name 排好），组的次序自然等于 prompt 次序。
 */
export function createSectionCache(): {
  /** 用一次装配结果刷新（整表替换；自己的段不进清单）。 */
  update: (sections: readonly { name: string; text: string }[]) => void
  /** 当前清单（拷贝，防调用方改缓存内部）。 */
  list: () => SectionEntry[]
} {
  let entries: SectionEntry[] = []
  return {
    update(sections) {
      entries = sections
        .filter((s) => s.name !== OWN_SECTION_NAME)
        .map((s) => ({ name: s.name, text: s.text }))
    },
    list() {
      return entries.map((e) => ({ ...e }))
    },
  }
}

/** 一个分组（组名 + 组内条目，组内保持清单序）。 */
export interface SectionGroup {
  label: string
  items: SectionEntry[]
}

/**
 * 按段名前缀分组；**组的先后 = 首次出现序**（清单已按 prompt 序 ⇒ 组序即
 * 段落在 prompt 里的先后）——不按字母重排，面板顺序与模型看到的顺序一致。
 */
export function groupSections(list: readonly SectionEntry[]): SectionGroup[] {
  const out: SectionGroup[] = []
  const byLabel = new Map<string, SectionGroup>()
  for (const item of list) {
    const label = groupLabelOf(item.name)
    let g = byLabel.get(label)
    if (!g) {
      g = { label, items: [] }
      byLabel.set(label, g)
      out.push(g)
    }
    g.items.push(item)
  }
  return out
}

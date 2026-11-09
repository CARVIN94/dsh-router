/**
 * 设置导航里「路由」这一行的图标 —— 官方 `settings.section.icon` 槽位。
 *
 * 宿主契约（DSH 0.2.2-rc.1，
 * `dsh-client-ui-settings/lib/types/client/contract/slots.d.ts`:85-90）：
 *   - 槽位是 `kind: 'list'`、`inline: true`，owner props 见 `:172-177`；
 *   - 注册 id 必须**逐字等于**目标 `settings.section` 的 id —— 宿主用
 *     `renderSlot(..., { only: row.id })` 取图标，id 不匹配就永不渲染；
 *   - icon 的 `label` 不显示；无注册时宿主保留默认齿轮。
 *
 * 字形与侧边栏入口（sidebar-entry.ts 的三节点路由图）一致：描边走
 * `currentColor`，hover/active 配色由宿主按钮自己的样式决定 —— 这里不画
 * 第二套选中态。尺寸用宿主传的 `size`，不写死。
 */
export interface SettingsSectionIconProps {
  /** 宿主给定的图标边长（0.2.2-rc.1 传 16）。 */
  size: number
  /** 所在 section 是否为当前页。配色归宿主管，组件不据此改样式。 */
  active: boolean
}

/** 设置导航图标组件。 */
export function SettingsNavIcon({ size }: SettingsSectionIconProps): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="3.5" cy="3.5" r="1.6" />
      <circle cx="12.5" cy="3.5" r="1.6" />
      <circle cx="8" cy="12.5" r="1.6" />
      <path d="M5.1 3.5h6.8" />
      <path d="M3.5 5.1v4.3c0 1.7 2 2.2 3 2.4" />
      <path d="M12.5 5.1v4.3c0 1.7-2 2.2-3 2.4" />
    </svg>
  )
}

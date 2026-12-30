/**
 * 站内通知「点开后去哪」的唯一判断处，铃铛弹窗与通知中心共用。
 *
 * 后端给所有订阅安全告警（拦截、多 IP 预警）写的 action_url 都是 /subscribe-files，
 * 但那一页是成员授权编排，查不到这次拦截。真正的记录在「监控中心 → 设备与接入」的访问审计里，
 * 所以在这里改写目标；历史通知存的也是旧地址，前端改写能让它们一并生效。
 */

/** 访问审计要展开的标记。目标组件要等监控数据到了才挂载，所以用 sessionStorage 传递，读到后立即清除。 */
export const AUDIT_FLAG = 'sr:open-audit'
/** 已经停在监控中心时组件不会重新挂载，改用事件通知它展开。 */
export const AUDIT_EVENT = 'sr:open-audit'
/** 监控中心里带设备栏的页签序号（智能调度），访问审计挂在设备栏的抽屉中。 */
const AUDIT_TAB = 1

export type NotificationTarget = {
  label: string
  to: string
  /** 跳转前要做的准备，例如告诉目标页展开哪一块。 */
  prepare?: () => void
}

type NotificationLike = { category: string; action_url?: string }

function prepareAudit() {
  window.sessionStorage.setItem(AUDIT_FLAG, '1')
  // 停在监控中心时直接发事件切页签；此时若再写 sr:open-tab 会残留到下一次进入。
  if (window.location.pathname === '/') {
    window.dispatchEvent(new CustomEvent('sr:switch-tab', { detail: AUDIT_TAB }))
    window.dispatchEvent(new Event(AUDIT_EVENT))
    return
  }
  window.sessionStorage.setItem('sr:open-tab', String(AUDIT_TAB))
}

const AUDIT_TARGET: NotificationTarget = {
  label: '查看拦截记录',
  to: '/',
  prepare: prepareAudit,
}

/** 返回 null 表示没有合适的去处，点击只标记已读，不离开当前页面。 */
export function notificationTarget(
  n: NotificationLike,
  isAdmin: boolean
): NotificationTarget | null {
  const url = n.action_url ?? ''
  if (n.category === 'security' && url === '/subscribe-files') {
    // 访问审计只有管理员能看；普通成员跳过去只会看到空页面。
    return isAdmin ? AUDIT_TARGET : null
  }
  // 只接受站内路径；// 开头会被浏览器当成外部网址。
  if (!url.startsWith('/') || url.startsWith('//')) return null
  return { label: '查看详情', to: url }
}

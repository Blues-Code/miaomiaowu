import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  BellRing,
  Send,
  Save,
  CheckCircle2,
  XCircle,
  MessageSquare,
  Loader2,
  Users,
  Megaphone,
  Sparkles,
} from 'lucide-react'
import { api } from '@/lib/api'
import { Button } from './ui/button'
import { Switch } from './ui/switch'
import s from './notify-panel.module.css'

export type NotifyChannel =
  | 'serverchan'
  | 'webhook'
  | 'telegram'

export interface BoundUserSummary {
  username: string
  isAdmin: boolean
  channel: string
  enabled: boolean
  receiveGlobalAlerts: boolean
}

export interface NotifyState {
  scope?: 'admin' | 'user'
  username?: string
  boundUsers?: BoundUserSummary[]
  config: {
    enabled: boolean
    channel: NotifyChannel
    serverchanKey: string
    webhookUrl: string
    telegramToken: string
    telegramChatId: string
    budgetGb: number
    receiveGlobalAlerts: boolean
    cooldownMinutes: number
    notifyRecovery: boolean
    weeklyDigestEnabled?: boolean
    quietEnabled: boolean
    quietStart: string
    quietEnd: string
  }
  configured: Record<string, boolean>
  logs: Array<{
    time: number
    channel: string
    kind: string
    title: string
    ok: boolean
    detail: string
  }>
  activeCount: number
}

const CHANNELS: Array<{
  id: NotifyChannel
  name: string
  wechat: boolean
  tag: string
  desc: string
  guideAdmin: string
  guideUser: string
}> = [
  {
    id: 'serverchan',
    name: 'Server酱 Turbo',
    wechat: true,
    tag: '纯个人微信 · 免费',
    desc: '2 分钟快速接入个人微信方糖服务号（免费版每日 5 条，免付费实名）',
    guideAdmin:
      '个人微信登录 sct.ftqq.com 绑定方糖服务号并获取 SendKey（SCT 开头），填入下方即可推送到个人微信。',
    guideUser:
      '个人微信登录 sct.ftqq.com 绑定方糖服务号并获取 SendKey，填入下方即可推送到个人微信。',
  },
  {
    id: 'webhook',
    name: '通用 Webhook',
    wechat: false,
    tag: 'Bark / 飞书 / 钉钉',
    desc: '自动适配 Bark（iPhone 原生锁屏弹窗）、飞书、钉钉或自建接口',
    guideAdmin:
      '直接粘贴 Bark（https://api.day.app/你的Key/）、飞书、钉钉或自建 HTTP Webhook 地址，后端会自动适配格式，免费无限条且不受微信折叠限制。',
    guideUser:
      '填写你的个人 Bark 链接或自定义 Webhook 地址，触发个人订阅告警时自动推送。',
  },
  {
    id: 'telegram',
    name: 'Telegram Bot',
    wechat: false,
    tag: '永久免费',
    desc: '通过 BotFather 机器人推送到个人对话或群组，无限条秒达',
    guideAdmin:
      '填写 @BotFather 颁发的 Bot Token 与你的 Chat ID（可通过 @userinfobot 获取）。',
    guideUser:
      '填写你自己的 Telegram Bot Token 与 Chat ID。',
  },
]

const CHANNEL_LABELS: Record<string, string> = Object.fromEntries(
  CHANNELS.map((c) => [c.id, c.name])
)

export function NotifyPanel({
  state,
  isAdmin = false,
}: {
  state?: NotifyState
  isAdmin?: boolean
}) {
  const qc = useQueryClient()
  const [form, setForm] = useState<NotifyState['config']>({
    enabled: false,
    channel: 'serverchan',
    serverchanKey: '',
    webhookUrl: '',
    telegramToken: '',
    telegramChatId: '',
    budgetGb: 0,
    receiveGlobalAlerts: true,
    cooldownMinutes: 60,
    notifyRecovery: true,
    weeklyDigestEnabled: true,
    quietEnabled: false,
    quietStart: '23:00',
    quietEnd: '08:00',
  })
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; detail: string } | null>(null)
  const [digestPreview, setDigestPreview] = useState<{ title: string; body: string } | null>(null)
  const [digestLoading, setDigestLoading] = useState(false)
  const [digestSending, setDigestSending] = useState(false)
  const [broadcastTitle, setBroadcastTitle] = useState('SmartRealm 维护通知')
  const [broadcastMsg, setBroadcastMsg] = useState('')
  const [broadcasting, setBroadcasting] = useState(false)
  const [initialized, setInitialized] = useState(false)

  useEffect(() => {
    if (state?.config && !initialized) {
      const validIds = new Set<string>(CHANNELS.map((c) => c.id))
      const rawCh = String(state.config.channel || '')
      const nextCh: NotifyChannel = validIds.has(rawCh)
        ? (rawCh as NotifyChannel)
        : 'serverchan'
      setForm({ ...state.config, channel: nextCh })
      setInitialized(true)
    }
  }, [state, initialized])

  const configured = state?.configured ?? {}
  const boundUsers = state?.boundUsers ?? []
  const activeChannel = CHANNELS.find((c) => c.id === form.channel) ?? CHANNELS[0]

  const handleSave = async () => {
    setSaving(true)
    try {
      const res = await api.post(
        '/api/smartrealm/overview',
        { action: 'notify_config', config: form },
        { timeout: 15000 }
      )
      if (!res.data?.ok) throw new Error(res.data?.detail || '保存失败')
      setTestResult(null)
      toast.success('告警推送配置已保存')
      setForm((prev) => ({
        ...prev,
        serverchanKey: '',
        webhookUrl: '',
        telegramToken: '',
      }))
      await qc.invalidateQueries({ queryKey: ['sr-overview'] })
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || e?.message || '保存失败，请检查后端服务状态')
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const res = await api.post(
        '/api/smartrealm/overview',
        { action: 'notify_test', config: form },
        { timeout: 20000 }
      )
      const ok = Boolean(res.data?.ok)
      const detail = res.data?.detail || (ok ? '测试通知发送成功' : '发送失败')
      setTestResult({ ok, detail })
      if (ok) toast.success(detail)
      else toast.error(detail)
      await qc.invalidateQueries({ queryKey: ['sr-overview'] })
    } catch (e: any) {
      const msg = e?.response?.data?.detail || e?.message || '测试发送失败'
      setTestResult({ ok: false, detail: msg })
      toast.error(msg)
    } finally {
      setTesting(false)
    }
  }

  const handleDigestPreview = async () => {
    setDigestLoading(true)
    try {
      const res = await api.post(
        '/api/smartrealm/overview',
        { action: 'digest_preview' },
        { timeout: 15000 }
      )
      if (!res.data?.ok || !res.data?.data) {
        throw new Error(res.data?.detail || '生成周报预览失败')
      }
      setDigestPreview(res.data.data)
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || e?.message || '生成周报预览失败')
    } finally {
      setDigestLoading(false)
    }
  }

  const handleDigestSend = async () => {
    setDigestSending(true)
    try {
      const res = await api.post(
        '/api/smartrealm/overview',
        { action: 'digest_send', config: form },
        { timeout: 20000 }
      )
      if (!res.data?.ok) throw new Error(res.data?.detail || '发送周报失败')
      if (res.data?.data) setDigestPreview(res.data.data)
      toast.success(res.data.detail || '本周运维战报已推送')
      await qc.invalidateQueries({ queryKey: ['sr-overview'] })
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || e?.message || '发送周报失败')
    } finally {
      setDigestSending(false)
    }
  }

  const handleBroadcast = async () => {
    if (!broadcastMsg.trim()) {
      toast.error('请输入要群发的通知内容')
      return
    }
    setBroadcasting(true)
    try {
      const res = await api.post(
        '/api/smartrealm/overview',
        {
          action: 'notify_broadcast',
          title: broadcastTitle.trim() || 'SmartRealm 系统通知',
          message: broadcastMsg.trim(),
        },
        { timeout: 30000 }
      )
      if (res.data?.ok) {
        await api
          .post('/api/admin/notifications/broadcast', {
            title: broadcastTitle.trim() || '灵域系统公告',
            body: broadcastMsg.trim(),
            category: 'announcement',
            level: 'info',
            username: '',
          })
          .catch(() => {})
        toast.success(res.data.detail || '已群发并同步至站内与桌面公告')
        setBroadcastMsg('')
        await qc.invalidateQueries({ queryKey: ['sr-overview'] })
        await qc.invalidateQueries({ queryKey: ['in-app-notifications'] })
      } else {
        toast.error(res.data?.detail || '群发失败')
      }
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || e?.message || '群发失败')
    } finally {
      setBroadcasting(false)
    }
  }

  return (
    <section className={s.card}>
      <div className={s.header}>
        <div className={s.titleGroup}>
          <h2>
            <BellRing />
            个人微信告警推送
          </h2>
          <span className={s.wechatTag}>
            <MessageSquare size={12} />
            纯个人微信 · 无需企业微信
          </span>
          <span className={s.scopePill} data-admin={isAdmin ? 'true' : 'false'}>
            {isAdmin
              ? '管理员全局 · 监控全部接入订阅 + 服务器'
              : '个人账户 · 仅推送你的订阅与设备告警'}
          </span>
        </div>
        <label className={s.enableWrap}>
          <span>{form.enabled ? '自动推送已开启' : '自动推送已暂停'}</span>
          <Switch
            checked={form.enabled}
            onCheckedChange={(enabled) => setForm((f) => ({ ...f, enabled }))}
          />
        </label>
      </div>

      <div className={s.channelGrid} role="radiogroup" aria-label="选择个人微信推送通道">
        {CHANNELS.map((ch) => (
          <button
            key={ch.id}
            type="button"
            className={s.channelCard}
            data-active={form.channel === ch.id}
            onClick={() => setForm((f) => ({ ...f, channel: ch.id }))}
          >
            <div className={s.channelTop}>
              <strong>{ch.name}</strong>
              <span className={ch.wechat ? s.channelBadge : s.channelBadgeMuted}>
                {ch.tag}
              </span>
            </div>
            <span className={s.channelDesc}>{ch.desc}</span>
          </button>
        ))}
      </div>

      <div className={s.guide}>
        <strong>{activeChannel.name} 接入指引：</strong>
        {isAdmin ? activeChannel.guideAdmin : activeChannel.guideUser}
      </div>

      <div className={s.formGrid}>
        {form.channel === 'serverchan' && (
          <div className={s.field}>
            <label htmlFor="sr-notify-sc">
              <span>Server酱 SendKey</span>
              {configured.serverchanKey && <span className={s.savedTag}>● 已配置</span>}
            </label>
            <input
              id="sr-notify-sc"
              type="password"
              value={form.serverchanKey}
              onChange={(e) => setForm((f) => ({ ...f, serverchanKey: e.target.value }))}
              placeholder={configured.serverchanKey ? '已保存（留空保持不变）' : 'SCTxxxxxxxxxxxxxxxx'}
              autoComplete="off"
            />
          </div>
        )}

        {form.channel === 'webhook' && (
          <div className={s.field}>
            <label htmlFor="sr-notify-wh">
              <span>Webhook URL</span>
              {configured.webhookUrl && <span className={s.savedTag}>● 已配置</span>}
            </label>
            <input
              id="sr-notify-wh"
              type="password"
              value={form.webhookUrl}
              onChange={(e) => setForm((f) => ({ ...f, webhookUrl: e.target.value }))}
              placeholder={configured.webhookUrl ? '已保存（留空保持不变）' : 'https://api.day.app/...'}
              autoComplete="off"
            />
          </div>
        )}

        {form.channel === 'telegram' && (
          <>
            <div className={s.field}>
              <label htmlFor="sr-notify-tg-token">
                <span>Bot Token</span>
                {configured.telegramToken && <span className={s.savedTag}>● 已配置</span>}
              </label>
              <input
                id="sr-notify-tg-token"
                type="password"
                value={form.telegramToken}
                onChange={(e) => setForm((f) => ({ ...f, telegramToken: e.target.value }))}
                placeholder={configured.telegramToken ? '已保存（留空保持不变）' : '123456:ABC-DEF...'}
                autoComplete="off"
              />
            </div>
            <div className={s.field}>
              <label htmlFor="sr-notify-tg-chat">
                <span>Chat ID</span>
              </label>
              <input
                id="sr-notify-tg-chat"
                value={form.telegramChatId}
                onChange={(e) => setForm((f) => ({ ...f, telegramChatId: e.target.value }))}
                placeholder="例如 123456789"
              />
            </div>
          </>
        )}
      </div>

      <div className={s.policyStrip}>
        <label className={s.policyItem}>
          <span>近 30 天预算告警</span>
          <input
            type="number"
            min={0}
            max={100000}
            className={s.miniInput}
            value={form.budgetGb || ''}
            placeholder="不限"
            onChange={(e) =>
              setForm((f) => ({ ...f, budgetGb: Math.max(0, Number(e.target.value) || 0) }))
            }
          />
          <span>GiB</span>
        </label>
        <label className={s.policyItem}>
          <span>同项冷却</span>
          <input
            type="number"
            min={5}
            max={1440}
            className={s.miniInput}
            value={form.cooldownMinutes}
            onChange={(e) =>
              setForm((f) => ({ ...f, cooldownMinutes: Math.max(5, Number(e.target.value) || 60) }))
            }
          />
          <span>分钟</span>
        </label>
        <label className={s.policyItem}>
          <Switch
            checked={form.notifyRecovery}
            onCheckedChange={(notifyRecovery) => setForm((f) => ({ ...f, notifyRecovery }))}
          />
          <span>故障恢复自动通知</span>
        </label>
        <label className={s.policyItem}>
          <Switch
            checked={form.weeklyDigestEnabled ?? true}
            onCheckedChange={(weeklyDigestEnabled) =>
              setForm((f) => ({ ...f, weeklyDigestEnabled }))
            }
          />
          <span>每周一 09:00 运维周报</span>
        </label>
        {!isAdmin && (
          <label className={s.policyItem}>
            <Switch
              checked={form.receiveGlobalAlerts}
              onCheckedChange={(receiveGlobalAlerts) =>
                setForm((f) => ({ ...f, receiveGlobalAlerts }))
              }
            />
            <span>接收全局故障与维护通知</span>
          </label>
        )}
        <label className={s.policyItem}>
          <Switch
            checked={form.quietEnabled}
            onCheckedChange={(quietEnabled) => setForm((f) => ({ ...f, quietEnabled }))}
          />
          <span>夜间免打扰</span>
          {form.quietEnabled && (
            <>
              <input
                type="time"
                className={s.timeInput}
                value={form.quietStart}
                onChange={(e) => setForm((f) => ({ ...f, quietStart: e.target.value }))}
              />
              <span>至</span>
              <input
                type="time"
                className={s.timeInput}
                value={form.quietEnd}
                onChange={(e) => setForm((f) => ({ ...f, quietEnd: e.target.value }))}
              />
              <span>UTC+8</span>
            </>
          )}
        </label>
      </div>

      <div className={s.actions}>
        <Button onClick={handleSave} disabled={saving} size="sm">
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
          保存推送配置
        </Button>
        <Button variant="outline" onClick={handleTest} disabled={testing} size="sm">
          {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
          {activeChannel.wechat ? '发送测试消息到个人微信' : '发送测试消息'}
        </Button>
        <Button variant="outline" onClick={handleDigestPreview} disabled={digestLoading} size="sm">
          {digestLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          预览本周运维战报
        </Button>
      </div>

      {digestPreview && (
        <div className={s.digestBox}>
          <div className={s.digestHead}>
            <strong>{digestPreview.title}</strong>
            <div className={s.digestActions}>
              <Button size="sm" variant="outline" disabled={digestSending} onClick={handleDigestSend}>
                {digestSending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                立即推送这份周报
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setDigestPreview(null)}>
                收起
              </Button>
            </div>
          </div>
          <pre className={s.digestBody}>{digestPreview.body}</pre>
        </div>
      )}

      {testResult && (
        <div className={s.testResult} data-ok={testResult.ok}>
          {testResult.ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
          <span>{testResult.detail}</span>
        </div>
      )}

      {isAdmin && (
        <div className={s.broadcastBox}>
          <div className={s.broadcastHead}>
            <span className={s.broadcastTitle}>
              <Megaphone size={15} />
              订阅成员微信通知与一键群发
            </span>
            <span className={s.boundCount}>
              <Users size={13} />
              已绑定成员 {boundUsers.length} 人
            </span>
          </div>
          {boundUsers.length > 0 ? (
            <div className={s.boundChips}>
              {boundUsers.map((u) => (
                <span key={u.username} className={s.boundChip} data-on={u.enabled ? 'true' : 'false'}>
                  <i />
                  {u.username}
                  {u.isAdmin ? ' (管理员)' : ''} · {CHANNEL_LABELS[u.channel] || u.channel}
                </span>
              ))}
            </div>
          ) : (
            <p className={s.boundHint}>
              <Sparkles size={13} />
              普通订阅成员登录自己账号后，打开「监控中心 → 告警中心」填入 Server酱 SendKey、Bark 链接或 Telegram Bot 即可自动出现在这里接收通知。
            </p>
          )}
          <div className={s.broadcastForm}>
            <input
              className={s.broadcastInput}
              value={broadcastTitle}
              onChange={(e) => setBroadcastTitle(e.target.value)}
              placeholder="通知标题（如：节点优化通知）"
              maxLength={60}
            />
            <input
              className={s.broadcastMsgInput}
              value={broadcastMsg}
              onChange={(e) => setBroadcastMsg(e.target.value)}
              placeholder="输入要同步推送给所有已绑定个人微信成员的内容…"
              maxLength={500}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={broadcasting || !broadcastMsg.trim()}
              onClick={handleBroadcast}
            >
              {broadcasting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              群发到个人微信
            </Button>
          </div>
        </div>
      )}

      {(state?.logs?.length ?? 0) > 0 && (
        <div className={s.logSection}>
          <div className={s.logHead}>最近推送记录</div>
          <div className={s.logList}>
            {state!.logs.slice(0, 6).map((rec, idx) => (
              <div key={`${rec.time}-${idx}`} className={s.logRow}>
                <span className={s.logDot} data-ok={rec.ok} />
                <span className={s.logTitle}>
                  [{CHANNEL_LABELS[rec.channel] || rec.channel}] {rec.title}
                </span>
                <span className={s.logDetail}>{rec.detail}</span>
                <time className={s.logTime}>
                  {new Date(rec.time * 1000).toLocaleString('zh-CN', {
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  })}
                </time>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}

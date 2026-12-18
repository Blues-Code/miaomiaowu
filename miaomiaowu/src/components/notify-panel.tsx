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
  | 'wxpusher'
  | 'pushplus'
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
  sharedWxPusherReady?: boolean
  boundUsers?: BoundUserSummary[]
  config: {
    enabled: boolean
    channel: NotifyChannel
    wxpusherAppToken: string
    wxpusherUid: string
    pushplusToken: string
    serverchanKey: string
    webhookUrl: string
    telegramToken: string
    telegramChatId: string
    budgetGb: number
    receiveGlobalAlerts: boolean
    cooldownMinutes: number
    notifyRecovery: boolean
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
    id: 'wxpusher',
    name: 'WxPusher',
    wechat: true,
    tag: '纯个人微信 · 免费首选',
    desc: '开源稳定，官方服务号直推日常个人微信，支持多成员免费共用',
    guideAdmin:
      '1) 用个人微信登录 wxpusher.zjiecode.com 免费建 1 个应用拿 AppToken（填一次即可全站共享给所有订阅成员！）；2) 自己微信扫码关注拿 UID 填入；3) 点「发送测试到个人微信」秒收消息。',
    guideUser:
      '用个人微信扫码关注 WxPusher 公众号拿到你的 UID（UID_ 开头）填入即可；若管理员已配共享 AppToken，你无需新建应用，留空 AppToken 就能免费接收。',
  },
  {
    id: 'pushplus',
    name: 'PushPlus 推送加',
    wechat: true,
    tag: '纯个人微信 · 免费',
    desc: '只填 1 个 Token，支持 Markdown 卡片直达个人微信',
    guideAdmin:
      '1) 个人微信关注 PushPlus 公众号并在 pushplus.plus 复制个人 Token；2) 粘贴到下方保存测试即可直接在日常微信收到告警。',
    guideUser:
      '个人微信关注 PushPlus 公众号拿到你的专属 Token 粘贴即可，仅推送你名下的订阅与设备告警。',
  },
  {
    id: 'serverchan',
    name: 'Server酱 Turbo',
    wechat: true,
    tag: '纯个人微信',
    desc: '2 分钟快速接入个人微信（免费版每日条数较少）',
    guideAdmin:
      '个人微信登录 sct.ftqq.com 获取 SendKey（SCT 开头）填入下方即可推送到个人微信。',
    guideUser:
      '个人微信登录 sct.ftqq.com 获取你的 SendKey 填入下方即可推送到个人微信。',
  },
  {
    id: 'webhook',
    name: '通用 Webhook',
    wechat: false,
    tag: '多端适配',
    desc: '自动适配 Bark、飞书、钉钉或自建通知接口',
    guideAdmin:
      '直接粘贴 Bark / 飞书 / 钉钉或自建 HTTP Webhook 地址，后端会自动适配对应 JSON 格式。',
    guideUser:
      '填写你的个人 Bark 或自定义 Webhook 地址，触发个人订阅告警时自动 POST 推送。',
  },
  {
    id: 'telegram',
    name: 'Telegram Bot',
    wechat: false,
    tag: '备用',
    desc: '通过 BotFather 机器人推送到个人对话或群组',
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
    channel: 'wxpusher',
    wxpusherAppToken: '',
    wxpusherUid: '',
    pushplusToken: '',
    serverchanKey: '',
    webhookUrl: '',
    telegramToken: '',
    telegramChatId: '',
    budgetGb: 0,
    receiveGlobalAlerts: true,
    cooldownMinutes: 60,
    notifyRecovery: true,
    quietEnabled: false,
    quietStart: '23:00',
    quietEnd: '08:00',
  })
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; detail: string } | null>(null)
  const [broadcastTitle, setBroadcastTitle] = useState('SmartRealm 维护通知')
  const [broadcastMsg, setBroadcastMsg] = useState('')
  const [broadcasting, setBroadcasting] = useState(false)
  const [initialized, setInitialized] = useState(false)

  useEffect(() => {
    if (state?.config && !initialized) {
      setForm(state.config)
      setInitialized(true)
    }
  }, [state, initialized])

  const configured = state?.configured ?? {}
  const sharedWxReady = Boolean(state?.sharedWxPusherReady)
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
      toast.success('个人微信推送配置已保存')
      setForm((prev) => ({
        ...prev,
        wxpusherAppToken: '',
        pushplusToken: '',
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
        toast.success(res.data.detail || '已群发给全部绑定个人微信成员')
        setBroadcastMsg('')
        await qc.invalidateQueries({ queryKey: ['sr-overview'] })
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
        {form.channel === 'wxpusher' && (
          <>
            <div className={s.field}>
              <label htmlFor="sr-notify-wx-uid">
                <span>我的个人微信 UID（逗号分隔可多发）</span>
              </label>
              <input
                id="sr-notify-wx-uid"
                value={form.wxpusherUid}
                onChange={(e) => setForm((f) => ({ ...f, wxpusherUid: e.target.value }))}
                placeholder="UID_xxxxxxxxxxxxxxxx"
              />
            </div>
            <div className={s.field}>
              <label htmlFor="sr-notify-wx-token">
                <span>
                  {isAdmin
                    ? 'WxPusher AppToken（保存后自动共享给所有订阅用户）'
                    : 'WxPusher AppToken（可选）'}
                </span>
                {(configured.wxpusherAppToken || (!isAdmin && sharedWxReady)) && (
                  <span className={s.savedTag}>
                    {configured.wxpusherAppToken ? '● 已配置' : '● 已复用管理员共享通道'}
                  </span>
                )}
              </label>
              <input
                id="sr-notify-wx-token"
                type="password"
                value={form.wxpusherAppToken}
                onChange={(e) => setForm((f) => ({ ...f, wxpusherAppToken: e.target.value }))}
                placeholder={
                  configured.wxpusherAppToken
                    ? '已保存（留空保持不变）'
                    : !isAdmin && sharedWxReady
                      ? '管理员已配置共享 AppToken，留空即可免费使用'
                      : 'AT_xxxxxxxxxxxxxxxx'
                }
                autoComplete="off"
              />
            </div>
          </>
        )}

        {form.channel === 'pushplus' && (
          <div className={s.field}>
            <label htmlFor="sr-notify-pp">
              <span>PushPlus 个人微信 Token</span>
              {configured.pushplusToken && <span className={s.savedTag}>● 已配置</span>}
            </label>
            <input
              id="sr-notify-pp"
              type="password"
              value={form.pushplusToken}
              onChange={(e) => setForm((f) => ({ ...f, pushplusToken: e.target.value }))}
              placeholder={configured.pushplusToken ? '已保存（留空保持不变）' : '输入 PushPlus Token'}
              autoComplete="off"
            />
          </div>
        )}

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
      </div>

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
              普通订阅成员登录自己账号后，打开「监控中心 → 告警中心」填入个人微信 UID 或 PushPlus Token 即可自动出现在这里接收通知。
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

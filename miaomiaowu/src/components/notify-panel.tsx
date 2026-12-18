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
} from 'lucide-react'
import { api } from '@/lib/api'
import { Button } from './ui/button'
import { Switch } from './ui/switch'
import s from './notify-panel.module.css'

export type NotifyChannel =
  | 'serverchan'
  | 'pushplus'
  | 'wxpusher'
  | 'wecom_app'
  | 'webhook'
  | 'telegram'

export interface NotifyState {
  config: {
    enabled: boolean
    channel: NotifyChannel
    serverchanKey: string
    pushplusToken: string
    wxpusherAppToken: string
    wxpusherUid: string
    wecomCorpId: string
    wecomAgentId: string
    wecomSecret: string
    wecomToUser: string
    webhookUrl: string
    telegramToken: string
    telegramChatId: string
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
  guide: string
}> = [
  {
    id: 'serverchan',
    name: 'Server酱 Turbo',
    wechat: true,
    tag: '直达微信',
    desc: '2 分钟配置，公众号直接推送到个人微信',
    guide:
      '1) 微信扫码登录 sct.ftqq.com 并绑定接收方式；2) 复制 SendKey（SCT 开头）粘贴到下方；3) 点击「发送测试到微信」即可在个人微信秒收消息。',
  },
  {
    id: 'pushplus',
    name: 'PushPlus 推送加',
    wechat: true,
    tag: '直达微信',
    desc: '免费个人微信推送，支持 Markdown 卡片',
    guide:
      '1) 微信关注 PushPlus 公众号并在 pushplus.plus 获取个人 Token；2) 粘贴到下方保存；3) 告警会直接出现在你的个人微信聊天列表。',
  },
  {
    id: 'wxpusher',
    name: 'WxPusher',
    wechat: true,
    tag: '直达微信',
    desc: '开源稳定的个人微信消息通道，支持多 UID',
    guide:
      '1) 在 wxpusher.zjiecode.com 创建应用获取 AppToken；2) 个人微信扫码关注后拿到 UID（多个 UID 用逗号分隔）；3) 填入下方保存测试。',
  },
  {
    id: 'wecom_app',
    name: '企业微信 · 微信插件',
    wechat: true,
    tag: '直达微信·免费',
    desc: '无需装企微 App，官方微信插件直达个人微信',
    guide:
      '1) 免费个人注册企业微信（无需营业执照）并建自建应用；2) 后台「我的企业 → 微信插件」用个人微信扫码关注，之后无需装企微 App 即可在日常微信接收全部告警（无每日限额）。',
  },
  {
    id: 'webhook',
    name: '通用 Webhook',
    wechat: false,
    tag: '多端适配',
    desc: '自动适配飞书、钉钉、企微群机器人与 Bark',
    guide:
      '直接粘贴飞书 / 钉钉 / 企业微信群机器人 / Bark 或自建服务 Webhook URL，引擎会根据域名自动封装对应消息格式。',
  },
  {
    id: 'telegram',
    name: 'Telegram Bot',
    wechat: false,
    tag: '备用',
    desc: '通过 BotFather 机器人推送到个人或群组',
    guide:
      '填写 @BotFather 颁发的 Bot Token 与你的 Chat ID（可通过 @userinfobot 获取）。',
  },
]

const CHANNEL_LABELS: Record<string, string> = Object.fromEntries(
  CHANNELS.map((c) => [c.id, c.name])
)

export function NotifyPanel({ state }: { state?: NotifyState }) {
  const qc = useQueryClient()
  const [form, setForm] = useState<NotifyState['config']>({
    enabled: false,
    channel: 'serverchan',
    serverchanKey: '',
    pushplusToken: '',
    wxpusherAppToken: '',
    wxpusherUid: '',
    wecomCorpId: '',
    wecomAgentId: '',
    wecomSecret: '',
    wecomToUser: '@all',
    webhookUrl: '',
    telegramToken: '',
    telegramChatId: '',
    cooldownMinutes: 60,
    notifyRecovery: true,
    quietEnabled: false,
    quietStart: '23:00',
    quietEnd: '08:00',
  })
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; detail: string } | null>(null)
  const [initialized, setInitialized] = useState(false)

  useEffect(() => {
    if (state?.config && !initialized) {
      setForm(state.config)
      setInitialized(true)
    }
  }, [state, initialized])

  const configured = state?.configured ?? {}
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
      toast.success('外部告警推送配置已保存')
      // Clear secret input fields after save so masked status shows cleanly
      setForm((prev) => ({
        ...prev,
        serverchanKey: '',
        pushplusToken: '',
        wxpusherAppToken: '',
        wecomSecret: '',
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

  return (
    <section className={s.card}>
      <div className={s.header}>
        <div className={s.titleGroup}>
          <h2>
            <BellRing />
            个人微信与多通道告警推送
          </h2>
          <span className={s.wechatTag}>
            <MessageSquare size={12} />
            支持直达个人微信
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

      <div className={s.channelGrid} role="radiogroup" aria-label="选择告警推送通道">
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
        {activeChannel.guide}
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

        {form.channel === 'pushplus' && (
          <div className={s.field}>
            <label htmlFor="sr-notify-pp">
              <span>PushPlus Token</span>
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

        {form.channel === 'wxpusher' && (
          <>
            <div className={s.field}>
              <label htmlFor="sr-notify-wx-token">
                <span>WxPusher AppToken</span>
                {configured.wxpusherAppToken && <span className={s.savedTag}>● 已配置</span>}
              </label>
              <input
                id="sr-notify-wx-token"
                type="password"
                value={form.wxpusherAppToken}
                onChange={(e) => setForm((f) => ({ ...f, wxpusherAppToken: e.target.value }))}
                placeholder={configured.wxpusherAppToken ? '已保存（留空保持不变）' : 'AT_xxxxxxxx'}
                autoComplete="off"
              />
            </div>
            <div className={s.field}>
              <label htmlFor="sr-notify-wx-uid">
                <span>接收人 UID（逗号分隔可多发）</span>
              </label>
              <input
                id="sr-notify-wx-uid"
                value={form.wxpusherUid}
                onChange={(e) => setForm((f) => ({ ...f, wxpusherUid: e.target.value }))}
                placeholder="UID_xxxxxxxx"
              />
            </div>
          </>
        )}

        {form.channel === 'wecom_app' && (
          <>
            <div className={s.field}>
              <label htmlFor="sr-notify-wc-corp">
                <span>企业 ID (CorpID)</span>
              </label>
              <input
                id="sr-notify-wc-corp"
                value={form.wecomCorpId}
                onChange={(e) => setForm((f) => ({ ...f, wecomCorpId: e.target.value }))}
                placeholder="wwxxxxxxxxxxxxxxxx"
              />
            </div>
            <div className={s.field}>
              <label htmlFor="sr-notify-wc-agent">
                <span>应用 AgentID</span>
              </label>
              <input
                id="sr-notify-wc-agent"
                value={form.wecomAgentId}
                onChange={(e) => setForm((f) => ({ ...f, wecomAgentId: e.target.value }))}
                placeholder="1000002"
              />
            </div>
            <div className={s.field}>
              <label htmlFor="sr-notify-wc-secret">
                <span>应用 Secret</span>
                {configured.wecomSecret && <span className={s.savedTag}>● 已配置</span>}
              </label>
              <input
                id="sr-notify-wc-secret"
                type="password"
                value={form.wecomSecret}
                onChange={(e) => setForm((f) => ({ ...f, wecomSecret: e.target.value }))}
                placeholder={configured.wecomSecret ? '已保存（留空保持不变）' : '输入应用 Secret'}
                autoComplete="off"
              />
            </div>
            <div className={s.field}>
              <label htmlFor="sr-notify-wc-user">
                <span>接收成员（默认 @all）</span>
              </label>
              <input
                id="sr-notify-wc-user"
                value={form.wecomToUser}
                onChange={(e) => setForm((f) => ({ ...f, wecomToUser: e.target.value }))}
                placeholder="@all"
              />
            </div>
          </>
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
              placeholder={configured.webhookUrl ? '已保存（留空保持不变）' : 'https://open.feishu.cn/open-apis/bot/v2/hook/...'}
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
          <span>故障恢复时自动推送通知</span>
        </label>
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
          {activeChannel.wechat ? '发送测试消息到微信' : '发送测试消息'}
        </Button>
      </div>

      {testResult && (
        <div className={s.testResult} data-ok={testResult.ok}>
          {testResult.ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
          <span>{testResult.detail}</span>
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

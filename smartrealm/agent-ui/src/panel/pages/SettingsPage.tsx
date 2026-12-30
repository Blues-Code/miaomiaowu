import type { AgentState, ThemePref } from '../../shared/types';

interface SettingsPageProps {
  state: AgentState | null;
  themePref: ThemePref;
  onApplyTheme: (theme: ThemePref) => void;
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
  onToggleAutoStart: () => void;
  onToggleAutoUpgrade: () => void;
  onToggleDesktopNotify: () => void;
  onOpenUnbindModal: () => void;
}

const THEMES: Array<{ id: ThemePref; name: string; sub: string; swatches: [string, string, string, string] }> = [
  { id: 'system', name: '跟随系统', sub: '浅色冰川 · 深色深海', swatches: ['#F2F6F9', '#1F6F8B', '#4FB3D9', '#0B1622'] },
  { id: 'glacier', name: '冰川板岩', sub: '浅色 · 清透', swatches: ['#F2F6F9', '#E1EAF0', '#1F6F8B', '#142A36'] },
  { id: 'deeptide', name: '深海潮汐', sub: '深色 · 专业深海', swatches: ['#0B1622', '#132434', '#4FB3D9', '#E2EDF4'] },
  { id: 'basalt', name: '火山玄武岩', sub: '深色 · 暖橙监控', swatches: ['#15171A', '#1F2328', '#F0915A', '#E8EAED'] },
];

export function SettingsPage({
  state,
  themePref,
  onApplyTheme,
  onAction,
  onToggleAutoStart,
  onToggleAutoUpgrade,
  onToggleDesktopNotify,
  onOpenUnbindModal,
}: SettingsPageProps) {
  const s = state || {};
  const m = s.mesh || {};
  const r = s.remote || {};

  const coreAuto = !!s.core?.update?.auto;
  const autoStartOn = !!s.autoStart;
  const autoUpOn = s.autoUpgrade !== false;
  const desktopNotifyOn = s.desktopNotify !== false;

  const acctSub = `${r.deviceCode ? `设备 ID ${r.deviceCode} · ` : ''}${m.selfIP ? `专网 ${m.selfIP} · ` : ''}账号级 ACL 严格隔离，仅可见本人设备`;

  return (
    <section className="content">
      <div className="set-group">
        <div className="set-label">账号与设备绑定</div>
        <div className="set-card">
          <div className="set-row">
            <div>
              <div className="set-row-title">
                {m.account ? `当前绑定账号：@${m.account}` : '当前设备已绑定灵域账号'}
              </div>
              <div className="set-row-sub">{acctSub}</div>
            </div>
            <button className="btn btn-sm btn-danger-soft" type="button" onClick={onOpenUnbindModal}>
              切换账号 / 解绑
            </button>
          </div>
        </div>
      </div>

      <div className="set-group">
        <div className="set-label">外观与主题配色（与 Web 控制台同步 · WCAG AAA 对比度）</div>
        <div className="theme-grid">
          {THEMES.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`theme-card${themePref === t.id ? ' active' : ''}`}
              onClick={() => onApplyTheme(t.id)}
            >
              <div className="theme-swatches">
                {t.swatches.map((hex, idx) => (
                  <span key={idx} style={{ background: hex }} />
                ))}
              </div>
              <div className="theme-card-name">{t.name}</div>
              <div className="theme-card-sub">{t.sub}</div>
            </button>
          ))}
        </div>
      </div>

      <div className="set-group">
        <div className="set-label">启动与通知</div>
        <div className="set-card">
          <div className="set-row">
            <div>
              <div className="set-row-title">开机自动启动</div>
              <div className="set-row-sub">
                {autoStartOn
                  ? '已开启 · 登录电脑时自动运行一次（主动退出或强制退出绝不会复活拉起）'
                  : '已关闭 · 仅在你手动打开灵域时运行'}
              </div>
            </div>
            <button
              type="button"
              className={`switch${autoStartOn ? ' on' : ''}`}
              onClick={onToggleAutoStart}
              data-tip="开启或关闭登录系统时自动启动灵域"
            />
          </div>

          <div className="set-row">
            <div>
              <div className="set-row-title">桌面系统通知</div>
              <div className="set-row-sub">
                {desktopNotifyOn
                  ? '已开启 · 收到平台公告、跨设备文件或安全提醒时弹出系统原生通知'
                  : '已静音 · 仅保留应用内右上角铃铛提醒，不弹出系统通知横幅'}
              </div>
            </div>
            <button
              type="button"
              className={`switch${desktopNotifyOn ? ' on' : ''}`}
              onClick={onToggleDesktopNotify}
              data-tip="开启或关闭 macOS / Windows 系统级通知弹窗"
            />
          </div>
        </div>
      </div>

      <div className="set-group">
        <div className="set-label">自动更新（查看版本和手动更新在「总览 → 运行环境与更新」）</div>
        <div className="set-card">
          <div className="set-row">
            <div>
              <div className="set-row-title">自动更新内核</div>
              <div className="set-row-sub">
                {coreAuto
                  ? '已开启 · 只在开机或重新打开灵域、内核本来就要启动时换新版，上网过程中绝不会换'
                  : '已关闭 · 有新版只提醒你，由你决定什么时候换'}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={coreAuto}
              aria-label="自动更新内核"
              className={`switch${coreAuto ? ' on' : ''}`}
              onClick={() =>
                onAction('setAutoCoreUpdate', coreAuto ? '已关闭自动更新内核' : '已开启自动更新内核，不会中断现在的网络', {
                  enabled: !coreAuto,
                })
              }
            />
          </div>

          <div className="set-row">
            <div>
              <div className="set-row-title">自动静默更新客户端</div>
              <div className="set-row-sub">
                {autoUpOn
                  ? '已开启 · 后台热更新重启进程时可能导致内置组网、远程会话或网络短暂中断，请谨慎使用'
                  : '已关闭（推荐稳定模式）· 不会后台自动重启进程，仅在手动更新时升级'}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
              <span
                className="pill pill-red"
                data-tip="后台自动热更新会重启客户端进程，可能导致内置组网、远程控制或网络短暂中断，请谨慎开启"
              >
                风险 · 慎用
              </span>
              <button
                type="button"
                className={`switch${autoUpOn ? ' on' : ''}`}
                onClick={onToggleAutoUpgrade}
                data-tip="开启或关闭自动静默更新（存在短暂断联风险，慎用）"
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

import type { AgentState, ThemePref } from '../../shared/types';
import { coreUpdateView } from './coreUpdate';

interface SettingsPageProps {
  state: AgentState | null;
  themePref: ThemePref;
  checkingUpdate: boolean;
  onApplyTheme: (theme: ThemePref) => void;
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
  onToggleMesh: () => void;
  onToggleAutoStart: () => void;
  onToggleAutoUpgrade: () => void;
  onToggleDesktopNotify: () => void;
  onCheckUpdate: () => void;
  onOpenUpdateModal: () => void;
  onOpenChangelog: () => void;
  onStartUpdateDownload: () => void;
  onOpenUnbindModal: () => void;
  onOpenCoreUpdate: () => void;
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
  checkingUpdate,
  onApplyTheme,
  onAction,
  onToggleMesh,
  onToggleAutoStart,
  onToggleAutoUpgrade,
  onToggleDesktopNotify,
  onCheckUpdate,
  onOpenUpdateModal,
  onOpenChangelog,
  onStartUpdateDownload,
  onOpenUnbindModal,
  onOpenCoreUpdate,
}: SettingsPageProps) {
  const s = state || {};
  const m = s.mesh || {};
  const c = s.core || {};
  const r = s.remote || {};
  const upg = s.upgrade || {};

  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
  const coreUpdate = coreUpdateView(c);
  const meshOn = (s.meshMode || 'builtin') !== 'off';
  const autoStartOn = !!s.autoStart;
  const autoUpOn = s.autoUpgrade !== false;
  const desktopNotifyOn = s.desktopNotify !== false;
  const ver = s.version ? `v${s.version}` : '—';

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
        <div className="set-label">加速引擎与异地组网</div>
        <div className="set-card">
          <div className="set-row">
            <div>
              <div className="set-row-title">代理加速引擎</div>
              <div className="set-row-sub">
                {builtinOn
                  ? `内置 Mihomo 运行中（端口 ${c.mixedPort || 28933}）`
                  : s.online
                    ? '当前由外部代理客户端接管，可一键平滑切换至灵域内置内核'
                    : '内置 Mihomo 未启动，点击右侧一键启动'}
              </div>
            </div>
            <div>
              {builtinOn ? (
                <button type="button" className="btn btn-sm btn-danger-soft" onClick={() => onAction('stopCore', '正在停止内置内核…')}>
                  停止内核
                </button>
              ) : s.online ? (
                <button type="button" className="btn btn-sm btn-primary" onClick={() => onAction('migrateCore', '正在平滑切换至内置内核…')}>
                  一键迁移
                </button>
              ) : (
                <button type="button" className="btn btn-sm btn-primary" onClick={() => onAction('startCore', '正在启动内置加速引擎…')}>
                  启动内核
                </button>
              )}
            </div>
          </div>

          {coreUpdate ? (
            <>
              <div className="set-row">
                <div>
                  <div className="set-row-title">内核版本</div>
                  <div className="set-row-sub">{coreUpdate.text}</div>
                  {coreUpdate.problem ? (
                    <div className="set-row-sub" style={{ color: 'var(--red)' }}>
                      {coreUpdate.problem}
                    </div>
                  ) : null}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                  {coreUpdate.badge ? <span className="pill pill-green">{coreUpdate.badge}</span> : null}
                  {coreUpdate.button === 'choose' ? (
                    <button type="button" className="btn btn-sm btn-primary" onClick={onOpenCoreUpdate}>
                      {c.update?.scheduled && !c.update.auto ? '更改安排' : '更新…'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={coreUpdate.button === 'busy'}
                      onClick={() => onAction('checkCoreUpdate', '正在检查内核更新，不影响上网…')}
                    >
                      {coreUpdate.button === 'busy' ? '请稍候…' : '检查更新'}
                    </button>
                  )}
                </div>
              </div>

              <div className="set-row">
                <div>
                  <div className="set-row-title">自动更新内核</div>
                  <div className="set-row-sub">
                    {c.update?.auto
                      ? '已开启 · 只在开机或重新打开灵域、内核本来就要启动时换新版，上网过程中绝不会换'
                      : '已关闭 · 有新版只提醒你，由你决定什么时候换'}
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={!!c.update?.auto}
                  aria-label="自动更新内核"
                  className={`switch${c.update?.auto ? ' on' : ''}`}
                  onClick={() =>
                    onAction('setAutoCoreUpdate', c.update?.auto ? '已关闭自动更新内核' : '已开启自动更新内核，不会中断现在的网络', {
                      enabled: !c.update?.auto,
                    })
                  }
                />
              </div>
            </>
          ) : null}

          <div className="set-row">
            <div>
              <div className="set-row-title">国内网站自动直连</div>
              <div className="set-row-sub">
                {c.domesticDirect !== false
                  ? '已开启 · Claude、Codex 启动的 git、ssh 等程序访问国内网站时直连，不切断，也不加入固定出口名单'
                  : '已关闭 · Claude、Codex 启动的程序访问国内网站也会被切断并锁进固定出口'}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={c.domesticDirect !== false}
              aria-label="国内网站自动直连"
              className={`switch${c.domesticDirect !== false ? ' on' : ''}`}
              onClick={() =>
                onAction('setDomesticDirect', c.domesticDirect !== false ? '已关闭国内网站自动直连' : '已开启国内网站自动直连', {
                  enabled: c.domesticDirect === false,
                })
              }
            />
          </div>

          <div className="set-row">
            <div>
              <div className="set-row-title">异地组网（设备互联）</div>
              <div className="set-row-sub">
                {m.running
                  ? `已连接 · 本机专网 ${m.selfIP || ''}（${m.onlineCount || 0}/${m.totalCount || 0} 台在线）`
                  : m.connecting
                    ? '正在连接内置异地组网…'
                    : '内置组网待机中（按账号严格隔离，免装 Tailscale）'}
              </div>
            </div>
            <button
              type="button"
              className={`switch${meshOn ? ' on' : ''}`}
              onClick={onToggleMesh}
              data-tip="开启或关闭内置异地组网（设备互联）"
            />
          </div>
        </div>
      </div>

      <div className="set-group">
        <div className="set-label">启动、更新与关于</div>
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

          <div className="set-row">
            <div>
              <div className="set-row-title">自动静默更新</div>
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

          <div className="set-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <div>
                <div className="set-row-title">灵域 · CloudRealm 桌面客户端</div>
                <div className="set-row-sub">
                  {upg.active
                    ? `正在准备更新至 ${upg.targetVersion || s.latestVersion || '新版本'} · 请稍候`
                    : upg.readyToInstall && upg.targetVersion
                      ? `${upg.targetVersion} 已下载并通过 Ed25519 验签，等待你确认安装并重启`
                      : s.updateAvailable && s.latestVersion
                        ? `当前 ${ver} · 发现新版本 ${s.latestVersion}（Ed25519 离线验签保护）`
                        : `当前 ${ver}${s.latestVersion ? '（已是最新）' : ''} · Ed25519 离线验签保护`}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={onOpenChangelog}
                  data-tip="查看各版本发版记录与更新说明"
                >
                  更新日志
                </button>
                {upg.active ? (
                  <>
                    <span className="pill pill-blue">
                      <span className="spin-dot" style={{ width: 9, height: 9, marginRight: 4 }} />
                      {upg.percent || 0}%
                    </span>
                    <button type="button" className="btn btn-sm" onClick={onOpenUpdateModal}>
                      查看进度
                    </button>
                  </>
                ) : upg.readyToInstall && upg.targetVersion ? (
                  <>
                    <span className="pill pill-green">已就绪 {upg.targetVersion}</span>
                    <button type="button" className="btn btn-sm btn-primary btn-ready-install" onClick={onOpenUpdateModal}>
                      确认安装
                    </button>
                  </>
                ) : s.updateAvailable && s.latestVersion ? (
                  <>
                    <span className="pill pill-green">新版本 {s.latestVersion}</span>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => {
                        onOpenUpdateModal();
                        onStartUpdateDownload();
                      }}
                    >
                      下载更新
                    </button>
                  </>
                ) : (
                  <>
                    <span className="pill pill-gray">{ver}</span>
                    <button type="button" className="btn btn-sm" disabled={checkingUpdate} onClick={onCheckUpdate}>
                      {checkingUpdate ? '检查中…' : '检查更新'}
                    </button>
                  </>
                )}
              </div>
            </div>

            {upg.active || (upg.stage === 'error' && upg.error) ? (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  background: 'var(--card-2)',
                  border: '1px solid var(--border)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, fontWeight: 600 }}>
                  <span>{upg.message || (upg.error ? `更新失败：${upg.error}` : '正在下载更新…')}</span>
                  <span style={{ color: upg.stage === 'error' ? 'var(--red)' : 'var(--accent)', fontVariantNumeric: 'tabular-nums' }}>
                    {upg.stage === 'error' ? '失败' : `${upg.percent || 0}%`}
                  </span>
                </div>
                <div style={{ height: 6, borderRadius: 99, background: 'var(--border)', overflow: 'hidden' }}>
                  <div
                    style={{
                      height: '100%',
                      width: `${upg.stage === 'error' ? 100 : Math.max(3, Math.min(100, upg.percent || 0))}%`,
                      borderRadius: 99,
                      background: upg.stage === 'error' ? '#ef4444' : 'linear-gradient(90deg,var(--accent),var(--green))',
                      transition: 'width 0.2s ease',
                    }}
                  />
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

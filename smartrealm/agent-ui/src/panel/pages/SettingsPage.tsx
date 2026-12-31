import { Snowflake, snowEnabled } from '../../shared/Snowfall';
import { AccountActions } from '../components/ProfileGate';
import { accountStatus, shortHostOfURL } from '../../shared/serviceStatus';
import { DeploymentGuide } from '../components/DeploymentGuide';
import { SettingsBundleRows } from '../components/SettingsBundleRows';
import type { AgentState, ThemePref } from '../../shared/types';

interface SettingsPageProps {
  state: AgentState | null;
  themePref: ThemePref;
  onApplyTheme: (theme: ThemePref) => void;
  savingSnow: boolean;
  onToggleSnow: () => void;
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
  onToggleAutoStart: () => void;
  onToggleAutoUpgrade: () => void;
  onToggleLocalAutoCheck: () => void;
  savingAutoCheck: boolean;
  onOpenChangelog: () => void;
  onToggleDesktopNotify: () => void;
  onOpenUnbindModal: () => void;
  onSignIn: (mode: 'default' | 'self') => void;
}

/** 预览图的颜色取自 shared/palette.css，改配色时两处一起改。lanes 依次是固定家宽、极速线路、直连。 */
interface ThemeSwatch {
  bg: string;
  hero: string;
  power: string;
  lanes: [string, string, string];
}

const GLACIER: ThemeSwatch = { bg: '#F6F8FC', hero: '#EEF4FF', power: '#0C1526', lanes: ['#2D6BFF', '#00B79F', '#FF9A2E'] };
const DEEPTIDE: ThemeSwatch = { bg: '#080E1D', hero: '#121D3C', power: '#F0F4FF', lanes: ['#6A9BFF', '#2ADFC0', '#FFB454'] };
const BASALT: ThemeSwatch = { bg: '#110F0E', hero: '#2C1C17', power: '#FAF4EF', lanes: ['#FF7B54', '#FFC857', '#7FB2D9'] };

/** halves 有两项时左右各画一半，表示跟随系统切换。 */
const THEMES: Array<{ id: ThemePref; name: string; sub: string; halves: ThemeSwatch[] }> = [
  { id: 'system', name: '跟随系统', sub: '白天冰川，夜间深海', halves: [GLACIER, DEEPTIDE] },
  { id: 'glacier', name: '冰川', sub: '浅色', halves: [GLACIER] },
  { id: 'deeptide', name: '深海', sub: '深色，蓝调', halves: [DEEPTIDE] },
  { id: 'basalt', name: '火山', sub: '深色，暖调', halves: [BASALT] },
];

function ThemePreview({ halves }: { halves: ThemeSwatch[] }) {
  const w = 176 / halves.length;
  return (
    <svg className="theme-preview" viewBox="0 0 176 84" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      {halves.map((t, i) => (
        <svg key={t.bg} x={i * w} width={w} height="84" viewBox={`${i * w} 0 ${w} 84`}>
          <rect width="176" height="84" fill={t.bg} />
          <rect x="22" y="10" width="144" height="64" rx="10" fill={t.hero} />
          {[24, 42, 60].map((y, k) => (
            <path key={y} d={`M52 42C82 42 92 ${y} 154 ${y}`} fill="none" stroke={t.lanes[k]} strokeWidth={[8, 5, 6][k]} strokeLinecap="round" />
          ))}
          <circle cx="50" cy="42" r="12" fill={t.power} />
        </svg>
      ))}
    </svg>
  );
}

export function SettingsPage({
  state,
  themePref,
  onApplyTheme,
  savingSnow,
  onToggleSnow,
  onAction,
  onToggleAutoStart,
  onToggleAutoUpgrade,
  onToggleLocalAutoCheck,
  savingAutoCheck,
  onOpenChangelog,
  onToggleDesktopNotify,
  onOpenUnbindModal,
  onSignIn,
}: SettingsPageProps) {
  const s = state || {};
  const m = s.mesh || {};
  const r = s.remote || {};

  const coreAuto = !!s.core?.update?.auto;
  const snowOn = snowEnabled(state);
  const autoStartOn = !!s.autoStart;
  const autoUpOn = s.autoUpgrade !== false;
  const desktopNotifyOn = s.desktopNotify !== false;

  const p = s.profiles;
  const acctSub = [shortHostOfURL(s.serverURL), accountStatus(p), r.deviceCode && `设备 ID ${r.deviceCode}`, m.selfIP && `专网 ${m.selfIP}`].filter(Boolean).join(' · ');

  return (
    <section className="content">
      <div className="set-group">
        <div className="set-label">账号与服务器</div>
        <div className="set-card">
          <div className="set-row setup-account">
            <div>
              <div className="set-row-title">
                {p?.localOnly ? '本地模式' : p?.selfHosted ? '已连接自建服务器' : m.account ? `灵域账号 · @${m.account}` : '已绑定灵域账号'}
              </div>
              <div className="set-row-sub">{p?.localOnly ? '订阅和规则保存在本机。远程中转和组网可以单独配置。' : acctSub}</div>
            </div>
            <div className="setup-actions">
              {p?.localOnly ? <AccountActions state={s} onSignIn={onSignIn} /> : (
                <button className="btn btn-sm btn-danger-soft" type="button" onClick={onOpenUnbindModal}>切换账号 / 解绑</button>
              )}
              <DeploymentGuide />
            </div>
          </div>
        </div>
      </div>

      <div className="set-group">
        <div className="set-label">外观</div>
        <div className="theme-grid">
          {THEMES.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`theme-card${themePref === t.id ? ' active' : ''}`}
              onClick={() => onApplyTheme(t.id)}
            >
              <ThemePreview halves={t.halves} />
              <div className="theme-card-name">{t.name}</div>
              <div className="theme-card-sub">{t.sub}</div>
            </button>
          ))}
        </div>
        <div className="set-card">
          <div className="set-row">
            <span className="set-row-title snow-title"><Snowflake />飘雪</span>
            <button
              className={`switch${snowOn ? ' on' : ''}`}
              type="button"
              role="switch"
              aria-label="飘雪"
              aria-checked={snowOn}
              disabled={!state || savingSnow}
              onClick={onToggleSnow}
            />
          </div>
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
                  : '已静音 · 仅保留应用左下角的铃铛提醒，不弹出系统通知横幅'}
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
        <div className="set-label">带到另一台电脑</div>
        <SettingsBundleRows />
      </div>

      <div className="set-group">
        <div className="set-label">更新</div>
        <div className="set-card">
          {s.updateSourceConfigured === false ? (
            <div className="set-row">
              <div>
                <div className="set-row-title">未配置更新源</div>
                <div className="set-row-sub">当前版本 v{s.version}，可离线查看更新记录。</div>
              </div>
              <button type="button" className="btn btn-sm" onClick={onOpenChangelog}>更新日志</button>
            </div>
          ) : (
            <>
              {p?.localOnly ? (
                <div className="set-row">
                  <div>
                    <div className="set-row-title">自动检查更新</div>
                    <div className="set-row-sub">
                      {s.localAutoCheck
                        ? '每天检查客户端版本，预下载新版内核和分流数据。客户端安装前需确认。'
                        : '仅手动检查。点「总览」里的环境卡片可检查客户端、内核和分流数据。'}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label="自动检查更新"
                    aria-checked={!!s.localAutoCheck}
                    className={`switch${s.localAutoCheck ? ' on' : ''}`}
                    disabled={savingAutoCheck}
                    onClick={onToggleLocalAutoCheck}
                  />
                </div>
              ) : (
                <div className="set-row">
                  <div>
                    <div className="set-row-title">自动静默更新客户端</div>
                    <div className="set-row-sub">
                      {autoUpOn
                        ? '更新时会重启客户端，组网、远程会话或网络可能短暂中断。'
                        : '仅手动更新。可在「总览 → 运行环境与更新」检查版本。'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                    <span className="pill pill-red" data-tip="自动重启客户端可能短暂中断连接，请谨慎开启">
                      风险 · 慎用
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-label="自动静默更新客户端"
                      aria-checked={autoUpOn}
                      className={`switch${autoUpOn ? ' on' : ''}`}
                      onClick={onToggleAutoUpgrade}
                    />
                  </div>
                </div>
              )}
              <div className="set-row">
                <div>
                  <div className="set-row-title">自动更新内核</div>
                  <div className="set-row-sub">
                    {coreAuto
                      ? '下次正常启动内核时换上已下载的新版，不中断当前连接。'
                      : '有新版时由你选择更换时间。'}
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
            </>
          )}
        </div>
      </div>
    </section>
  );
}

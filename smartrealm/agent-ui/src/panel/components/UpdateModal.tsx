import { useMemo } from 'react';
import { fmtBytes, fmtRate, fmtUpgradeEta, releaseTypeMeta } from '../../shared/format';
import { pendingReleaseNotes } from './updateNotes';
import type { AgentState, ReleaseNoteEntry } from '../../shared/types';

interface UpdateModalProps {
  open: boolean;
  state: AgentState | null;
  releases: ReleaseNoteEntry[];
  releasesLoading: boolean;
  onReloadNotes: () => void;
  onClose: () => void;
  onStartDownload: () => void;
  onConfirmInstall: () => void;
  onCancelDownload: () => void;
  onOpenChangelog: () => void;
}

const STEPS = [
  { key: 'manifest', label: '校验清单' },
  { key: 'downloading', label: '下载安装包' },
  { key: 'verifying', label: '签名自检' },
  { key: 'ready', label: '确认安装' },
] as const;

const RANK_MAP: Record<string, number> = {
  manifest: 0,
  downloading: 1,
  verifying: 2,
  testing: 2,
  ready: 3,
  restarting: 4,
};

export function UpdateModal({
  open,
  state,
  releases,
  releasesLoading,
  onReloadNotes,
  onClose,
  onStartDownload,
  onConfirmInstall,
  onCancelDownload,
  onOpenChangelog,
}: UpdateModalProps) {
  const s = state || {};
  const ver = 'v' + (s.version || '');
  const upg = s.upgrade || {};
  const latest = upg.targetVersion || s.latestVersion || '';

  const pendingNotes = useMemo(
    () => pendingReleaseNotes(releases, s.version ? `v${s.version}` : '', latest),
    [latest, releases, s.version],
  );

  if (!open) return null;

  const stage = upg.stage || '';

  const isRestarting = stage === 'restarting';
  const isReady = !!(upg.readyToInstall || stage === 'ready') && !isRestarting;
  const isWorking = !!(upg.active && !isRestarting);
  const isError = stage === 'error' && !!upg.error;
  const showPipeline = isWorking || isReady || isRestarting;
  const pct = Math.max(2, Math.min(100, upg.percent || 0));
  const curRank = RANK_MAP[stage] ?? 0;

  let title = `发现新版本 ${latest}`;
  let sub = '下载后会校验安装包，由你确认何时安装。';
  let iconStyle = { color: 'var(--accent)', background: 'var(--accent-soft)' };
  if (isRestarting) {
    title = '正在安装并自动重启…';
    sub = '安装完成后会重新打开灵域。';
  } else if (isReady) {
    title = `更新已就绪 · ${latest || '新版本'}`;
    sub = '安装包已通过签名校验和启动测试。';
    iconStyle = { color: 'var(--green)', background: 'var(--green-soft)' };
  } else if (isWorking) {
    title = `正在准备更新 ${latest}`;
    sub = '可以继续使用灵域，下载完成后会提醒你。';
  } else if (isError) {
    title = '更新未能完成';
    sub = '仍在使用当前版本，可以重新下载。';
    iconStyle = { color: 'var(--red)', background: 'var(--red-soft)' };
  }

  let metaLeft = '';
  let metaRight = '';
  if (isRestarting) {
    metaLeft = '正在重启客户端…';
  } else if (isReady) {
    const sz = upg.bytesTotal && upg.bytesTotal > 0 ? fmtBytes(upg.bytesTotal) : '';
    const src = upg.sourceOrigin ? ` · ${upg.sourceOrigin}` : '';
    metaLeft = sz ? `安装包 ${sz}${src}` : 'Ed25519 + SHA256 校验通过';
    metaRight = '随时可安装';
  } else if (isWorking) {
    const src = upg.sourceOrigin ? ` · ${upg.sourceOrigin}` : '';
    if (upg.bytesTotal && upg.bytesTotal > 0) {
      metaLeft = `${fmtBytes(upg.bytesDone || 0)} / ${fmtBytes(upg.bytesTotal)}${src}`;
    } else if (upg.bytesDone && upg.bytesDone > 0) {
      metaLeft = `已下载 ${fmtBytes(upg.bytesDone)}${src}`;
    } else {
      metaLeft = upg.sourceOrigin ? `来源 ${upg.sourceOrigin}` : '正在连接更新源…';
    }
    if (stage === 'downloading' && upg.speedBytesPerS && upg.speedBytesPerS > 0) {
      const eta = fmtUpgradeEta(upg.bytesDone, upg.bytesTotal, upg.speedBytesPerS);
      metaRight = `${fmtRate(upg.speedBytesPerS)}${eta ? ` · ${eta}` : ''}`;
    } else if (stage === 'verifying') {
      metaRight = 'Ed25519 + SHA256';
    } else if (stage === 'testing') {
      metaRight = '启动测试';
    }
  }

  return (
    <div
      className="modal-backdrop open"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isWorking && !isRestarting) onClose();
      }}
    >
      <div className="modal" style={{ maxWidth: 488 }}>
        <div className="modal-head">
          <div className="modal-head-left">
            <div className="modal-icon upd-modal-icon" style={iconStyle}>
              {isRestarting ? (
                <span className="spin-dot" style={{ width: 16, height: 16, borderWidth: 2.2 }} />
              ) : isReady ? (
                <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                  <polyline points="9 12 11 14 15 10" />
                </svg>
              ) : isError ? (
                <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="8" x2="12" y2="12" />
                  <line x1="12" y1="16" x2="12.01" y2="16" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
              )}
            </div>
            <div>
              <div className="modal-title">{title}</div>
              <div className="modal-sub">{sub}</div>
            </div>
          </div>
          {!isRestarting ? (
            <button className="modal-close" type="button" onClick={onClose} aria-label="关闭">
              &times;
            </button>
          ) : null}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="upd-ver-card">
            <span style={{ color: 'var(--text-2)' }}>版本变更</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="upd-ver-text">{latest ? `${ver}  →  ${latest}` : ver}</span>
              {isReady ? <span className="pill pill-green">已验证</span> : null}
            </div>
          </div>

          {showPipeline ? (
            <div className="upd-steps">
              {STEPS.map((st, idx) => {
                const done = idx < curRank || (isReady && idx < 3) || isRestarting;
                const active = !done && (idx === curRank || (isReady && idx === 3));
                return (
                  <div key={st.key} style={{ display: 'contents' }}>
                    {idx > 0 ? <div className="upd-step-line" /> : null}
                    <div className={`upd-step${done ? ' done' : ''}${active ? ' active' : ''}`}>
                      <span className="upd-step-dot">{done ? '✓' : idx + 1}</span>
                      <span>{st.label}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}

          {isError ? <div className="err-box" role="alert">{upg.error}</div> : null}

          {pendingNotes.length > 0 && !isRestarting ? (
            <div className="upd-notes-box">
              <div className="upd-notes-head">
                <span>
                  {pendingNotes.length > 1
                    ? `本次升级包含 ${pendingNotes.length} 个版本的更新内容`
                    : `本次更新内容 · ${pendingNotes[0].version}`}
                </span>
                <button
                  type="button"
                  className="link-btn"
                  style={{ fontSize: 11.5 }}
                  onClick={() => {
                    onClose();
                    onOpenChangelog();
                  }}
                >
                  全部历史 →
                </button>
              </div>
              <div className="upd-notes-scroll">
                {pendingNotes.map((rel) => (
                  <div key={rel.version} className="upd-notes-group">
                    <div className="upd-notes-ver">
                      <span>{rel.version}</span>
                      {rel.title ? <span className="upd-notes-title">{rel.title}</span> : null}
                      {rel.date ? <span className="upd-notes-date">{rel.date}</span> : null}
                    </div>
                    <ul className="cl-items">
                      {(rel.items || []).map((it, idx) => {
                        const meta = releaseTypeMeta(it.type);
                        return (
                          <li key={idx} className="cl-item">
                            <span className={`cl-tag ${meta.cls}`}>{meta.label}</span>
                            <span className="cl-item-text">{it.text}</span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {pendingNotes.length === 0 && !isRestarting ? (
            <div className="upd-notes-box upd-notes-empty">
              {releasesLoading ? (
                '正在获取新版说明…'
              ) : (
                <>
                  暂时取不到新版说明，不影响更新。
                  <button type="button" className="link-btn" style={{ fontSize: 11.5 }} onClick={onReloadNotes}>
                    重新获取
                  </button>
                </>
              )}
            </div>
          ) : null}

          {showPipeline ? (
            <div className="upd-prog-card">
              <div className="upd-prog-top">
                <span className="upd-prog-msg">
                  {isReady ? '下载完成' : upg.message || '正在下载更新…'}
                </span>
                <span
                  className="upd-prog-pct"
                  style={{ color: isReady || isRestarting ? 'var(--green)' : 'var(--accent)' }}
                >
                  {isReady || isRestarting ? '100%' : `${pct}%`}
                </span>
              </div>
              <div className="upd-prog-track">
                <div
                  className={`upd-prog-fill${isReady ? ' is-ready' : isRestarting ? ' is-ready is-moving' : ' is-moving'}`}
                  style={{ width: `${isReady || isRestarting ? 100 : pct}%` }}
                />
              </div>
              <div className="upd-meta-row">
                <span>{metaLeft}</span>
                <span>{metaRight}</span>
              </div>
            </div>
          ) : null}

          {isReady ? (
            <div className="upd-ready-box">
              <div className="upd-ready-title">
                <svg viewBox="0 0 24 24" width={15} height={15} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                  <polyline points="22 4 12 14.01 9 11.01" />
                </svg>
                <span>现在安装会重启灵域</span>
              </div>
              <div className="upd-ready-desc">
                远程会话和组网可能短暂中断。也可以稍后点左下角的「待安装」继续。
              </div>
            </div>
          ) : null}
        </div>

        <div className="modal-foot">
          {isWorking && upg.canCancel ? (
            <button className="btn btn-danger-soft" type="button" onClick={onCancelDownload}>
              取消下载
            </button>
          ) : null}
          <div style={{ flex: 1 }} />
          {!isRestarting ? (
            <button className="btn" type="button" onClick={onClose}>
              {isWorking ? '后台下载' : isReady ? '稍后安装' : isError ? '关闭' : '暂不升级'}
            </button>
          ) : null}
          {isRestarting ? (
            <button className="btn btn-primary" type="button" disabled>
              <span className="spin-dot" style={{ width: 12, height: 12, borderWidth: 2, marginRight: 6 }} />
              正在自动重启…
            </button>
          ) : isReady ? (
            <button className="btn btn-primary btn-ready-install" type="button" onClick={onConfirmInstall}>
              确定安装并重启
            </button>
          ) : isWorking ? (
            <button className="btn btn-primary" type="button" disabled>
              下载中 {pct}%
            </button>
          ) : (
            <button className="btn btn-primary" type="button" onClick={onStartDownload}>
              {isError ? '重试下载' : '下载更新'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

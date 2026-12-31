import { useMemo, useState } from 'react';
import { compareSemver, releaseTypeMeta } from '../../shared/format';
import type { AgentState, ReleaseNoteEntry } from '../../shared/types';

interface ChangelogModalProps {
  open: boolean;
  state: AgentState | null;
  releases: ReleaseNoteEntry[];
  source: string;
  loading: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onOpenUpdateModal: () => void;
}

type FilterKey = 'all' | 'feat' | 'security' | 'perf' | 'fix';

export function ChangelogModal({
  open,
  state,
  releases,
  source,
  loading,
  onClose,
  onRefresh,
  onOpenUpdateModal,
}: ChangelogModalProps) {
  const [filter, setFilter] = useState<FilterKey>('all');

  const currentVer = state?.version ? `v${state.version}` : '';
  const latestVer = state?.upgrade?.targetVersion || state?.latestVersion || '';
  const configured = state?.updateSourceConfigured !== false;
  const hasUpdate = configured && !!(state?.updateAvailable && latestVer);
  const isSignedRemote = source.startsWith('signed-remote');

  const filteredReleases = useMemo(() => {
    if (filter === 'all') return releases;
    return releases
      .map((rel) => ({
        ...rel,
        items: (rel.items || []).filter((it) => {
          if (filter === 'perf') return it.type === 'perf' || it.type === 'refactor';
          return it.type === filter;
        }),
      }))
      .filter((rel) => rel.items.length > 0);
  }, [filter, releases]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop open"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal cl-modal">
        <div className="modal-head">
          <div className="modal-head-left">
            <div className="modal-icon" style={{ color: 'var(--accent)', background: 'var(--accent-soft)' }}>
              <svg
                viewBox="0 0 24 24"
                width={18}
                height={18}
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="16" y1="13" x2="8" y2="13" />
                <line x1="16" y1="17" x2="8" y2="17" />
              </svg>
            </div>
            <div>
              <div className="modal-title">更新日志与发版记录</div>
              <div className="modal-sub">
                {`当前版本 ${currentVer || '—'} · ${
                  !configured ? '未配置更新源，显示本机记录' : isSignedRemote ? '已验证发布签名' : '本机内置记录'
                }`}
              </div>
            </div>
          </div>
          <button className="modal-close" type="button" onClick={onClose} aria-label="关闭">
            &times;
          </button>
        </div>

        <div className="cl-toolbar">
          <div className="filter-chips">
            {(
              [
                ['all', '全部'],
                ['feat', '新增'],
                ['security', '安全'],
                ['perf', '优化'],
                ['fix', '修复'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`chip${filter === k ? ' active' : ''}`}
                onClick={() => setFilter(k)}
              >
                {label}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {hasUpdate && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  onClose();
                  onOpenUpdateModal();
                }}
              >
                {`升级至 ${latestVer}`}
              </button>
            )}
            {configured && (
              <button type="button" className="btn btn-sm" disabled={loading} onClick={onRefresh}>
                {loading ? '同步中…' : '刷新'}
              </button>
            )}
          </div>
        </div>

        <div className="cl-list">
          {!filteredReleases.length ? (
            <div style={{ padding: '28px 12px', textAlign: 'center', color: 'var(--muted)', fontSize: 12 }}>
              当前筛选条件下暂无发版记录
            </div>
          ) : (
            filteredReleases.map((rel) => {
              const isCurrent = !!(currentVer && compareSemver(rel.version, currentVer) === 0);
              const isNewer = !!(currentVer && compareSemver(rel.version, currentVer) > 0);
              const isLatest = !!(latestVer && compareSemver(rel.version, latestVer) === 0);
              return (
                <div key={rel.version} className={`cl-card${isCurrent ? ' is-current' : isNewer ? ' is-newer' : ''}`}>
                  <div className="cl-ver-row">
                    <div className="cl-ver-left">
                      <span className="cl-ver-num">{rel.version}</span>
                      {isCurrent && (
                        <span className="pill pill-blue" style={{ fontSize: 10.5, padding: '1px 7px' }}>
                          当前运行
                        </span>
                      )}
                      {isNewer && (
                        <span className="pill pill-green" style={{ fontSize: 10.5, padding: '1px 7px' }}>
                          {isLatest ? '最新可升级' : '待升级'}
                        </span>
                      )}
                    </div>
                    <span className="cl-ver-date">{rel.date}</span>
                  </div>
                  {rel.title && <div className="cl-ver-title">{rel.title}</div>}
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
              );
            })
          )}
        </div>

        <div className="modal-foot">
          <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
            {`共收录 ${releases.length} 个正式版本`}
          </span>
          <div style={{ flex: 1 }} />
          <button className="btn" type="button" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

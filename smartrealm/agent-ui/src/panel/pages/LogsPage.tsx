import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiGet, apiPost } from '../../shared/api';
import { fmtBytes, fmtDateLabel } from '../../shared/format';
import type { LogEntryItem, ProxyConnection, TaskItem } from '../../shared/types';

export type LogSubTab = 'events' | 'conns' | 'tasks' | 'raw';
export type LogFilterGroup = 'all' | 'proxy' | 'remote' | 'mesh' | 'security' | 'upgrade' | 'err';

const LOG_GROUP_LABELS: Record<LogFilterGroup, string> = {
  all: '全部',
  proxy: '代理',
  remote: '远程',
  mesh: '组网',
  security: '安全',
  upgrade: '升级',
  err: '异常',
};

interface LogsPageProps {
  sub: LogSubTab;
  onChangeSub: (sub: LogSubTab) => void;
  logEvents: LogEntryItem[];
  logLines: LogEntryItem[];
  tasks: TaskItem[];
  onReloadLogs: (showTip?: boolean) => Promise<void>;
  onClearLogs: (group: LogFilterGroup) => Promise<void>;
  onAction: (action: string, tip?: string, extra?: Record<string, unknown>) => void;
  onCopyText: (txt: string, okMsg: string) => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function LogsPage({
  sub,
  onChangeSub,
  logEvents,
  logLines,
  tasks,
  onReloadLogs,
  onClearLogs,
  onAction,
  onCopyText,
  onToast,
}: LogsPageProps) {
  const [filter, setFilter] = useState<LogFilterGroup>('all');
  const [search, setSearch] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [clearing, setClearing] = useState(false);
  const [conns, setConns] = useState<ProxyConnection[]>([]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const loadConnections = useCallback(async () => {
    try {
      const data = await apiGet<{ connections?: ProxyConnection[] }>('/api/connections');
      setConns(Array.isArray(data.connections) ? data.connections : []);
    } catch {
      setConns([]);
    }
  }, []);

  useEffect(() => {
    if (sub === 'conns') loadConnections();
    else if (sub === 'events' || sub === 'raw') onReloadLogs(false);
  }, [sub, loadConnections, onReloadLogs]);

  useEffect(() => {
    if (!autoRefresh || sub === 'tasks') return;
    const id = window.setInterval(() => {
      if (sub === 'conns') loadConnections();
      else onReloadLogs(false);
    }, 4000);
    return () => window.clearInterval(id);
  }, [autoRefresh, sub, loadConnections, onReloadLogs]);

  const source = sub === 'raw' ? logLines : logEvents;

  const counts = useMemo(() => {
    const c = { all: source.length, proxy: 0, remote: 0, mesh: 0, security: 0, upgrade: 0, err: 0 };
    for (const l of source) {
      if (l.module === 'proxy') c.proxy++;
      if (l.module === 'remote') c.remote++;
      if (l.module === 'mesh') c.mesh++;
      if (l.module === 'security') c.security++;
      if (l.module === 'upgrade') c.upgrade++;
      if (l.level === 'err' || l.level === 'warn') c.err++;
    }
    return c;
  }, [source]);

  const filteredLogs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return source.filter((l) => {
      if (filter === 'err') {
        if (l.level !== 'err' && l.level !== 'warn') return false;
      } else if (filter !== 'all' && l.module !== filter) {
        return false;
      }
      if (!q) return true;
      const hay = `${l.title || ''} ${l.detail || ''} ${l.raw || ''} ${l.tag || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [source, filter, search]);

  const filteredConns = useMemo(() => {
    const q = search.trim().toLowerCase();
    return conns
      .filter((c) => {
        if (!q) return true;
        const m = c.metadata || {};
        const hay = `${m.process || ''} ${m.host || ''} ${m.destinationIP || ''} ${c.rule || ''} ${c.rulePayload || ''} ${(c.chains || []).join(' ')}`.toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 120);
  }, [conns, search]);

  async function closeAllConns() {
    try {
      await apiPost('/api/action', { action: 'closeAllConns' });
      onToast('已断开全部活跃代理连接');
      setTimeout(loadConnections, 250);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '操作失败', true);
    }
  }

  function copyRecent() {
    const src = logLines
      .slice(0, 50)
      .map((l) => l.raw || `${l.time || ''} ${l.title || ''}`)
      .reverse()
      .join('\n');
    if (!src) {
      onToast('暂无可复制的日志', true);
      return;
    }
    onCopyText(src, `已复制最近 ${Math.min(50, logLines.length)} 条排障日志`);
  }

  async function handleClearClick() {
    if (clearing) return;
    setClearing(true);
    try {
      await onClearLogs(filter);
    } finally {
      setClearing(false);
    }
  }

  const isTask = sub === 'tasks';
  const isConn = sub === 'conns';
  const activeGroupLabel = LOG_GROUP_LABELS[filter] || '全部';
  const clearBtnLabel = filter === 'all' ? '清空日志' : `清空「${activeGroupLabel}」`;
  const clearBtnTip =
    filter === 'all'
      ? '清空本机全部历史日志'
      : `仅清空当前「${activeGroupLabel}」分组日志，保留其他分组`;

  return (
    <section className="content">
      <div className="toolbar">
        <div className="toolbar-row">
          <div className="seg-tabs">
            {([
              ['events', '事件动态'],
              ['conns', '实时连接'],
              ['tasks', '历史指令'],
              ['raw', '原始日志'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`seg-btn${sub === key ? ' active' : ''}`}
                onClick={() => onChangeSub(key)}
              >
                {label}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            {!isTask ? (
              <button
                type="button"
                className={`btn btn-sm btn-live${autoRefresh ? ' on' : ''}`}
                onClick={() => {
                  const next = !autoRefresh;
                  setAutoRefresh(next);
                  onToast(next ? '已开启日志实时刷新' : '已暂停日志自动刷新');
                  if (next) {
                    if (isConn) loadConnections();
                    else onReloadLogs(false);
                  }
                }}
                data-tip="每 4 秒自动刷新最新日志"
              >
                <span className="live-dot" />
                <span>实时</span>
              </button>
            ) : null}
            {!isTask && !isConn ? (
              <>
                <button type="button" className="btn btn-sm" onClick={copyRecent} data-tip="复制最近 50 条原始日志用于排查">
                  复制排障日志
                </button>
                <button type="button" className="btn btn-sm" onClick={() => onAction('log', '正在打开日志文件…')}>
                  打开原文件
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-clear-log"
                  disabled={clearing}
                  onClick={handleClearClick}
                  data-tip={clearBtnTip}
                >
                  {clearing ? '清空中…' : clearBtnLabel}
                </button>
              </>
            ) : null}
            {isConn ? (
              <button type="button" className="btn btn-sm" onClick={closeAllConns}>
                断开全部连接
              </button>
            ) : null}
            {isTask ? (
              <button type="button" className="btn btn-sm" onClick={() => onAction('clearTasks', '已清空已完成指令')}>
                清空已完成
              </button>
            ) : null}
          </div>
        </div>

        {!isTask ? (
          <div className="toolbar-row">
            {!isConn ? (
              <div className="filter-pills">
                {([
                  ['all', '全部', counts.all],
                  ['proxy', '代理', counts.proxy],
                  ['remote', '远程', counts.remote],
                  ['mesh', '组网', counts.mesh],
                  ['security', '安全', counts.security],
                  ['upgrade', '升级', counts.upgrade],
                  ['err', '异常', counts.err],
                ] as const).map(([key, label, cnt]) => (
                  <button
                    key={key}
                    type="button"
                    className={`chip${filter === key ? ' active' : ''}${key === 'err' && cnt > 0 ? ' has-err' : ''}`}
                    onClick={() => setFilter(key)}
                  >
                    <span>{label}</span>
                    <span className={`chip-cnt${cnt === 0 ? ' is-zero' : ''}`}>{cnt}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div />
            )}
            <div className="search-wrap" style={{ maxWidth: 220 }}>
              <svg className="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <input
                className="search-input"
                type="text"
                placeholder="搜索事件、应用、域名…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>
        ) : null}
      </div>

      {sub === 'events' ? (
        <div className="ev-timeline">
          {!filteredLogs.length ? (
            <div className="empty-card">
              <div className="empty-title">暂无匹配的运行事件</div>
              <div className="empty-sub">当前筛选条件下没有记录，可切换至「全部」或「原始日志」查看底层输出。</div>
            </div>
          ) : (
            (() => {
              let lastDate: string | null = null;
              return filteredLogs.map((l, idx) => {
                const d = l.date || '';
                const showDate = d !== lastDate;
                lastDate = d;
                const key = `${d}|${l.time || ''}|${l.title || ''}|${idx}`;
                const open = !!expanded[key];
                const isErr = l.level === 'err';
                const isWarn = l.level === 'warn';
                const badgeCls = isErr ? 'm-err' : isWarn ? 'm-warn' : `m-${l.module || 'system'}`;
                const rawLines = l.steps && l.steps.length ? l.steps : [l.raw || l.title || ''];
                return (
                  <React.Fragment key={key}>
                    {showDate ? <div className="ev-date-sep">{fmtDateLabel(d)}</div> : null}
                    <div className={`ev-card${isErr ? ' lv-err' : isWarn ? ' lv-warn' : ''}${open ? ' open' : ''}`}>
                      <button
                        className="ev-card-main"
                        type="button"
                        onClick={() => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }))}
                      >
                        <span className={`ev-badge ${badgeCls}`}>{l.tag || '系统'}</span>
                        <div className="ev-body">
                          <div className="ev-title">{l.title || l.raw || ''}</div>
                          {l.detail ? <div className="ev-detail">{l.detail}</div> : null}
                        </div>
                        <div className="ev-meta">
                          {l.steps && l.steps.length > 1 ? <span className="ev-steps-cnt">{l.steps.length} 步</span> : null}
                          <span>{l.time || ''}</span>
                          <span className="ev-chev">›</span>
                        </div>
                      </button>
                      <div className="ev-raw selectable">
                        <div className="ev-raw-head">
                          <span>原始日志报文</span>
                          <button
                            className="link-btn"
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onCopyText(rawLines.join('\n'), '已复制该事件原始报文');
                            }}
                          >
                            复制报文
                          </button>
                        </div>
                        {rawLines.map((rl, i) => (
                          <div className="ev-raw-line" key={i}>{rl}</div>
                        ))}
                      </div>
                    </div>
                  </React.Fragment>
                );
              });
            })()
          )}
        </div>
      ) : null}

      {sub === 'conns' ? (
        <div className="conn-list">
          {!filteredConns.length ? (
            <div className="empty-card">
              <div className="empty-title">暂无活跃连接</div>
              <div className="empty-sub">代理开启后，这里会实时展示每个应用（如飞书、浏览器、终端）命中的分流规则与出口线路。</div>
            </div>
          ) : (
            filteredConns.map((c, idx) => {
              const m = c.metadata || {};
              const host = `${m.host || m.destinationIP || '—'}${m.destinationPort ? `:${m.destinationPort}` : ''}`;
              const proc = m.process || m.type || '应用';
              const chain = c.chains && c.chains.length ? c.chains[0] : 'DIRECT';
              const isDirect = chain === 'DIRECT';
              const rule = c.rule ? `${c.rule}${c.rulePayload ? `(${c.rulePayload})` : ''}` : '规则';
              return (
                <div className="conn-row" key={c.id || idx}>
                  <div className="conn-main">
                    <div className="conn-top">
                      <span className={`ev-badge ${isDirect ? 'm-upgrade' : 'm-remote'}`}>{chain}</span>
                      <span className="conn-host">{host}</span>
                    </div>
                    <div className="conn-sub">
                      <span>{proc}</span>
                      <span>·</span>
                      <span>{rule}</span>
                      <span>·</span>
                      <span>{(m.network || 'tcp').toUpperCase()}</span>
                    </div>
                  </div>
                  <div className="conn-meta">
                    <div>↓ {fmtBytes(c.download)}</div>
                    <div>↑ {fmtBytes(c.upload)}</div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : null}

      {sub === 'raw' ? (
        <div className="log-panel selectable">
          {!filteredLogs.length ? (
            <div style={{ color: '#7C92A4', padding: 12 }}>暂无匹配的原始日志</div>
          ) : (
            filteredLogs.map((l, idx) => {
              const cls = l.level === 'err' || l.level === 'warn' ? l.level : l.module || '';
              return (
                <div className="log-row" key={idx}>
                  <span className="log-time">{l.time || '--:--:--'}</span>
                  <span className={`log-tag ${cls}`}>{l.tag || '系统'}</span>
                  <span className="log-msg">{l.raw || l.title || ''}</span>
                </div>
              );
            })
          )}
        </div>
      ) : null}

      {sub === 'tasks' ? (
        <div className="task-list">
          {!tasks.length ? (
            <div className="empty-card">
              <div className="empty-title">暂无指令记录</div>
              <div className="empty-sub">本地触发的测速、切线、升级或管理端下发的远控任务会展示在这里。</div>
            </div>
          ) : (
            tasks.map((t) => {
              const pillCls = t.status === 'done' ? 'pill-green' : t.status === 'error' ? 'pill-red' : 'pill-blue';
              const stTxt = t.status === 'done' ? '已完成' : t.status === 'error' ? '失败' : '执行中';
              const dur = t.durationMs && t.durationMs > 0 ? `${(t.durationMs / 1000).toFixed(1)}s` : '';
              const ts = t.startedAt ? new Date(t.startedAt * 1000).toLocaleTimeString('zh-CN', { hour12: false }) : '';
              return (
                <div className="task-row" key={t.id}>
                  <div>
                    <div className="task-title">
                      {t.label || t.action}
                      {t.detail ? ` · ${t.detail}` : ''}
                    </div>
                    <div className="task-sub">
                      {t.source || '本机'}
                      {ts ? ` · ${ts}` : ''}
                      {dur ? ` · 耗时 ${dur}` : ''}
                    </div>
                  </div>
                  <span className={`pill ${pillCls}`}>{stTxt}</span>
                </div>
              );
            })
          )}
        </div>
      ) : null}
    </section>
  );
}

import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiGet, apiPost, isMacOS, isWindowsOS } from '../../shared/api';
import { fmtAgo, fmtBytes, fmtHMS } from '../../shared/format';
import type { AgentState, ProxyConnection, SecurityEventItem } from '../../shared/types';

interface SecurityPageProps {
  state: AgentState | null;
  onRefreshState: () => Promise<void>;
  onToast: (msg: string, isErr?: boolean) => void;
}

const KIND_LABELS: Record<string, string> = {
  ssfp: '抗指纹',
  guard: '出口核验',
  rule: '防泄漏',
  conn: '切流',
};

export function SecurityPage({ state, onRefreshState, onToast }: SecurityPageProps) {
  const [sub, setSub] = useState<'logs' | 'conns'>('logs');
  const [filter, setFilter] = useState<'all' | 'ssfp' | 'guard' | 'rule'>('all');
  const [events, setEvents] = useState<SecurityEventItem[]>([]);
  const [conns, setConns] = useState<ProxyConnection[]>([]);
  const [toggling, setToggling] = useState(false);
  const [probing, setProbing] = useState(false);

  const loadData = useCallback(
    async (showTip: boolean) => {
      try {
        const [evData, cnData] = await Promise.all([
          apiGet<{ events?: SecurityEventItem[] }>('/api/security/events'),
          apiGet<{ connections?: ProxyConnection[] }>('/api/connections'),
        ]);
        setEvents(Array.isArray(evData.events) ? evData.events : []);
        setConns(Array.isArray(cnData.connections) ? cnData.connections : []);
        if (showTip) onToast('已刷新安全加固状态与实时连接');
      } catch {
        // ignore transient poll error
      }
    },
    [onToast],
  );

  useEffect(() => {
    loadData(false);
    const id = window.setInterval(() => loadData(false), 3500);
    return () => window.clearInterval(id);
  }, [loadData]);

  const s = state || {};
  const c = s.core || {};
  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');
  const ssfpOn = !!(c.ssfpEnabled && c.ssfpAvailable);
  const blocked = !!c.exitGuardBlocked;
  const ssfpCnName = isWindowsOS
    ? '抗指纹 · Windows 通道'
    : isMacOS
      ? '抗指纹 · 苹果通道'
      : '抗指纹 · Linux 通道';
  const ssfpProfileLabel = isWindowsOS
    ? 'Windows 伪装画像'
    : isMacOS
      ? '苹果 (macOS/iOS) 伪装画像'
      : 'Linux 伪装画像';
  const realExit = c.exitGuardLastIP || s.exitIP || c.expectedExit || '—';
  const probeIsSsfp = (c.exitGuardProbePath || '').includes('SSFP');

  const { cntSSFP, cntVless, cntDirect, guardedConns } = useMemo(() => {
    let cs = 0;
    let cv = 0;
    let cd = 0;
    const guarded: Array<{ cn: ProxyConnection; hasSSFP: boolean }> = [];
    for (const cn of conns) {
      const chains = cn.chains || [];
      const hasSSFP = chains.some((ch) => ch.includes('SSFP'));
      const hasGuard = chains.includes('SR-EXIT-GUARD') || chains.includes('SmartRealm') || hasSSFP;
      if (hasSSFP) cs++;
      else if (hasGuard) cv++;
      else cd++;
      if (hasGuard) guarded.push({ cn, hasSSFP });
    }
    return { cntSSFP: cs, cntVless: cv, cntDirect: cd, guardedConns: guarded };
  }, [conns]);

  const counts = useMemo(() => {
    let ssfp = 0;
    let guard = 0;
    let rule = 0;
    for (const ev of events) {
      if (ev.kind === 'ssfp') ssfp++;
      else if (ev.kind === 'guard') guard++;
      else rule++;
    }
    return { all: events.length, ssfp, guard, rule };
  }, [events]);

  const filteredEvents = useMemo(
    () =>
      events.filter((ev) => {
        if (filter === 'all') return true;
        if (filter === 'rule') return ev.kind === 'rule' || ev.kind === 'conn';
        return ev.kind === filter;
      }),
    [events, filter],
  );

  async function handleToggleSSFP() {
    if (toggling) return;
    const next = !c.ssfpEnabled;
    setToggling(true);
    try {
      onToast(next ? '正在切换至抗指纹伪装模式…' : '正在切回标准加速链路…');
      await apiPost('/api/action', { action: 'setSSFPMode', enabled: next });
      await onRefreshState();
      await loadData(false);
      setTimeout(() => {
        onRefreshState();
        loadData(false);
      }, 1500);
    } catch (e) {
      onToast(e instanceof Error ? e.message : '切换失败', true);
    } finally {
      setToggling(false);
    }
  }

  async function handleProbeNow() {
    setProbing(true);
    try {
      await apiPost('/api/action', { action: 'probeExitGuard' });
      onToast('已发起固定出口实测，结果即将写入日志');
      setTimeout(async () => {
        await onRefreshState();
        await loadData(false);
        setProbing(false);
      }, 1400);
    } catch (e) {
      onToast(`探测失败：${e instanceof Error ? e.message : String(e)}`, true);
      setProbing(false);
    }
  }

  async function handleSeverConns() {
    try {
      const res = await apiPost<{ closed?: number }>('/api/action', { action: 'severGuardConns' });
      onToast(`已断开 ${res.closed || 0} 条旧外网连接，新连接立即切流`);
      await loadData(false);
    } catch (e) {
      onToast(`切流失败：${e instanceof Error ? e.message : String(e)}`, true);
    }
  }

  async function handleClearLogs() {
    try {
      await apiPost('/api/security/events/clear', {});
      setEvents([]);
      onToast('已清空安全加固日志');
    } catch (e) {
      onToast(`清空失败：${e instanceof Error ? e.message : String(e)}`, true);
    }
  }

  return (
    <section className="content">
      <div className="card sec-hero-card">
        <div className="sec-hero-top">
          <div className="sec-hero-left">
            <div className={`sec-hero-icon${blocked ? ' blocked' : ssfpOn ? ' on' : ''}`}>
              <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                <polyline points="9 12 11 14 15 10" />
              </svg>
            </div>
            <div style={{ minWidth: 0 }}>
              <div className="sec-hero-title-row">
                <span className="sec-hero-title">抗指纹与出口安全加固</span>
                <span className={`pill ${c.ssfpAvailable ? 'pill-blue' : 'pill-gray'}`}>
                  {ssfpProfileLabel}
                </span>
                <span
                  className={`pill ${
                    !builtinOn
                      ? 'pill-gray'
                      : blocked
                        ? 'pill-red'
                        : !c.ssfpAvailable
                          ? 'pill-amber'
                          : ssfpOn
                            ? 'pill-green'
                            : 'pill-gray'
                  }`}
                >
                  {!builtinOn
                    ? '需启用内置内核'
                    : blocked
                      ? '出口熔断拒网中'
                      : !c.ssfpAvailable
                        ? '订阅未含抗指纹节点'
                        : ssfpOn
                          ? '抗指纹已生效'
                          : '标准加速模式'}
                </span>
              </div>
              <div className="sec-hero-sub">
                单机独立控制，仅对本机外网流量生效。开启后由落地机自动伪装系统网络指纹并进行时序整形，全程受固定出口熔断保护。
              </div>
            </div>
          </div>
          <div className="sec-hero-right">
            <span className="host-toggle-label">开启抗指纹伪装</span>
            <button
              type="button"
              className={`switch${ssfpOn ? ' on' : ''}${toggling ? ' busy' : ''}`}
              disabled={!builtinOn || !c.ssfpAvailable || toggling}
              onClick={handleToggleSSFP}
            />
          </div>
        </div>

        <div className="sec-pipeline">
          <div className="sec-hop ok">
            <div className="sec-hop-k">1. 本机流量</div>
            <div className="sec-hop-v">{builtinOn ? '内置加速内核' : s.online ? '外部代理' : '未启动'}</div>
            <div className="sec-hop-s">
              {builtinOn ? `${c.tunEnabled ? '全局虚拟网卡' : '系统代理'} · 端口 ${c.mixedPort || 28933}` : '请先启用内置内核'}
            </div>
          </div>
          <div className="sec-arrow">→</div>
          <div className={`sec-hop${blocked ? ' blocked' : builtinOn ? ' ok' : ''}`}>
            <div className="sec-hop-k">2. 出口熔断守卫</div>
            <div className="sec-hop-v">{blocked ? '已熔断拒网' : builtinOn ? '安全放行中' : '待机中'}</div>
            <div className="sec-hop-s">{blocked ? '出口异常已拦截外网' : builtinOn ? '偏离固定出口自动断网' : '内置内核未运行'}</div>
          </div>
          <div className="sec-arrow">→</div>
          <div className={`sec-hop${ssfpOn ? ' ssfp' : builtinOn ? ' ok' : ''}`}>
            <div className="sec-hop-k">3. 出口伪装模式</div>
            <div className="sec-hop-v">{ssfpOn ? ssfpCnName : '标准加速链路'}</div>
            <div className="sec-hop-s">{ssfpOn ? '指纹伪装 + 时序整形 (:8388)' : '原生加密传输 (:443)'}</div>
          </div>
          <div className="sec-arrow">→</div>
          <div className={`sec-hop${blocked ? ' blocked' : builtinOn && realExit !== '—' ? (ssfpOn ? ' ssfp' : ' ok') : ''}`}>
            <div className="sec-hop-k">4. 落地节点与固定出口</div>
            <div className="sec-hop-v">{realExit}</div>
            <div className="sec-hop-s">
              {c.activeExitNode ? `落地节点 ${c.activeExitNode}` : c.expectedExit ? `固定出口 ${c.expectedExit}` : '等待探测'}
            </div>
          </div>
        </div>
      </div>

      <div className="sec-grid-3">
        <div className="card sec-mini-card">
          <div className="sec-mini-head">
            <span className="sec-mini-title">固定出口熔断守卫</span>
            <span className={`pill ${blocked ? 'pill-red' : builtinOn ? 'pill-green' : 'pill-gray'}`}>
              {blocked ? '熔断拒网' : builtinOn ? '防护中' : '待机'}
            </span>
          </div>
          <div className="sec-kv-list">
            <div className="sec-kv-row"><span>目标固定出口</span><strong>{c.expectedExit || '—'}</strong></div>
            <div className="sec-kv-row"><span>最近实测出口</span><strong>{c.exitGuardLastIP || s.exitIP || '—'}</strong></div>
            <div className="sec-kv-row">
              <span>最近核验</span>
              <span>
                {c.exitGuardLastAt
                  ? `${c.exitGuardProbeMs && c.exitGuardProbeMs > 0 ? `${c.exitGuardProbeMs} ms · ` : ''}${fmtAgo(c.exitGuardLastAt)}`
                  : '尚未探测'}
              </span>
            </div>
            <div className="sec-kv-row"><span>出口核验通道</span><span>{probeIsSsfp ? ssfpCnName : '标准加速通道'}</span></div>
          </div>
          <div className="sec-mini-foot">
            <button className="btn btn-sm btn-primary" type="button" disabled={probing} onClick={handleProbeNow}>
              {probing ? '复检中…' : '立即复检出口'}
            </button>
          </div>
        </div>

        <div className="card sec-mini-card">
          <div className="sec-mini-head">
            <span className="sec-mini-title">实时应用与连接分布</span>
            <span className="pill pill-blue">{conns.length} 活跃</span>
          </div>
          <div className="sec-kv-list">
            <div className="sec-kv-row"><span>抗指纹连接</span><strong className="c-dn">{cntSSFP} 条</strong></div>
            <div className="sec-kv-row"><span>标准代理连接</span><strong className="c-up">{cntVless} 条</strong></div>
            <div className="sec-kv-row"><span>本地与组网直连</span><span>{cntDirect} 条</span></div>
            <div className="sec-kv-row"><span>当前生效节点</span><span className="sec-trunc">{c.activeExitNode || s.node || '—'}</span></div>
          </div>
          <div className="sec-mini-foot">
            <button
              className="btn btn-sm"
              type="button"
              onClick={handleSeverConns}
              data-tip="立即断开旧的外网长连接，让浏览器与应用新连接立刻切入当前选定的出口模式"
            >
              旧连接立即切流
            </button>
          </div>
        </div>

        <div className="card sec-mini-card">
          <div className="sec-mini-head">
            <span className="sec-mini-title">本地防泄漏规则</span>
            <span className="pill pill-green">已生效</span>
          </div>
          <div className="sec-rule-list">
            <div className="sec-rule-row"><span className="sec-rule-dot ok" /><span className="sec-rule-name">外网兜底熔断</span><span className="sec-rule-val">偏离即拒网</span></div>
            <div className="sec-rule-row"><span className="sec-rule-dot ok" /><span className="sec-rule-name">自愈探测豁免</span><span className="sec-rule-val">独立通道恢复</span></div>
            <div className="sec-rule-row">
              <span className={`sec-rule-dot${c.ipv6Rejected ? ' ok' : ''}`} />
              <span className="sec-rule-name">IPv6 泄漏阻断</span>
              <span className="sec-rule-val">{c.ipv6Rejected ? '已禁止公网 IPv6' : '未启用'}</span>
            </div>
            <div className="sec-rule-row">
              <span className={`sec-rule-dot${c.meshBypassGuard ? ' ok' : ''}`} />
              <span className="sec-rule-name">异地组网隔离</span>
              <span className="sec-rule-val">{c.meshBypassGuard ? '专网流量直通' : '组网未启用'}</span>
            </div>
          </div>
        </div>
      </div>

      <div className="card sec-audit-card">
        <div className="sec-audit-head">
          <div className="seg-tabs">
            <button type="button" className={`seg-btn${sub === 'logs' ? ' active' : ''}`} onClick={() => setSub('logs')}>
              加固与应用日志
            </button>
            <button type="button" className={`seg-btn${sub === 'conns' ? ' active' : ''}`} onClick={() => setSub('conns')}>
              实时生效连接
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <button type="button" className="btn btn-sm" onClick={() => loadData(true)}>刷新</button>
            {sub === 'logs' ? (
              <button type="button" className="btn btn-sm" onClick={handleClearLogs}>清空日志</button>
            ) : null}
          </div>
        </div>

        {sub === 'logs' ? (
          <>
            <div className="filter-pills">
              {([
                ['all', '全部', counts.all],
                ['ssfp', '抗指纹切换', counts.ssfp],
                ['guard', '出口核验与熔断', counts.guard],
                ['rule', '规则与切流', counts.rule],
              ] as const).map(([key, label, cnt]) => (
                <button
                  type="button"
                  key={key}
                  className={`chip${filter === key ? ' active' : ''}`}
                  onClick={() => setFilter(key)}
                >
                  {label}
                  {cnt > 0 ? <span className="chip-cnt">{cnt}</span> : null}
                </button>
              ))}
            </div>
            <div className="sec-ev-list">
              {!filteredEvents.length ? (
                <div style={{ padding: 20, textAlign: 'center', color: 'var(--muted)', fontSize: 12 }}>
                  暂无安全加固记录 — 点击上方「立即复检出口」或切换抗指纹开关后，所有应用明细会实时记录在这里
                </div>
              ) : (
                filteredEvents.map((ev, idx) => (
                  <div
                    key={`${ev.time}-${idx}`}
                    className={`sec-ev-row${ev.level === 'err' ? ' lv-err' : ev.level === 'warn' ? ' lv-warn' : ''}`}
                  >
                    <span className={`sec-ev-tag ${ev.level === 'err' ? 'k-err' : `k-${ev.kind || 'rule'}`}`}>
                      {KIND_LABELS[ev.kind] || '安全'}
                    </span>
                    <div className="sec-ev-body">
                      <div className="sec-ev-title">{ev.title}</div>
                      {ev.detail ? <div className="sec-ev-detail selectable">{ev.detail}</div> : null}
                    </div>
                    <span className="sec-ev-time">{fmtHMS(ev.time)}</span>
                  </div>
                ))
              )}
            </div>
          </>
        ) : (
          <div className="sec-conn-list">
            {!guardedConns.length ? (
              <div style={{ padding: 20, textAlign: 'center', color: 'var(--muted)', fontSize: 12 }}>
                当前暂无活跃的外网受保护连接（打开浏览器访问外网站点后将实时显示命中的链路与节点）
              </div>
            ) : (
              guardedConns.slice(0, 60).map(({ cn, hasSSFP }, idx) => {
                const meta = cn.metadata || {};
                const host = `${meta.host || meta.destinationIP || '未知目标'}${meta.destinationPort ? `:${meta.destinationPort}` : ''}`;
                const chains = [...(cn.chains || [])].reverse().join(' → ');
                const rule = [cn.rule, cn.rulePayload].filter(Boolean).join(',');
                return (
                  <div className="sec-conn-row" key={cn.id || idx}>
                    <div className="sec-conn-main">
                      <div className="sec-conn-host">{host}</div>
                      <div className="sec-conn-chain">
                        {chains}
                        {rule ? ` · 规则 ${rule}` : ''}
                      </div>
                    </div>
                    <div className="sec-conn-right">
                      <span className={`pill ${hasSSFP ? 'pill-green' : 'pill-blue'}`} style={{ fontSize: '10.5px', padding: '1px 7px' }}>
                        {hasSSFP ? '抗指纹通道' : '标准通道'}
                      </span>
                      <span>
                        ↑ {fmtBytes(cn.upload)} / ↓ {fmtBytes(cn.download)}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </section>
  );
}

import { useState } from 'react';
import { apiPost } from '../../shared/api';
import type { AgentState } from '../../shared/types';
import { appRow, coreRow, dataRow, envBadge, envRow, type CheckErrors, type EnvRow, type EnvRowAction } from '../pages/envUpdate';

interface EnvUpdateCardProps {
  state: AgentState | null;
  checking: boolean;
  checkErrors: CheckErrors;
  onCheckAll: () => void;
  onRowAction: (action: EnvRowAction) => void;
  onRefreshState: () => Promise<void>;
  onToast: (msg: string, isErr?: boolean) => void;
}

/** 冲突条目超过这个数就先收起，避免弹窗太高。 */
const CONFLICT_PREVIEW = 4;

const BUTTON_CLASS = { primary: 'btn btn-sm btn-primary', ready: 'btn btn-sm btn-primary btn-ready-install' } as const;

/** 在总览点「环境」方块打开：代理冲突、客户端更新、内核更新放在一处。更换内核的时机仍由用户在弹窗里选，这里只提供入口。 */
export function EnvUpdateCard({
  state,
  checking,
  checkErrors,
  onCheckAll,
  onRowAction,
  onRefreshState,
  onToast,
}: EnvUpdateCardProps) {
  // 正在处理的冲突：进程号、“all” 或 “sysproxy”。处理完之前其他处理按钮一律不可点。
  const [working, setWorking] = useState<number | 'all' | 'sysproxy' | null>(null);
  const [showAll, setShowAll] = useState(false);
  const s = state || {};
  const c = s.core || {};
  const conflicts = c.conflicts;
  const builtinOn = !!(c.coreRunning || c.mode === 'builtin');

  const app = appRow(s, checkErrors.app);
  const core = coreRow(s, checkErrors.core);
  const data = dataRow(s, checkErrors.core);
  const env = envRow(s, checkErrors.env);
  const badge = envBadge(conflicts, [env, app, core, data]);

  async function handleConflict(key: number | 'all' | 'sysproxy', failText: string, run: () => Promise<string>) {
    if (working !== null) return;
    setWorking(key);
    try {
      onToast(await run());
      await onRefreshState();
    } catch (e) {
      onToast(e instanceof Error ? e.message : failText, true);
    } finally {
      setWorking(null);
    }
  }

  const repairSysProxy = () =>
    handleConflict('sysproxy', '修复系统代理失败', async () => {
      await apiPost('/api/action', { action: 'repairSysProxy' });
      return '系统代理指向已修复并重新核验';
    });

  const killCompeting = (pid: number, label: string) =>
    handleConflict(pid > 0 ? pid : 'all', `结束 ${label} 失败`, async () => {
      const res = await apiPost<{ killed?: string[] }>('/api/action', { action: 'killCompetingProcs', pid });
      return res.killed?.length ? `已结束外部代理：${res.killed.join('、')}` : '未发现运行中的外部代理进程';
    });

  function renderRow(key: string, row: EnvRow) {
    return (
      <div className="env-row" key={key}>
        <div className="env-row-main">
          <div className="env-row-title">{row.title}</div>
          {row.percent !== undefined ? (
            <div className="env-row-bar" role="progressbar" aria-valuenow={row.percent} aria-valuemin={0} aria-valuemax={100}>
              <i style={{ width: `${row.percent}%` }} />
            </div>
          ) : (
            <div className={`env-row-sub${row.problem ? ' problem' : ''}`}>
              <span className="env-row-text" title={row.detail}>{row.detail}</span>
            </div>
          )}
          {key === 'data' && c.coreInstalled && !c.update?.data?.busy && (
            <UpstreamComparison key={`${c.update?.data?.version}:${c.update?.data?.geoIPVersion}`} />
          )}
        </div>
        {row.button ? (
          <button
            type="button"
            className={row.button.tone ? BUTTON_CLASS[row.button.tone] : 'btn btn-sm'}
            disabled={checking && key === 'data'}
            onClick={() => onRowAction(row.button!.action)}
          >
            {row.button.label}
          </button>
        ) : row.ok ? (
          <span className="env-row-ok">✓ {row.ok}</span>
        ) : null}
      </div>
    );
  }

  function renderConflicts() {
    const procs = conflicts?.competingProcs || [];
    const items = [
      ...(conflicts?.sysProxyHijacked
        ? [
            {
              key: 'sysproxy',
              err: true,
              name: '系统代理指向异常',
              sub: conflicts.sysProxyCurrent || '未指向灵域本地端口',
              button: builtinOn ? (
                <button type="button" className="btn btn-sm btn-primary" disabled={working !== null} onClick={() => void repairSysProxy()}>
                  {working === 'sysproxy' ? '修复中…' : '一键修复'}
                </button>
              ) : null,
            },
          ]
        : []),
      ...procs.map((proc) => ({
        key: `${proc.name}-${proc.pid || 0}`,
        err: false,
        name: proc.name,
        sub: `${proc.pid ? `PID ${proc.pid}` : '运行中'}${proc.path ? ` · ${proc.path}` : ''}`,
        button: (
          <button
            type="button"
            className="btn btn-sm btn-danger-soft"
            disabled={working !== null || !proc.pid}
            onClick={() => void killCompeting(proc.pid || 0, proc.name)}
          >
            {working !== null && working === proc.pid ? '结束中…' : '结束进程'}
          </button>
        ),
      })),
    ];
    const hidden = items.length - CONFLICT_PREVIEW;
    const ports = conflicts?.competingPorts || [];
    const envVars = conflicts?.envVars || [];
    return (
      <div className="env-conflict-list">
        {(showAll ? items : items.slice(0, CONFLICT_PREVIEW)).map((it) => (
          <div key={it.key} className={`env-conflict-row${it.err ? ' err' : ''}`}>
            <div className="env-conflict-meta">
              <span className="env-conflict-name">{it.name}</span>
              <span className="env-conflict-sub" title={it.sub}>{it.sub}</span>
            </div>
            {it.button}
          </div>
        ))}
        {hidden > 0 || procs.length > 1 || ports.length > 0 || envVars.length > 0 ? (
          <div className="env-conflict-extra">
            {hidden > 0 ? (
              <button type="button" className="env-row-link" onClick={() => setShowAll((v) => !v)}>
                {showAll ? '收起' : `还有 ${hidden} 项`}
              </button>
            ) : null}
            {procs.length > 1 ? (
              <button
                type="button"
                className="env-row-link danger"
                disabled={working !== null}
                onClick={() => void killCompeting(0, '全部外部代理')}
              >
                {working === 'all' ? '结束中…' : '一键结束全部'}
              </button>
            ) : null}
            {ports.length > 0 ? <span className="env-extra-text" title={ports.join(' / ')}>监听端口：{ports.join(' / ')}</span> : null}
            {envVars.length > 0 ? <span className="env-extra-text" title={envVars.join(', ')}>环境变量：{envVars.join(', ')}</span> : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="env-card">
      <div className="ctrl-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span className="ctrl-title">运行环境与更新</span>
          <span className={`pill pill-${badge.tone}`}>
            {badge.tone === 'green' && (!app.ok || (c.coreInstalled && !core.ok)) ? '环境正常' : badge.label}
          </span>
        </div>
        <button type="button" className="btn btn-sm" disabled={checking || working !== null || !!c.update?.busy || !!c.update?.data?.busy} onClick={() => onCheckAll()}>
          {checking ? '检查中…' : s.updateSourceConfigured === false ? '检查环境' : '全部检查'}
        </button>
      </div>
      <div className="env-rows">
        {conflicts?.hasConflict ? renderConflicts() : renderRow('env', env)}
        {renderRow('app', app)}
        {renderRow('core', core)}
        {renderRow('data', data)}
      </div>
      {c.lastError ? <div className="err-box">{c.lastError}</div> : null}
    </div>
  );
}

const comparisonLabels = { same: '一致', different: '有变化', unknown: '无法确认' };
type Comparison = Record<'geoSite' | 'geoIP', keyof typeof comparisonLabels>;

/** 只在主动点击时访问 GitHub；换上新数据后，上一份对比结果随组件一起清除。 */
function UpstreamComparison() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Comparison>();
  const [error, setError] = useState('');

  async function compare() {
    setBusy(true);
    setError('');
    setResult(undefined);
    try {
      const res = await apiPost<Comparison>('/api/action', { action: 'compareDataUpstream' });
      setResult(res);
    } catch {
      setError('暂时无法读取 GitHub 发布信息，请稍后重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="env-compare">
      <button type="button" className="env-row-link" disabled={busy} onClick={() => void compare()}
        data-tip="访问 GitHub 的 MetaCubeX/meta-rules-dat，与本机数据对比，不下载数据文件">
        {busy ? '正在对比…' : result || error ? '重新对比' : '对比 GitHub 上游'}
      </button>
      <span role="status">
        {error}
        {result && <>GitHub 上游：GeoSite {comparisonLabels[result.geoSite]} · GeoIP {comparisonLabels[result.geoIP]}</>}
        {(result?.geoSite === 'different' || result?.geoIP === 'different') && (
          <span className="env-compare-note">只安装发布源已签名的数据。</span>
        )}
      </span>
    </div>
  );
}

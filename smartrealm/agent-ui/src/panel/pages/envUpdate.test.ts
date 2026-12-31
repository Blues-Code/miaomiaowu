import { describe, expect, it } from 'vitest';
import type { AgentState, CoreDataStatus, CoreUpdateStatus, UpgradeState } from '../../shared/types';
import { appRow, coreRow, dataRow, envBadge, envRow, envTile, runChecks } from './envUpdate';

const now = Math.floor(Date.now() / 1000);
const base = { version: '2.7.1', updateCheckedAt: now, core: { coreInstalled: true, coreRunning: true } } as AgentState;
const app = (upgrade: UpgradeState, extra: Partial<AgentState> = {}) => appRow({ ...base, ...extra, upgrade });
const core = (update: CoreUpdateStatus) => coreRow({ ...base, core: { ...base.core, update } });

describe('发布源与账号分开', () => {
  const local = { ...base, profiles: { localOnly: true }, updateSourceConfigured: true, localAutoCheck: false } as AgentState;
  const offline = { ...local, updateSourceConfigured: false };

  it('本地模式即使不开后台检查，也能手动检查、下载、确认安装', () => {
    expect(envTile({ ...local, updateCheckedAt: 0 }, {}, false)).toMatchObject({ sub: '还没检查更新', action: '检查', opens: false });
    expect(dataRow(local).button?.action).toBe('checkDataUpdate');
    expect(envTile(local, {}, false).sub).toBe('内核待检查');
    expect(appRow({ ...local, latestVersion: 'v2.9.0', updateAvailable: true }).button?.action).toBe('downloadApp');
    expect(appRow({ ...local, upgrade: { readyToInstall: true } }).button?.action).toBe('installApp');
    expect(envTile({ ...local, core: { coreInstalled: false } }, {}, false).sub).toBe('暂无可用更新');
  });

  it('没有发布源时只显示已安装的版本，不报错、不误报最新，也不提供联网检查按钮', () => {
    const s = { ...offline, core: { coreInstalled: true, update: { version: 'v1.5', checkedAt: now, data: { version: 'a1b2c3d4' } } } };
    expect(appRow(s)).toEqual({ title: '灵域客户端 v2.7.1', detail: '未配置更新源' });
    expect(appRow({ ...s, updateAvailable: true, latestVersion: 'v2.9.0' }).button).toBeUndefined();
    expect(coreRow(s)).toEqual({ title: '代理内核 v1.5', detail: '本机已安装' });
    expect(dataRow(s)).toEqual({ title: '分流数据', detail: 'GeoSite a1b2c3d4' });
    expect(envTile(s, {}, false)).toMatchObject({ sub: '未配置更新源', action: '查看', opens: true });
    expect(envTile(s, { env: '异常' }, false).tone).toBe('amber');
  });

  it('没有发布源也保留已经准备好的更新', () => {
    const s = { ...offline, core: { coreInstalled: true, update: { available: 'v2', data: { ready: true } } } };
    expect(dataRow(s).button?.action).toBe('applyDataUpdate');
    expect(coreRow(s).button?.action).toBe('openCoreUpdate');
  });
});

describe('客户端一行', () => {
  it('没有更新时说明检查时间；没查成功过就不说“已是最新”', () => {
    expect(app({})).toMatchObject({ title: '灵域客户端 v2.7.1', detail: '刚刚检查', ok: '已是最新' });
    expect(app({}, { updateCheckedAt: undefined }).ok).toBeUndefined();
    expect(appRow(base, '连不上服务器')).toMatchObject({ detail: '检查失败：连不上服务器', problem: true });
    expect(appRow(base, '连不上服务器').ok).toBeUndefined();
  });

  it('有新版、下载中、待安装、安装中、失败，各有对应的操作', () => {
    const up = { updateAvailable: true, latestVersion: 'v2.7.2' };
    const target = { targetVersion: 'v2.7.2' };
    expect(app({}, up)).toMatchObject({ title: '灵域客户端 v2.7.1 → v2.7.2', pending: true, button: { action: 'downloadApp' } });
    expect(app({ ...target, active: true, stage: 'downloading', percent: 62 }, up)).toMatchObject({
      title: '正在下载客户端 v2.7.2 · 62%',
      percent: 62,
      button: { label: '查看进度', action: 'openAppUpdate' },
    });
    expect(app({ ...target, readyToInstall: true, stage: 'ready' }, up).button).toMatchObject({ label: '确认安装', action: 'installApp' });
    expect(app({ ...target, stage: 'restarting', active: true }, up).button).toBeUndefined();
    expect(app({ ...target, stage: 'error', error: '签名不符' }, up)).toMatchObject({
      detail: '签名不符',
      problem: true,
      button: { label: '重试', action: 'downloadApp' },
    });
  });
});

describe('内核一行', () => {
  it('没装时说明什么时候会下载', () => {
    expect(coreRow({ core: {} } as AgentState).detail).toContain('首次启动时自动下载');
    expect(coreRow({ core: { downloading: true } } as AgentState).busy).toBe('updating');
  });

  it('检查失败后不说“已是最新”', () => {
    expect(core({ version: 'v1', checkedAt: now }).ok).toBe('已是最新');
    expect(core({ version: 'v1', checkedAt: 1, error: '下载失败' })).toMatchObject({ detail: '检查失败：下载失败', problem: true });
    expect(core({ version: 'v1', checkedAt: 1, error: '下载失败' }).ok).toBeUndefined();
  });

  it('只给出选择时间的入口；用户没同意过就不说会自动换', () => {
    const update = { version: 'v1', available: 'v2' };
    expect(core(update)).toMatchObject({ title: '代理内核 v1 → v2', button: { action: 'openCoreUpdate' } });
    expect(core(update).detail).not.toContain('自动换上');
    for (const consent of [{ auto: true }, { scheduled: true }]) {
      expect(core({ ...update, ...consent }).detail).toContain('自动换上');
    }
    expect(core({ ...update, scheduled: true }).button?.label).toBe('更改安排…');
    expect(core({ ...update, auto: true, blocked: '先重开 TUN' })).toMatchObject({ detail: '先重开 TUN', problem: true });
    // 只有新分流数据时内核一行保持“已是最新”，数据在自己那一行更新。
    expect(core({ version: 'v1', checkedAt: now, data: { ready: true } })).toMatchObject({ ok: '已是最新' });
  });

  it('处理过程中没有按钮', () => {
    expect(core({ busy: 'applying', available: 'v2' }).button).toBeUndefined();
    expect(core({ busy: 'checking' }).button).toBeUndefined();
  });
});

describe('分流数据一行', () => {
  const data = (d: CoreDataStatus, extra: CoreUpdateStatus = {}) => dataRow({ ...base, core: { ...base.core, update: { ...extra, data: d } } });
  const day = (sec: number) => {
    const t = new Date(sec * 1000);
    return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  };

  it('分别显示两份数据版本，未检查不提供直接替换', () => {
    expect(data({ version: 'a1b2c3d4', geoIPVersion: 'cb897654', updatedAt: now })).toMatchObject({
      title: '分流数据',
      detail: `GeoSite a1b2c3d4 · GeoIP cb897654 · ${day(now)}`,
      button: { label: '检查更新', action: 'checkDataUpdate' },
    });
    expect(data({}).detail).toBe('版本未知');
  });

  it('新数据已下好时计入可更新；失败可重试', () => {
    expect(data({ version: 'a1b2c3d4', ready: true })).toMatchObject({ pending: true, button: { action: 'applyDataUpdate', tone: 'primary' } });
    expect(data({ error: '下载失败' })).toMatchObject({ detail: '更新失败：下载失败', problem: true, button: { action: 'checkDataUpdate' } });
    expect(data({ ready: true, error: '加载失败' }).button).toMatchObject({ action: 'applyDataUpdate', label: '重试' });
    expect(data({ ready: true }, { checkedAt: now }).button).toMatchObject({ action: 'applyDataUpdate', label: '立即更新' });
  });

  it('成功检查后才显示最新，失败后不沿用上次结论', () => {
    expect(data({}, { checkedAt: now }).ok).toBe('与发布源一致');
    expect(data({}, { checkedAt: now }).button).toBeUndefined();
    expect(data({}, { checkedAt: now, error: '超时' }).button?.action).toBe('checkDataUpdate');
    expect(dataRow({ ...base, core: { ...base.core, update: { checkedAt: now } } }, '失败').ok).toBeUndefined();
  });

  it('正在更新、内核在检查或更换时没有按钮', () => {
    expect(data({ busy: true })).toMatchObject({ busy: 'updating' });
    expect(data({ busy: true }).button).toBeUndefined();
    expect(data({ ready: true }, { busy: 'checking' }).button).toBeUndefined();
    expect(data({ ready: true }, { busy: 'applying' }).button).toBeUndefined();
  });

  it('还没装内核时没有按钮', () => {
    expect(dataRow({ ...base, core: {} }).button).toBeUndefined();
  });

  it('总览方块把分流数据算进可更新和正在更新', () => {
    const s = (d: CoreDataStatus) => ({ ...base, core: { ...base.core, update: { version: 'v1', checkedAt: now, data: d } } });
    expect(envTile(s({ ready: true }), {}, false)).toMatchObject({ title: '有新版本', sub: '分流数据可更新' });
    expect(envTile(s({ busy: true }), {}, false)).toMatchObject({ title: '正在更新', sub: '分流数据' });
    expect(envTile(s({ version: 'a1b2c3d4' }), {}, false)).toMatchObject({ title: '环境正常' });
  });
});

describe('标题旁的状态', () => {
  const ok = [envRow(base), app({}), core({ version: 'v1', checkedAt: now })];
  const update = app({}, { updateAvailable: true, latestVersion: 'v2.7.2' });

  it('冲突优先，其次是正在更新、有问题、有更新、正常', () => {
    expect(envBadge(undefined, ok).label).toBe('一切正常');
    expect(envBadge(undefined, [ok[0], update, core({ version: 'v1', available: 'v2' })]).label).toBe('2 项可更新');
    expect(envBadge(undefined, [ok[0], update, core({ busy: 'checking' })]).label).toBe('正在检查');
    expect(envBadge(undefined, [app({ active: true }), core({ busy: 'checking' })]).label).toBe('正在更新');
    expect(envBadge(undefined, [envRow(base, '超时'), update]).label).toBe('需关注');
    const conflict = { hasConflict: true, severity: 'err', summary: '', competingProcs: [{ name: 'a' }, { name: 'b' }] };
    expect(envBadge(conflict as never, [update])).toEqual({ label: '2 个冲突进程', tone: 'red' });
    expect(envBadge({ ...conflict, sysProxyHijacked: true } as never, ok).label).toBe('代理被篡改');
  });

});

describe('全部检查', () => {
  const pass = async () => '';
  const fail = (msg: string) => async () => {
    throw new Error(msg);
  };

  it('一项失败时其余照常完成，并写明是哪一项', async () => {
    const done: string[] = [];
    const slow = (name: string) => async () => {
      await new Promise((r) => setTimeout(r, 10));
      done.push(name);
      return '';
    };
    const r = await runChecks({ env: slow('env'), app: fail('连不上服务器'), core: slow('core') });
    expect(done.sort()).toEqual(['core', 'env']);
    expect(r.errors).toEqual({ app: '连不上服务器' });
    expect(r).toMatchObject({ failed: true, message: '灵域客户端检查失败（连不上服务器）；其余正常' });
  });

  it('失败和发现的新版本都要说到', async () => {
    const r = await runChecks({ env: fail('超时'), app: async () => '客户端有新版 v2.7.2', core: pass });
    expect(r.message).toBe('代理环境检查失败（超时）；客户端有新版 v2.7.2');
  });

  it('三项同时开始，不排队', async () => {
    let running = 0;
    let peak = 0;
    const track = async () => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return '';
    };
    await runChecks({ env: track, app: track, core: track });
    expect(peak).toBe(3);
  });

  it('全部正常与全部失败', async () => {
    expect(await runChecks({ env: pass, app: pass })).toEqual({ errors: {}, failed: false, message: '检查完成，一切正常' });
    expect((await runChecks({ env: fail('a'), app: fail('b') })).message).toBe('代理环境检查失败（a）；灵域客户端检查失败（b）');
  });
});

describe('总览上的环境方块', () => {
  const tile = (extra: Partial<AgentState>, errors = {}, checking = false) => envTile({ ...base, ...extra } as AgentState, errors, checking);
  const latest = { ...base.core, update: { version: 'v1', checkedAt: now } };

  it('全部正常时可以直接重新检查；没查过不下结论', () => {
    expect(tile({ core: latest })).toEqual({ tone: 'green', title: '环境正常', sub: '暂无可用更新', action: '检查', opens: false });
    expect(tile({ updateCheckedAt: 0, core: latest }).sub).toBe('还没检查更新');
  });

  it('冲突最优先，写出是哪个软件', () => {
    const conflicts = { hasConflict: true, severity: 'warn', competingProcs: [{ name: 'ExampleVPN', pid: 1 }] };
    const t = tile({ updateAvailable: true, latestVersion: 'v9', core: { ...latest, conflicts } as AgentState['core'] });
    expect(t).toMatchObject({ tone: 'amber', title: '1 个冲突进程', sub: 'ExampleVPN', action: '处理', opens: true });
  });

  it('内核报错、下载中、检查失败、有新版本各有说法', () => {
    expect(tile({ core: { ...latest, lastError: '端口被占用' } })).toMatchObject({ tone: 'red', sub: '端口被占用' });
    expect(tile({ core: latest, upgrade: { active: true, percent: 62 } as UpgradeState })).toMatchObject({ title: '正在更新 62%', action: '查看' });
    expect(tile({ core: latest }, { app: '超时' })).toMatchObject({ tone: 'amber', title: '需要看一下' });
    expect(tile({ updateAvailable: true, latestVersion: 'v9', core: latest })).toMatchObject({ title: '有新版本', sub: '客户端可更新', action: '更新' });
    expect(tile({ core: latest, upgrade: { readyToInstall: true, targetVersion: 'v9' } })).toMatchObject({
      title: '客户端待安装', sub: '已下载并校验', action: '查看', opens: true,
    });
    expect(tile({ core: latest }, {}, true).title).toBe('正在检查');
  });
});

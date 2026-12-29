import React, { useEffect, useRef, useState } from 'react';
import { apiPost, LegacyHostError } from '../../shared/api';
import type { PendingRemotePeer, RemoteAssistStatus } from '../../shared/types';
import { formatDeviceCode, parseRemoteInvite } from '../invite';
import { BrandLogoSvg, EyeIcon } from './Icons';

/* ==================== Connect Manual Modal ==================== */

interface ConnectModalProps {
  open: boolean;
  onClose: () => void;
  onConnected: (res: { openedWindow?: boolean; embedUrl?: string; sessionId?: string }, meta: { deviceId: string; ip: string; name: string }) => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function ConnectModal({ open, onClose, onConnected, onToast }: ConnectModalProps) {
  const [device, setDevice] = useState('');
  const [code, setCode] = useState('');
  const [showCode, setShowCode] = useState(false);
  const [pasteHint, setPasteHint] = useState<{ parsed: boolean; msg: string }>({ parsed: false, msg: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  // 对方版本旧的设备;看过提示后再次提交才会把验证码原文发给它
  const [legacyHost, setLegacyHost] = useState('');
  const devRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setDevice('');
    setCode('');
    setShowCode(false);
    setErr('');
    setLegacyHost('');
    setPasteHint({ parsed: false, msg: '' });
    if (navigator.clipboard?.readText) {
      navigator.clipboard
        .readText()
        .then((txt) => {
          const parsed = parseRemoteInvite(txt);
          if (parsed && parsed.device && parsed.code) {
            setDevice(parsed.device);
            setCode(parsed.code);
            setPasteHint({ parsed: true, msg: `已从剪贴板自动识别：${parsed.device} · 验证码已填入` });
          }
        })
        .catch(() => {});
    }
    setTimeout(() => devRef.current?.focus(), 60);
  }, [open]);

  if (!open) return null;

  function applyParsed(parsed: { device: string; code: string } | null, label: string) {
    if (!parsed) return;
    setErr('');
    if (parsed.device) setDevice(parsed.device);
    if (parsed.code) setCode(parsed.code);
    const summary =
      parsed.device && parsed.code
        ? `${label}：${parsed.device} · 验证码已填入`
        : parsed.device
          ? `${label}设备 ID：${parsed.device}`
          : `${label}验证码已填入`;
    setPasteHint({ parsed: true, msg: summary });
    if (parsed.device && !parsed.code) {
      setTimeout(() => codeRef.current?.focus(), 20);
    }
  }

  function handlePaste(e: React.ClipboardEvent) {
    const raw = e.clipboardData?.getData('text') || '';
    const parsed = parseRemoteInvite(raw);
    if (parsed && (parsed.device || parsed.code)) {
      e.preventDefault();
      applyParsed(parsed, '已自动识别');
    }
  }

  async function pasteFromClipboard() {
    try {
      if (!navigator.clipboard?.readText) {
        onToast('当前环境不支持直接读取剪贴板，请在输入框中按粘贴快捷键', true);
        return;
      }
      const text = await navigator.clipboard.readText();
      const parsed = parseRemoteInvite(text);
      if (parsed && (parsed.device || parsed.code)) {
        applyParsed(parsed, '已从剪贴板识别');
        return;
      }
      const trimmed = (text || '').trim();
      if (!trimmed) {
        onToast('剪贴板为空', true);
        return;
      }
      if (/^[0-9a-fA-F]{4}\s*[0-9a-fA-F]{4}$/.test(trimmed) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed)) {
        const val = /^\d/.test(trimmed) && trimmed.includes('.') ? trimmed : formatDeviceCode(trimmed);
        setDevice(val);
        setPasteHint({ parsed: true, msg: '已填入设备 ID，请继续输入验证码' });
        codeRef.current?.focus();
      } else {
        onToast('未在剪贴板中识别到 灵域 邀请信息', true);
      }
    } catch {
      onToast('请在任意输入框中按 Ctrl+V / ⌘V 直接粘贴即可自动拆分');
    }
  }

  async function handleSubmit() {
    let dev = device.trim();
    let cd = code.trim();
    const parsed = parseRemoteInvite(dev);
    if (parsed && parsed.device) {
      dev = parsed.device;
      setDevice(dev);
      if (!cd && parsed.code) {
        cd = parsed.code;
        setCode(cd);
      }
    }
    if (!dev) {
      setErr('请输入对方设备 ID（如 E940 A61B）或专网 IP');
      devRef.current?.focus();
      return;
    }
    setErr('');
    setBusy(true);
    try {
      const isURL = dev.startsWith('http://') || dev.startsWith('https://');
      const isIP = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(dev);
      const data = await apiPost<{ needCode?: boolean; openedWindow?: boolean; embedUrl?: string; sessionId?: string }>(
        '/api/action',
        {
          action: 'connectRemote',
          deviceId: isURL || isIP ? '' : dev,
          ip: isIP ? dev : '',
          url: isURL ? dev : '',
          name: dev,
          code: cd,
          allowLegacyHost: legacyHost === dev,
        },
      );
      if (data.needCode) {
        setErr('目标设备已开启验证码保护，请填写对方的 6 位临时验证码或永久安全密码');
        codeRef.current?.focus();
        return;
      }
      onClose();
      onConnected(data, { deviceId: isURL || isIP ? '' : dev, ip: isIP ? dev : '', name: dev });
    } catch (e) {
      setLegacyHost(e instanceof LegacyHostError ? dev : '');
      setErr(e instanceof Error ? e.message : '连接失败，请检查设备 ID 与验证码是否正确');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop open" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" onPaste={handlePaste}>
        <div className="modal-head">
          <div className="modal-head-left">
            <div className="modal-icon">
              <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="2" y="3" width="20" height="14" rx="2" />
                <line x1="8" y1="21" x2="16" y2="21" />
                <line x1="12" y1="17" x2="12" y2="21" />
              </svg>
            </div>
            <div>
              <div className="modal-title">连接远程设备</div>
              <div className="modal-sub">支持跨账号公网 P2P / 443 加密中继（无需组网），支持整段粘贴邀请信息。验证码用于双方互相核验，不会发给中转服务器</div>
            </div>
          </div>
          <button className="modal-close" type="button" onClick={onClose} aria-label="关闭">
            &times;
          </button>
        </div>

        <div className={`modal-paste-bar${pasteHint.parsed ? ' parsed' : ''}`}>
          <span className="modal-paste-text">
            {pasteHint.parsed ? (
              <svg viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                <polyline points="20 6 9 17 4 12" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                <rect x="9" y="9" width="13" height="13" rx="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            )}
            <span>{pasteHint.parsed ? pasteHint.msg : '直接粘贴「一键复制」内容，自动拆分 ID 与验证码'}</span>
          </span>
          <button className="modal-paste-btn" type="button" onClick={pasteFromClipboard}>
            粘贴识别
          </button>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="manualRemoteDevice">对方设备 ID / 专网 IP</label>
          <div className="field-wrap">
            <input
              ref={devRef}
              className="field-input mono"
              id="manualRemoteDevice"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="例如 E940 A61B 或 100.64.0.3"
              value={device}
              onChange={(e) => {
                const v = e.target.value;
                setDevice(v);
                const parsed = parseRemoteInvite(v);
                if (parsed && parsed.device && parsed.code) applyParsed(parsed, '已自动识别');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  if (code.trim()) handleSubmit();
                  else codeRef.current?.focus();
                }
              }}
            />
          </div>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="manualRemoteCode">临时验证码 / 永久安全密码</label>
          <div className="field-wrap">
            <input
              ref={codeRef}
              className="field-input mono has-eye"
              id="manualRemoteCode"
              type={showCode ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              placeholder="6 位临时验证码或永久密码（免密设备可留空）"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleSubmit(); }}
            />
            <button
              className="field-eye"
              type="button"
              onClick={() => setShowCode((v) => !v)}
              data-tip="显示 / 隐藏验证码"
              aria-label="显示或隐藏"
            >
              <EyeIcon visible={showCode} />
            </button>
          </div>
        </div>

        {err ? <div className="modal-err" style={{ display: 'block' }}>{err}</div> : null}

        <div className="modal-foot">
          <button className="btn" type="button" onClick={onClose}>取消</button>
          <button className="btn btn-primary" type="button" disabled={busy} onClick={handleSubmit}>
            {busy ? '正在连接…' : legacyHost && legacyHost === device.trim() ? '仍要发送验证码并连接' : '验证并进入桌面'}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ==================== Verify Code Modal ==================== */

interface VerifyCodeModalProps {
  peer: PendingRemotePeer | null;
  onClose: () => void;
  onConnected: (res: { openedWindow?: boolean; embedUrl?: string; sessionId?: string }, meta: { deviceId: string; ip: string; name: string }) => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function VerifyCodeModal({ peer, onClose, onConnected, onToast }: VerifyCodeModalProps) {
  const [code, setCode] = useState('');
  const [showCode, setShowCode] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  // 对方版本旧的设备;看过提示后再次提交才会把验证码原文发给它
  const [legacyHost, setLegacyHost] = useState('');
  const inpRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!peer) return;
    setCode('');
    setShowCode(false);
    setErr('');
    setLegacyHost('');
    if (navigator.clipboard?.readText) {
      navigator.clipboard
        .readText()
        .then((txt) => {
          const parsed = parseRemoteInvite(txt);
          if (!parsed || !parsed.code) return;
          const pDid = (peer.deviceId || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
          const cDid = (parsed.device || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
          if ((cDid && pDid && pDid.startsWith(cDid)) || (parsed.device && parsed.device === peer.ip)) {
            setCode(parsed.code);
            onToast('已自动识别剪贴板中该设备的验证码');
          }
        })
        .catch(() => {});
    }
    setTimeout(() => inpRef.current?.focus(), 60);
  }, [peer]);

  if (!peer) return null;

  async function handleSubmit() {
    if (!peer) return;
    let cd = code.trim();
    const parsed = parseRemoteInvite(cd);
    if (parsed && parsed.code) cd = parsed.code;
    if (!cd) {
      setErr('请输入临时验证码或永久安全密码');
      return;
    }
    setErr('');
    setBusy(true);
    try {
      const data = await apiPost<{ openedWindow?: boolean; embedUrl?: string; sessionId?: string }>('/api/action', {
        action: 'connectRemote',
        deviceId: peer.deviceId || '',
        ip: peer.ip || '',
        url: peer.url || '',
        name: peer.name || '',
        code: cd,
        allowLegacyHost: legacyHost !== '' && legacyHost === (peer.deviceId || peer.ip),
      });
      const peerName = peer.name || peer.ip || peer.deviceId || '远程设备';
      onClose();
      onConnected(data, { deviceId: peer.deviceId || '', ip: peer.ip || '', name: peerName });
    } catch (e) {
      setLegacyHost(e instanceof LegacyHostError ? peer.deviceId || peer.ip || '' : '');
      setErr(e instanceof Error ? e.message : '验证码校验失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop open" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        className="modal"
        onPaste={(e) => {
          const raw = e.clipboardData?.getData('text') || '';
          const parsed = parseRemoteInvite(raw);
          if (parsed && parsed.code) {
            e.preventDefault();
            setCode(parsed.code);
            setErr('');
            onToast('已从粘贴内容自动提取验证码');
          }
        }}
      >
        <div className="modal-head">
          <div className="modal-head-left">
            <div className="modal-icon">
              <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="11" width="18" height="11" rx="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
            </div>
            <div>
              <div className="modal-title">验证并连接 · {peer.name || peer.ip || peer.deviceId}</div>
              <div className="modal-sub">支持直接粘贴整段邀请文本，自动提取验证码</div>
            </div>
          </div>
          <button className="modal-close" type="button" onClick={onClose} aria-label="关闭">&times;</button>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="verifyCodeInput">6 位临时验证码 / 永久安全密码</label>
          <div className="field-wrap">
            <input
              ref={inpRef}
              className="field-input mono has-eye"
              id="verifyCodeInput"
              type={showCode ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              placeholder="请输入或直接粘贴对方验证码"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleSubmit(); }}
            />
            <button
              className="field-eye"
              type="button"
              onClick={() => setShowCode((v) => !v)}
              data-tip="显示 / 隐藏验证码"
              aria-label="显示或隐藏"
            >
              <EyeIcon visible={showCode} />
            </button>
          </div>
        </div>

        {err ? <div className="modal-err" style={{ display: 'block' }}>{err}</div> : null}

        <div className="modal-foot">
          <button className="btn" type="button" onClick={onClose}>取消</button>
          <button className="btn btn-primary" type="button" disabled={busy} onClick={handleSubmit}>
            {busy ? '正在校验…' : legacyHost && legacyHost === (peer.deviceId || peer.ip) ? '仍要发送验证码并连接' : '验证并进入桌面'}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ==================== Permanent Password Modal ==================== */

interface PermPassModalProps {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function PermPassModal({ open, onClose, onSaved, onToast }: PermPassModalProps) {
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [show1, setShow1] = useState(false);
  const [show2, setShow2] = useState(false);
  const [err, setErr] = useState('');
  const ref1 = useRef<HTMLInputElement>(null);
  const ref2 = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setP1('');
    setP2('');
    setShow1(false);
    setShow2(false);
    setErr('');
    setTimeout(() => ref1.current?.focus(), 60);
  }, [open]);

  if (!open) return null;

  async function save() {
    const v1 = p1.trim();
    const v2 = p2.trim();
    if (v1.length < 6 || v1.length > 24) {
      setErr('永久安全密码长度需为 6～24 位');
      return;
    }
    if (v1 !== v2) {
      setErr('两次输入的密码不一致');
      return;
    }
    try {
      await apiPost('/api/action', { action: 'setRemotePermPass', enabled: true, password: v1 });
      onClose();
      onToast('永久安全密码已保存并启用');
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '保存失败');
    }
  }

  return (
    <div className="modal-backdrop open" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal">
        <div className="modal-head">
          <div className="modal-head-left">
            <div className="modal-icon">
              <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
            </div>
            <div>
              <div className="modal-title">设置永久安全密码</div>
              <div className="modal-sub">无人值守远程专用（6～24 位），仅在本机加盐哈希保存</div>
            </div>
          </div>
          <button className="modal-close" type="button" onClick={onClose} aria-label="关闭">&times;</button>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="permPassInput1">永久安全密码</label>
          <div className="field-wrap">
            <input
              ref={ref1}
              className="field-input has-eye"
              id="permPassInput1"
              type={show1 ? 'text' : 'password'}
              autoComplete="new-password"
              placeholder="输入 6～24 位永久安全密码"
              value={p1}
              onChange={(e) => setP1(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') ref2.current?.focus(); }}
            />
            <button className="field-eye" type="button" onClick={() => setShow1((v) => !v)} data-tip="显示 / 隐藏密码" aria-label="显示或隐藏">
              <EyeIcon visible={show1} />
            </button>
          </div>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="permPassInput2">确认永久安全密码</label>
          <div className="field-wrap">
            <input
              ref={ref2}
              className="field-input has-eye"
              id="permPassInput2"
              type={show2 ? 'text' : 'password'}
              autoComplete="new-password"
              placeholder="再次输入以确认"
              value={p2}
              onChange={(e) => setP2(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') save(); }}
            />
            <button className="field-eye" type="button" onClick={() => setShow2((v) => !v)} data-tip="显示 / 隐藏密码" aria-label="显示或隐藏">
              <EyeIcon visible={show2} />
            </button>
          </div>
        </div>

        {err ? <div className="modal-err" style={{ display: 'block' }}>{err}</div> : null}

        <div className="modal-foot">
          <button className="btn" type="button" onClick={onClose}>取消</button>
          <button className="btn btn-primary" type="button" onClick={save}>保存并启用</button>
        </div>
      </div>
    </div>
  );
}

/* ==================== macOS Permission Guided Modal ==================== */

interface MacPermModalProps {
  open: boolean;
  remote: RemoteAssistStatus;
  onClose: () => void;
  onRefresh: () => void;
  onOpenPane: (pane: string) => void;
  onCheckPerm: () => void;
  onRelaunch: () => void;
}

export function MacPermModal({
  open,
  remote,
  onClose,
  onRefresh,
  onOpenPane,
  onCheckPerm,
  onRelaunch,
}: MacPermModalProps) {
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => {
      apiPost('/api/action', { action: 'checkRemotePerm' })
        .then(() => onRefresh())
        .catch(() => {});
    }, 1800);
    return () => {
      window.clearInterval(timer);
      apiPost('/api/action', { action: 'hidePermHelper' }).catch(() => {});
    };
  }, [open, onRefresh]);

  if (!open) return null;

  return (
    <div className="modal-backdrop open" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" style={{ position: 'relative', maxWidth: 430, padding: '24px 24px 20px', gap: 14 }}>
        <button className="modal-close" type="button" onClick={onClose} aria-label="关闭" style={{ position: 'absolute', top: 14, right: 14 }}>
          &times;
        </button>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', gap: 8, paddingTop: 4 }}>
          <div className="brand-logo" style={{ width: 52, height: 52, borderRadius: 14, boxShadow: '0 8px 20px rgba(18,58,74,0.28)' }}>
            <BrandLogoSvg size={30} />
          </div>
          <div style={{ fontSize: 18, fontWeight: 800, letterSpacing: '-0.02em', marginTop: 2 }}>开启 灵域 远程控制</div>
          <div style={{ fontSize: 12, color: 'var(--text-2)', lineHeight: 1.5, maxWidth: 330 }}>
            需要授予以下两项 macOS 系统权限，点击卡片会拉起系统设置并浮现拖拽卡片，直接拖入列表即可完成。
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '12px 14px', borderRadius: 14, background: 'var(--card-2)', border: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0 }}>
              <div style={{ width: 36, height: 36, borderRadius: '50%', flexShrink: 0, background: 'linear-gradient(145deg,#2596FF,#0070F3)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', boxShadow: '0 3px 10px rgba(0,112,243,0.28)' }}>
                <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="5" r="2" />
                  <path d="M5 9h14" />
                  <path d="M12 9v5l-3 5" />
                  <path d="M12 14l3 5" />
                </svg>
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 700 }}>辅助功能</div>
                <div style={{ fontSize: 11.5, color: 'var(--text-2)', marginTop: 1 }}>允许远程操作本机鼠标与键盘</div>
              </div>
            </div>
            <div style={{ flexShrink: 0 }}>
              {remote.needsAccessPerm ? (
                <button className="btn btn-sm btn-primary" type="button" onClick={() => onOpenPane('accessibility')}>
                  去授权
                </button>
              ) : (
                <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--green)' }}>已完成 ✓</span>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '12px 14px', borderRadius: 14, background: 'var(--card-2)', border: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 11, minWidth: 0 }}>
              <div style={{ width: 36, height: 36, borderRadius: '50%', flexShrink: 0, background: 'linear-gradient(145deg,#38C98F,#1F6F8B)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', boxShadow: '0 3px 10px rgba(31,111,139,0.28)' }}>
                <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2" y="3" width="20" height="14" rx="2" />
                  <line x1="8" y1="21" x2="16" y2="21" />
                  <line x1="12" y1="17" x2="12" y2="21" />
                </svg>
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 700 }}>屏幕录制</div>
                <div style={{ fontSize: 11.5, color: 'var(--text-2)', marginTop: 1 }}>允许对方实时查看本机桌面画面</div>
              </div>
            </div>
            <div style={{ flexShrink: 0 }}>
              {remote.needsScreenPerm ? (
                <button className="btn btn-sm btn-primary" type="button" onClick={() => onOpenPane('screen')}>
                  去授权
                </button>
              ) : (
                <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--green)' }}>已完成 ✓</span>
              )}
            </div>
          </div>
        </div>

        <div style={{ padding: '10px 12px', borderRadius: 11, border: '1.5px dashed var(--border-strong)', textAlign: 'center', fontSize: 11.5, lineHeight: 1.5, color: 'var(--text-2)' }}>
          若系统设置中「灵域」已开启但未刷新：先选中「灵域」点 <b>-</b> 移除再重新拖入，然后点下方重启生效。
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn btn-sm" type="button" onClick={onCheckPerm}>重新检测</button>
          <button className="btn btn-sm btn-primary" type="button" onClick={onRelaunch}>已勾选，重启灵域生效</button>
        </div>
      </div>
    </div>
  );
}

/* ==================== Unbind Account Modal ==================== */

interface UnbindModalProps {
  open: boolean;
  onClose: () => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function UnbindModal({ open, onClose, onToast }: UnbindModalProps) {
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  async function confirmUnbind() {
    setBusy(true);
    try {
      await apiPost('/api/action', { action: 'unbindAccount' });
      onToast('已解绑当前账号，正在打开激活窗口…');
    } catch (e) {
      setBusy(false);
      onToast(`解绑失败：${e instanceof Error ? e.message : String(e)}`, true);
    }
  }

  return (
    <div className="modal-backdrop open" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" style={{ maxWidth: 410 }}>
        <div className="modal-head">
          <div className="modal-head-left">
            <div className="modal-icon" style={{ color: 'var(--red)', background: 'var(--red-soft)' }}>
              <svg viewBox="0 0 24 24" width={18} height={18} fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                <polyline points="16 17 21 12 16 7" />
                <line x1="21" y1="12" x2="9" y2="12" />
              </svg>
            </div>
            <div>
              <div className="modal-title">切换账号 / 解绑当前设备</div>
              <div className="modal-sub">解绑后将重新打开激活页，可输入新账号激活码</div>
            </div>
          </div>
          <button className="modal-close" type="button" onClick={onClose} aria-label="关闭">&times;</button>
        </div>
        <div style={{ fontSize: 12.5, lineHeight: 1.65, color: 'var(--text-2)', padding: '2px 2px 6px' }}>
          此操作会停止当前内置代理、异地组网与远程协助，并彻底清除本机保存的旧账号配置、全部订阅文件（含官方与外部自定义订阅）、安全监控快照与组网密钥（仅保留公共内核组件），随后重新打开激活窗口。确认继续吗？
        </div>
        <div className="modal-foot">
          <button className="btn" type="button" onClick={onClose}>取消</button>
          <button className="btn btn-danger-soft" type="button" disabled={busy} onClick={confirmUnbind}>
            {busy ? '正在解绑并重启激活页…' : '确认解绑并切换账号'}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ==================== First-Run Activation Overlay ==================== */

interface EnrollOverlayProps {
  open: boolean;
  onEnrolled: () => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function EnrollOverlay({ open, onEnrolled, onToast }: EnrollOverlayProps) {
  const [token, setToken] = useState('');
  const [label, setLabel] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  async function submit() {
    const t = token.trim();
    if (!t) {
      setErr('请输入激活码');
      return;
    }
    setErr('');
    setBusy(true);
    try {
      await apiPost('/api/enroll', { token: t, label: label.trim() });
      onToast('激活成功，正在初始化…');
      setTimeout(onEnrolled, 1200);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '激活失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="enroll-overlay open">
      <div className="enroll-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div className="brand-logo" style={{ width: 40, height: 40, borderRadius: 12 }}>
            <BrandLogoSvg size={24} />
          </div>
          <div>
            <div style={{ fontSize: 17, fontWeight: 700 }}>欢迎使用 灵域 · CloudRealm</div>
            <div style={{ fontSize: 12, color: 'var(--text-2)' }}>输入控制台生成的激活码，自动同步加速线路与设备互联</div>
          </div>
        </div>
        <div>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>激活码</div>
          <input
            className="field-input"
            type="text"
            placeholder="例如 SR-xxxx-xxxx"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </div>
        <div>
          <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>设备备注（可选）</div>
          <input
            className="field-input"
            type="text"
            placeholder="例如 公司 MacBook Pro"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
          />
        </div>
        {err ? <div style={{ fontSize: 12, color: 'var(--red)' }}>{err}</div> : null}
        <button className="btn btn-primary" type="button" disabled={busy} style={{ height: 38, fontSize: 13.5 }} onClick={submit}>
          {busy ? '正在激活…' : '激活并开始使用'}
        </button>
      </div>
    </div>
  );
}
